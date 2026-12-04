// Card stage: a structured `stage` field with server-stamped stage_at/stage_by, the holder's alive beat, and
// stage_stall_min computed at read time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyStage, normStage, stageStall, STAGE_STALL_MIN } from '../src/lib/stage.ts';
import { STAGES } from '../src/lib/schema.ts';
import { readActivity } from '../src/lib/collab.ts';
import { updateTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';
import { serve } from './state-support.ts';

const CARD = 'beta.t-stage';
const ME = 'human-claude@laptop';
const status = (fn: () => unknown) => { try { fn(); return 0; } catch (e: any) { return e.status ?? -1; } };
const PR = 'https://github.com/example-org/demo/pull/9';
const CTX = { what: 'a PR', why: 'built', do: 'review it', rec: 'merge', after: 'done' };

test('the stage list has no deploy stages; normStage takes only those or ""', () => {
  assert.deepEqual([...STAGES], ['claimed', 'building', 'pr-open', 'reviewing', 'waiting-ci', 'merging', 'merged']);
  assert.equal(normStage('building'), 'building');
  assert.equal(normStage(''), '');
  assert.equal(status(() => normStage('deploying')), 400);
  assert.equal(STAGE_STALL_MIN, 60);
});

test('stage moves: a claim sets claimed, the holder moves it, others may only say merged; todo/cancelled clear it', () => {
  const { root, cleanup } = tempRepo([task({ id: CARD, status: 'todo' })]);
  try {
    const now = new Date('2026-11-20T10:00:00Z');
    let t = updateTask(root, CARD, {}, ME, { claim: { op: 'claim', who: ME }, now });
    assert.equal(t.stage, 'claimed'); assert.equal(t.stage_by, ME); assert.equal(Date.parse(t.stage_at ?? ''), now.getTime());
    t = updateTask(root, CARD, { stage: 'building' }, ME, { now: new Date('2026-11-20T10:05:00Z') });
    assert.equal(t.stage, 'building');
    const at = t.stage_at;
    // the same stage again is no move: stage_at stays
    t = updateTask(root, CARD, { stage: 'building', now: 'still building' }, ME, { now: new Date('2026-11-20T10:30:00Z') });
    assert.equal(t.stage_at, at, 'stage_at moves only on a real change');
    assert.equal(status(() => updateTask(root, CARD, { stage: 'reviewing' }, 'codex@laptop', {})), 409, 'a work stage is the holder\'s');
    assert.equal(status(() => updateTask(root, CARD, { stage: 'nope' }, ME, {})), 400);
    // a move to review with a PR is pr-open, set by the board
    t = updateTask(root, CARD, { status: 'review', pr: PR, pr_summary: 'adds it' }, ME, { context: CTX });
    assert.equal(t.stage, 'pr-open');
    // any move to done clears a pre-merge stage (the PR was not seen merged)
    t = updateTask(root, CARD, { status: 'done', result: `merged ${PR}` }, 'user', {});
    assert.equal(t.stage ?? '', '', JSON.stringify(t));
    assert.equal(t.stage_at ?? '', '');
    // a move to done whose PR the board saw merged sets merged
    updateTask(root, CARD, { status: 'review' }, 'user', { reopen: true, context: CTX });
    t = updateTask(root, CARD, { status: 'done', result: `merged ${PR}` }, 'user', { prMerged: (pr) => pr === PR });
    assert.equal(t.stage, 'merged'); assert.equal(t.stage_by, 'user');
    assert.equal(status(() => updateTask(root, CARD, { stage: 'building' }, ME, {})), 409, 'a done card takes only merged');
    // cancelled clears it
    t = updateTask(root, CARD, { status: 'cancelled' }, 'user', {});
    assert.equal(t.stage ?? '', '');
  } finally { cleanup(); }
});

test('the captain or a merger may set merged on a card someone else holds', () => {
  const { root, cleanup } = tempRepo([task({ id: CARD, status: 'review', claimed_by: ME, claimed_at: '2026-11-20T10:00:00Z', pr: PR, stage: 'pr-open', stage_at: '2026-11-20T10:00:00Z', stage_by: ME } as any)]);
  try {
    const t = updateTask(root, CARD, { stage: 'merged' }, 'captain@mini', {});
    assert.equal(t.stage, 'merged'); assert.equal(t.stage_by, 'captain@mini');
  } finally { cleanup(); }
});

test('stageStall: over the threshold in one stage on a claimed doing/review card, else null', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const base = { status: 'doing', claimed_by: ME, stage: 'building', stage_at: '2026-11-20T10:30:00Z' } as any;
  assert.equal(stageStall(base, now), 90);
  assert.equal(stageStall({ ...base, stage_at: '2026-11-20T11:30:00Z' }, now), null);
  assert.equal(stageStall({ ...base, claimed_by: '' }, now), null);
  assert.equal(stageStall({ ...base, status: 'todo' }, now), null);
  assert.equal(stageStall({ ...base, status: 'review' }, now), 90);
  assert.equal(stageStall({ ...base, stage: '' }, now), null);
  assert.equal(stageStall(base, now, 120), null, 'the threshold is a setting');
  void applyStage;
});

test('server: the alive beat renews the claim with no activity row and never moves stage_at; stall shows at read', async () => {
  const repo = tempRepo([task({ id: CARD, status: 'doing', claimed_by: ME, claimed_at: '2026-11-20T10:00:00Z', stage: 'building', stage_at: '2026-11-20T10:00:00Z', stage_by: ME } as any)]);
  const s = await serve(repo.root, {}, undefined, { stage: { stall_min: 30 } });
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as any });
  const req = (method: string, route: string, body?: unknown, actor = ME) => fetch(s.url + route, { method, headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }).then(json);
  try {
    const before = (await req('GET', `/api/tasks/${CARD}`)).body;
    assert.ok(before.stage_stall_min > 30, JSON.stringify(before));
    assert.equal(Date.parse(before.holder_seen), Date.parse('2026-11-20T10:00:00Z'), 'the holder\'s last sign of life rides along');
    const list = (await req('GET', '/api/tasks')).body;
    assert.ok(list.find((x: any) => x.id === CARD).stage_stall_min > 30, 'the list carries it too');
    const board = (await req('GET', '/api/board')).body;
    assert.ok(board.tasks.find((x: any) => x.id === CARD).stage_stall_min > 30, 'and the board');
    const rows = readActivity(repo.root, CARD).length;
    assert.equal((await req('POST', `/api/tasks/${CARD}/alive`, {}, 'codex@laptop')).status, 409, 'only the holder beats');
    assert.equal((await req('POST', `/api/tasks/${CARD}/alive`, { stage: 'x' })).status, 400);
    const beat = await req('POST', `/api/tasks/${CARD}/alive`, {});
    assert.equal(beat.status, 200, JSON.stringify(beat.body));
    assert.ok(Date.now() - Date.parse(beat.body.claim_seen) < 60_000);
    assert.equal(readActivity(repo.root, CARD).length, rows, 'no activity row');
    const after = (await req('GET', `/api/tasks/${CARD}`)).body;
    assert.equal(after.stage_at, before.stage_at, 'alive never moves stage_at');
    assert.equal(after.updated, before.updated, 'alive is not progress');
    assert.ok(after.stage_stall_min > 30, 'alive but stuck still shows the stall');
  } finally { await s.stop(); repo.cleanup(); }
});
