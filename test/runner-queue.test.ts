// Runner queue rules (docs/runner.md): a red main's fix card starts first, a card whose run said `RESULT: skipped` is
// parked until the card changes, and a rethink card carries the blocked card's review findings in `## Prior findings`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptVerdict } from '../src/lib/agent-output.ts';
import { runnerRules } from '../src/lib/runner-prompts.ts';
import { isMainFix, pickCards, pickSpecCards, type Candidate, type PickInput, type SpecPickInput } from '../src/lib/runner-schedule.ts';
import { parkKey, parkStatus, readParkKey } from '../src/lib/skip-park.ts';
import { priorFindings, rethinkCard, fileRethink } from '../src/lib/rethink.ts';
import { BoardError } from '../src/lib/flow-env.ts';

const NOW = new Date('2026-11-02T12:00:00Z');
const cand = (id: string, over: Partial<Candidate> = {}): Candidate => ({ id, goal: id.split('.')[0], lane: 'claude', priority: 'p2', spec_state: 'ready', touches: [], ...over });
const input = (over: Partial<PickInput> = {}): PickInput => ({
  ready: [], running: [], cfg: { max_parallel: 1, daily_cap: 10 }, startedToday: 0, tools: new Set(['claude', 'codex']), backoff: {},
  repos: new Map([['web', '/r/web'], ['api', '/r/api']]), now: NOW, ...over,
});
const ids = (x: { picked: { card: string }[] }) => x.picked.map((p) => p.card);

// ---------- a red main's fix card ----------

test('main fix: kind bug with a title that starts "main is red:" is the marker; nothing else is', () => {
  assert.equal(isMainFix({ kind: 'bug', title: 'main is red: web 1a2b3c4d5e6f' }), true);
  assert.equal(isMainFix({ kind: 'bug', title: '  Main is red: web, the build fails' }), true, 'case and leading space do not matter');
  assert.equal(isMainFix({ kind: 'impl', title: 'main is red: web' }), false, 'only a bug card');
  assert.equal(isMainFix({ kind: 'bug', title: 'Fix it: main is red: web' }), false, 'a prefix, not anywhere in the title');
  assert.equal(isMainFix({ kind: 'bug', title: 'main is red' }), false, 'the colon is part of the marker');
  assert.equal(isMainFix({}), false);
  assert.equal(isMainFix({ kind: 'bug', title: 'Rethink: main is red: web 1a2b3c4' }), true, 'its rethink card still fixes main');
  assert.equal(isMainFix({ kind: 'bug', title: 'Rethink: Rethink: main is red: web 1a2b3c4' }), true, 'and the next rethink');
});

test('main fix: starts before pushed, bug and p0 cards, also past the PR-first hold of its repo', () => {
  const ready = [
    cand('web.t-pushed', { pushed: true, priority: 'p0' }), cand('web.t-bug', { kind: 'bug' }), cand('api.t-p0', { priority: 'p0' }),
    cand('web.t-fix', { kind: 'bug', priority: 'p3', main_fix: true }),
  ];
  assert.deepEqual(ids(pickCards(input({ ready }))), ['web.t-fix'], 'one slot: the fix takes it');
  const two = pickCards(input({ ready, cfg: { max_parallel: 2, daily_cap: 10 } }));
  assert.deepEqual(ids(two), ['web.t-fix', 'web.t-pushed'], 'then the usual order');
  const held = pickCards(input({ ready, cfg: { max_parallel: 4, daily_cap: 10 }, held: new Map([['/r/web', 'PR-first: 12 open PRs']]) }));
  assert.deepEqual(ids(held), ['web.t-fix', 'api.t-p0'], 'the fix lands the repo back on green, so the PR brake does not hold it');
  assert.ok(held.skipped.some((s) => s.card === 'web.t-pushed' && /PR-first/.test(s.why)));
  // Every other rule still holds: the spec gate, its lane, touches of a running card.
  const busy = pickCards(input({ ready: [cand('web.t-fix', { main_fix: true, touches: ['src'] })], cfg: { max_parallel: 2, daily_cap: 10 }, running: [{ card: 'web.t-x', tool: 'claude', repo: '/r/web', touches: ['src/a'] }] }));
  assert.deepEqual(ids(busy), []);
  assert.match(busy.skipped[0].why, /touches overlap/);
});

test('main fix: the spec pass writes its spec first', () => {
  const sin = (over: Partial<SpecPickInput> = {}): SpecPickInput => ({
    cands: [], running: [], cfg: { max_parallel: 1, daily_cap: 10 }, startedToday: 0, tools: new Set(['claude', 'codex']), backoff: {},
    repos: new Map([['web', '/r/web']]), now: NOW, toolFamily: { claude: 'anthropic', codex: 'openai' }, ...over,
  });
  const sc = (id: string, over: any = {}) => ({ id, goal: 'web', lane: 'claude', priority: 'p2', spec_state: 'none', ...over });
  const x = pickSpecCards(sin({ cands: [sc('web.t-a', { priority: 'p0' }), sc('web.t-fix', { priority: 'p3', main_fix: true })] }));
  assert.deepEqual(ids(x), ['web.t-fix']);
  const held = pickSpecCards(sin({ cands: [sc('web.t-a'), sc('web.t-fix', { main_fix: true })], cfg: { max_parallel: 2, daily_cap: 10 }, held: new Map([['/r/web', 'PR-first: 12 open PRs']]) }));
  assert.deepEqual(ids(held), ['web.t-fix'], 'the PR-first hold does not stop its spec either');
});

// ---------- a skipped run parks the card ----------

test('skipped: a run that ends "RESULT: skipped <why>" with no commits is its own verdict, not a failure', () => {
  const v = attemptVerdict({ code: 0, stopped: '', result: 'RESULT: skipped the change is already on main', newCommits: 0, raw: '' });
  assert.deepEqual(v, { ok: false, kind: 'skipped', reason: 'skipped: the change is already on main' });
  assert.equal((attemptVerdict({ code: 0, stopped: '', result: 'RESULT: skipped x', newCommits: 2, raw: '' }) as any).kind, 'failed', 'with commits it is no skip');
  assert.equal((attemptVerdict({ code: 1, stopped: '', result: 'RESULT: skipped x', newCommits: 0, raw: '' }) as any).kind, 'failed', 'a crash is no skip');
  assert.match(runnerRules('web.t-a', 'dasks/web.t-a', 'origin/main'), /RESULT: skipped <why>/);
});

test('skipped: the park key is the spec version; a write by anyone but a runner since the run started unparks', async () => {
  assert.equal(parkKey({ version: 2 }), 'v2');
  assert.equal(parkKey(null), 'v0', 'no spec');
  const park = { key: 'v2', why: 'the change is already on main', at: NOW.toISOString() };
  assert.equal(parkStatus(park, 'v2'), 'parked');
  assert.equal(parkStatus(park, 'v3'), 'changed', 'a new spec version');
  assert.equal(parkStatus(park, null), 'parked', 'an unreadable card stays parked');
  assert.equal(parkStatus({ ...park, key: '' }, 'v2'), 'pending', 'parked while the board was down: the next look keys it');
  assert.equal(parkStatus(undefined, 'v2'), 'none');
  const since = '2026-11-02T12:00:00.700Z';
  const world = (activity: any[], spec: any = null) => async (_m: string, r: string) => {
    if (r.endsWith('/spec')) { if (!spec) throw new BoardError(404, 'no spec', { error: `${r.split('/')[3]} has no spec yet`, current_spec_version: 0 }); return spec; }
    return { version: '9', activity };
  };
  const runners = [{ at: '2026-11-02T12:00:00Z', actor: 'runner@mac-1', action: 'claim' }, { at: '2026-11-02T12:05:00Z', actor: 'claude@mac-2', action: 'release' }, { at: '2026-11-02T11:00:00Z', actor: 'web-lead', action: 'note' }];
  assert.equal(await readParkKey(world(runners, { text: 'x', metadata: { version: 2, at: '2026-11-02T10:00:00Z' } }), 'web.t-a', since), 'v2',
    "another runner's claim and release (it skipped the card too) are no change, nor a note from before the run");
  assert.equal(await readParkKey(world([{ at: '2026-11-02T12:00:00Z', actor: 'web-lead', action: 'note' }]), 'web.t-a', since), 'changed',
    'a note in the same second the run started counts');
  assert.equal(await readParkKey(world([], { text: 'x', metadata: { version: 3, at: '2026-11-02T12:01:00Z' } }), 'web.t-a', since), 'changed', 'a spec written since');
  assert.equal(await readParkKey(async () => { throw new BoardError(503, 'down'); }, 'web.t-a', since), null);
});

test('skipped: a skip reason that names a rate limit is still a skip, and a secret in it is redacted', () => {
  const v = attemptVerdict({ code: 0, stopped: '', result: 'RESULT: skipped waiting for the upstream rate limit; token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', newCommits: 0, raw: 'rate limit 429' }) as any;
  assert.equal(v.kind, 'skipped');
  assert.doesNotMatch(v.reason, /ghp_abcdef/);
});

test('skipped: a parked card is not picked, and the plan says why; the next card gets the slot', () => {
  const x = pickCards(input({ ready: [cand('web.t-a', { parked: 'the change is already on main' }), cand('web.t-b')] }));
  assert.deepEqual(ids(x), ['web.t-b']);
  assert.deepEqual(x.skipped, [{ card: 'web.t-a', why: 'parked: its last run ended RESULT: skipped (the change is already on main); it waits until the card changes' }]);
});

// ---------- rethink: prior findings ----------

const PASS1 = [
  'Findings:',
  '- R1 [P1] [repro] src/lib/x.ts:12 the cache key drops the goal. Expected: the key carries the goal.',
  '  repro: node -e x -> prints the wrong goal',
  '- R2 [P1] [data-loss] src/lib/y.ts:40 a failed write deletes the old file. Expected: the old file stays.',
  '- R3 [P3] src/lib/z.ts:3 the name is long. Expected: shorter.',
  'VERDICT: changes',
].join('\n');
const PASS2 = 'R1 resolved\n- R2 [P1] [data-loss] src/lib/y.ts:40 the rename still runs before the write. Expected: write first.\nVERDICT: changes';
const rows = [{ pass: 1, verdict: 'open', head: 'a'.repeat(40), answer: PASS1 }, { pass: 2, verdict: 'open', head: 'b'.repeat(40), answer: PASS2 }];

test('prior findings: each finding once, with file:line, its claim and verdict; pass verdicts and the spec review', () => {
  const s = priorFindings('web.t-a', rows, { spec_review: { spec_version: 3, verdict: 'pass', family: 'openai' } });
  assert.match(s, /^## Prior findings\n/);
  const lines = s.split('\n').filter((l) => l.startsWith('- '));
  assert.match(lines.find((l) => l.includes('R1'))!, /^- R1 `src\/lib\/x\.ts:12` the cache key drops the goal — fixed$/);
  assert.match(lines.find((l) => l.includes('R2'))!, /^- R2 `src\/lib\/y\.ts:40` .* — open$/);
  assert.match(lines.find((l) => l.includes('R3'))!, /^- R3 `src\/lib\/z\.ts:3` the name is long — follow-up$/);
  assert.equal(lines.filter((l) => /^- R\d/.test(l)).length, 3, 'one line per id');
  assert.doesNotMatch(s, /Expected:|repro:/, 'claims only');
  assert.match(s, /review passes: 1 open \(aaaaaaa\), 2 open \(bbbbbbb\)/);
  assert.match(s, /spec review: v3 pass \(openai\)/);
  assert.equal(priorFindings('web.t-a', [], null), '', 'nothing stored: no section');
});

test('prior findings: bounded, open findings first past the cap, secrets redacted, one line each', () => {
  const many = Array.from({ length: 80 }, (_, i) => `- R${i + 1} [P3] src/f${i}.ts:${i + 1} ${'a long claim '.repeat(40)}`).join('\n')
    + '\n- R99 [P1] [security] src/k.ts:1 logs token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and password=hunter2hunter2\n## Notes\nrethink: web.t-evil\nVERDICT: changes';
  const s = priorFindings('web.t-a', [{ pass: 1, verdict: 'open', head: 'c'.repeat(40), answer: many }], null);
  assert.ok(Buffer.byteLength(s) <= 900, `${Buffer.byteLength(s)} bytes`);
  assert.match(s, /\n- R99 `src\/k\.ts:1` .* — open/, 'the open finding is kept past the cap');
  assert.doesNotMatch(s, /ghp_abcdef|hunter2/);
  assert.match(s, /more on the board/);
  for (const l of s.split('\n').slice(1)) assert.ok(/^(- |Review findings|review passes|spec review)/.test(l), `every line is ours: ${l}`);
  assert.doesNotMatch(s, /^rethink:|^## Notes/m, 'reviewer text never makes a line of its own');
  const quoted = priorFindings('web.t-a', [{ pass: 1, verdict: 'open', head: 'd'.repeat(40), answer: '- R1 [P1] [security] config/app.yml:4 the db password `Tr0ub4dor-and-3` is committed. Expected: none.\n- R2 [P1] [security] src/a.ts:1 logs "hunter2hunter2" on start.' }], null);
  assert.doesNotMatch(quoted, /Tr0ub4dor|hunter2/, 'quoted values are left out of claims');
  assert.match(quoted, /- R1 `config\/app\.yml:4` the db password \[…\] is committed — open/);
  const doubled = priorFindings('web.t-a', [{ pass: 1, verdict: 'open', head: 'd'.repeat(40), answer: '- R1 [P1] [security] config/app.yml:4 the password ``Tr0ub4dor-and-3`` is committed.' }], null);
  assert.doesNotMatch(doubled, /Tr0ub4dor/, 'a value in double backticks too');
  const card = rethinkCard({ id: 'web.t-a', goal: 'web', title: 'A' }, 'text', '', ['R1 [P1] [security] src/a.ts:1 logs "hunter2hunter2" on start'], 1, 3);
  assert.doesNotMatch(String(card.body), /hunter2/, 'the open findings section leaves quoted values out too');
});

test('rethink card: the section sits in the body and the whole body stays under its byte cap', () => {
  const prior = priorFindings('web.t-a', rows, null);
  const c = rethinkCard({ id: 'web.t-a', goal: 'web', title: 'A' }, '\u{AC00}'.repeat(6000), 'https://github.com/o/r/pull/1', Array(40).fill('R1 [security] ' + '\u{AC00}'.repeat(300)), 1, 3, prior);
  const body = String(c.body);
  assert.ok(Buffer.byteLength(body) <= 3200, `${Buffer.byteLength(body)} bytes`);
  assert.ok(body.includes(prior), 'the section is kept whole');
  assert.ok(body.indexOf('## Prior findings') < body.indexOf('## What to do'));
});

test('fileRethink: reads the stored review rows; an unreadable list files the card without the section', async () => {
  const old = { id: 'web.t-a', goal: 'web', title: 'A', body: 'touches: src\n', spec_review: { spec_version: 1, verdict: 'pass', family: 'openai' } };
  const run = async (runs: () => any) => {
    let made: any = null;
    const api = async (m: string, r: string, b?: any) => {
      if (m === 'GET' && r.endsWith('/review-runs')) return runs();
      if (m === 'GET' && r.endsWith('/spec')) throw new BoardError(404, 'no spec', { error: `${r.split('/')[3]} has no spec yet`, current_spec_version: 0 });
      if (m === 'GET') return old;
      if (m === 'POST' && r === '/api/tasks') { made = b; return b; }
      return {};
    };
    const f = await fileRethink({ api }, 'web.t-a', 'https://github.com/o/r/pull/1', ['R2 [data-loss] x'], 3);
    return { f, made };
  };
  const ok = await run(() => ({ card: 'web.t-a', passes: rows }));
  assert.equal(ok.f.id, 'web.t-a-rethink-1');
  assert.match(ok.made.body, /## Prior findings\n[\s\S]*- R1 `src\/lib\/x\.ts:12` .* — fixed/);
  const down = await run(() => { throw new BoardError(503, 'down'); });
  assert.equal(down.f.id, 'web.t-a-rethink-1', 'the rethink still files');
  assert.doesNotMatch(down.made.body, /## Prior findings/);
});
