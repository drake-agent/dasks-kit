// Real case: a proxy answered a finish or a release with 200 and {} (or half a card). The runner then logged "moved to review"
// and dropped its record while the board still had the card in work. Each run here goes through a real board.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { parseContext } from '../src/lib/collab.ts';
import { finishBody } from '../src/lib/hand-back-finish.ts';
import { FIELD_CAPS, strPatch } from '../src/lib/task-fields.ts';
import { world } from './runner-rig.ts';

/** `world` behind a proxy that answers some calls itself: `take` returns the body to send, or null to pass the call on;
 *  `lost` passes it on and then sends that body in place of the board's reply. */
async function proxied(w: Awaited<ReturnType<typeof world>>, take: (method: string, url: string) => { body: string; lost?: boolean; status?: number } | null) {
  const proxy = http.createServer((req, res) => {
    const own = take(req.method!, req.url!), say = () => { res.writeHead(own!.status ?? 200, { 'Content-Type': own!.body.startsWith('<') ? 'text/html' : 'application/json' }); res.end(own!.body); };
    if (own && !own.lost) { req.resume(); req.on('end', say); return; }
    req.pipe(http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => {
      if (own) { r.resume(); r.on('end', say); } else { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }
    }));
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  return () => { proxy.closeAllConnections(); proxy.close(); };
}
/** `world` behind a proxy that runs `first` before it passes a call on, and may change the JSON of the board's reply. `first` may
 *  answer itself (a body, sent as 429 unless it says otherwise). */
async function through(w: Awaited<ReturnType<typeof world>>, first: (method: string, url: string) => Promise<string | { status: number; body: string } | void>, reply: (method: string, url: string, body: string) => string = (_m, _u, body) => body) {
  const proxy = http.createServer(async (req, res) => {
    const sent: Buffer[] = [];
    for await (const c of req) sent.push(c as Buffer);
    const own = await first(req.method!, req.url!);
    if (own) { const { status, body } = typeof own === 'string' ? { status: 429, body: own } : own; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(body); return; }
    const { host: _h, connection: _c, 'content-length': _l, ...headers } = req.headers as Record<string, string>;
    const r = await fetch(w.url + req.url, { method: req.method, headers, ...(sent.length ? { body: Buffer.concat(sent) } : {}) }), text = await r.text();
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '' });
    res.end(reply(req.method!, req.url!, text));
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  return () => { proxy.closeAllConnections(); proxy.close(); };
}
/** A teammate's write to the card, straight to the board. */
async function teamWrites(w: Awaited<ReturnType<typeof world>>, route: string, body: unknown) {
  const r = await fetch(`${w.url}/api/tasks/${w.card}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify(body) });
  assert.ok(r.ok, await r.text());
}
/** Both review passes of the card, used and not clean. */
async function usePasses(w: Awaited<ReturnType<typeof world>>) {
  const answer = 'R1 [P1] [money] a.ts:1 charges twice\nVERDICT: changes\n', log_sha256 = createHash('sha256').update(answer).digest('hex');
  for (const pass of [1, 2]) await teamWrites(w, '/review-runs', { pass, head: 'a'.repeat(40), base: 'main', merge_base: '', tier: 'normal', mode: 'simple', reviewer: 'codex', impl: 'claude', verdict: 'open', open: 1, noted: 0, at: '2026-01-01T00:00:00Z', log_sha256, answer });
}
const count = (rows: { action: string }[], action: string) => rows.filter((a) => a.action === action).length;

describe('runner-hand-back', { concurrency: 3 }, () => {
const PAGE = '<html>Slow down</html>', SLOW = '{"error":"Too Many Requests"}';
const HALF = '{"id":"beta.t-build","status":"review","claimed_by":"runner@testbox"}'; // the card as if in review, without its run
for (const [verb, body, status = 200] of [['finish', '{}'], ['release', '{}'], ['finish', HALF], ['release', HALF], ['finish', PAGE, 429], ['release', PAGE, 429], ['finish', SLOW, 429], ['release', SLOW, 429]] as const) for (const lost of [false, true]) {
  test(`e2e: ${status} ${body} in place of the ${verb} reply, ${lost ? 'the board did it' : 'the board never got it'}: ${lost ? 'seen on the card, nothing twice' : 'the record stays and the next start hands back once'}`, async () => {
    const w = await world();
    let on = true;
    const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith(`/${verb}`) ? { body, lost, status } : null));
    try {
      const first = await w.runner('--once');
      if (!lost) {
        assert.ok(w.state().running[w.card]?.handback, `the record stays: ${first.out}`);
        assert.deepEqual(w.state().history, [], 'no result is claimed');
        assert.doesNotMatch(first.out, /card moved to review/);
        assert.notEqual((await w.get()).claimed_by, '', 'still held, so nobody starts it again');
        on = false;
        await w.runner('--once');
      } else if (verb === 'finish' && status !== 200) {
        assert.ok(w.state().running[w.card]?.handback, `not confirmed, so the record stays: ${first.out}`);
        await w.runner('--once'); // reads the card first: the move landed, so only the release is sent
      }
      const card = await w.get();
      assert.deepEqual([card.status, card.claimed_by], ['review', ''], first.out);
      assert.deepEqual([count(card.activity, 'claim'), count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1, 1], 'each once');
      assert.deepEqual([w.state().running, w.state().history.map((h: { outcome: string }) => h.outcome)], [{}, ['review']]);
      assert.equal(w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ')).length, 1, 'built once');
      assert.equal(w.read('gh.args').split('\n').filter((l) => l.startsWith('pr create')).length, 1, 'one PR');
    } finally { close(); await w.stop(); }
  });
}

// Real case: the agent's last line was 200 characters long, the board refused the finish for it, and the runner forgot the card: it stayed
// in work, held by the runner, without its PR.
test('a finish fits the limits of the board however long the words are that it is made of', () => {
  const long = 'word '.repeat(2000), pr = 'https://github.com/example/proj/pull/7';
  for (const fate of [undefined, 'closed'] as const) for (const kept of [{}, { pr: 'https://github.com/example/proj/pull/8' }]) {
    const { result, pr_summary, summary } = finishBody({ card: 'beta.t-build', tool: 'claude', pr, title: long, summary: long, reviewNote: long, open: [long], blocked: false, skipped: 3, fate, hasRethinks: false }, kept);
    assert.equal(strPatch({ result, pr_summary, summary }).summary, summary, 'as the board stores it');
    assert.ok(summary.startsWith('Runner build by Claude: word ') && summary.includes(`\nDraft PR: ${pr}\n`), summary);
    assert.ok(pr_summary.length <= FIELD_CAPS.pr_summary);
  }
});

test('e2e: the board refuses the finish for good: the card goes back as a failed attempt that names the PR, and nobody holds it', async () => {
  const w = await world();
  const close = await proxied(w, (method, url) => (method === 'POST' && url.endsWith('/finish') ? { body: '{"error":"summary line 1 is over 200 characters","rule":"summary"}', status: 400 } : null));
  try {
    const r = await w.runner('--once'), card = await w.get(), pr = 'https://github.com/example/proj/pull/7';
    assert.deepEqual([card.status, card.claimed_by, w.state().running, card.outcomes.length], ['todo', '', {}, 1], r.out);
    assert.ok(card.body.includes(`The runner gave the card back: the draft PR ${pr} is open, but the board refused its hand-back: `), card.body);
    assert.ok(w.state().history.at(-1).detail.includes(pr));
    assert.deepEqual(fs.readdirSync(path.join(w.home, '.dasks/worktrees')).filter((n) => n.startsWith(w.card)), []);
  } finally { close(); await w.stop(); }
});

// Real case: a reviewer wrote 100000 Korean letters, 300000 bytes: the board refused the record, and the clean review was nowhere.
test('e2e: a very long review in wide letters is recorded with its end', async () => {
  const w = await world({ FAKE_REVIEW: 'huge' });
  try {
    const r = await w.runner('--once'), { passes } = await (await fetch(`${w.url}/api/tasks/${w.card}/review-runs`)).json() as { passes: { verdict: string; answer: string }[] };
    assert.deepEqual(passes.map((p) => [p.verdict, /^한+\nVERDICT: clean\n?$/.test(p.answer)]), [['clean', true]], r.out);
  } finally { await w.stop(); }
});

// Real case: the same with findings in Korean: 1000 characters were 3000 bytes, and the card was neither blocked nor the user told.
test('e2e: not clean at the review limit, with long findings of wide letters: the card is blocked and the user told all the same', async () => {
  const w = await world({ FAKE_REVIEW: 'wide' });
  try {
    const r = await w.runner('--once'), card = await w.get();
    const { messages } = await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json() as { messages: { text: string }[] };
    assert.deepEqual([card.status, card.spec_state, messages.filter((m) => /stays a draft and the card is blocked/.test(m.text)).length], ['review', 'blocked', 1], r.out);
  } finally { await w.stop(); }
});

test('e2e: 429 for the finish of a run with skipped steps: the retry does not note a step again', async () => {
  const w = await world({ FAKE_AGENT: 'humanstep' });
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.handback, first.out);
    on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by], ['review', ''], next.out);
    for (const step of ['Sign the release build', 'Buy the domain']) assert.equal(card.body.split(`HUMAN-STEP: ${step}`).length - 1, 1, card.body);
  } finally { close(); await w.stop(); }
});

for (const lost of ['no route matches the requested URL', 'not found']) test(`e2e: 429 for the finish, then a proxy's 404 "${lost}" for the card: the record stays, and the hand-back ends once the board answers`, async () => {
  const w = await world();
  let step = 0;
  const close = await proxied(w, (method, url) => (step === 0 && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 }
    : step === 1 && url.startsWith(`/api/tasks/${w.card}`) ? { body: JSON.stringify({ error: lost }), status: 404 } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.handback, first.out);
    step = 1;
    const second = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.handback, second.out);
    assert.equal((await w.get()).status, 'doing');
    step = 2;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by, w.state().running], ['review', '', {}], next.out);
    assert.deepEqual([count(card.activity, 'claim'), count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1, 1], 'each once');
  } finally { close(); await w.stop(); }
});

for (const verb of ['finish', 'release'] as const)
  test(`e2e: the ${verb} landed or not behind a 429, then the team corrects the card in review: the retry keeps the correction and gives back its claim`, async () => {
    const w = await world();
    let on = true;
    const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith(`/${verb}`) ? { body: SLOW, status: 429, lost: verb === 'finish' } : null));
    try {
      const first = await w.runner('--once'), moved = await w.get(), pr = 'https://github.com/example/proj/pull/8', summary = 'The team handed over PR 8 instead.';
      assert.deepEqual([moved.status, moved.claimed_by], ['review', 'runner@testbox'], first.out);
      const r = await fetch(`${w.url}/api/tasks/${w.card}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify({ pr, summary, expected_version: moved.version }) });
      assert.equal(r.status, 200, await r.text());
      on = false;
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([card.status, card.pr, card.summary, card.claimed_by], ['review', pr, summary, ''], next.out);
      assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
      assert.deepEqual([w.state().running, w.state().history.map((h: { outcome: string }) => h.outcome)], [{}, ['review']]);
    } finally { close(); await w.stop(); }
  });

test('e2e: the team links another PR before the hand-back is confirmed: the run history still says where files left uncommitted are', async () => {
  const w = await world({ FAKE_AGENT: 'leftover' }), pr = 'https://github.com/example/proj/pull/8';
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429, lost: true } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.handback, first.out);
    await teamWrites(w, '', { pr, expected_version: (await w.get()).version });
    on = false;
    const next = await w.runner('--once'), trees = path.join(w.home, '.dasks/worktrees');
    assert.deepEqual([(await w.get()).pr, w.state().running], [pr, {}], next.out);
    const left = fs.readdirSync(trees).filter((n) => n.startsWith(`${w.card}.kept-`)), { detail } = w.state().history.at(-1);
    assert.equal(left.length, 1, next.out);
    assert.match(detail, /^the card was changed since the hand-back began; built .* The worktree was not removed: /);
    assert.ok(detail.length > 300, 'longer than a detail alone may be, and whole');
    assert.ok(detail.endsWith(` at ${fs.realpathSync(path.join(trees, left[0]))}.`), detail);
  } finally { close(); await w.stop(); }
});

for (const edit of [{ pr: 'https://github.com/example/proj/pull/8', summary: 'The team handed over PR 8 instead.' }, { summary: 'The team wrote this summary.' }, { summary: '' }, { pr: '', pr_summary: '' }] as { pr?: string; pr_summary?: string; summary?: string }[])
  test(`e2e: the finish never landed and the team sets ${JSON.stringify(edit)} on the card in work: a retry that reads half the card writes nothing, the next hands back and keeps the edit`, async () => {
    const w = await world();
    let on = true, half = '';
    const post = (body: unknown) => fetch(`${w.url}/api/tasks/${w.card}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify(body) });
    assert.equal((await post({ pr: 'https://github.com/example/proj/pull/3', summary: 'From an earlier attempt.' })).status, 200);
    const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : half && method === 'GET' && url.startsWith(`/api/tasks/${w.card}?`) ? { body: half } : null));
    try {
      const first = await w.runner('--once'), held = await w.get();
      assert.equal(held.status, 'doing', first.out);
      assert.equal((await post({ ...edit, expected_version: held.version })).status, 200);
      on = false;
      const { id, status, claimed_by, run_id, body, version } = await w.get();
      half = JSON.stringify({ id, status, claimed_by, run_id, body });
      await w.runner('--once');
      assert.deepEqual([(await w.get()).version, !!w.state().running[w.card]?.handback], [version, true], 'nothing is written on half a read');
      half = '';
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([card.status, card.pr ?? '', card.claimed_by], ['review', edit.pr ?? 'https://github.com/example/proj/pull/7', ''], next.out);
      if (edit.summary !== undefined) assert.equal(card.summary ?? '', edit.summary); else assert.match(card.summary, /^Runner build by /);
      assert.match(card.body, /The runner's draft PR is https:\/\/github\.com\/example\/proj\/pull\/7\. Kept as edited meanwhile: /);
      assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
      assert.deepEqual([w.state().running, w.state().history.map((h: { outcome: string }) => h.outcome)], [{}, ['review']]);
    } finally { close(); await w.stop(); }
  });

// Real case: while the hand-back waited, a teammate put a placeholder in a field. The runner kept it as an edit, the board refused
// the finish for it, and the runner gave up its record with the card still in work.
const RUNNER: Record<string, RegExp> = {
  pr_summary: /^Draft PR for beta\.t-build: /, result: /^runner \(claude\): PR /, what: /^A draft PR for this card is open: /, why: /^The runner built the card with /,
  do: /^Read the PR and its checks; /, rec: /^(?:Merge when|Check the findings) /, after: /^After the merge, /,
};
const PLACEHOLDERS: [string, Record<string, string>, string[]][] = [ // what is wrong, what the team sets, the fields that say nothing
  ['a PR summary without text', { pr_summary: '-' }, ['pr_summary']],
  ['one context field without text', { do: '⏳' }, ['do']],
  ['no context field with text', { what: '⏳', why: '—', do: '…', rec: '✅', after: '?!' }, ['what', 'why', 'do', 'rec', 'after']],
  ['a blank result', { result: ' ' }, ['result']], ['a result of blank lines', { result: '\n\t \n' }, ['result']],
  ['some of both', { do: 'Wait for Mina', rec: '⏳', pr_summary: '-', result: 'Built, not tried' }, ['rec', 'pr_summary']],
  ['nothing: one letter or digit is enough', { pr_summary: '- 1', what: 'é', do: '⏳ 가', after: '٣', result: ' ok ' }, []],
  ['nothing: without a PR its summary needs no text', { pr: '', pr_summary: '-', summary: '' }, []],
];
for (const [wrong, edit, filled] of PLACEHOLDERS) test(`e2e: the finish gets a 429, then the team leaves ${wrong}: the retry hands back, fills only what the board needs and keeps the rest`, async () => {
  const w = await world();
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : null));
  try {
    await teamWrites(w, '', { pr: 'https://github.com/example/proj/pull/3', summary: 'From an earlier attempt.' });
    const first = await w.runner('--once'), held = await w.get();
    assert.deepEqual([held.status, !!w.state().running[w.card]?.handback], ['doing', true], first.out);
    await teamWrites(w, '', { ...edit, expected_version: held.version });
    on = false;
    const next = await w.runner('--once'), card = await w.get(), now = { ...parseContext(card.body), ...card } as Record<string, string | undefined>;
    assert.deepEqual([card.status, card.claimed_by, w.state().running], ['review', '', {}], next.out);
    for (const [k, v] of Object.entries(edit)) if (filled.includes(k)) assert.match(now[k] ?? '', RUNNER[k], k); else assert.equal((now[k] ?? '').trim(), v.trim(), k);
    for (const k of Object.keys(RUNNER)) if (!(k in edit)) assert.ok(now[k]?.trim(), `${k} is filled`);
    const said = /Kept as edited meanwhile: ([^.]*)\./.exec(card.body)?.[1] ?? '';
    for (const k of Object.keys(edit)) assert.equal(said.split(', ').some((x) => x.replace(' (cleared)', '') === k), !filled.includes(k), `${k} in "${said}"`);
    assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
    assert.deepEqual(w.state().history.map((h: { outcome: string }) => h.outcome), ['review']);
  } finally { close(); await w.stop(); }
});

// Real case: a teammate opened the draft PR of a run whose finish got a 429 and linked one file of it. The retry replaced the link
// with the plain one. At the review limit the card is still the one with this PR, so it is blocked all the same.
for (const limit of [false, true]) test(`e2e: the finish gets a 429, then the team links a file of the runner's own PR${limit ? ', at the review limit' : ''}: that very link stays over more tries, and the PR is handed back as the card's own`, async () => {
  const w = await world(), pr = 'https://github.com/example/proj/pull/7/files#diff-abc';
  let on = true;
  if (limit) await usePasses(w);
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : null));
  try {
    await w.runner('--once');
    await teamWrites(w, '', { pr });
    await w.runner('--once');
    assert.deepEqual([(await w.get()).status, !!w.state().running[w.card]?.handback], ['doing', true]);
    on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr, card.claimed_by, card.spec_state === 'blocked', w.state().running], ['review', pr, '', limit, {}], next.out);
    assert.match(card.pr_summary, /^Draft PR for /);
    assert.match(parseContext(card.body)!.do!, limit ? /^(?:Read the open findings|Nothing while a rethink)/ : /^Read the PR and its checks/);
    assert.match(card.body, /Kept as edited meanwhile: pr\. /);
  } finally { close(); await w.stop(); }
});

// Real case: the card had no PR; a teammate linked the runner's draft PR by hand between two tries, then took it off again. The
// link was not seen as theirs, so the third try put it back.
test('e2e: between tries the team links the very PR of the runner, then unlinks it: the next finish leaves the card without a PR', async () => {
  const w = await world();
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? { body: SLOW, status: 429 } : null));
  try {
    await w.runner('--once');
    assert.equal((await w.get()).pr ?? '', '');
    await teamWrites(w, '', { pr: 'https://github.com/example/proj/pull/7' });
    await w.runner('--once');
    assert.deepEqual([(await w.get()).status, !!w.state().running[w.card]?.handback], ['doing', true]);
    await teamWrites(w, '', { pr: '' });
    on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr ?? '', card.claimed_by, w.state().running], ['review', '', '', {}], next.out);
    assert.match(card.body, /The runner's draft PR is https:\/\/github\.com\/example\/proj\/pull\/7\. Kept as edited meanwhile: pr \(cleared\)/);
    assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
  } finally { close(); await w.stop(); }
});

for (const answer of [{ body: '{"error":"not found"}', status: 404 }, { body: 'null' }]) test(`e2e: a ready card whose spec is answered with ${answer.body} is not started; once the board answers it is`, async () => {
  const w = await world();
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'GET' && url.endsWith('/spec') ? answer : null));
  try {
    const first = await w.runner('--once');
    assert.match(first.out, /skipped: the card or its spec could not be read/);
    assert.deepEqual([w.read('claude.args'), (await w.get()).status], ['', 'todo']);
    on = false;
    const next = await w.runner('--once');
    assert.equal((await w.get()).status, 'review', next.out);
  } finally { close(); await w.stop(); }
});

test('e2e: the card changes between the read of a retry and its finish: the board refuses that finish, and the next look tries again', async () => {
  const w = await world();
  let step = 0;
  const edit = () => fetch(`${w.url}/api/tasks/${w.card}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify({ note: 'a note in between' }) });
  const proxy = http.createServer((req, res) => {
    const finish = req.method === 'POST' && req.url!.endsWith('/finish'), chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', async () => {
      if (finish && step === 0) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(SLOW); return; }
      if (finish && step === 1) assert.equal((await edit()).status, 200);
      const up = http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
      up.end(Buffer.concat(chunks));
    });
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  try {
    await w.runner('--once');
    step = 1;
    const raced = await w.runner('--once');
    assert.match(raced.out, /version conflict/);
    assert.ok(w.state().running[w.card]?.handback, raced.out);
    assert.equal((await w.get()).status, 'doing');
    step = 2;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by, count(card.activity, 'finish'), w.state().running], ['review', '', 1, {}], next.out);
  } finally { proxy.closeAllConnections(); proxy.close(); await w.stop(); }
});

for (const clear of [{ summary: '' }, { pr: '', pr_summary: '' }] as { pr?: string; pr_summary?: string; summary?: string }[])
  test(`e2e: the card cannot be read before the first finish, the team edits it, the next finish gets a 429, the team sets ${JSON.stringify(clear)}: every edit and the clear stay`, async () => {
    const w = await world(), old = 'https://github.com/example/proj/pull/3';
    let step = 0;
    await teamWrites(w, '', { pr: old, summary: 'From an earlier attempt.' });
    const close = await through(w, async (method, url) => (step === 1 && method === 'POST' && url.endsWith('/finish') ? SLOW : undefined),
      (method, url, body) => { if (step !== 0 || method !== 'GET' || !url.startsWith(`/api/tasks/${w.card}?`)) return body; const { version: _v, ...half } = JSON.parse(body); return JSON.stringify(half); });
    try {
      const first = await w.runner('--once');
      const waits = w.state().running[w.card]?.handback;
      assert.deepEqual([!!waits, waits?.before, count((await w.get()).activity, 'finish')], [true, undefined, 0], first.out);
      await teamWrites(w, '', { summary: 'The team wrote this summary.' });
      step = 1;
      const second = await w.runner('--once'); // a new process: what it read is in the state file
      assert.equal(w.state().running[w.card]?.handback?.before?.summary, 'The team wrote this summary.', second.out);
      await teamWrites(w, '', clear);
      step = 2;
      const third = await w.runner('--once'), card = await w.get();
      assert.deepEqual([card.status, card.pr ?? '', card.summary ?? '', card.claimed_by], ['review', clear.pr ?? old, clear.summary ?? 'The team wrote this summary.', ''], third.out);
      assert.match(card.body, /The runner's draft PR is https:\/\/github\.com\/example\/proj\/pull\/7\./);
      assert.deepEqual([count(card.activity, 'finish'), w.state().running], [1, {}]);
    } finally { close(); await w.stop(); }
  });

test('e2e: a proxy answers in place of the board at each step of the block at the review limit: the claim is given back only after the block, the rethink card and one message', async () => {
  const w = await world(), at = `/api/tasks/${w.card}`, NO_ROUTE = '{"error":"no route matches the requested URL"}';
  w.config((c) => { c.runner.rethinks = 1; });
  await usePasses(w);
  // [the call, its status, its body, whether the board did it all the same: it then answers nothing more in that look]. The second
  // read of the card is that of the block.
  const looks: [string, number, string, boolean?][] = [
    [`POST ${at}/spec/block`, 404, NO_ROUTE], [`POST ${at}/spec/block`, 401, NO_ROUTE], [`POST ${at}/spec/block`, 403, NO_ROUTE], [`POST ${at}/spec/block`, 407, NO_ROUTE],
    [`GET ${at}?log=0`, 200, '{}'], [`GET ${at}?log=0`, 200, `{"id":"beta.t-other","status":"review"}`], [`GET ${at}/spec`, 404, NO_ROUTE], [`GET ${at}/spec`, 200, 'null'],
    [`POST ${at}/spec/block`, 200, '{}', true], ['POST /api/tasks', 404, NO_ROUTE], ['POST /api/tasks', 200, '{}', true], [`POST ${at}/messages`, 403, NO_ROUTE], [`POST ${at}/messages`, 200, '{}', true],
  ];
  let look: typeof looks[number] | null = looks[0], reads = 0, dead = false;
  const hit = (method: string, url: string) => look !== null && `${method} ${url}` === look[0] && (method !== 'GET' || !url.includes('?') || ++reads > 1);
  const close = await through(w, async (method, url) => (dead ? SLOW : look && !look[3] && hit(method, url) ? { status: look[1], body: look[2] } : undefined),
    (method, url, body) => { if (!look?.[3] || !hit(method, url)) return body; dead = true; return look[2]; });
  const told = async () => (await (await fetch(`${w.url}${at}/messages`)).json()).messages.filter((m: { to: string }) => m.to === 'user').length;
  try {
    for (look of looks) {
      reads = 0; dead = false;
      const r = await w.runner('--once'), held = await w.get();
      assert.match(r.out, /blocking at the review limit failed/, look.join(' '));
      assert.deepEqual([held.status, held.claimed_by, !!w.state().running[w.card]?.handback], ['review', 'runner@testbox', true], `${look.join(' ')}\n${r.out}`);
    }
    look = null; dead = false;
    const last = await w.runner('--once'), card = await w.get(), rethink = await w.get(`${w.card}-rethink-1`);
    assert.deepEqual([card.status, card.claimed_by, card.spec_state, w.state().running, await told()], ['review', '', 'blocked', {}, 1], last.out);
    assert.match(rethink.body, /^\s*rethink: beta\.t-build$/m);
    assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
  } finally { close(); await w.stop(); }
});

test('e2e: the block at the review limit gets a proxy\'s 404, then the team links another PR: no block, no message, the claim is given back', async () => {
  const w = await world(), pr = 'https://github.com/example/proj/pull/8';
  let on = true;
  await usePasses(w);
  const close = await through(w, async (method, url) => (on && method === 'POST' && url.endsWith('/spec/block') ? { status: 404, body: '{"error":"no route matches the requested URL"}' } : undefined));
  try {
    await w.runner('--once');
    await teamWrites(w, '', { pr, pr_summary: 'The team handed over PR 8 instead.' });
    on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr, card.claimed_by, card.spec_state === 'blocked', w.state().running], ['review', pr, '', false, {}], next.out);
    assert.deepEqual((await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json()).messages, []);
  } finally { close(); await w.stop(); }
});

test('e2e: a team note lands just before the block at the review limit: the record stays, and the next look blocks the card and tells the user once', async () => {
  const w = await world();
  let notes = 0;
  await usePasses(w);
  const close = await through(w, async (method, url) => { if (method === 'POST' && url.endsWith('/spec/block') && notes++ === 0) await teamWrites(w, '', { note: 'a note in between' }); });
  const told = async () => (await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json()).messages.filter((m: { to: string }) => m.to === 'user').length;
  try {
    const first = await w.runner('--once'), held = await w.get();
    assert.match(first.out, /blocking at the review limit failed \(.*version conflict.*will retry/);
    assert.deepEqual([held.status, held.claimed_by, held.spec_state === 'blocked', !!w.state().running[w.card]?.handback, await told()], ['review', 'runner@testbox', false, true, 0]);
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by, card.spec_state, w.state().running, await told()], ['review', '', 'blocked', {}, 1], next.out);
    assert.deepEqual([count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1], 'each once');
    assert.match(card.body, /a note in between/);
  } finally { close(); await w.stop(); }
});

test('e2e: a proxy\'s HTML 404 for the passes of a card that used both: no reviewer runs and the card goes back; the board\'s own list then blocks it', async () => {
  const w = await world();
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'GET' && url.endsWith('/review-runs') ? { body: PAGE, status: 404 } : null));
  try {
    const answer = 'R1 [P1] [money] a.ts:1 charges twice\nVERDICT: changes\n', log_sha256 = createHash('sha256').update(answer).digest('hex');
    for (const pass of [1, 2]) {
      const row = { pass, head: 'a'.repeat(40), base: 'main', merge_base: '', tier: 'normal', mode: 'simple', reviewer: 'codex', impl: 'claude', verdict: 'open', open: 1, noted: 0, at: '2026-01-01T00:00:00Z', log_sha256, answer };
      const r = await fetch(`${w.url}/api/tasks/${w.card}/review-runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'codex@testbox' }, body: JSON.stringify(row) });
      assert.equal(r.status, 201, await r.text());
    }
    const first = await w.runner('--once');
    assert.match(first.out, /review passes not read \(.*404 with an HTML page/);
    assert.deepEqual([w.read('codex.args'), (await w.get()).claimed_by], ['', ''], first.out);
    assert.doesNotMatch(w.read('gh.args'), /^pr create/m);
    on = false;
    fs.writeFileSync(path.join(w.fake, 'mode'), 'resume'); // the next build goes on from the saved commit
    const next = await w.runner('--once');
    assert.equal(w.read('codex.args'), '', 'both passes are used');
    assert.equal((await w.get()).spec_state, 'blocked', next.out);
  } finally { close(); await w.stop(); }
});

test('e2e: {} in place of a failed run\'s outcome and release: one attempt is counted and the card goes back once', async () => {
  const w = await world({ FAKE_AGENT: 'nocommit' });
  let on = true;
  const close = await proxied(w, (method, url) => (on && method === 'POST' && /\/(outcome|release)$/.test(url) ? { body: '{}' } : null));
  try {
    const first = await w.runner('--once');
    assert.ok(w.state().running[w.card]?.pending, first.out);
    assert.match(first.out, /outcome not recorded yet/);
    on = false;
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip'); // the next look may start the card again: that run then changes nothing
    const next = await w.runner('--once');
    const card = await w.get();
    assert.equal(card.outcomes.length, 1, next.out);
    assert.equal(card.claimed_by, '');
    assert.deepEqual(w.state().running, {});
  } finally { close(); await w.stop(); }
});
});
