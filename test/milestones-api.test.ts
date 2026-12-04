// Milestones and API: checkable done criteria (warn by default, enforce by config), milestone progress
// (GET /api/milestones, /api/board, the daily summary), adding milestones and projects over the API (git and sqlite
// store), the card `project` field, and the agent-facing read fixes (id hints, unknown goal 400, /api/ index, MCP
// read-only mode).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import YAML from 'yaml';
import { task, tempRepo } from './helpers.ts';
import { serve } from './state-support.ts';
import { cardCriterionWarning, criteriaHealth, criteriaOf, criterionProblem, milestoneCriteriaCheck, milestoneLines, milestonesView } from '../src/lib/milestones.ts';
import { addGoal, addMilestone, nodeAddTest } from '../src/lib/node-add.ts';
import { closeIds } from '../src/lib/task-reads.ts';
import { buildSummary } from '../src/lib/summary.ts';
import { rollup } from '../src/lib/rollup.ts';
import { loadBoard } from '../src/lib/load.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const GOOD = ['Login survives an app restart (e2e login-persist passes)', 'The export opens in under 2 seconds for 1000 cards'];
const readGoal = (root: string, g: string) => YAML.parse(fs.readFileSync(path.join(root, 'data/goals', `${g}.yaml`), 'utf8'));
const git = (root: string, ...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
const get = async (url: string) => { const r = await fetch(url); return { status: r.status, json: await r.json() as any }; };

test('criteria: wishes, placeholders, bare links and short lines are weak; checkable sentences pass', () => {
  for (const weak of ['', 'works', 'is better', 'TBD', 'Improve the user experience', 'see docs/plan.md', 'https://example.com/spec', 'UX 개선'])
    assert.ok(criterionProblem(weak), `weak: "${weak}"`);
  for (const ok of [...GOOD, 'The first card is done', 'Improve load time to under 200 ms on the board page'])
    assert.equal(criterionProblem(ok), null, ok);
  assert.equal(criteriaHealth(GOOD).state, 'ok');
  assert.equal(criteriaHealth([GOOD[0], 'works']).state, 'weak');
  assert.equal(criteriaHealth(['works']).state, 'none');
  assert.equal(criteriaHealth([]).state, 'none');
  assert.deepEqual(criteriaOf('## Context\ncriterion: 2\n- criteria: 1, #3\ncriterion: 9', 3), [1, 2, 3]);
  // warn returns the warnings; enforce refuses; an edit of an old weak milestone that sends no criteria is not checked
  assert.ok(milestoneCriteriaCheck('warn', 'beta.m9', null, { status: 'planned', done_criteria: ['works'] }, true).length);
  assert.throws(() => milestoneCriteriaCheck('enforce', 'beta.m9', null, { status: 'planned', done_criteria: ['works'] }, true), (e: any) => e.status === 400 && e.data.rule === 'milestone-criteria');
  assert.deepEqual(milestoneCriteriaCheck('enforce', 'beta.m1', { status: 'active', done_criteria: ['a'] }, { status: 'active', done_criteria: ['a'] }, false), []);
  assert.deepEqual(milestoneCriteriaCheck('enforce', 'beta.m1', { status: 'active', done_criteria: ['a'] }, { status: 'done', done_criteria: ['a'] }, true), []);
  assert.throws(() => milestoneCriteriaCheck('enforce', 'beta.m2', { status: 'planned', done_criteria: [] }, { status: 'active', done_criteria: [] }, false));
});

test('card criterion: a build card in a milestone with checkable criteria is told to name one; fixes and other kinds are not', () => {
  const goals = [{ milestones: [{ id: 'beta.m1', title: 'M1', done_criteria: GOOD, due: '', status: 'active' }] }];
  const t = (o: any) => ({ id: 'beta.t-x', kind: 'impl', status: 'todo', milestone: 'beta.m1', body: '', ...o });
  assert.match(cardCriterionWarning(t({}), goals)!, /criterion: N/);
  assert.equal(cardCriterionWarning(t({ body: 'criterion: 2' }), goals), null);
  assert.equal(cardCriterionWarning(t({ body: 'fix: the export crashed' }), goals), null);
  assert.equal(cardCriterionWarning(t({ kind: 'bug' }), goals), null);
  assert.equal(cardCriterionWarning(t({ milestone: 'beta.m2' }), goals), null);
});

test('milestones view: the roll-up numbers, criteria linked to cards, the summary leads with active milestones', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-a', status: 'done', body: 'criterion: 1' }), task({ id: 'beta.t-b', status: 'doing', body: 'criterion: 2' }), task({ id: 'beta.t-c' })]);
  try {
    const goal = readGoal(root, 'beta'); goal.milestones[0].done_criteria = GOOD;
    fs.writeFileSync(path.join(root, 'data/goals/beta.yaml'), YAML.stringify(goal));
    const b = loadBoard(root);
    const roll = rollup(b);
    const v = milestonesView(b, roll, 'warn');
    const m = v.goals.find((g) => g.id === 'beta')!.milestones[0];
    const r = roll.goals.find((g) => g.id === 'beta')!.milestones[0];
    assert.deepEqual([m.pct, m.done, m.total, m.late], [r.pct, r.done, r.total, r.late], 'the roll-up numbers, not a second count');
    assert.deepEqual(m.criteria.map((c) => [c.n, c.state, c.cards]), [[1, 'met', ['beta.t-a']], [2, 'doing', ['beta.t-b']]]);
    assert.equal(m.criteria_met, 1);
    assert.deepEqual(m.criteria_warnings, []);
    assert.deepEqual(m.unlinked, ['beta.t-c']);
    const weak = v.goals.find((g) => g.id === 'alpha')!.milestones[0];
    assert.equal(weak.criteria_state, 'none');
    assert.ok(weak.criteria_warnings.length, 'criteria ["a"] carry the red flag');
    const lines = milestoneLines(v);
    assert.match(lines[0], /^Milestones: \d+ active/);
    assert.ok(lines.some((l) => /beta · M1: 1\/3 cards done \(33\.3%\) · criteria 1\/2 met · 2 open · ! 1 card\(s\) name no criterion/.test(l)), lines.join('\n'));
    const s = buildSummary({ now: new Date(), since: new Date(Date.now() - 86_400_000), tasks: [], machines: [], stale: [], outcomes: [], warnings: [], milestones: v });
    assert.match(s.text.split('\n')[1], /^Milestones: /, 'the summary text leads with the milestones');
  } finally { cleanup(); }
});

test('closeIds: same-goal near misses first', () => {
  assert.deepEqual(closeIds('beta.t-smpx', ['alpha.t-smpl', 'beta.t-smp', 'beta.t-other-thing', 'beta.t-smpl']), ['beta.t-smp', 'beta.t-smpl']);
  assert.deepEqual(closeIds('beta.t-zzzzzzzz', ['beta.t-smpl']), []);
});

test('addMilestone and addGoal on the git store: old milestones kept, bad input refused, odd goal files never overwritten', () => {
  const { root, cleanup } = tempRepo();
  try {
    const before = readGoal(root, 'beta').milestones;
    const r = addMilestone(root, 'beta', { id: 'beta.m3', title: 'Third', done_criteria: ['works'] }, 'tester');
    assert.equal(r.id, 'beta.m3');
    assert.ok(r.criteria_warnings.length, 'warn mode: written with a warning');
    assert.deepEqual(readGoal(root, 'beta').milestones, [...before, { id: 'beta.m3', title: 'Third', done_criteria: ['works'], due: '', status: 'planned' }]);
    assert.match(git(root, 'log', '-1', '--format=%s'), /^tester: beta\.m3 milestone added/);
    assert.equal(git(root, 'status', '--porcelain'), '');
    const bad: [string, unknown, number][] = [
      ['beta', { id: 'beta.m3', title: 'Again' }, 409], ['beta', { id: 'alpha.m9', title: 'Other goal' }, 400], ['beta', { id: 'beta.x', title: 'Bad id' }, 400],
      ['beta', { id: 'beta.m4', title: '' }, 400], ['beta', { id: 'beta.m4', title: 'T', status: 'soon' }, 400], ['beta', { id: 'beta.m4', title: 'T', due: '2026-02-31' }, 400],
      ['beta', { id: 'beta.m4', title: 'T', done_criteria: 'one' }, 400], ['beta', { id: 'beta.m4', title: 'T', owner: 'x' }, 400], ['nope', { id: 'nope.m1', title: 'T' }, 404],
      ['beta', [], 400], ['Bad Goal', { id: 'beta.m4', title: 'T' }, 400],
    ];
    for (const [g, body, status] of bad) assert.throws(() => addMilestone(root, g, body, 'tester'), (e: any) => e.status === status, `${g} ${JSON.stringify(body)} -> ${status}`);
    assert.throws(() => addMilestone(root, 'beta', { id: 'beta.m4', title: 'T', done_criteria: ['works'] }, 'tester', 'enforce'), (e: any) => e.status === 400 && e.data.rule === 'milestone-criteria');
    assert.equal(readGoal(root, 'beta').milestones.length, 3, 'nothing written by a refused add');
    // A goal file whose milestones are a map, or an alias, is refused and left as it was.
    for (const text of ['id: gamma\nparent: north\ntitle: g\nwhy: ""\nowner: o\nmilestones: {a: 1}\n',
      'id: gamma\nparent: north\ntitle: g\nwhy: ""\nowner: o\nx: &ms\n  - {id: gamma.m1, title: M1, done_criteria: [], due: "", status: active}\nmilestones: *ms\n']) {
      fs.writeFileSync(path.join(root, 'data/goals/gamma.yaml'), text); git(root, 'commit', '-qam', 'odd gamma');
      assert.throws(() => addMilestone(root, 'gamma', { id: 'gamma.m7', title: 'T', done_criteria: GOOD }, 'tester'), (e: any) => e.status === 409);
      assert.equal(fs.readFileSync(path.join(root, 'data/goals/gamma.yaml'), 'utf8'), text);
    }
    // An old goal file with an empty `milestones:` takes its first milestone (review pass 1).
    fs.writeFileSync(path.join(root, 'data/goals/gamma.yaml'), 'id: gamma\nparent: north\ntitle: g\nwhy: ""\nowner: o\nmilestones:\n'); git(root, 'commit', '-qam', 'empty gamma');
    addMilestone(root, 'gamma', { id: 'gamma.m7', title: 'T', done_criteria: GOOD }, 'tester');
    assert.deepEqual(readGoal(root, 'gamma').milestones.map((m: any) => m.id), ['gamma.m7']);
    // One criterion per entry: a multi-line entry is refused (its number would not match a stored line).
    assert.throws(() => addMilestone(root, 'gamma', { id: 'gamma.m8', title: 'T', done_criteria: [`${GOOD[0]}\n${GOOD[1]}`] }, 'tester'), (e: any) => e.status === 400);
    // A goal file changed between the read and the write is refused (409), not overwritten.
    nodeAddTest.afterRead = () => fs.appendFileSync(path.join(root, 'data/goals/delta.yaml'), '# hand edit\n');
    try { assert.throws(() => addMilestone(root, 'delta', { id: 'delta.m3', title: 'T', done_criteria: GOOD }, 'tester'), (e: any) => e.status === 409); }
    finally { nodeAddTest.afterRead = undefined; }
    assert.match(fs.readFileSync(path.join(root, 'data/goals/delta.yaml'), 'utf8'), /# hand edit/);
    assert.equal(readGoal(root, 'delta').milestones.length, 2);
    // A new goal: its file, with the first milestone; an existing one or a file that appears meanwhile is refused.
    const g = addGoal(root, { id: 'zeta', title: 'Zeta', why: 'A new project', milestone: { id: 'zeta.m1', title: 'First', done_criteria: GOOD } }, 'tester');
    assert.deepEqual(g, { id: 'zeta', criteria_warnings: [] });
    assert.deepEqual(readGoal(root, 'zeta'), { id: 'zeta', parent: 'north', title: 'Zeta', why: 'A new project', owner: 'user', milestones: [{ id: 'zeta.m1', title: 'First', done_criteria: GOOD, due: '', status: 'active' }] });
    for (const [body, status] of [[{ id: 'zeta', title: 'Z', milestone: { id: 'zeta.m1', title: 'F' } }, 409], [{ id: 'eta', title: 'E' }, 400],
      [{ id: 'eta', title: 'E', milestone: { id: 'zeta.m2', title: 'F' } }, 400], [{ id: 'north', title: 'N', milestone: { id: 'north.m1', title: 'F' } }, 400],
      [{ id: 'eta', title: 'E', repo: 'not a url', milestone: { id: 'eta.m1', title: 'F' } }, 400], [{ id: 'eta', title: 'E', extra: 1, milestone: { id: 'eta.m1', title: 'F' } }, 400]] as [unknown, number][])
      assert.throws(() => addGoal(root, body, 'tester'), (e: any) => e.status === status, JSON.stringify(body));
    nodeAddTest.afterRead = () => fs.writeFileSync(path.join(root, 'data/goals/theta.yaml'), 'id: theta\n');
    try { assert.throws(() => addGoal(root, { id: 'theta', title: 'T', milestone: { id: 'theta.m1', title: 'F', done_criteria: GOOD } }, 'tester'), (e: any) => e.status === 409); }
    finally { nodeAddTest.afterRead = undefined; }
    assert.equal(fs.readFileSync(path.join(root, 'data/goals/theta.yaml'), 'utf8'), 'id: theta\n');
  } finally { cleanup(); }
});

test('HTTP (git store): add milestones and a project, criteria warnings, /api/milestones, project field, read fixes', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-smpl' })]);
  const s = await serve(root);
  try {
    // two adds at once: both land, nothing lost
    const [a, b] = await Promise.all([s.post('/api/nodes/beta/milestones', { id: 'beta.m3', title: 'Third', done_criteria: GOOD }), s.post('/api/nodes/beta/milestones', { id: 'beta.m4', title: 'Fourth', done_criteria: ['works'] })]);
    assert.equal(a.status, 201, await a.clone().text()); assert.equal(b.status, 201);
    assert.deepEqual((await a.json()).criteria_warnings, []);
    assert.ok((await b.json()).criteria_warnings.length);
    assert.deepEqual(readGoal(root, 'beta').milestones.map((m: any) => m.id), ['beta.m1', 'beta.m2', 'beta.m3', 'beta.m4']);
    assert.equal((await s.post('/api/nodes/beta/milestones', { id: 'beta.m3', title: 'Dup' })).status, 409);
    // a new project, then a card in it
    const g = await s.post('/api/nodes', { id: 'zeta', title: 'Zeta', milestone: { id: 'zeta.m1', title: 'First', done_criteria: GOOD } });
    assert.equal(g.status, 201, await g.clone().text());
    const c = await s.post('/api/tasks', { goal: 'zeta', title: 'First zeta card', body: '## Context\nx\n' });
    assert.equal(c.status, 201, await c.clone().text());
    const cj = await c.json();
    assert.equal(cj.milestone, 'zeta.m1');
    assert.ok(cj.warnings.some((w: string) => /criterion: N/.test(w)), 'the build card is told to name its criterion');
    // milestone edit: weak criteria come back as a warning, the write lands
    const e = await s.post('/api/nodes/beta.m1', { done_criteria: ['is better'] });
    assert.equal(e.status, 200);
    assert.ok((await e.json()).criteria_warnings.length);
    assert.deepEqual(readGoal(root, 'beta').milestones[0].done_criteria, ['is better']);
    // GET /api/milestones and the board's copy; unknown goal is a 400
    const ms = await get(`${s.url}/api/milestones?goal=beta`);
    assert.equal(ms.status, 200);
    assert.deepEqual(ms.json.goals.map((x: any) => x.id), ['beta']);
    assert.equal(ms.json.criteria_mode, 'warn');
    const m1 = ms.json.goals[0].milestones.find((m: any) => m.id === 'beta.m1');
    assert.ok(m1.criteria_warnings.length);
    const board = (await get(`${s.url}/api/board`)).json;
    const rolled = board.rollup.goals.find((x: any) => x.id === 'beta').milestones.find((m: any) => m.id === 'beta.m1');
    assert.equal(board.milestones.find((x: any) => x.id === 'beta').milestones.find((m: any) => m.id === 'beta.m1').pct, rolled.pct);
    assert.ok(board.goals.some((x: any) => x.id === 'zeta'));
    const unk = await get(`${s.url}/api/milestones?goal=nope`);
    assert.equal(unk.status, 400); assert.ok(unk.json.goals.includes('beta'));
    // card project: create, filter, slim, update, clear, bad values
    const p = await s.post('/api/tasks', { goal: 'beta', title: 'Canvas card', project: '  Canvas   A ', body: '## Context\nx\n' });
    assert.equal(p.status, 201, await p.clone().text());
    const pid = (await p.json()).id;
    assert.equal((await get(`${s.url}/api/tasks/${pid}`)).json.project, 'Canvas A');
    assert.deepEqual((await get(`${s.url}/api/tasks?project=Canvas%20A`)).json.map((t: any) => t.id), [pid]);
    const comma = await s.post('/api/tasks', { goal: 'beta', title: 'Comma card', project: 'Canvas, Web', body: '## Context\nx\n' });
    assert.equal(comma.status, 201);
    assert.deepEqual((await get(`${s.url}/api/tasks?project=${encodeURIComponent('Canvas, Web')}`)).json.map((t: any) => t.id), [(await comma.json()).id], 'a project name with a comma is found whole');
    assert.equal((await get(`${s.url}/api/tasks?fields=slim&goal=beta`)).json.find((t: any) => t.id === pid).project, 'Canvas A');
    assert.equal((await s.post(`/api/tasks/${pid}`, { project: 'Canvas B' })).status, 200);
    assert.equal((await get(`${s.url}/api/tasks/${pid}`)).json.project, 'Canvas B');
    for (const bad of ['x'.repeat(61), 'two\nlines', 7]) assert.equal((await s.post(`/api/tasks/${pid}`, { project: bad })).status, 400, String(bad));
    assert.equal((await s.post('/api/tasks', { goal: 'beta', title: 'Bad project', project: 'a\nb' })).status, 400);
    assert.equal((await s.post(`/api/tasks/${pid}`, { project: '' })).status, 200);
    assert.equal((await get(`${s.url}/api/tasks/${pid}`)).json.project, undefined);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'data/tasks/beta', `${pid.split('.')[1]}.md`), 'utf8'), /^project:/m, 'a cleared project leaves no key');
    // read fixes: id hints, unknown goal 400, the route index
    const nf = await get(`${s.url}/api/tasks/beta.t-smpx`);
    assert.equal(nf.status, 404); assert.deepEqual(nf.json.close, ['beta.t-smpl']); assert.match(nf.json.hint, /GET \/api\/tasks/);
    const bid = await get(`${s.url}/api/tasks/not-an-id`);
    assert.equal(bid.status, 400); assert.match(bid.json.expected, /<goal>\.t-<slug>/);
    const ug = await get(`${s.url}/api/tasks?goal=nope`);
    assert.equal(ug.status, 400); assert.ok(ug.json.goals.includes('beta'));
    assert.equal((await get(`${s.url}/api/tasks?goal=beta`)).status, 200);
    for (const r of ['/api/', '/api']) {
      const idx = await get(s.url + r);
      assert.equal(idx.status, 200);
      assert.ok(idx.json.routes.some((x: any) => x.path === '/api/milestones') && idx.json.routes.some((x: any) => x.path === '/api/nodes/<goal>/milestones'));
    }
    assert.equal(git(root, 'status', '--porcelain', '--', 'data/goals'), '');
  } finally { await s.stop(); cleanup(); }
});

test('HTTP: milestones.criteria enforce refuses weak criteria (add, edit, new project); old weak milestones still edit', async () => {
  const { root, cleanup } = tempRepo();
  const s = await serve(root, {}, undefined, { milestones: { criteria: 'enforce' } });
  try {
    const r = await s.post('/api/nodes/beta/milestones', { id: 'beta.m3', title: 'Third', done_criteria: ['works'] });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).rule, 'milestone-criteria');
    assert.equal((await s.post('/api/nodes', { id: 'zeta', title: 'Z', milestone: { id: 'zeta.m1', title: 'F' } })).status, 400);
    assert.ok(!fs.existsSync(path.join(root, 'data/goals/zeta.yaml')));
    assert.equal((await s.post('/api/nodes/beta.m1', { done_criteria: ['better'] })).status, 400);
    assert.equal((await s.post('/api/nodes/beta.m1', { title: 'Renamed' })).status, 200, 'a title edit of an old weak milestone goes through');
    assert.equal((await s.post('/api/nodes/beta.m2', { status: 'active' })).status, 400, 'turning active needs checkable criteria');
    assert.equal((await s.post('/api/nodes/beta/milestones', { id: 'beta.m3', title: 'Third', done_criteria: GOOD })).status, 201);
    assert.equal((await get(`${s.url}/api/milestones`)).json.criteria_mode, 'enforce');
  } finally { await s.stop(); cleanup(); }
});

test('HTTP (sqlite store): add a milestone and a project; a restart reads them back; the data repo is untouched', async () => {
  const { root, cleanup } = tempRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-ms-store-'));
  const db = path.join(dir, 'board.db');
  const cfg = path.join(dir, 'config.json');
  const port = 20000 + Math.floor(Math.random() * 20000);
  fs.writeFileSync(cfg, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, store: { mode: 'sqlite', sqlite_path: db } }));
  const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];
  const imp = spawnSync(NODE[0], [...NODE.slice(1), path.join(ROOT, 'bin/board-store.ts'), 'import', '--root', root], { encoding: 'utf8', env: { ...process.env, DASKS_CONFIG: cfg } });
  assert.equal(imp.status, 0, imp.stderr);
  const url = `http://127.0.0.1:${port}`;
  const start = async (): Promise<ChildProcess> => {
    const proc = spawn(NODE[0], [...NODE.slice(1), path.join(ROOT, 'src/server.ts')], { env: { ...process.env, DASKS_ROOT: root, DASKS_CONFIG: cfg, DASKS_PORT: '' }, stdio: 'ignore' });
    for (let i = 0; i < 300; i++) { try { if ((await fetch(url + '/api/health')).ok) return proc; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    proc.kill(); throw new Error('server did not start');
  };
  const stop = (p: ChildProcess) => new Promise<void>((r) => { if (p.exitCode !== null) return r(); p.once('exit', () => r()); p.kill(); });
  const post = (p: string, body: unknown) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'tester' }, body: JSON.stringify(body) });
  const head = git(root, 'rev-parse', 'HEAD');
  try {
    let proc = await start();
    try {
      const [a, b] = await Promise.all([post('/api/nodes/beta/milestones', { id: 'beta.m3', title: 'Third', done_criteria: GOOD }), post('/api/nodes/beta/milestones', { id: 'beta.m4', title: 'Fourth', done_criteria: GOOD })]);
      assert.equal(a.status, 201, await a.clone().text()); assert.equal(b.status, 201, await b.clone().text());
      const g = await post('/api/nodes', { id: 'zeta', title: 'Zeta', milestone: { id: 'zeta.m1', title: 'First', done_criteria: GOOD } });
      assert.equal(g.status, 201, await g.clone().text());
      assert.equal((await post('/api/nodes', { id: 'zeta', title: 'Again', milestone: { id: 'zeta.m1', title: 'F', done_criteria: GOOD } })).status, 409);
      assert.equal((await post('/api/tasks', { goal: 'zeta', title: 'In the store', project: 'Store A', body: '## Context\nx\n' })).status, 201);
    } finally { await stop(proc); }
    proc = await start();
    try {
      const board = (await get(`${url}/api/board`)).json;
      assert.deepEqual(board.goals.find((x: any) => x.id === 'beta').milestones.map((m: any) => m.id), ['beta.m1', 'beta.m2', 'beta.m3', 'beta.m4']);
      assert.deepEqual(board.goals.find((x: any) => x.id === 'zeta').milestones.map((m: any) => m.id), ['zeta.m1']);
      assert.equal(board.tasks.find((t: any) => t.goal === 'zeta').project, 'Store A');
    } finally { await stop(proc); }
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    assert.ok(!fs.existsSync(path.join(root, 'data/goals/zeta.yaml')), 'the new goal lives in the store only');
  } finally { cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('MCP read-only mode lists and runs only the read tools', async () => {
  const run = (env: Record<string, string>, msgs: unknown[]) => spawnSync(process.execPath, [path.join(ROOT, 'mcp/dasks-mcp.mjs')], {
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, DASKS_URL: 'http://127.0.0.1:9', DASKS_ACTOR: 'tester@laptop', ...env },
  }).stdout.trim().split('\n').map((l) => JSON.parse(l));
  const [full] = run({}, [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }]);
  const [ro, call] = run({ DASKS_MCP_READONLY: '1' }, [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_task', arguments: { app: 'beta', title: 'x' } } }]);
  const names = ro.result.tools.map((t: any) => t.name);
  assert.ok(names.includes('list_milestones') && names.includes('get_task'));
  assert.ok(!names.includes('create_task') && !names.includes('add_milestone'));
  assert.ok(ro.result.tools.every((t: any) => t.annotations?.readOnlyHint === true));
  assert.ok(full.result.tools.length > ro.result.tools.length);
  assert.ok(full.result.tools.some((t: any) => t.name === 'add_milestone'));
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /read-only/);
});
