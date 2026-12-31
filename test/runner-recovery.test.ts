// Real case: the runner died, or lost gh's answer, right after GitHub had opened the draft PR. The card went back as not built, the PR
// stayed behind linked to nothing, and the next run built the card again. Each case here ends a real runner with kill -9 at one step,
// with a real board, a bare origin and a fake GitHub that keeps its PRs, then starts another one.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { finishRun, nextStep, staysParked } from '../src/lib/run-recovery.ts';
import { type FlowEnv } from '../src/lib/flow-env.ts';
import { settle } from '../src/lib/run-end.ts';
import { emptyState, parseRunnerState, type PublishIntent, type RunRecord } from '../src/lib/runner-state.ts';
import { world } from './runner-rig.ts';
import { until } from './state-support.ts';

type World = Awaited<ReturnType<typeof world>>;
interface Pr { url: string; state: string; isDraft: boolean; body: string; baseRefName: string; headRefName: string; headRepositoryOwner: { login: string } }
const BRANCH = 'dasks/beta.t-build', PR7 = 'https://github.com/example/proj/pull/7';
const prs = (w: World): Pr[] => JSON.parse(w.read('prs.json') || '[]');
const setPrs = (w: World, fn: (all: Pr[]) => void) => { const all = prs(w); fn(all); fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify(all)); };
const fault = (w: World, ...lines: string[]) => (lines.length ? fs.writeFileSync(path.join(w.fake, 'ghfault'), lines.join('\n')) : fs.rmSync(path.join(w.fake, 'ghfault'), { force: true }));
const builds = (w: World) => w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ') && l.includes('--session-id')).length;
const ghWrites = (w: World) => w.read('gh.args').split('\n').filter((l) => /^pr (?:create|edit|ready|close)/.test(l)).map((l) => l.split(' ')[1]);
const stateFile = (w: World) => path.join(w.home, '.dasks/runner/state.json');
const editRecord = (w: World, fn: (r: RunRecord) => void) => { const s = w.state(); fn(s.running[w.card]); fs.writeFileSync(stateFile(w), JSON.stringify(s)); };
const count = (rows: { action: string }[], action: string) => rows.filter((a) => a.action === action).length;
/** origin notes each push, and ends the runner after one when `kill` is there. */
function watchPushes(w: World) {
  fs.writeFileSync(path.join(w.bare, 'hooks/post-receive'), `#!/bin/sh\ncat >> "${w.fake}/pushes"\n[ -f "${w.fake}/killpush" ] && rm "${w.fake}/killpush" && kill -9 $(cat "${w.home}/.dasks/runner/lock")\nexit 0\n`, { mode: 0o755 });
  return () => w.read('pushes').split('\n').filter((l) => l.endsWith(`refs/heads/${BRANCH}`)).length;
}
/** The board behind a proxy; `act` may end the runner before or after a call lands, or answer in the board's place. */
async function between(w: World, act: (method: string, url: string) => 'before' | 'after' | 'refuse' | null) {
  const kill = () => { try { process.kill(Number(fs.readFileSync(path.join(w.home, '.dasks/runner/lock'), 'utf8')), 'SIGKILL'); } catch { /* gone */ } };
  const proxy = http.createServer((req, res) => {
    const what = act(req.method!, req.url!);
    if (what === 'before') { kill(); req.resume(); res.destroy(); return; }
    if (what === 'refuse') { req.resume(); req.on('end', () => { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{"error":"Too Many Requests"}'); }); return; }
    req.pipe(http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => {
      if (what === 'after') { r.resume(); r.on('end', () => { kill(); res.destroy(); }); } else { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }
    }));
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  return () => { proxy.closeAllConnections(); proxy.close(); };
}
const teamPost = (w: World, route: string, body: unknown, actor = 'codex@other') => fetch(`${w.url}/api/tasks/${w.card}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': actor }, body: JSON.stringify(body) });

/** Built once, pushed once, one PR, handed back once with it, nothing left to do. */
async function handedBackOnce(w: World, pushes: () => number, out: string) {
  const card = await w.get();
  assert.deepEqual([card.status, card.pr, card.claimed_by, w.state().running], ['review', PR7, '', {}], out);
  assert.deepEqual([builds(w), pushes(), prs(w).length], [1, 1, 1], `built, pushed and opened once: ${out}`);
  assert.deepEqual([count(card.activity, 'claim'), count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1, 1], out);
  assert.deepEqual(w.state().history.map((h: { outcome: string; pr: string }) => [h.outcome, h.pr]), [['review', PR7]]);
}

describe('runner-recovery', { concurrency: 3 }, () => {
for (const [when, how] of [['right after the push', 'push'], ['before it asks for the PR', 'list kill'], ['before gh opens the PR', 'create kill'], ['after gh opened the PR', 'create killed']] as const)
  test(`e2e: the runner is killed ${when}: the next start goes on from there, with no second build, push or PR`, async () => {
    const w = await world(), pushes = watchPushes(w);
    try {
      if (how === 'push') fs.writeFileSync(path.join(w.fake, 'killpush'), ''); else fault(w, how);
      const first = await w.runner('--once'), r: RunRecord = w.state().running[w.card];
      assert.equal(first.status, null, `killed: ${first.out}`);
      assert.deepEqual([r.phase, r.pid, r.publish?.tip, r.publish?.creating ?? false], ['pushing', 0, w.g(w.bare, 'rev-parse', BRANCH).trim(), how.startsWith('create')]);
      const next = await w.runner('--once');
      assert.match(next.out, /recovered after a runner restart/);
      await handedBackOnce(w, pushes, next.out);
      assert.ok(prs(w)[0].isDraft);
    } finally { await w.stop(); }
  });

for (const [verb, when] of [['finish', 'before'], ['finish', 'after'], ['release', 'before'], ['release', 'after']] as const)
  test(`e2e: the runner is killed ${when} the ${verb} lands: the hand-back ends once`, async () => {
    const w = await world({ FAKE_AGENT: 'humanstep' }), pushes = watchPushes(w);
    let on = true;
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith(`/${verb}`) ? (on = false, when) : null));
    try {
      const first = await w.runner('--once');
      assert.equal(first.status, null, first.out);
      assert.equal(nextStep(w.state().running[w.card]), 'hand-back');
      const next = await w.runner('--once');
      await handedBackOnce(w, pushes, next.out);
      assert.equal((await w.get()).body.split('HUMAN-STEP: Buy the domain').length - 1, 1, 'a step for a person is noted once');
    } finally { close(); await w.stop(); }
  });

test('e2e: gh opens the PR and its answer is lost: it is found at once', async () => {
  const w = await world(), pushes = watchPushes(w);
  try { fault(w, 'create lost'); const r = await w.runner('--once'); await handedBackOnce(w, pushes, r.out); } finally { await w.stop(); }
});

test('e2e: gh opens the PR, then answers nothing any more: not "there is none"; the run waits, over restarts, and ends when gh is back', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fault(w, 'create gone');
    for (let i = 0; i < 2; i++) {
      const r = await w.runner('--once');
      assert.match(r.out, /not published yet \(.*error connecting to api\.github\.com\); will retry/);
      assert.deepEqual([w.state().running[w.card]?.publish?.creating, (await w.get()).claimed_by, ghWrites(w)], [true, 'runner@testbox', ['create']], r.out);
    }
    fault(w);
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
  } finally { await w.stop(); }
});

test('e2e: gh gives no answer for a day: the card goes back, naming why', async () => {
  const w = await world();
  try {
    fault(w, 'create gone'); await w.runner('--once');
    editRecord(w, (r) => { r.publish!.at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const r = await w.runner('--once');
    assert.match((await w.get()).body, /gave up publishing after a day: .*error connecting/, r.out);
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e: gh refuses the first list, before any PR was asked for: nothing can be there, so the card goes back at once', async () => {
  const w = await world();
  try {
    fault(w, 'list down');
    const r = await w.runner('--once');
    assert.deepEqual([(await w.get()).status, w.state().running, ghWrites(w)], ['todo', {}, []], r.out);
    assert.match((await w.get()).body, /push or PR failed: gh pr list: error connecting/);
  } finally { await w.stop(); }
});

test('e2e: a person makes the PR ready and rewrites it while the runner is dead: it is handed back as they left it', async () => {
  const w = await world({ FAKE_REVIEW: 'followup' }), pushes = watchPushes(w);
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const mark = /<!-- dasks-runner-pr: .* -->/.exec(prs(w)[0].body)![0], body = `My own words\n${mark}`;
    setPrs(w, (all) => { all[0].isDraft = false; all[0].body = body; });
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
    assert.deepEqual([prs(w)[0].body, prs(w)[0].isDraft, ghWrites(w)], [body, false, ['create']]);
  } finally { await w.stop(); }
});

for (const [what, change, says] of [['closed', { state: 'CLOSED' }, /was closed meanwhile/], ['moved to another base', { baseRefName: 'next' }, /was moved to another base meanwhile/]] as const)
  test(`e2e: the runner's PR is ${what} by a person while the runner is dead: no other PR is opened, and the card goes back saying so`, async () => {
    const w = await world(), pushes = watchPushes(w);
    try {
      fault(w, 'create killed'); await w.runner('--once');
      setPrs(w, (all) => { Object.assign(all[0], change); });
      fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
      const next = await w.runner('--once'), card = await w.get();
      assert.match(card.body, says, next.out);
      assert.deepEqual([card.claimed_by, card.pr ?? '', prs(w).length, pushes(), ghWrites(w)], ['', '', 1, 1, ['create']]);
    } finally { await w.stop(); }
  });

test('e2e: PRs of others: one from a fork with the same branch name is not the run\'s; one a person opened on the branch is linked and never written to', async () => {
  const w = await world({ FAKE_REVIEW: 'followup' }), theirs = 'https://github.com/example/proj/pull/9';
  const open = (o: Partial<Pr> = {}): Pr => ({ url: theirs, state: 'OPEN', isDraft: false, body: 'Mine', baseRefName: 'main', headRefName: BRANCH, headRepositoryOwner: { login: 'example' }, headRepository: { name: 'proj' }, ...o }) as Pr;
  try {
    // origin's URL says which repo it is; git goes to the bare one all the same.
    w.g(w.proj, 'remote', 'set-url', 'origin', 'https://github.com/example/proj.git'); w.g(w.proj, 'config', `url.${w.bare}.insteadOf`, 'https://github.com/example/proj.git');
    fault(w, 'create kill'); await w.runner('--once');
    fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify([open({ headRepositoryOwner: { login: 'stranger' } })]));
    const next = await w.runner('--once');
    assert.equal(prs(w).length, 2, `the stranger's is not taken for ours: ${next.out}`);
    assert.notEqual((await w.get()).pr, theirs);
  } finally { await w.stop(); }
  const v = await world({ FAKE_REVIEW: 'followup' });
  try {
    fault(v, 'create kill'); await v.runner('--once');
    fs.writeFileSync(path.join(v.fake, 'prs.json'), JSON.stringify([open()]));
    const next = await v.runner('--once');
    assert.deepEqual([(await v.get()).pr, prs(v), ghWrites(v)], [theirs, [open()], ['create']], next.out);
  } finally { await v.stop(); }
});

test('e2e: a person commits on the branch after the push: no PR is opened over commits nobody reviewed, and theirs stay', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fault(w, 'list kill'); await w.runner('--once');
    const clone = path.join(w.tmp, 'person'), tip = w.g(w.bare, 'rev-parse', BRANCH).trim();
    w.g(w.tmp, 'clone', '-q', '-b', BRANCH, w.bare, clone);
    w.g(clone, '-c', 'user.name=p', '-c', 'user.email=p@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'mine'); w.g(clone, 'push', '-q', 'origin', BRANCH);
    const theirs = w.g(w.bare, 'rev-parse', BRANCH).trim();
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const next = await w.runner('--once');
    assert.match((await w.get()).body, new RegExp(`has commits after the reviewed ${tip.slice(0, 7)}`), next.out);
    assert.deepEqual([w.g(w.bare, 'rev-parse', BRANCH).trim(), pushes(), ghWrites(w)], [theirs, 2, []]);
  } finally { await w.stop(); }
});

test('e2e: another run takes the card while the runner is dead: nothing more is pushed or opened, and the newer claim stays', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fs.writeFileSync(path.join(w.fake, 'killpush'), ''); await w.runner('--once');
    const took = await teamPost(w, '/claim', { who: 'codex@other', force: true });
    assert.ok(took.ok, await took.text());
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.claimed_by, card.status, pushes(), ghWrites(w), w.state().running], ['codex@other', 'doing', 1, [], {}], next.out);
    assert.match(w.state().history.at(-1).detail, /^fenced: /);
  } finally { await w.stop(); }
});

test('e2e: killed after the PR of a build that stopped at the review limit: the card is blocked all the same, once, and the PR stays a draft', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck' }), pushes = watchPushes(w);
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const reviews = w.read('codex.args').split('cross-model reviewer').length;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.spec_state, card.pr, prs(w).length, prs(w)[0].isDraft, pushes()], ['review', 'blocked', PR7, 1, true, 1], next.out);
    assert.equal(w.read('codex.args').split('cross-model reviewer').length, reviews, 'no third pass');
    const { messages } = await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json() as { messages: { text: string }[] };
    assert.equal(messages.filter((m) => /stays a draft/.test(m.text)).length, 1);
  } finally { await w.stop(); }
});

test('e2e: killed while an earlier run\'s open PR goes back to draft: the next start ends that, on the same PR', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck', FAKE_PR_OPEN: '1' }), pushes = watchPushes(w);
  try {
    fault(w, 'ready killed'); await w.runner('--once');
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.spec_state, card.pr, prs(w).length, prs(w)[0].isDraft, pushes(), builds(w)], ['review', 'blocked', PR7, 1, true, 1, 1], next.out);
    assert.ok(!ghWrites(w).includes('create'));
  } finally { await w.stop(); }
});

test('e2e: a record of an older runner that was pushing proves nothing: the card goes back, no PR; a stored pid of a run past its agents is left alone', async () => {
  const w = await world(), bystander = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  try {
    fault(w, 'create kill'); await w.runner('--once');
    editRecord(w, (r) => { delete r.publish; r.pid = bystander.pid!; });
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const next = await w.runner('--once');
    assert.match((await w.get()).body, /the runner restarted mid-run/, next.out);
    assert.deepEqual([prs(w).length, ghWrites(w), bystander.exitCode, bystander.signalCode], [0, ['create'], null, null], 'its process is somebody else\'s by now');
  } finally { bystander.kill('SIGKILL'); await w.stop(); }
});

for (const [mode, outcome] of [['skip', 'skipped'], ['ratelimit', 'rate-limited']] as const) for (const when of ['before', 'after'] as const)
  test(`e2e: killed ${when} the release of a run that ended ${outcome}: the history still says so${mode === 'skip' ? ', and the card stays parked' : ''}`, async () => {
    const w = await world({ FAKE_AGENT: mode });
    let on = true;
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/release') ? (on = false, when) : null));
    try {
      const first = await w.runner('--once');
      assert.equal(first.status, null, first.out);
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([w.state().history.map((h: { outcome: string }) => h.outcome), w.state().running, card.claimed_by, builds(w)], [[outcome], {}, '', 1], next.out);
      assert.equal(count(card.activity, 'release'), 1);
      if (mode === 'skip') assert.match(w.state().parked[w.card].why, /already on main/);
    } finally { close(); await w.stop(); }
  });

/** A claimed card as a parked build left it: the record of the claim and an entry in parked.json. */
async function parkedWorld() {
  const w = await world({ DASKS_RUNNER_ALARM_MS: '200' });
  const claimed = await (await teamPost(w, '/claim', { who: 'runner@testbox' }, 'runner@testbox')).json() as { run_id: string; attempt: string };
  const record = { tool: 'claude', run_id: claimed.run_id, attempt: Number(claimed.attempt), job: 'runner-parked', machine: 'testbox', since: new Date().toISOString(), deadline: '', log: path.join(w.tmp, 'x.log'), touches: [], repo: w.proj, dir: path.join(w.tmp, 'gone'), branch: BRANCH, base: 'origin/main', start_sha: '', pid: 0, phase: 'building' } as unknown as RunRecord;
  const file = path.join(w.home, '.dasks/runner/parked.json'), entry = { card: w.card, session: 's', alarm: 'a-0000000a', resumes: 0, state: 'parked', at: record.since, title: 'T', record };
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify([entry]));
  fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
  return { w, record, entry, file, parked: () => JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[] };
}
test('e2e: a parked build\'s alarm is gone and the board refuses the release for now: it is kept as a running record, and the next start ends it once', async () => {
  const { w, parked } = await parkedWorld();
  let on = true;
  const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/release') ? 'refuse' : null)), p = w.runnerProc();
  try {
    await until(() => parked().length === 0, 15000);
    assert.match(w.state().running[w.card].pending.reason, /alarm a-0000000a is gone/);
    assert.equal((await w.get()).claimed_by, 'runner@testbox');
    const gone = once(p, 'exit'); p.kill('SIGKILL'); await gone; on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.match(card.body, /The runner gave the card back: alarm a-0000000a is gone before a resume/, next.out);
    assert.equal(card.activity.filter((a: { action: string; note?: string }) => a.action === 'release' && /alarm a-0000000a/.test(a.note ?? '')).length, 1);
    assert.equal(w.state().running[w.card], undefined);
  } finally { p.kill('SIGKILL'); close(); await w.stop(); }
});

test('e2e: killed between the park and the end of its run\'s record: the build stays parked with its claim; between a resume and the end of its entry: the card goes back, once', async () => {
  for (const state of ['parked', 'acked']) {
    const { w, record, entry, file, parked } = await parkedWorld();
    try {
      fs.writeFileSync(file, JSON.stringify([{ ...entry, state }])); fs.writeFileSync(stateFile(w), JSON.stringify({ ...emptyState(), running: { [w.card]: record } }));
      const r = await w.runner('--once'), card = await w.get();
      if (state === 'parked') assert.deepEqual([parked().length, w.state().running, card.claimed_by, w.state().history.at(-1).outcome], [1, {}, 'runner@testbox', 'parked'], r.out);
      else { assert.deepEqual([parked(), w.state().running], [[], {}], r.out); assert.match(card.body, /the runner restarted mid-run/); }
    } finally { await w.stop(); }
  }
});
});

const CARD = 'web.t-one';
const RECORD: RunRecord = { tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'mini', since: '2026-01-01T00:00:00Z', deadline: '', log: 'l', touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0, phase: 'building' };
const DRAFT = { title: 'T', summary: 'S', review_note: 'N', open: [] };
const INTENT: PublishIntent = { at: '2026-01-01T00:00:00Z', tip: 'a'.repeat(40), base: 'main', title: 't', body: 'b', mark: 'm', follow_ups: [], draft: DRAFT };

test('one next step for every record: a known PR first, then the decision to give back, then what is on its way out', () => {
  const pending = { reason: 'r', count: false }, handback = { ...DRAFT, pr: PR7 };
  assert.deepEqual([{}, { publish: INTENT }, { publish: INTENT, pending }, { publish: INTENT, pending, handback }, { pending }].map(nextStep), ['give-up', 'publish', 'release', 'hand-back', 'release']);
  assert.deepEqual([staysParked({ state: 'parked' }, RECORD), staysParked({ state: 'acked' }, RECORD), staysParked({ state: 'parked' }, { ...RECORD, pending })], [true, false, false]);
});

test('the state file keeps every part of a decision; a part of the wrong type is damage, one that is absent is not', () => {
  const full = { ...emptyState(), running: { [CARD]: { ...RECORD, saved: '', publish: { ...INTENT, creating: true, updated: PR7 }, pending: { reason: 'r', count: true, outcome: 'skipped' as const, lost: true, note: 'n', told_breaker: true } } } };
  assert.deepEqual(parseRunnerState(JSON.parse(JSON.stringify(full))), { state: full, problems: [] });
  assert.deepEqual(parseRunnerState({ running: { [CARD]: { ...RECORD, pending: { reason: 'r', count: false } } } }).problems, []);
  for (const bad of [{ publish: { ...INTENT, tip: '' } }, { publish: { ...INTENT, draft: {} } }, { publish: { ...INTENT, creating: 'yes' } }, { pending: { reason: 'r', count: false, outcome: 'won' } }, { pending: { reason: 'r', count: false, lost: 1 } }])
    assert.equal(parseRunnerState({ running: { [CARD]: { ...RECORD, ...bad } } }).problems.length, 1, JSON.stringify(bad));
});

test('a release that was not confirmed ends after a restart as it was decided: outcome, note, and one count in the breaker', async () => {
  for (const [opts, count, want] of [[{ outcome: 'spec-ready', note: 'claim: #j closed (runner spec). done' }, false, 'spec-ready'], [{ outcome: 'spec-draft', note: 'n' }, false, 'spec-draft'], [{}, true, 'released']] as const) {
    let state = { ...emptyState(), running: { [CARD]: { ...RECORD, ...(count ? {} : { kind: 'spec' as const }) } as RunRecord } } as ReturnType<typeof emptyState>, up = false, held = true;
    const notes: string[] = [], broke: string[] = [];
    const env = { actor: 'runner@mini', log: () => {}, which: () => null, stopping: () => false, graceMs: 1, onFailure: async (c: string) => { broke.push(c); },
      update: (fn: (s: typeof state) => void) => { fn(state); state = parseRunnerState(JSON.parse(JSON.stringify(state))).state; return state; },
      api: async (method: string, route: string, body?: { note?: string }) => {
        if (route.endsWith('/release')) { notes.push(body!.note!); if (!up) throw new Error('board down'); held = false; }
        return { id: CARD, status: held && !route.endsWith('/outcome') ? 'doing' : 'todo', claimed_by: held ? 'runner@mini' : '', run_id: 'run-1' };
      } } as unknown as FlowEnv;
    assert.equal(await settle(env, CARD, state.running[CARD], 'why', count, opts), false);
    up = true;
    assert.equal(await finishRun(env, CARD, state.running[CARD]), true);
    assert.deepEqual([notes.length, notes[0] === notes[1], state.history.map((h) => h.outcome), state.running, broke], [2, true, [want], {}, count ? [CARD] : []]);
  }
});
