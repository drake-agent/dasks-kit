// The runner on input it cannot trust: a claim whose answer is not the board's, review passes and state files that are broken.
// It starts no work on a guess, gives back what it may have taken, and keeps what it cannot read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readParked } from '../src/lib/alarm-park.ts';
import { answerOf, type BoardCall, claimReply, isRefusal, readSpec, runOnCard, saysNone, showsReleased } from '../src/lib/board-replies.ts';
import { isWholeCard } from '../src/lib/hand-back-fields.ts';
import { CONTEXT_LABEL, type ContextField } from '../src/lib/collab.ts';
import { BoardError } from '../src/lib/flow-env.ts';
import { handBack } from '../src/lib/hand-back.ts';
import { parseOutcome } from '../src/lib/outcome-history.ts';
import { settle } from '../src/lib/run-end.ts';
import { runCard } from '../src/lib/run-flow.ts';
import { storedPasses } from '../src/lib/run-review.ts';
import { runSpecCard, type SpecRunEnv } from '../src/lib/run-spec.ts';
import { runnerConfig } from '../src/lib/runner-settings.ts';
import { type DraftPr, emptyState, parseRunnerState, type RunRecord } from '../src/lib/runner-state.ts';
import { fieldsOf } from '../src/lib/unknown.ts';
import { task, tempRepo } from './helpers.ts';
import { ROOT, world } from './runner-rig.ts';
import { serve } from './state-support.ts';

const CARD = 'web.t-sample', ME = 'runner@mini', HTML = '<html>Sign in</html>';
const RECORD: RunRecord = { tool: 'claude', run_id: 'run-1', attempt: 1, job: 'runner-x', machine: 'mini', since: '2026-11-20T10:00:00Z', deadline: '2026-11-20T22:00:00Z', log: '/tmp/x.log', touches: ['src'], repo: '/tmp/repo', dir: '/tmp/wt', branch: `dasks/${CARD}`, base: 'origin/main', start_sha: 'a'.repeat(40), pid: 0, phase: 'building' };

const REAL = 'beta.t-real';
/** The writes of a test to a real board. */
interface Board { post: (route: string, body: unknown, as?: string) => Promise<unknown> }
/** A runner environment on a board that answers a claim with `claimed` (or throws it) and shows the card as `now`. */
function runnerOn(claimed: unknown, now: (job: string) => unknown = () => ({ id: CARD, claimed_by: '', activity: [] }), card = CARD) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-claim-')), state = emptyState();
  const calls: { method: string; route: string; body: Record<string, unknown> }[] = [], lines: string[] = [];
  let updates = 0, job = '';
  const api: BoardCall = async (method, route, body) => {
    calls.push({ method, route, body: { ...(body as object) } });
    if (route.endsWith('/claim')) {
      job = /#(\S+) open/.exec(JSON.stringify(body))![1];
      if (claimed instanceof Error) throw claimed;
      return claimed;
    }
    return method === 'GET' ? now(job) : { id: card };
  };
  const env: SpecRunEnv = {
    kit: ROOT, runsDir: path.join(tmp, 'runs'), worktreesDir: path.join(tmp, 'wt'), viewsDir: path.join(tmp, 'views'), cacheDir: path.join(tmp, 'cache'), families: {},
    machine: 'mini', actor: ME, boardUrl: 'http://board.invalid', agentEnv: {}, api, log: (l) => { lines.push(l); }, which: () => null, tickMs: 10, graceMs: 10,
    update: (fn) => { updates++; fn(state); return state; }, stopping: () => false, track: () => {},
  };
  const cfg = runnerConfig({ runner: { enabled: true } });
  const flows = {
    build: () => runCard(env, { card, tool: 'claude', repo: path.join(tmp, 'no-repo'), touches: [] }, cfg, 'Sample'),
    spec: () => runSpecCard(env, { card, goal: 'web', lane: 'claude', repo: '', drafter: 'codex', reviewer: null, mode: 'none' }, cfg, 'Sample'),
  };
  return { env, flows, calls, lines, updates: () => updates, writes: () => calls.filter((c) => c.method !== 'GET'), clean: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

const CLAIMED = { id: CARD, status: 'doing', claimed_by: ME, version: 2 };
test('a claim reply counts only when it shows the claim: this card, doing, held by this runner, with a run that can be named again', () => {
  assert.deepEqual(claimReply({ ...CLAIMED, run_id: 'r', attempt: '2', touches_actual: 'a.ts', beside: [] }, CARD, ME), { run_id: 'r', attempt: 2, touches_actual: 'a.ts', beside: [] });
  assert.deepEqual(claimReply(CLAIMED, CARD, ME), { run_id: '', attempt: 0, touches_actual: '', beside: undefined }, 'a board from before run ids');
  const good = { ...CLAIMED, run_id: 'r', attempt: 1 };
  for (const bad of [HTML, null, [], {}, { id: CARD }, { id: CARD, status: 'todo', claimed_by: '', run_id: '', attempt: 0 }, { ...good, id: 'web.t-other' }, { ...good, status: 'todo' }, { ...good, status: 'review' },
    { ...good, claimed_by: '' }, { ...good, claimed_by: 'runner@other' }, { ...good, run_id: 7 }, { ...good, run_id: null }, { ...good, run_id: '' }, { ...good, attempt: 'first' }, { ...good, attempt: -1 }])
    assert.equal(claimReply(bad, CARD, ME), null, JSON.stringify(bad));
  assert.equal(claimReply({ ...good, claimed_by: '' }, CARD, ''), null, 'no name is no holder');
});

for (const flow of ['build', 'spec'] as const) {
  test(`${flow} run: a reply that shows no claim starts nothing and releases nothing`, async () => {
    const older = { ...CLAIMED, run_id: 'older', attempt: 1, activity: [{ action: 'claim', actor: ME, note: 'claim: #runner-older open (runner)' }] };
    for (const reply of [HTML, {}, { id: CARD }, { id: CARD, status: 'todo', claimed_by: '', run_id: '', attempt: 0 }, { ...CLAIMED, run_id: { x: 1 } }, new Error('fetch failed'), new BoardError(502, 'POST -> 502', null)]) {
      const r = runnerOn(reply, () => older);
      try {
        await r.flows[flow]();
        assert.equal(r.updates(), 0, 'no record, no start counted');
        assert.deepEqual(r.writes().map((c) => c.route), [`/api/tasks/${CARD}/claim`], 'the claim is not sent again, another claim is not released');
        assert.match(r.lines.join('\n'), /not started: [\s\S]*nothing is released/);
        assert.doesNotMatch(r.lines.join('\n'), /Sign in/);
      } finally { r.clean(); }
    }
  });

  test(`${flow} run: a refused claim is only logged; a claim of a board from before run ids still starts`, async () => {
    const refused = runnerOn(new BoardError(409, 'task is held by codex@mini', {}));
    try {
      await refused.flows[flow]();
      assert.equal(refused.calls.length, 1);
      assert.equal(refused.updates(), 0);
    } finally { refused.clean(); }
    const old = runnerOn(CLAIMED);
    try {
      await old.flows[flow]();
      assert.ok(old.updates() > 0, 'the run is recorded');
      assert.ok(old.writes().some((c) => c.route.endsWith('/release')), 'and given back: this rig has no repo to build in');
    } finally { old.clean(); }
  });

  test(`${flow} run, real board: a claim whose reply was lost is released only while it is the card's current one`, async () => {
    const other = 'claim: #another-job open (runner)', release = `/api/tasks/${REAL}/release`, route = `/api/tasks/${REAL}`;
    /** What else happens on the board between the claim and the runner's look, by name; `released`: may the claim be undone? */
    const cases: { name: string; released: boolean; then: (b: Board, claim: { run_id: string }) => Promise<void>; race?: (b: Board) => Promise<void> }[] = [
      { name: 'nothing', released: true, then: async () => {} },
      { name: 'released and claimed again under the same name', released: false, then: async (b, c) => { await b.post(release, { run_id: c.run_id }); await b.post(`${route}/claim`, { who: ME, note: other }); } },
      { name: 'taken over by force under the same name', released: false, then: async (b) => { await b.post(release, {}); await b.post(`${route}/claim`, { who: ME, note: other, force: true }); } },
      { name: 'started again without a claim', released: false, then: async (b) => { await b.post(route, { status: 'todo' }); await b.post(route, { status: 'doing' }); } },
      { name: 'a note after it', released: false, then: async (b) => { await b.post(route, { note: 'a person looks at it' }); } },
      { name: 'a later run between the look and the release', released: false, then: async () => {}, race: async (b) => { await b.post(release, {}); await b.post(`${route}/claim`, { who: ME, note: other }); } },
    ];
    for (const c of cases) {
      const { root, cleanup } = tempRepo([task({ id: REAL })]), srv = await serve(root), seen: string[] = [];
      const b: Board = { post: async (r, body, as = ME) => { const res = await srv.post(r, body, as); assert.ok(res.ok, `${r}: ${res.status} ${await res.clone().text()}`); return res.json(); } };
      const card = async () => await (await fetch(srv.url + route)).json() as { status: string; claimed_by: string; run_id?: string };
      const r = runnerOn(null, () => null, REAL);
      let before: Awaited<ReturnType<typeof card>> | null = null;
      r.env.api = async (method, path, body, as = ME) => {
        if (path.endsWith('/claim')) { await c.then(b, await b.post(path, body, as) as { run_id: string }); before = await card(); return HTML; }
        if (method === 'GET') { const reply: unknown = await (await fetch(srv.url + path)).json(); if (c.race) { await c.race(b); before = await card(); } return reply; }
        seen.push(path);
        const res = await srv.post(path, body, as);
        if (!res.ok) throw new BoardError(res.status, await res.text(), null);
        return res.json();
      };
      try {
        await r.flows[flow]();
        assert.equal(r.updates(), 0, c.name);
        const now = await card();
        if (c.released) assert.deepEqual([seen, now.status, now.claimed_by], [[release], 'todo', ''], `${c.name}: ${r.lines.join(' | ')}`);
        else assert.deepEqual([now.status, now.claimed_by, now.run_id], [before!.status, before!.claimed_by, before!.run_id], `${c.name}: the later run keeps the card`);
        if (!c.released && !c.race) assert.deepEqual(seen, [], `${c.name}: nothing is sent`);
      } finally { await srv.stop(); cleanup(); r.clean(); }
    }
  });
}

test('a card shows a run released by its holder, or by another run named as such; nothing missing or mistyped counts', () => {
  const held = { id: CARD, status: 'review', claimed_by: ME, run_id: 'run-1' };
  for (const yes of [{ ...held, claimed_by: '' }, { ...held, claimed_by: 'codex@mini' }, { ...held, run_id: 'run-2' }, { id: CARD, claimed_by: '' }]) assert.equal(showsReleased(yes, CARD, ME, 'run-1'), true, JSON.stringify(yes));
  for (const no of [held, { id: CARD, status: 'review', claimed_by: ME }, { ...held, run_id: '' }, { ...held, run_id: null }, { ...held, run_id: 2 }, { ...held, id: 'web.t-other', claimed_by: '' }, { id: CARD }, { ...held, claimed_by: null }, {}, HTML])
    assert.equal(showsReleased(no, CARD, ME, 'run-1'), false, JSON.stringify(no));
  assert.equal(showsReleased(held, CARD, ME, ''), false, 'a run without an id cannot be told from another');
  assert.deepEqual([held, { id: CARD, status: 'todo', claimed_by: '' }, { id: CARD, run_id: 'run-2' }, { id: CARD }, { ...held, run_id: null }, { ...held, run_id: 2 }, { ...held, id: 'web.t-other' }, {}].map((v) => runOnCard(v, CARD)),
    ['run-1', '', 'run-2', null, null, null, null, null]);
});

test('an answer that is no JSON is never a success, and its page is not repeated', () => {
  assert.deepEqual(answerOf('GET /x', 200, '{"a":1}'), { a: 1 });
  assert.throws(() => answerOf('POST /x', 200, HTML), (e: unknown) => e instanceof Error && !(e instanceof BoardError) && /outcome is unknown/.test(e.message) && !e.message.includes('Sign in'));
  assert.throws(() => answerOf('POST /x', 200, ''), /not JSON/);
  for (const status of [401, 404, 409, 429, 502]) for (const body of [HTML, '', 'Too Many Requests', '{}', '[]', 'null', '{"message":"slow down"}', '{"error":{"code":429}}'])
    assert.throws(() => answerOf('POST /x', status, body), (e: unknown) => e instanceof Error && !(e instanceof BoardError) && /outcome is unknown/.test(e.message) && !/Sign in|slow down/.test(e.message), `${status} ${body}`);
  for (const status of [404, 409, 429, 503]) assert.throws(() => answerOf('POST /x', status, '{"error":"no"}'), (e: unknown) => e instanceof BoardError && e.status === status);
  assert.throws(() => answerOf('POST /x', 422, '{"error":"no","reasons":["a","b"]}'), (e: unknown) => e instanceof BoardError && e.message === 'POST /x -> 422 no: a; b');
});

test('a refusal is the board\'s last word; "not now", a server error and no answer are not', () => {
  const says = (status: number, error = 'no') => { try { return answerOf('POST /x', status, JSON.stringify({ error })); } catch (e) { return isRefusal(e); } };
  for (const status of [400, 401, 403, 404, 409, 422]) assert.equal(says(status), true, String(status));
  for (const status of [302, 408, 425, 429, 500, 503]) assert.equal(says(status), false, String(status));
  assert.equal(says(429, 'this card already has 500 messages; write a note or split the card'), true, 'a full card stays full');
  assert.equal(isRefusal(new Error('fetch failed')), false);
});

const PR = 'https://github.com/example/proj/pull/7', HELD = { id: CARD, status: 'doing', claimed_by: ME, run_id: 'run-1', version: 1, body: '', result: '', pr_summary: '' }, IN_REVIEW = { ...HELD, status: 'review', pr: PR };
const DRAFT: DraftPr = { pr: PR, title: 'T', summary: 'S', review_note: 'N', open: [] };
const STALE = { error: 'stale', rule: 'stale-run' }, OTHER_RUN = { error: 'on another run', rule: 'run' };
const MISSING = { error: 'not found', close: [], hint: 'list ids with GET /api/tasks?fields=id' }, PLAIN_404 = { error: 'not found' }; // the board's own, and one that may be a proxy's
const NO_ROUTE = { error: 'no route matches the requested URL' }; // a proxy's 404, as JSON
/** Ends RECORD on a board that refuses `verb` with `status` and shows the card as `now`: is the record given up, and what was sent. */
async function ended(verb: 'finish' | 'release' | 'outcome', status: number, body: object, now: unknown, times = 1, over: Partial<RunRecord> = {}) {
  const run = runnerOn(null), record: RunRecord = { ...RECORD, repo: '', dir: '', ...over };
  run.env.update((s) => { s.running[CARD] = record; });
  const sent: string[] = [];
  let first = verb === 'finish'; // the read before the first finish: the card as the run left it
  run.env.api = async (method, route) => {
    if (method === 'GET' && first) { first = false; return HELD; }
    if (method === 'GET') return now === 404 ? answerOf(method, 404, JSON.stringify(MISSING)) : now === NO_ROUTE || now === PLAIN_404 ? answerOf(method, 404, JSON.stringify(now)) : now;
    const did = route.split('/').at(-1)!;
    sent.push(did);
    if (did === verb) return answerOf(`${method} ${route}`, status, JSON.stringify(body));
    return did === 'finish' ? IN_REVIEW : did === 'release' ? { ...HELD, status: 'todo', claimed_by: '' } : { ...HELD, status: 'todo' };
  };
  const done: boolean[] = [];
  for (let i = 0; i < times; i++) {
    const r = structuredClone(run.env.update(() => {}).running[CARD]); // as read from the state file
    done.push(verb === 'finish' ? await handBack(run.env, CARD, r, DRAFT) : await settle(run.env, CARD, r, 'timeout', verb === 'outcome'));
  }
  const state = run.env.update(() => {});
  run.clean();
  return { done, sent: sent.filter((s) => ['finish', 'release', 'outcome'].includes(s)), kept: CARD in state.running, history: state.history.map((h) => h.outcome) };
}

test('handBack and settle: "not now" as JSON ends nothing; the next look reads the card and sends only what is missing', async () => {
  for (const status of [408, 425, 429]) for (const verb of ['finish', 'release', 'outcome'] as const)
    assert.deepEqual(await ended(verb, status, { error: 'Too Many Requests' }, HELD), { done: [false], sent: [verb], kept: true, history: [] }, `${verb} ${status}`);
  // The write landed although the answer was 429: seen on the card, never sent again.
  assert.deepEqual(await ended('release', 429, { error: 'Too Many Requests' }, { ...HELD, status: 'todo', claimed_by: '' }), { done: [true], sent: ['release'], kept: false, history: ['error'] });
  for (const verb of ['finish', 'release'] as const)
    assert.deepEqual(await ended(verb, 429, { error: 'Too Many Requests' }, null, 3), { done: [false, false, false], sent: [verb], kept: true, history: [] }, `${verb}: sent once while the card cannot be read`);
  // A 200 that is not this card, or says too little of it, is no read either: nothing is sent again, and it is no missing card.
  const { status: _status, ...noStatus } = HELD, { claimed_by: _by, ...noHolder } = HELD;
  for (const now of [{}, [], 'x', { error: 'proxy' }, { ...HELD, id: undefined }, { ...HELD, id: 'web.t-other' }, { ...HELD, id: 'web.t-other', claimed_by: '' }, { id: CARD }, noStatus, noHolder, { ...HELD, run_id: null }])
    for (const verb of ['finish', 'release'] as const) {
      assert.deepEqual(await ended(verb, 429, { error: 'Too Many Requests' }, now, 2), { done: [false, false], sent: [verb], kept: true, history: [] }, `${verb} 429, card read as ${JSON.stringify(now)}`);
      assert.deepEqual(await ended(verb, 404, { error: 'proxy' }, now), { done: [false], sent: [verb], kept: true, history: [] }, `${verb} 404, card read as ${JSON.stringify(now)}`);
    }
  // Neither is a 404 in a proxy's words, for the card alone or for every call.
  for (const status of [401, 403, 404, 405, 407]) assert.deepEqual(await ended('outcome', status, NO_ROUTE, HELD), { done: [false], sent: ['outcome'], kept: true, history: [] }, `the attempt is still to be counted: ${status}`);
  for (const verb of ['finish', 'release'] as const) for (const [status, body, page] of [[429, { error: 'Too Many Requests' }, NO_ROUTE], [404, NO_ROUTE, NO_ROUTE], [429, { error: 'Too Many Requests' }, PLAIN_404], [404, PLAIN_404, PLAIN_404]] as const)
    assert.deepEqual(await ended(verb, status, body, page, 2), { done: [false, false], sent: [verb], kept: true, history: [] }, `${verb} ${status}, no route to the card`);
  // In review, but not the whole card: the finish may have landed, so it waits for a whole read.
  const { pr: _pr, ...noPr } = IN_REVIEW, { run_id: _inReview, ...noRun } = IN_REVIEW, { version: _version, ...noPrNoVersion } = noPr;
  for (const now of [noPrNoVersion, { ...IN_REVIEW, pr: null }, noRun])
    assert.deepEqual(await ended('finish', 429, { error: 'Too Many Requests' }, now, 2), { done: [false, false], sent: ['finish'], kept: true, history: [] }, `in review, read as ${JSON.stringify(now)}`);
  // A card changed since is not finished again; the run gives back only a claim it still has.
  for (const now of [{ ...IN_REVIEW, pr: PR.replace('/7', '/8') }, { ...IN_REVIEW, pr: '' }, { ...noPr, version: 9 }])
    assert.deepEqual(await ended('finish', 429, { error: 'Too Many Requests' }, now, 2), { done: [false, true], sent: ['finish', 'release'], kept: false, history: ['review'] }, `corrected to ${JSON.stringify(now)}`);
  assert.deepEqual(await ended('finish', 429, { error: 'Too Many Requests' }, { ...HELD, status: 'blocked-on-user' }, 2), { done: [false, true], sent: ['finish', 'release'], kept: false, history: ['error'] });
  for (const now of [{ ...HELD, status: 'todo', claimed_by: '' }, { ...HELD, claimed_by: 'codex@mini' }, { ...HELD, run_id: 'run-2' }])
    assert.deepEqual(await ended('finish', 429, { error: 'Too Many Requests' }, now, 2), { done: [false, true], sent: ['finish'], kept: false, history: ['error'] }, `no longer its own: ${JSON.stringify(now)}`);
  // A card that is read is tried again, also from a board that sends no run_id.
  const { run_id: _run, ...older } = HELD;
  for (const now of [HELD, older]) for (const verb of ['finish', 'release'] as const)
    assert.deepEqual(await ended(verb, 429, { error: 'Too Many Requests' }, now, 2), { done: [false, false], sent: [verb, verb], kept: true, history: [] }, `${verb}: still held`);
  assert.deepEqual(await ended('finish', 429, { error: 'Too Many Requests' }, IN_REVIEW, 2), { done: [false, true], sent: ['finish', 'release'], kept: false, history: ['review'] });
});

/** A hand-back of RECORD on a board that takes notes and finishes, shows the card as `card`, and refuses the finishes `refused`. */
async function handedBack(card: Record<string, unknown>, handback: RunRecord['handback'] | undefined, over: (body: Record<string, unknown>) => unknown = () => undefined, blocked = false) {
  const run = runnerOn(null), finishes: Record<string, unknown>[] = [];
  let now = card;
  run.env.update((s) => { s.running[CARD] = { ...RECORD, repo: '', dir: '', ...(handback ? { handback } : {}) }; });
  run.env.api = async (method, route, body) => {
    const sent = fieldsOf(body);
    if (method === 'GET') return served(now);
    if (route.endsWith('/finish')) { finishes.push(sent); const o = over(sent); if (o !== undefined) return o; const { note: _n, expected_version: _v, ...fields } = sent; now = { ...now, ...fields }; }
    if (route.endsWith('/release')) now = { ...now, claimed_by: '' };
    return now;
  };
  let served = (v: Record<string, unknown>): unknown => v; // what a read answers
  const serve = (fn: typeof served) => { served = fn; };
  const go = (edit: Record<string, unknown> = {}) => { now = { ...now, ...edit }; return handBack(run.env, CARD, structuredClone(run.env.update(() => {}).running[CARD]), { ...DRAFT, blocked }); };
  return { go, serve, finishes, now: () => now, record: () => run.env.update(() => {}).running[CARD], clean: run.clean };
}
const OLD_PR = 'https://github.com/example/proj/pull/3', TEAM_PR = PR.replace('/7', '/8'), LEGACY = DRAFT;
const says = (o: Record<string, string>) => `\n## Context\n${Object.entries(o).map(([k, v]) => `${CONTEXT_LABEL[k as ContextField]}: ${v}`).join('\n')}\n`;

test('handBack: a card that starts with an old PR and summary gets the new ones, at the version read; also when the first try is refused for now', async () => {
  for (const slow of [false, true]) {
    let tries = 0;
    const h = await handedBack({ ...HELD, version: 4, pr: OLD_PR, pr_summary: 'old', result: 'old', summary: 'old', body: says({ what: 'old' }) }, undefined, () => (slow && tries++ === 0 ? answerOf('POST /finish', 429, '{"error":"Too Many Requests"}') : undefined));
    try {
      assert.equal(await h.go(), !slow);
      if (slow) { assert.equal(h.record().handback?.before?.pr, OLD_PR, 'stored before the write'); assert.equal(await h.go(), true); }
      const last = h.finishes.at(-1)!;
      assert.deepEqual([last.pr, last.expected_version, h.now().status, h.finishes.length], [PR, 4, 'review', slow ? 2 : 1]);
      for (const k of ['pr_summary', 'result', 'summary', 'what']) assert.notEqual(last[k] ?? 'old', 'old', k);
    } finally { h.clean(); }
  }
});

test('handBack: each field edited in work after a failed finish keeps the edit, alone or with others', async () => {
  const edits: [Record<string, unknown>, string[]][] = [
    [{ pr: TEAM_PR, summary: 'Team' }, ['pr', 'summary']], [{ summary: 'Team' }, ['summary']], [{ pr: TEAM_PR }, ['pr']], [{ pr_summary: 'Team' }, ['pr_summary']], [{ result: 'Team' }, ['result']],
    [{ body: says({ do: 'Team' }) }, ['do']], [{ version: 9, body: 'only a note came in between' }, []], [{ pr: PR }, []],
  ];
  for (const [edit, kept] of edits) {
    let tries = 0;
    const h = await handedBack({ ...HELD, version: 4, pr: OLD_PR, summary: 'old' }, undefined, () => (tries++ === 0 ? answerOf('POST /finish', 429, '{"error":"Too Many Requests"}') : undefined));
    try {
      assert.equal(await h.go(), false);
      assert.equal(await h.go({ version: 5, ...edit }), true, JSON.stringify(edit));
      const last = h.finishes[1];
      assert.equal(last.expected_version, edit.version ?? 5);
      for (const k of ['pr', 'pr_summary', 'result', 'summary', 'do']) assert.equal(last[k] === undefined || last[k] === 'Team', kept.includes(k), `${JSON.stringify(edit)}: ${k}`);
      assert.equal(/Kept as edited meanwhile/.test(String(last.note)), kept.length > 0);
      if (kept.length) assert.ok(String(last.note).includes(PR), 'the note names the draft PR of the run');
      assert.deepEqual([h.now().status, h.now().claimed_by, h.record()], ['review', '', undefined]);
    } finally { h.clean(); }
  }
});

test('handBack: a PR or summary cleared after a failed finish stays cleared, and the retry ends', async () => {
  const full = { ...HELD, version: 4, pr: OLD_PR, pr_summary: 'old', summary: 'old', result: 'old' };
  // [the edit, what the finish must leave out, the PR after it]. A board leaves out an empty PR or summary.
  const cases: [Record<string, unknown>, string[], unknown][] = [
    [{ summary: undefined }, ['summary'], PR], [{ pr: undefined, pr_summary: '' }, ['pr', 'pr_summary'], undefined], [{ pr: undefined }, ['pr', 'pr_summary'], undefined],
    [{ pr: undefined, pr_summary: '', summary: undefined }, ['pr', 'pr_summary', 'summary'], undefined], [{ pr: '', summary: '' }, ['pr', 'pr_summary', 'summary'], ''],
    [{ pr_summary: '' }, [], PR], [{ result: '' }, [], PR],
  ];
  for (const [edit, left, pr] of cases) {
    let tries = 0;
    const h = await handedBack(full, undefined, () => (tries++ === 0 ? answerOf('POST /finish', 429, '{"error":"Too Many Requests"}') : undefined));
    try {
      assert.equal(await h.go(), false);
      assert.equal(await h.go({ version: 5, ...edit }), true, JSON.stringify(edit));
      const last = h.finishes[1];
      assert.deepEqual(['pr', 'pr_summary', 'result', 'summary'].filter((k) => !(k in last)), left.filter((k) => k !== 'result'), JSON.stringify(edit));
      assert.ok(!Object.values(last).includes('old') && last.result !== '', 'no old value comes back');
      assert.deepEqual([last.expected_version, h.now().status, h.now().claimed_by, h.now().pr, h.record(), h.finishes.length], [5, 'review', '', pr, undefined, 2]);
      if (left.length) assert.ok(String(last.note).includes(PR) && /\(cleared\)/.test(String(last.note)));
    } finally { h.clean(); }
  }
  const legacy = await handedBack({ ...HELD, version: 4 }, LEGACY);
  try { assert.equal(await legacy.go(), true); assert.equal(legacy.now().pr, PR, 'no clear is known without the values from before'); } finally { legacy.clean(); }
});

test('at the review limit: a block that was lifted is not set again; a card that left review with this PR gets none', async () => {
  const sentOn = async (card: Record<string, unknown>, over: Partial<NonNullable<RunRecord['handback']>>) => {
    const run = runnerOn(null), sent: string[] = [];
    let now = card;
    run.env.update((s) => { s.running[CARD] = { ...RECORD, repo: '', dir: '', handback: { ...LEGACY, blocked: true, before: { pr: '' }, ...over } }; });
    run.env.api = async (method, route) => {
      if (method === 'GET') { if (route.endsWith('/spec')) return answerOf(method, 404, JSON.stringify({ error: `${CARD} has no spec yet` })); return now; }
      const did = route.split('/').at(-1)!;
      if (did !== CARD) sent.push(did);
      if (did === 'release') now = { ...now, claimed_by: '' };
      return now;
    };
    const done = await handBack(run.env, CARD, structuredClone(run.env.update(() => {}).running[CARD]), { ...DRAFT, open: ['R1'], blocked: true });
    const kept = CARD in run.env.update(() => {}).running;
    run.clean();
    return { done, sent, kept };
  };
  const ended = { done: true, sent: ['release'], kept: false };
  assert.deepEqual(await sentOn({ ...IN_REVIEW, spec_state: 'ready' }, { block_seen: true }), ended, 'lifted');
  assert.deepEqual(await sentOn({ ...IN_REVIEW, spec_state: 'ready', pr: TEAM_PR }, {}), ended, 'another PR');
  assert.deepEqual(await sentOn({ ...IN_REVIEW, spec_state: 'ready', run_id: 'run-2' }, {}), { done: true, sent: [], kept: false }, 'another run');
  assert.deepEqual(await sentOn({ ...IN_REVIEW, spec_state: 'blocked' }, {}), { done: false, sent: ['messages'], kept: true }, 'the message is not confirmed by just any reply');
});

test('handBack: the first read fails: what is filled at the next one is kept, and so is a clear after it', async () => {
  const slow = () => answerOf('POST /finish', 429, '{"error":"Too Many Requests"}');
  const clears: [Record<string, unknown>, unknown, unknown][] = [[{ summary: undefined }, OLD_PR, undefined], [{ pr: undefined, pr_summary: '' }, undefined, 'Team'], [{}, OLD_PR, 'Team']];
  for (const start of ['unread', 'legacy']) for (const [clear, pr, summary] of clears) {
    let tries = 0;
    const h = await handedBack({ ...HELD, version: 4, pr: OLD_PR, pr_summary: 'old' }, start === 'legacy' ? LEGACY : undefined, () => (tries++ < 2 ? slow() : undefined));
    try {
      if (start === 'unread') {
        h.serve(() => ({}));
        assert.equal(await h.go(), false);
        assert.deepEqual([h.finishes.length, h.record().handback?.before], [0, undefined], 'waits for the first usable read');
        h.serve((v) => v);
      }
      assert.equal(await h.go({ version: 5, summary: 'Team' }), false);
      assert.deepEqual([h.record().handback?.before?.summary, h.record().handback?.edited, 'summary' in h.finishes[0]], ['Team', ['pr', 'pr_summary', 'summary'], false], 'stored before the write');
      assert.equal(await h.go({ version: 6 }), false, 'an unchanged value is still theirs');
      assert.ok(!('summary' in h.finishes[1]) && !('pr' in h.finishes[1]));
      assert.equal(await h.go({ version: 7, ...clear }), true);
      assert.deepEqual([h.now().pr, h.now().summary, h.now().status, h.finishes[2].expected_version, h.record()], [pr, summary, 'review', 7, undefined], `${start} ${JSON.stringify(clear)}`);
      assert.ok(String(h.finishes[2].note).includes(PR));
    } finally { h.clean(); }
  }
  // Written after the first read, seen by one try, cleared before the next.
  let tries = 0;
  const h = await handedBack({ ...HELD, version: 4 }, undefined, () => (tries++ < 2 ? slow() : undefined));
  try {
    assert.equal(await h.go(), false);
    assert.equal(await h.go({ version: 5, summary: 'Team', pr: TEAM_PR, pr_summary: 'Team' }), false);
    assert.equal(await h.go({ version: 6, summary: undefined, pr: undefined, pr_summary: '' }), true);
    assert.deepEqual([h.now().pr, h.now().summary, h.now().pr_summary], [undefined, undefined, '']);
  } finally { h.clean(); }
});

test('handBack: a read without the version or a field of the card writes nothing, first or later; a whole one keeps the edit', async () => {
  const less = (...keys: string[]) => (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k)));
  const only = (...keys: string[]) => (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).filter(([k]) => keys.includes(k)));
  const partial = [only('id', 'status', 'claimed_by', 'run_id', 'body'), less('version'), less('result'), less('pr_summary'), less('body'), (v: Record<string, unknown>) => ({ ...v, version: '5' }), (v: Record<string, unknown>) => ({ ...v, version: null }), (v: Record<string, unknown>) => ({ ...v, summary: null })];
  for (const [i, cut] of partial.entries()) {
    let tries = 0;
    const h = await handedBack({ ...HELD, version: 0, pr: OLD_PR }, undefined, () => (tries++ === 0 ? answerOf('POST /finish', 429, '{"error":"Too Many Requests"}') : undefined));
    try {
      h.serve(cut);
      assert.deepEqual([await h.go(), h.finishes.length, h.record().handback?.before], [false, 0, undefined], `first read ${i}`);
    } finally { h.clean(); }
    tries = 0;
    const later = await handedBack({ ...HELD, version: 0, pr: OLD_PR }, undefined, () => (tries++ === 0 ? answerOf('POST /finish', 429, '{"error":"Too Many Requests"}') : undefined));
    try {
      assert.equal(await later.go(), false);
      assert.equal(later.finishes[0].expected_version, 0, 'a card never written is at version 0');
      later.serve(cut);
      assert.deepEqual([await later.go({ version: 5, pr: TEAM_PR, summary: 'Team' }), later.finishes.length], [false, 1], `later read ${i}`);
      later.serve((v) => v);
      assert.deepEqual([await later.go(), later.now().pr, later.now().summary, later.finishes[1].expected_version], [true, TEAM_PR, 'Team', 5]);
    } finally { later.clean(); }
  }
});

test('handBack: a record without the values from before keeps every filled field; an edit between read and write is refused and kept', async () => {
  const old = await handedBack({ ...HELD, version: 4, pr: TEAM_PR, summary: 'Team' }, LEGACY);
  try {
    assert.equal(await old.go(), true);
    assert.deepEqual([old.now().pr, old.now().summary, old.now().status], [TEAM_PR, 'Team', 'review']);
  } finally { old.clean(); }
  const bare = await handedBack({ ...HELD, version: 4 }, LEGACY);
  try { assert.equal(await bare.go(), true); assert.equal(bare.now().pr, PR); } finally { bare.clean(); }
  let tries = 0;
  const raced = await handedBack({ ...HELD, version: 4 }, undefined, () => (tries++ === 0 ? answerOf('POST /finish', 409, '{"error":"version conflict: task is at version 5, you sent 4; re-read it and retry","current_version":5}') : undefined));
  try {
    assert.equal(await raced.go(), false);
    assert.equal(await raced.go({ version: 5, summary: 'Team' }), true);
    assert.deepEqual([raced.now().summary, raced.now().pr, raced.finishes[1].expected_version], ['Team', PR, 5]);
  } finally { raced.clean(); }
  const unread = await handedBack({}, undefined);
  try {
    assert.equal(await unread.go(), false);
    assert.deepEqual([unread.finishes, unread.record().handback?.before], [[], undefined], 'nothing is written before the card is read');
    assert.equal(await unread.go({ ...HELD, version: 2, summary: 'Team' }), true);
    assert.equal(unread.now().summary, 'Team');
  } finally { unread.clean(); }
});

test('handBack and settle: a refusal ends the run when the board means this card; one about who asks or where only when the card is no longer the run\'s', async () => {
  for (const verb of ['finish', 'release'] as const) {
    const gone = { done: [true], sent: [verb], kept: false, history: ['error'] }, held = { done: [false], sent: [verb], kept: true, history: [] };
    assert.deepEqual(await ended(verb, 409, STALE, { ...HELD, run_id: 'run-2' }), gone, `${verb}: another run owns it`);
    assert.deepEqual(await ended(verb, 404, { error: 'no task' }, 404), gone, `${verb}: no such card`);
    for (const status of [401, 403, 404]) {
      assert.deepEqual(await ended(verb, status, { error: 'Forbidden' }, HELD), held, `${verb} ${status}: still its own`);
      assert.deepEqual(await ended(verb, status, { error: 'Forbidden' }, { ...HELD, claimed_by: 'codex@mini' }), gone, `${verb} ${status}: held by another`);
    }
  }
  assert.deepEqual((await ended('release', 409, OTHER_RUN, null)).done, [true], 'the board named another run: the card need not be read');
  assert.deepEqual(await ended('finish', 422, { error: 'the summary is too long' }, HELD), { done: [true], sent: ['finish', 'outcome', 'release'], kept: false, history: ['released'] }, 'what was sent is refused for good: the card is given back');
  assert.deepEqual(await ended('finish', 409, { error: 'version conflict' }, IN_REVIEW), { done: [true], sent: ['finish', 'release'], kept: false, history: ['review'] }, 'the card shows the move all the same');
});

// Real case: the card's file was in somebody else's staged change. The board refused the release with a 409, and the runner forgot the card
// while the board still showed it as the runner's.
test('a refused release ends the run only when the card is no longer its own; an outcome is refused for good only by a rule of its run; both for a day at most', async () => {
  const passing = [{ error: 'data/tasks/x.md changed on disk while this write was prepared; re-read it and retry' }, { error: 'lease expired for card:x', rule: 'lease-expired' }];
  const final = [{ error: 'retry cap reached', rule: 'retry-cap' }, { error: 'a different outcome for this run is already recorded', rule: 'outcome-conflict' }];
  const kept = { done: [false, false], kept: true, history: [] }, YESTERDAY = new Date(Date.now() - 25 * 3600_000).toISOString(), NOW = new Date().toISOString();
  for (const body of [...passing, ...final]) assert.deepEqual(await ended('release', 409, body, HELD, 2), { ...kept, sent: ['release', 'release'] }, body.error);
  assert.deepEqual(await ended('release', 400, { error: 'bad note' }, HELD, 2), { ...kept, sent: ['release', 'release'] });
  for (const body of passing) assert.deepEqual(await ended('outcome', 409, body, HELD, 2), { ...kept, sent: ['outcome', 'outcome'] }, body.error);
  for (const body of final) assert.deepEqual(await ended('outcome', 409, body, HELD), { done: [true], sent: ['outcome', 'release'], kept: false, history: ['released'] }, body.error);
  const over = { done: [true], sent: ['release'], kept: false, history: ['error'] };
  assert.deepEqual(await ended('release', 409, passing[0], { ...HELD, status: 'todo', claimed_by: '' }), over, 'somebody else released it');
  assert.deepEqual(await ended('release', 409, STALE, null), over, 'the board says that it is another run\'s');
  assert.deepEqual(await ended('release', 409, passing[0], HELD, 1, { refused_at: YESTERDAY }), over, 'refused for a day');
  assert.deepEqual((await ended('release', 409, passing[0], HELD, 1, { refused_at: NOW })).kept, true);
  assert.deepEqual((await ended('release', 403, { error: 'Forbidden' }, HELD, 1, { refused_at: YESTERDAY })).kept, true, 'about who asks: may be a proxy\'s, or a token to renew');
  assert.deepEqual(await ended('release', 409, passing[0], HELD, 1, { run_id: '' }), over, 'a record that names no run has nothing to release');
});

// Real case: the save of a stopped build had much to say, and the outcome with it was refused as too long: the attempt never counted.
test('settle: an outcome fits the board however much the save has to say', async () => {
  const run = runnerOn(null), record: RunRecord = { ...RECORD, repo: '', dir: '', saved: 'The uncommitted files stay here. '.repeat(100) }, notes: string[] = [];
  run.env.update((s) => { s.running[CARD] = record; });
  run.env.api = async (method, route, body) => { if (route.endsWith('/outcome')) notes.push(parseOutcome(fieldsOf(body)).note); return { ...HELD, status: 'todo', claimed_by: method === 'POST' ? '' : ME }; };
  try { assert.equal(await settle(run.env, CARD, record, 'timeout', true), true); assert.match(notes[0], /^runner: timeout The uncommitted files stay here\. /); } finally { run.clean(); }
});

test('readSpec: only the board\'s own words mean that a card has no spec; the words are those of a real board', async () => {
  const { root, cleanup } = tempRepo([task({ id: REAL })]), srv = await serve(root);
  try {
    const real = async (method: string, route: string) => { const r = await fetch(srv.url + route); return answerOf(`${method} ${route}`, r.status, await r.text()); };
    assert.equal(await readSpec(real, REAL), null);
    assert.equal(isWholeCard(await real('GET', `/api/tasks/${REAL}?log=0`)), true, 'a card never written, with no PR or summary');
    const lost = 'beta.t-lost', gone = await real('GET', `/api/tasks/${lost}?log=0`).catch((e: unknown) => e);
    assert.equal(saysNone(gone, 'card', lost), true, String(gone));
    assert.equal(await storedPasses({ api: real, log: () => {} }, lost), null);
    assert.deepEqual(await storedPasses({ api: real, log: () => {} }, REAL), []);
  } finally { await srv.stop(); cleanup(); }
  for (const body of [NO_ROUTE, { error: 'Not Found' }, { error: 'beta.t-other has no spec yet' }])
    await assert.rejects(readSpec(async (m, r) => answerOf(`${m} ${r}`, 404, JSON.stringify(body)), REAL), (e: unknown) => e instanceof Error && !(e instanceof BoardError), JSON.stringify(body));
  for (const body of [null, {}, [], 'x', { error: 'no' }, { text: 'x' }, { text: null, metadata: { version: 1 } }, { text: 'x', metadata: {} }, { text: 'x', metadata: { version: 0 } }])
    await assert.rejects(readSpec(async () => body, REAL), /is not the spec of/, JSON.stringify(body));
  assert.equal((await readSpec(async () => ({ text: 'x', metadata: { version: 2 } }), REAL))?.version, 2);
});

test('storedPasses: only an empty list says there are none; a 404 is unknown', async () => {
  const passes = (status: number, body: string) => storedPasses({ api: async (m, r) => answerOf(`${m} ${r}`, status, body), log: () => {} }, CARD);
  assert.deepEqual(await passes(200, '{"passes":[]}'), []);
  for (const [status, body] of [[404, '{"error":"not found"}'], [404, HTML], [404, ''], [404, '{}'], [404, JSON.stringify(NO_ROUTE)], [404, '{"error":"Not Found"}'], [429, HTML], [429, '{"error":"too many"}'], [409, '{"error":"busy"}']] as const) assert.equal(await passes(status, body), null, `${status} ${body}`);
});

test('storedPasses: a list the board could not have stored is unknown, so no review pass starts on a wrong count', async () => {
  const lines: string[] = [], passes = (rows: unknown, card = CARD) => storedPasses({ api: async () => ({ card, passes: rows }), log: (l) => { lines.push(l); } }, CARD);
  for (const rows of [[{ pass: 1 }, null], [{ pass: 1 }, 'x'], [{ pass: 1 }, {}], [{ pass: '1' }], [{ pass: 0 }], null, undefined, {}, [{ pass: 2 }], [{ pass: 1 }, { pass: 1 }], [{ pass: 2 }, { pass: 1 }], [{ pass: 1 }, { pass: 3 }]]) assert.equal(await passes(rows), null, JSON.stringify(rows));
  assert.equal(lines.length, 12);
  assert.equal(await passes([{ pass: 1 }], 'web.t-other'), null, 'of another card');
  for (const n of [0, 1, 2, 3]) assert.equal((await passes(Array.from({ length: n }, (_, i) => ({ pass: i + 1 }))))?.length, n, 'three: a card from when a third pass was allowed');
  assert.deepEqual(await passes([{ pass: 1 }, { pass: 2, verdict: 'clean' }]), [{ pass: 1 }, { pass: 2, verdict: 'clean' }]);
});

test('runner state: every shape a runner has stored is read whole', () => {
  const full = {
    backoff: { claude: '2026-11-20T10:00:00Z' }, daily: { day: '2026-11-20', count: 2 }, held: { '/repo': 'over 5' }, update: { at: 't', note: 'n' },
    running: { [CARD]: RECORD, 'web.t-spec': { ...RECORD, kind: 'spec', phase: 'speccing' },
      'web.t-back': { ...RECORD, saved: '', heavy: true, phase: 'handing-back', pending: { reason: 'r', count: true }, handback: { pr: 'u', title: 't', summary: 's', review_note: 'n', open: [], blocked: false, skipped: ['x'], before: { pr: '', summary: 'x' }, edited: ['summary'], block_seen: true } } },
    history: [{ card: CARD, tool: 'codex', started: 'a', ended: 'b', outcome: 'review', detail: 'd', log: 'l', pr: 'u' }],
    spec_failures: { [CARD]: { hash: 'h', count: 1, at: 't' } }, parked: { [CARD]: { key: '', why: 'w', at: 't' } }, from_a_newer_runner: { x: 1 },
  };
  assert.deepEqual(parseRunnerState(full), { state: full, problems: [] });
  assert.deepEqual(parseRunnerState({}), { state: emptyState(), problems: [] });
  const old = parseRunnerState({ running: { [CARD]: { tool: 'codex', job: 'j', phase: 'claimed' } } });
  assert.deepEqual([old.problems, old.state.running[CARD].pid, old.state.running[CARD].touches], [[], 0, []], 'fields a record does not have yet');
});

// Real case: a damaged history row has the right fields but a result the runner cannot interpret.
test('runner state: report an unknown outcome without dropping valid history', () => {
  const row = { card: CARD, tool: 'codex', started: 'a', ended: 'b', detail: 'd', log: 'l' };
  const valid = ['review', 'released', 'rate-limited', 'error', 'skipped', 'spec-ready', 'spec-draft', 'parked'].map(outcome => ({ ...row, outcome }));
  const { state, problems } = parseRunnerState({ history: [...valid, { ...row, outcome: 'unknown' }] });
  assert.deepEqual(problems, ['history cannot be read']);
  assert.deepEqual(state.history, valid);
});

test('runner state: a part that cannot be read is named and left out; the rest stays', () => {
  for (const bad of [null, 'x', [], {}, { ...RECORD, tool: 'other' }, { ...RECORD, pid: '42' }, { ...RECORD, run_id: null }, { ...RECORD, dir: 7 }, { ...RECORD, pending: true }, { ...RECORD, handback: { pr: 'u' } }, { ...RECORD, handback: { ...LEGACY, before: { pr: 7 } } }, { ...RECORD, handback: { ...LEGACY, edited: 'pr' } }]) {
    const { state, problems } = parseRunnerState({ running: { 'web.t-bad': bad, [CARD]: RECORD }, daily: { day: 'd', count: 3 } });
    assert.deepEqual([Object.keys(state.running), state.daily.count, problems], [[CARD], 3, ['running.web.t-bad cannot be read']], JSON.stringify(bad));
  }
  assert.deepEqual(parseRunnerState({ running: [], backoff: { claude: 5 }, history: [null], daily: 'x' }).problems,
    ['running is not a map', 'backoff.claude cannot be read', 'history cannot be read', 'daily cannot be read']);
  assert.deepEqual(parseRunnerState(null).problems, ['not a state object']);
});

test('parked.json: a broken entry stops every alarm step instead of releasing or starting on a guess', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-parked-')), file = path.join(dir, 'parked.json');
  try {
    const good = { card: CARD, session: 's', alarm: 'a-00000000', resumes: 0, state: 'parked', at: 't', title: 'T', record: RECORD };
    fs.writeFileSync(file, JSON.stringify([good]));
    assert.deepEqual(readParked(file), [good]);
    for (const bad of [null, { ...good, record: null }, { ...good, resumes: 'x' }]) {
      fs.writeFileSync(file, JSON.stringify([good, bad]));
      assert.throws(() => readParked(file), /entry 2 cannot be read/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** Runs `dasks-runner --status` on a home folder. */
const status = (home: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), '--status'], { env: { PATH: process.env.PATH, HOME: home, DASKS_HOME: path.join(home, '.dasks') }, encoding: 'utf8' });

test('--status on a damaged state file says so, shows what it can read and changes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-status-')), dir = path.join(home, '.dasks/runner');
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const [text, current] of [['{"running":{"web.t-sample":null}}', 'none'], [JSON.stringify({ running: { 'web.t-bad': null, [CARD]: RECORD }, history: [null] }), `${CARD} (claude, building`], ['{"running": {', 'none']]) {
      fs.writeFileSync(path.join(dir, 'state.json'), text);
      const r = status(home);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes(`current: ${current}`), r.stdout);
      assert.match(r.stdout, /DAMAGED: .*state\.json/);
      assert.deepEqual([fs.readdirSync(dir), fs.readFileSync(path.join(dir, 'state.json'), 'utf8')], [['state.json'], text]);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('e2e damaged state: the file is kept, a readable record is still given back, and no card starts until a human has looked', async () => {
  const w = await world();
  try {
    const dir = path.join(w.home, '.dasks/runner'), post = (route: string, body: unknown) => fetch(w.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': 'runner@testbox' }, body: JSON.stringify(body) });
    const claimed = await (await post(`/api/tasks/${w.card}/claim`, { who: 'runner@testbox' })).json() as { run_id: string };
    fs.mkdirSync(dir, { recursive: true });
    const text = JSON.stringify({ running: { 'beta.t-lost': null, [w.card]: { ...RECORD, run_id: claimed.run_id, repo: '', dir: '', base: '', phase: 'claimed' } } });
    fs.writeFileSync(path.join(dir, 'state.json'), text);

    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const kept = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'));
    assert.equal(kept.length, 1, r.out);
    assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), text);
    const card = await w.get();
    assert.deepEqual([card.status, card.claimed_by], ['todo', ''], r.out);
    assert.equal(w.read('claude.args'), '', 'the card is free again, but nothing starts');

    fs.rmSync(path.join(dir, kept[0]));
    const next = await w.runner('--once');
    assert.match(w.read('claude.args'), /-p /, next.out);
  } finally { await w.stop(); }
});

test('e2e: a proxy page in place of the claim\'s reply: no agent runs, and the claim the board took is given back', async () => {
  const w = await world();
  let pages = 0;
  const proxy = http.createServer((req, res) => {
    const up = http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => {
      if (!req.url!.endsWith('/claim')) { res.writeHead(r.statusCode!, r.headers); r.pipe(res); return; }
      pages++; r.resume(); r.on('end', () => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(HTML); });
    });
    req.pipe(up);
  }).listen(0, '127.0.0.1');
  try {
    await once(proxy, 'listening');
    const client = path.join(w.home, '.dasks/client.json'), url = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
    fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url }), { mode: 0o600 });
    const r = await w.runner('--once');
    assert.equal(pages, 1, r.out);
    assert.match(r.out, /outcome is unknown[\s\S]*the claim is given back/);
    assert.doesNotMatch(r.out, /Sign in/);
    const card = await w.get();
    assert.deepEqual([card.status, card.claimed_by], ['todo', '']);
    assert.equal(w.read('claude.args'), '');
    assert.deepEqual(w.state()?.running ?? {}, {});
  } finally { proxy.closeAllConnections(); proxy.close(); await w.stop(); }
});

test('e2e: two open passes on the board and a pass list that cannot be read: no reviewer runs, no PR opens, the card goes back', async () => {
  for (const list of ['{"passes":null}', '{"passes":[{"pass":2}]}']) {
    const w = await world();
    const proxy = http.createServer((req, res) => {
      if (req.url!.endsWith('/review-runs') && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(list); return; }
      req.pipe(http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }));
    }).listen(0, '127.0.0.1');
    try {
      await once(proxy, 'listening');
      const client = path.join(w.home, '.dasks/client.json');
      fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
      const r = await w.runner('--once');
      assert.match(r.out, /review passes not read/, r.out);
      assert.equal(w.read('codex.args'), '', 'no reviewer');
      assert.doesNotMatch(w.read('gh.args'), /^pr create/m);
      const card = await w.get();
      assert.deepEqual([card.status, card.claimed_by], ['todo', ''], r.out);
    } finally { proxy.closeAllConnections(); proxy.close(); await w.stop(); }
  }
});

test('spec run, real board: a release that is not confirmed keeps the record, also a refused one while the card shows the claim; one that names another run ends it', async () => {
  for (const [reply, ends] of [[{}, false], [{ id: REAL }, false], [new BoardError(409, 'staged changes pending', { error: 'staged changes pending' }), false], [new BoardError(409, 'on another run', OTHER_RUN), true]] as const) {
    const { root, cleanup } = tempRepo([task({ id: REAL })]), srv = await serve(root), r = runnerOn(null, () => null, REAL);
    const state = emptyState();
    r.env.update = (fn) => { fn(state); return state; };
    r.env.api = async (method, route, body, as = ME) => {
      if (route.endsWith('/release')) { if (reply instanceof Error) throw reply; return reply; }
      const res = method === 'GET' ? await fetch(srv.url + route) : await srv.post(route, body, as);
      if (!res.ok) throw new BoardError(res.status, await res.text(), null);
      return res.json();
    };
    try {
      await r.flows.spec(); // no repo in this rig: the run gives the card back at once
      assert.equal(!state.running[REAL], ends, JSON.stringify(reply));
      if (!ends) assert.match(r.lines.join('\n'), /will retry/);
    } finally { await srv.stop(); cleanup(); r.clean(); }
  }
});
