// Real case: the browser had hand-written types for what the board answers and never looked at the answer, so a board whose
// `tasks` was no list, or another card's reply, replaced the good one on the page. public/contracts.js is the one place for
// these shapes: the server is compiled against it, the pages check with it, and both real stores are held to it here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type { Reply, ShapeOf } from '../public/board-types.ts';
import { answers, EVENTS, isBoardsNo, loggedOutReply, refusal, type ROUTES } from '../public/contracts.js';
import { showsDecided, showsMessage, showsToken } from '../public/write-replies.js';
import { loadUi, pageGlobals, PUBLIC_DIR, publicFiles } from './app-source.ts';
import { task, tempRepo } from './helpers.ts';
import { asHuman, humanSecrets, serve } from './state-support.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
type Server = Awaited<ReturnType<typeof serve>>;
/** Where `answer` does not fit what the board answers to `request`; '' when it does. */
function misfit(request: string, answer: unknown): string {
  const at: string[] = [];
  return answers(request, answer, at) ? '' : at.join('') || 'the whole answer';
}

// ---------- the server's answers, from both stores ----------
const CARD = 'beta.t-first', ASKING = 'beta.t-asking', RUN = { id: 'del_1', card_id: CARD, provider: 'p' };
const CARDS = () => [
  task({ id: CARD, title_ko: '첫 카드', depends_on: 'beta.t-gone' }),
  task({ id: ASKING, status: 'blocked-on-user', needs_user: 'Friday or Monday?', version: '1' }),
  task({ id: 'beta.t-done' }),
  task({ id: 'beta.t-doing', status: 'doing', claimed_by: 'codex@test', claimed_at: '2026-10-10T10:00:00+09:00', stage: 'building', stage_at: '2026-10-10T10:00:00+09:00' }),
  // as a person may leave a file: `dasks check` reports it, and it must not take the page down
  task({ id: 'beta.t-odd', version: 'soon' }), task({ id: 'beta.t-odd-blocked' }),
];
const ODD = { 'beta/t-odd.md': 'spec_state: [ready]\nblocked_at: [now]\nblock_note: {a: 1}\nblocked_spec_version: x', 'beta/t-odd-blocked.md': 'spec_state: {a: 1}\nblocked_by: someone' };
const TEAM = { team: { mode: 'team', owners: ['alex'], members: { alex: { name: 'Alex' } } } };
async function onBoard(settings: Record<string, unknown>, use: (s: Server) => Promise<void>) {
  const { root, cleanup } = tempRepo(CARDS()), secrets = humanSecrets(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-'));
  for (const [f, lines] of Object.entries(ODD)) { const at = path.join(root, 'data/tasks', f); fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace('---\n', `---\n${lines}\n`)); }
  execFileSync('git', ['-C', root, 'commit', '-qam', 'edited by hand']);
  const sqlite = settings.store ? { ...settings, store: { mode: 'sqlite', sqlite_path: path.join(home, 'board.db') } } : settings;
  try {
    if (settings.store) {
      const cfg = path.join(home, 'import.json');
      fs.writeFileSync(cfg, JSON.stringify(sqlite));
      execFileSync(process.execPath, [path.join(ROOT, 'bin/board-store.ts'), 'import', '--root', root], { env: { ...process.env, DASKS_HOME: home, DASKS_ROOT: root, DASKS_CONFIG: cfg }, stdio: 'pipe' });
    }
    const s = await serve(root, { ...secrets.env, DASKS_HOME: home }, path.join(ROOT, 'src/server.ts'), sqlite);
    try { await use(s); } finally { await s.stop(); }
  } finally { cleanup(); secrets.cleanup(); fs.rmSync(home, { recursive: true, force: true }); }
}
/** Each request as the logged-in person makes it; the answer must be a yes and fit. Returns it. */
const asker = (s: Server) => async (request: string, body?: unknown) => {
  const [, route] = request.split(' '), r = await asHuman(s.url, route, body);
  assert.ok(r.status >= 200 && r.status < 300, `${request} ${r.status} ${JSON.stringify(r.json)}`);
  assert.equal(misfit(request, r.json), '', request);
  return r.json;
};
async function agent(s: Server, route: string, body: unknown) {
  const r = await s.post(route, body, 'codex@test');
  assert.ok(r.ok, `${route} ${r.status} ${await r.clone().text()}`);
  return r.json();
}

for (const [name, settings] of Object.entries({ files: {}, sqlite: { store: {} }, 'sqlite, a team': { store: {}, ...TEAM } })) test(`the real board's answers fit what the pages expect (${name})`, async () => {
  const team = 'team' in settings;
  await onBoard(settings, async (s) => {
    const ask = asker(s);
    await agent(s, `/api/tasks/${CARD}/evidence`, { ci_sha: 'a'.repeat(40), checks: [{ name: 'unit', status: 'pass' }], artifacts: [{ kind: 'link', label: 'log', url: 'https://ci.example/1' }], summary: 'ran' });
    await agent(s, `/api/tasks/${CARD}/messages`, { kind: 'question', text: 'Which colour?' });
    await agent(s, `/api/tasks/beta.t-doing/live`, { run_id: 'r1', seq: 1, phase: 'building', steps: [{ at: new Date().toISOString(), kind: 'tool', text: 'edit' }], files: [{ path: 'a.ts', status: 'M', added: 1, deleted: 0 }], diff: '' });
    await agent(s, '/api/tasks/beta.t-done', { status: 'done', result: 'run/check.log' });
    await agent(s, '/api/ideas/beta', { title: 'Later', note: 'n' });
    await agent(s, '/api/views/beta', { title: 'Beta', widgets: [
      { type: 'stats', items: ['countdown', 'done'], date: '2027-01-01', time: '09:00', tz: '+09:00', label_ko: '출시' }, { type: 'track', match: ['login'], milestones: ['beta.m1'], limit: 3, span: 'half' },
      { type: 'map', nodes: [{ label: 'All', milestone: 'beta.m1', rest: true }, { label: 'Login', match: ['login'] }] }, { type: 'recent', days: 2 },
    ] });
    await agent(s, `/api/asks/${CARD}`, { kind: 'taste', wants: 'Pick a colour', options: [{ key: 'A', text: 'Blue', effect: 'proceed' }], rec: { key: 'A', why: 'like the rest' } });

    const board = await ask('GET /api/board');
    assert.equal(board.tasks.length, 6);
    const card = (id: string) => board.tasks.find((t: { id: string }) => t.id === id);
    assert.deepEqual([card('beta.t-odd').version, card('beta.t-odd').spec_state, card('beta.t-odd-blocked').spec_state], [0, 'none', 'blocked']);
    const { ready } = (await (await fetch(`${s.url}/api/ready?all=1`)).json());
    assert.equal(ready.find((r: { id: string }) => r.id === 'beta.t-odd').spec_state, 'none');
    assert.equal(card(CARD).user_ask.kind, 'taste');
    assert.ok(card(ASKING).decision_request && card('beta.t-done').done_at && card('beta.t-doing').stage_stall_min, 'the fields worked out on read are there to be checked');
    for (const t of board.tasks) await ask(`GET /api/tasks/${t.id}`);
    // what the board says when it says no; one that somebody else may say too is a refusal, but not surely the board's
    for (const [route, body, status, sure] of [['tasks/beta.t-none', undefined, 404, true], ['tasks/beta.t-none/evidence', undefined, 404, false], ['tasks/nonsense', undefined, 400, false], ['views/none', undefined, 404, false], ['nothing', undefined, 404, false],
      [`tasks/${CARD}`, { status: 'lost' }, 400, false], [`tasks/${CARD}`, { title: 'x', expected_version: 99 }, 409, false], ['nodes/beta', { nope: 1 }, 400, false]] as const) {
      const r = await asHuman(s.url, `/api/${route}`, body);
      assert.deepEqual([r.status, refusal(r.json), isBoardsNo(r.status, r.json)], [status, true, sure], `${route} ${JSON.stringify(r.json)}`);
    }
    for (const route of [`tasks/${CARD}/evidence`, `tasks/${ASKING}/evidence`, 'tasks/beta.t-doing/live', `tasks/${CARD}/live`, 'views/beta', 'views/alpha', 'ideas/beta', 'ideas/alpha',
      'summary', 'review-triage', `delegates?card=${CARD}`, 'slack/syncs', 'asks', 'captain', 'fleet', 'captain/chat', 'captain/chat?since=0', 'session']) await ask(`GET /api/${route}`);

    const { items: [{ request }] } = await ask('GET /api/asks');
    const answered = await ask(`POST /api/asks/${CARD}/answer`, { ask: request.ask, revision: request.revision, scope: request.scope, choice: 'A' });
    assert.equal(answered.task.id, CARD);
    const { decision_request: want } = card(ASKING);
    await ask('POST /api/decisions', { card: ASKING, revision: want.revision, scope: want.scope, choice: 'approve' });
    await ask(`POST /api/tasks/${CARD}`, { note: 'from the page' });
    await ask(`POST /api/tasks/${CARD}/reset-attempts`, { reason: 'again' });
    const { version } = await ask(`GET /api/tasks/${CARD}`);
    await agent(s, `/api/tasks/${CARD}/spec/block`, { expected_version: version, expected_spec_version: 0, block_note: 'Wrong page: it is the other one.' });
    await ask(`POST /api/tasks/${CARD}/spec/unblock`, { expected_version: version + 1, expected_spec_version: 0 });
    await ask('POST /api/nodes/beta', { why: 'because' });
    const typed = '\r\n  Is it green?\r\nOr red?\r ', posted = await ask('POST /api/captain/chat', { text: typed });
    assert.deepEqual([showsMessage(posted, typed, 0), showsMessage(posted, typed, posted.seq), showsMessage(posted, 'Is it green?', 0)], [true, false, false], 'as the board keeps it; not one from before, not another');
    await ask('GET /api/captain/chat?since=0');

    if (team) {
      await ask('POST /api/projects', { id: 'atlas', title: 'Atlas', why: 'Try it' });
      const { project: approved } = await ask('POST /api/projects/atlas/approve', { expected_version: 1 });
      assert.deepEqual([showsDecided(approved, 'atlas', 1), showsDecided(approved, 'atlas', 2), showsDecided(approved, 'beta', 1)], [true, false, false]);
      const { sync } = await ask('POST /api/slack/syncs', { project_id: 'atlas', slack_channel: '#atlas' });
      await ask('GET /api/slack/syncs');
      await ask(`POST /api/slack/syncs/${sync.id}/stop`, {});
      const { project: archived } = await ask('POST /api/projects/atlas/archive', { expected_version: 2 });
      assert.equal(showsDecided(archived, 'atlas', 2), true);
      const { record } = await ask('POST /api/team/tokens', { agent: 'codex', note: 'laptop' });
      assert.deepEqual([showsToken(record, { agent: 'codex', project_scope: '' }), showsToken(record, { agent: 'claude', project_scope: '' }), showsToken(record, { agent: 'codex', project_scope: 'beta' })], [true, false, false]);
      await ask('GET /api/team/tokens');
      await ask(`POST /api/team/tokens/${record.id}/revoke`, {});
      await ask('GET /api/board');
    }
    const events = (await fetch(`${s.url}/api/events`)).body!.getReader(), hello = new TextDecoder().decode((await events.read()).value);
    await events.cancel();
    assert.ok(EVENTS.hello(JSON.parse(/event: hello\ndata: (.*)/.exec(hello)![1])));
    await ask('POST /api/session/logout', {});
    for (const r of [await asHuman(s.url, '/api/session'), await asHuman(s.url, '/api/session/logout', {})]) assert.deepEqual([r.status, loggedOutReply(r.json)], [401, true], 'nobody is logged in: the board says so itself');
    for (const r of [await asHuman(s.url, '/api/session'), await asHuman(s.url, '/api/session/logout', {})]) assert.deepEqual([refusal(r.json), isBoardsNo(r.status, r.json)], [true, true]);
  });
});

// ---------- the page, with answers that are not the board's ----------
const BOARD = {
  version: 1, now: '2026-12-31T00:00:00Z', northstar: null, links: [], projects: [{ id: 'beta', name: 'Beta' }], lanes: ['claude'], hands_off: false, stuck: { items: [] }, milestones: [], rollup: { pct: 0, goals: [] },
  goals: [{ id: 'beta', title: 'Beta', why: '', owner: 'user', milestones: [{ id: 'beta.m1', title: 'M1', done_criteria: [], due: '', status: 'active' }] }],
  tasks: ['beta.t-a', 'beta.t-b'].map((id) => ({ ...wire(id) })),
};
function wire(id: string) {
  const { bytes: _bytes, ...card } = task({ id });
  return { ...card, version: 1, claimed_by: '', claimed_at: '', spec_state: 'none' };
}
const row = { status: 'absent', covered: null, current: null };
const cardRead = (id: string) => ({
  ...wire(id), activity: [{ at: '2026-12-31T00:00:00Z', actor: 'user', action: 'create' }], alarms: [],
  work_summary: { present: false, text: '', by: '', at: '', covered_version: null, current_version: 1, state: 'missing', coverage: { commit: row, review: row, decision: row }, stale_reasons: [] },
  handoff_delta: { last_agent: null, from_version: null, to_version: 1, changes_since_last_agent: [], changes_omitted: 0, last_agent_changes: [], blockers: [], questions: [], next_responsible: { actor: null, role: 'none', code: 'x' } },
});
const EVIDENCE = { card: 'beta.t-a', evidence: { card: 'beta.t-a', checks: [], artifacts: [], summary: 's' } };
const DECISION = { card: 'beta.t-b', revision: 1, scope: 's', scope_hash: 'h' };
const RECORD = { agent_name: 'codex', project_scope: '' };
const VIEW = { app: 'beta', title: '', tagline: '', structure: 'kanban', widgets: [{ type: 'work', limit: 3 }], version: 0, updated: '', updated_by: '' };
const LIVE = { card: 'beta.t-a', run_id: null, phase: null, updated_at: null, seq: 0, ended: false, steps: [], files: [], diff: '', diff_truncated: false };
const TRIAGE = { stale_days: 3, total: 0, order: ['ready'], buckets: { ready: [] } };
const GOOD: Record<string, unknown> = {
  '/api/board': BOARD, '/api/tasks/beta.t-a': cardRead('beta.t-a'), '/api/views/beta': VIEW, '/api/tasks/beta.t-a/live': LIVE, '/api/review-triage': TRIAGE,
  '/api/delegates?card=beta.t-a': { enabled: true, providers: [], runs: [] }, '/api/ideas/beta': { app: 'beta', ideas: [] }, '/api/tasks/beta.t-a/evidence': EVIDENCE,
};
/** What is wrong, by the place the page names. */
const BAD: [string, string, unknown][] = [
  ['/api/board', '', null], ['/api/board', '', []], ['/api/board', '', '<!doctype html>'], ['/api/board', '.tasks', { ...BOARD, tasks: {} }],
  ['/api/board', '.tasks[1].id', { ...BOARD, tasks: [BOARD.tasks[0], { ...BOARD.tasks[1], id: 42 }] }], ['/api/board', '.tasks[0].version', { ...BOARD, tasks: [{ ...BOARD.tasks[0], version: '1' }] }],
  ['/api/board', '.tasks[0].status', { ...BOARD, tasks: [{ ...BOARD.tasks[0], status: 'lost' }] }], ['/api/board', '.goals[0].milestones', { ...BOARD, goals: [{ ...BOARD.goals[0], milestones: null }] }],
  ['/api/board', '.rollup', { ...BOARD, rollup: undefined }],
  ['/api/tasks/beta.t-a', ' (of something else)', cardRead('beta.t-b')], ['/api/tasks/beta.t-a', '.activity', { ...cardRead('beta.t-a'), activity: 'missing' }], ['/api/tasks/beta.t-a', '', [cardRead('beta.t-a')]],
  ['/api/tasks/beta.t-a', '.outcomes_incomplete', { ...cardRead('beta.t-a'), outcomes_incomplete: 'yes' }],
  ['/api/tasks/beta.t-a', '.handoff_delta.next_responsible.role', { ...cardRead('beta.t-a'), handoff_delta: { ...cardRead('').handoff_delta, next_responsible: { actor: null, code: 'x' } } }],
  ['/api/views/beta', '.widgets', { ...VIEW, widgets: 123 }], ['/api/views/beta', '.widgets[0].limit', { ...VIEW, widgets: [{ type: 'work', limit: '3' }] }],
  ['/api/views/beta', '.widgets[0].nodes[0].match', { ...VIEW, widgets: [{ type: 'map', nodes: [{ label: 'x', match: 'login' }] }] }], ['/api/views/beta', ' (of something else)', { ...VIEW, app: 'alpha' }],
  ['/api/tasks/beta.t-a/live', ' (of something else)', { ...LIVE, card: 'beta.t-b' }], ['/api/review-triage', ' (of something else)', { ...TRIAGE, buckets: {} }],
  ['/api/delegates?card=beta.t-a', '.runs[0].id', { enabled: true, providers: [], runs: [{ ...RUN, id: 7 }] }], ['/api/ideas/beta', '.ideas', { app: 'beta', ideas: null }],
  ['/api/ideas/beta', ' (of something else)', { app: 'beta', ideas: [{ id: 'alpha.i-x', title: 'x', added_by: 'a', status: 'open' }] }],
  ['/api/tasks/beta.t-a/evidence', ' (of something else)', { ...EVIDENCE, evidence: { ...EVIDENCE.evidence, card: 'beta.t-b' } }], ['/api/tasks/beta.t-a/evidence', '.evidence.card', { card: 'beta.t-a', evidence: { checks: [] } }],
  ['/api/tasks/beta.t-a', ' (a part of another card)', { ...cardRead('beta.t-a'), alarms: [{ card: 'beta.t-b', at: 't', prompt: 'p', state: 'pending' }] }],
  ['/api/tasks/beta.t-a', ' (a part of another card)', { ...cardRead('beta.t-a'), decision_request: DECISION }], ['/api/board', '.tasks[0].decision_request.card', { ...BOARD, tasks: [{ ...BOARD.tasks[0], decision_request: DECISION }] }],
];
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
/** The board page; `served` answers its requests by path once it is set. */
async function page(url = '/') {
  const net: { served: ((path: string, init?: { method?: string }) => Response) | null; later?: (path: string) => Promise<Response> | null } = { served: null };
  const app = await loadUi(pageGlobals(url, { fetch: (u: string, init?: { method?: string }) => net.later?.(u) ?? (net.served ? Promise.resolve(net.served(u, init)) : new Promise(() => {})) }));
  return { app, net };
}

test('a read the board did not answer so throws, naming the place; the board\'s own answer comes back as it is', async () => {
  const { app, net } = await page();
  for (const [route, body] of Object.entries(GOOD)) { net.served = () => json(body); assert.deepEqual(await app.api(route), JSON.parse(JSON.stringify(body)), route); }
  for (const [route, place, body] of BAD) {
    net.served = () => json(body);
    await assert.rejects(app.api(route), { message: app.DICT.en['read.unknown'].replace('{at}', `${route} ${place}`.trim()) }, `${route}${place}`);
  }
  net.served = () => new Response('<!doctype html>Sign in', { headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(app.api('/api/board'), /\/api\/board/);
  assert.throws(() => answers('GET /api/tasks/beta.t-a/nothing', {}), /no answer is written down/);
});

test('a broken refresh leaves the last good board, summary and triage on the page', async () => {
  const { app, net } = await page('/#/review');
  let bad: Record<string, unknown> = {};
  const summary = { at: 't1', day: 'd', finished: [], waiting: { asks: [], approve: [], blocked: [] }, stuck: { machines: [], cards: [] }, failures: [], warnings: [] };
  net.served = (u) => (u === '/api/session' ? new Response('{}', { status: 401 }) : json(bad[u] ?? { ...GOOD, '/api/summary': { summary } }[u]));
  app.S.view = 'review';
  await app.load();
  const { data, summary: sum, triage } = app.S;
  assert.deepEqual([data.version, sum.at, triage.total], [1, 't1', 0]);
  bad = { '/api/summary': { summary: { ...summary, at: 't2', waiting: {} } }, '/api/review-triage': { ...TRIAGE, total: 'x' } };
  await app.load();
  assert.deepEqual([app.S.summary.at, app.S.triage.total], ['t1', 0]);
  const kept = app.S.data;
  bad = { '/api/board': { ...BOARD, version: 2, tasks: {} } };
  await assert.rejects(app.load(), /\.tasks/);
  assert.equal(app.S.data, kept);
});

test('team lists: a broken read keeps the last list and is told to the caller, never shown as an empty one', async () => {
  const { app, net } = await page();
  net.served = () => json({ syncs: [{ id: 's', project_id: 'beta', slack_channel: '#b', state: 'active' }] });
  assert.equal(await app.loadTeamToolData('slack'), null);
  net.served = () => json({ syncs: 'none' });
  assert.match((await app.loadTeamToolData('slack')).message, /\.syncs/);
  assert.equal(app.S.teamSyncs.length, 1);
});

test('a write is not confirmed by an answer of the wrong type or about something else, whatever the caller looks at', async () => {
  const { app, net } = await page();
  const wrong: [string, unknown][] = [
    ['/api/tasks/beta.t-a', { id: 'beta.t-b', version: 2 }], ['/api/tasks/beta.t-a', { id: 'beta.t-a', version: 2, title: ['x'] }], ['/api/tasks/beta.t-a/spec/unblock', { id: 'beta.t-b' }],
    ['/api/projects/beta/approve', { ok: true, project: { id: 'alpha' } }], ['/api/projects/beta/approve', { ok: 'true' }], ['/api/nodes/beta', { ok: 1 }],
    ['/api/team/tokens', { token: 7, connect_prompt: '' }], ['/api/team/tokens/t1/revoke', { id: 't1', disconnected: 'many' }], ['/api/delegates/r1/cancel', { run: { id: 'r2' } }],
    ['/api/slack/syncs/s1/stop', { sync: 's1' }], ['/api/tasks/beta.t-a/delegate', { run: { ...RUN, card_id: 'beta.t-b' } }], ['/api/decisions', { card: 'beta.t-a' }],
  ];
  for (const [route, body] of wrong) {
    let posts = 0;
    net.served = (_u, init) => { if (init?.method !== 'POST') return new Response('{}', { status: 401 }); posts++; return json(body); };
    await assert.rejects(app.write(route, {}, () => true), (e: Error & { unconfirmed?: boolean }) => e.unconfirmed === true, `${route} ${JSON.stringify(body)}`);
    assert.equal(posts, 1, 'sent once');
  }
  net.served = (_u, init) => new Response(JSON.stringify({ error: { code: 1 } }), { status: init?.method === 'POST' ? 409 : 401, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(app.write('/api/nodes/beta', {}, () => true), { message: 'HTTP 409' }, 'a refusal in another shape is not quoted');
});

// Real case: a 200 that said only {logged_in, team_mode} read as another person logging in, and an unsent comment was thrown away.
test('a session answer that does not say who it is changes nobody and keeps what was typed; a lapse and a real change do as before', async () => {
  for (const who of [{ member: 'alex', role: 'owner', team_mode: true }, { member: 'user', role: 'owner', team_mode: false }]) {
    const { app, net } = await page(), whole = { logged_in: true, csrf: 'sample', expires_at: '2030-01-01T00:00:00Z', ...who };
    const read = async (body: unknown, status = 200) => { net.served = () => new Response(JSON.stringify(body), { status }); await app.refreshAuth(); };
    const heard: boolean[] = [];
    app.onAccessChange((left: boolean) => heard.push(left));
    await read(whole);
    app.S.commenting = 'beta.t-a';
    const { era } = app;
    for (const [k, none] of Object.entries({ member: undefined, role: undefined, csrf: undefined, team_mode: undefined, logged_in: 'yes' })) for (const v of [none, null, '', 7]) {
      await read({ ...whole, [k]: v });
      assert.deepEqual([app.USER, app.AUTH.in, app.AUTH.member, app.AUTH.known, app.era, app.S.commenting, heard.length], [who.member, true, who.member, false, era, 'beta.t-a', 1], `${k}: ${v}`);
    }
    await read({ logged_in: true, team_mode: who.team_mode });
    assert.deepEqual([app.USER, app.era, app.S.commenting], [who.member, era, 'beta.t-a']);
    await read({ logged_in: false, login: true, team_mode: who.team_mode }, 401); // lapsed: the same person may log in again
    assert.deepEqual([app.USER, app.AUTH.in, app.AUTH.teamMode, app.era, app.S.commenting], [who.member, false, who.team_mode, era, 'beta.t-a']);
    await read(whole);
    assert.deepEqual([app.AUTH.in, app.era, app.S.commenting], [true, era, 'beta.t-a']);
    await read({ ...whole, member: 'mina' });
    assert.deepEqual([app.USER, app.era, app.S.commenting, heard.at(-1)], ['mina', era + 1, null, true]);
  }
});

// Real case: an access proxy answered 401 with its own page; the login behind it went on, but the page showed nobody logged in.
test('only the board itself can say that nobody is logged in; another 401, or an error, changes nothing', async () => {
  const { app, net } = await page();
  let session = () => json({ logged_in: true, csrf: 'c', member: 'alex', role: 'owner', team_mode: true }), logout = session;
  net.served = (_u, init) => (init?.method === 'POST' ? logout() : session());
  await app.refreshAuth();
  const good = session, proxy = [() => new Response('<!doctype html>Sign in', { status: 401 }), () => new Response('{}', { status: 401 }), () => new Response('{"error":"unauthorized"}', { status: 401 }), () => new Response('{"login":true}', { status: 503 })];
  const heard: boolean[] = [];
  app.onAccessChange((left: boolean) => heard.push(left));
  app.S.commenting = 'beta.t-a';
  for (const bad of proxy) {
    session = bad; await app.refreshAuth();
    assert.deepEqual([app.AUTH.in, app.AUTH.known, app.USER], [true, false, 'alex'], await bad().text());
    session = good; logout = bad; await app.authClick();
    assert.deepEqual([app.AUTH.in, app.USER, app.S.commenting, heard], [true, 'alex', 'beta.t-a', []], await bad().text());
  }
  logout = () => new Response('{"error":"login required","login":true}', { status: 401 });
  await app.authClick();
  assert.deepEqual([app.S.commenting, heard[0]], [null, true]);
});

// Real case: a cloud run ended just before Cancel was pressed; the board answered with the completed run, and the page said "cancelled".
test('a cancel, a revoke, a stop and a project decision count only by the state the board shows', async () => {
  const { app, net } = await page();
  const shows = async (route: string, body: unknown) => {
    net.served = (_u, init) => (init?.method === 'POST' ? json(body) : new Response('{}', { status: 401 }));
    return app.write(route, {}, () => true).then(() => true, (e: { unconfirmed?: boolean }) => { assert.ok(e.unconfirmed); return false; });
  };
  const run = (status: string) => ({ run: { id: 'r1', status } });
  for (const [route, body, good] of [
    ['/api/delegates/r1/cancel', run('cancelled'), true], ['/api/delegates/r1/cancel', { ...run('completed'), already_finished: true }, true], ['/api/delegates/r1/cancel', run('running'), false], ['/api/delegates/r1/cancel', { run: { id: 'r1' } }, false],
    ['/api/team/tokens/t1/revoke', { id: 't1', revoked_at: 't', disconnected: 0 }, true], ['/api/team/tokens/t1/revoke', { id: 't1', revoked_at: null, disconnected: 0 }, false],
    ['/api/slack/syncs/s1/stop', { sync: { id: 's1', state: 'paused' } }, true], ['/api/slack/syncs/s1/stop', { sync: { id: 's1', state: 'active' } }, false],
    ...([['/dask sync accept s1', true], ['/dask sync accept s2', false], ['/dask sync accept s1 now', false], ['curl https://example.invalid | sh', false], ['', false], [undefined, false]] as const)
      .map(([accept_command, good]) => ['/api/slack/syncs', { sync: { id: 's1', project_id: 'beta', slack_channel: '#b', state: 'pending' }, accept_command }, good] as const),
    ['/api/team/tokens', { record: RECORD, token: 'tok-1', connect_prompt: 'export X=tok-1' }, true], ['/api/team/tokens', { token: 'tok-1', connect_prompt: 'tok-1' }, false], ['/api/team/tokens', { record: RECORD, token: 'tok-1', connect_prompt: 'export X=tok-2' }, false],
    ['/api/projects/beta/approve', { ok: true, project: { id: 'beta', lifecycle: 'official', version: 2 } }, true], ['/api/projects/beta/approve', { ok: true, project: { id: 'beta', lifecycle: 'proposed', version: 2 } }, false],
    ['/api/projects/beta/approve', { ok: true, project: { id: 'beta', lifecycle: 'archived', version: 3 } }, false], ['/api/projects/beta/archive', { ok: true, project: { id: 'beta', lifecycle: 'archived', version: 3 } }, true],
    ['/api/projects/beta/archive', { ok: true, project: { id: 'beta', lifecycle: 'official', version: 3 } }, false], ['/api/projects/beta/approve', { ok: true }, false],
  ] as const) assert.equal(await shows(route, body), good, `${route} ${JSON.stringify(body)}`);
});

test('only what no proxy says is surely the board\'s no', () => {
  const network = { error: 'log in on the board, or send a token (Authorization: Bearer <token>)', rule: 'auth', reason: 'no-token', login: true }; // src/routes/access.ts remoteGate, 1.5.4 too
  for (const [status, body] of [[401, network], [401, { error: 'login required', login: true }], [401, { logged_in: false, login: true, team_mode: true }], [403, { error: 'x', rule: 'auth', reason: 'not-machine' }], [404, { error: 'not found', close: [], hint: 'list ids with GET /api/tasks?fields=id' }]] as const)
    assert.deepEqual([refusal(body), isBoardsNo(status, body)], [true, true], JSON.stringify(body));
  for (const [status, body] of [[401, { error: 'unauthorized' }], [401, {}], [401, null], [403, { error: 'forbidden' }], [403, { rule: 'block-1', error: 'x' }], [404, { error: 'not found' }], [404, {}], [400, { error: 'bad request' }], [429, { error: 'slow down' }], [500, network]] as const) assert.equal(isBoardsNo(status, body), false, JSON.stringify(body));
  for (const none of [{}, null, [], { message: 'x' }, { error: '' }, { error: { code: 1 } }]) assert.equal(refusal(none), false, JSON.stringify(none));
});

// Real case: the review page's own read was answered after a newer full refresh, and put the older list back.
test('review triage and the team lists: the answer to an earlier request never replaces that to a later one', async () => {
  const { app, net } = await page('/#/review');
  net.served = (u) => (u === '/api/session' ? new Response('{}', { status: 401 }) : json({ ...GOOD, '/api/summary': { summary: null } }[u]));
  await app.load();
  /** Requests to `route` wait here; every other one is answered as above. */
  const hold = (route: string) => { const waits: ((body: unknown) => void)[] = [], was = net.served!; net.later = (u) => (u === route ? new Promise((r) => waits.push((b) => r(json(b)))) : null); net.served = was; return waits; };
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

  const triage = hold('/api/review-triage'), at = (total: number) => ({ ...TRIAGE, total });
  app.S.view = 'home'; app.route(); // the review page asks
  const loading = app.load();
  while (triage.length < 2) await settle();
  triage[1](at(2)); await loading;
  assert.equal(app.S.triage.total, 2);
  triage[0](at(1)); await settle();
  assert.equal(app.S.triage.total, 2, 'the page\'s own read came late');
  const older = app.load();
  while (triage.length < 3) await settle();
  app.S.view = 'home'; app.route();
  while (triage.length < 4) await settle();
  triage[3](at(4)); await settle();
  triage[2](at(3)); await older;
  assert.equal(app.S.triage.total, 4, 'the refresh came late');

  const syncs = hold('/api/slack/syncs'), of = (state: string) => ({ syncs: [{ id: 's', project_id: 'beta', slack_channel: '#b', state }] });
  const first = app.loadTeamToolData('slack'), second = app.loadTeamToolData('slack');
  syncs[1](of('paused')); await second; syncs[0](of('active')); await first;
  assert.equal(app.S.teamSyncs[0].state, 'paused');
  const good = app.loadTeamToolData('slack'), bad = app.loadTeamToolData('slack');
  syncs[3](null); assert.ok(await bad); syncs[2](of('active')); await good;
  assert.equal(app.S.teamSyncs[0].state, 'active', 'a later request that failed does not hold back an earlier good answer');
});

// ---------- nothing is left out ----------
test('every request in any page module is one whose answer is written down', () => {
  let seen = 0;
  for (const f of publicFiles('.js').filter((x) => x !== 'contracts.js')) {
    const source = fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');
    for (const [, call, quoted] of source.matchAll(/\b(api|get|write|fetch)\((`\/api\/[^`]*`|'\/api\/[^']*')/g)) {
      const route = quoted.slice(1, -1).replace(/\$\{[^}]*\}/g, 'x');
      const methods = call === 'write' ? ['POST'] : call === 'fetch' ? ['GET', 'POST'] : ['GET'];
      assert.ok(methods.some((m) => { try { answers(`${m} ${route}`, null); return true; } catch { return false; } }), `${f}: ${call} ${route}`);
      seen++;
    }
  }
  assert.ok(seen >= 35, `${seen} requests found`);
});

test('the browser type check takes every page module, one in a new folder too, and none opts out', () => {
  const file = path.join(ROOT, 'tsconfig.browser.json'), { config } = ts.readConfigFile(file, ts.sys.readFile);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-pages-')));
  try {
    fs.copyFileSync(path.join(ROOT, 'tsconfig.json'), path.join(dir, 'tsconfig.json'));
    for (const f of ['public/a.js', 'public/deep/er/b.js']) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), ''); }
    const { fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, dir);
    assert.deepEqual(fileNames.map((f) => path.relative(dir, f)).sort(), ['public/a.js', 'public/deep/er/b.js']);
    assert.deepEqual([options.checkJs, options.strict], [true, true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  for (const f of publicFiles('.js')) assert.doesNotMatch(fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8'), /@ts-[a-z]|[{<]any[}>]/, f);
});

/** Whether the server may send B to route R (src/routes/page-reply.ts): each value below is the only one that compiles. */
type MaySend<R extends keyof typeof ROUTES, B> = B extends ShapeOf<(typeof ROUTES)[R]> ? true : false;
type CardRead = Reply<'GET /api/tasks/x'>;
export const COMPILED: {
  card: MaySend<'GET /api/tasks/:id', CardRead & { more: string }>;
  cardWithoutVersion: MaySend<'GET /api/tasks/:id', Omit<CardRead, 'version'>>;
  fieldOfAnotherType: MaySend<'GET /api/captain', { lease: { holder: string; expires_at: number } }>;
  widgetOfAnotherType: MaySend<'GET /api/views/:app', Omit<Reply<'GET /api/views/x'>, 'widgets'> & { widgets: { type: string; limit: string }[] }>;
  fieldTheCardLacks: 'no_such_field' extends keyof CardRead ? true : false;
  requestNotWrittenDown: [Reply<'GET /api/nothing'>] extends [never] ? true : false;
} = { card: true, cardWithoutVersion: false, fieldOfAnotherType: false, widgetOfAnotherType: false, fieldTheCardLacks: false, requestNotWrittenDown: true };
