// What the kit makes of values nobody vouches for: replies of another board version, damaged files and rows, odd throws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { alarmParker } from '../src/lib/alarm-park.ts';
import { type BoardCall, cardReply, cardsReply, readyReply, refusalOf, rowsIn, specHead, specReply } from '../src/lib/board-replies.ts';
import { check } from '../src/lib/check.ts';
import { loadConfig } from '../src/lib/config.ts';
import { goalFrom, loadBoard } from '../src/lib/load.ts';
import { closeSuperseded, fileRethink } from '../src/lib/rethink.ts';
import { storedPasses } from '../src/lib/run-review.ts';
import { DEFAULT_RUNNER_POLICY, policyReply } from '../src/lib/runner-config.ts';
import { readParkKey } from '../src/lib/skip-park.ts';
import { closeSyncDb, dueOutbox, enqueueOutbox, listChannelSyncs, requestChannelSync } from '../src/lib/sync-store.ts';
import { codeOf, messageOf, outputOf, statusOf } from '../src/lib/unknown.ts';
import { tempRepo } from './helpers.ts';

const NOT_OBJECTS = [null, undefined, '', '<html>', 7, true, []];
const answers = (reply: unknown): BoardCall => async () => reply;

test('a thrown value of any kind has a message, and a code or status only of the right type', () => {
  assert.equal(messageOf(new Error('no room')), 'no room');
  assert.deepEqual(['plain', null, undefined, 7, { message: 3 }].map(messageOf), ['plain', 'null', 'undefined', '7', '[object Object]']);
  let missing: unknown;
  try { fs.readFileSync('/no/such/file'); } catch (e) { missing = e; }
  assert.equal(codeOf(missing), 'ENOENT');
  assert.deepEqual([codeOf(null), codeOf({ code: 5 }), statusOf('x'), statusOf({ status: '409' }), statusOf({ status: 409 })], [undefined, undefined, undefined, undefined, 409]);
  assert.equal(outputOf(Object.assign(new Error('failed'), { stderr: '', stdout: ' said \n' })), 'said');
  assert.equal(outputOf(new Error('failed')), 'failed');
});

test('a card reply: absent and mistyped fields read as empty, numbers sent as text still count, another shape is null', () => {
  for (const v of NOT_OBJECTS) assert.equal(cardReply(v), null);
  const old = cardReply({ id: 'web.t-a', version: '3', attempt: '2', run_id: null, claimed_by: 5, body: ['x'], spec_review: 'pass' })!;
  assert.deepEqual([old.id, old.version, old.attempt, old.run_id, old.claimed_by, old.body, old.spec_review], ['web.t-a', 3, 2, '', '5', '', null]);
  assert.equal(cardReply({ version: 'soon' })!.version, 0);
  assert.deepEqual(cardsReply([{ id: 'web.t-a' }]).map((t) => t.id), ['web.t-a']);
  for (const broken of [null, 'x', { title: 'no id' }]) assert.throws(() => cardsReply([{ id: 'web.t-a' }, broken]), /a card without an id/);
  assert.throws(() => cardsReply({ error: 'x' }), /no card list/);
});

test('rows under a name: a list of objects, else an error: a reply without the list does not say there are none', () => {
  assert.deepEqual([rowsIn({ passes: [] }, 'passes'), rowsIn({ passes: [{ pass: 1 }] }, 'passes')], [[], [{ pass: 1 }]]);
  for (const none of [{}, null, { passes: null }]) assert.throws(() => rowsIn(none, 'passes'), /no passes list/);
  assert.throws(() => rowsIn({ passes: [{ pass: 1 }, null] }, 'passes'), /a broken row in its passes list/);
  assert.throws(() => rowsIn({ passes: 'none' }, 'passes'), /no passes list/);
  const [row] = readyReply({ ready: [{ id: 'web.t-a', goal: 'web', pushed: 'x', spec_by: '' }] });
  assert.deepEqual([row.id, row.pushed, row.spec_by, row.spec_state, 'milestone' in row], ['web.t-a', true, null, '', false]);
});

test('a spec reply needs its text; what stands beside it may be missing', () => {
  assert.equal(specReply({ metadata: { version: 2 } }), null);
  assert.deepEqual(specReply({ text: 'x', metadata: { version: 2, by: 'a@m', at: 't' }, section_authors: { acceptance_tests: { by: 'b@m' }, oracle: null } }),
    { text: 'x', version: 2, by: 'a@m', at: 't', testsBy: 'b@m', keyAuthors: ['b@m'] });
  for (const v of NOT_OBJECTS) assert.deepEqual(specHead(v), { version: 0, by: '', at: '', testsBy: '', keyAuthors: [] });
  assert.deepEqual(refusalOf('<html>'), { error: '', rule: '', reasons: [] });
  assert.deepEqual(refusalOf({ error: 'no', rule: 'run', reasons: ['a', 1] }), { error: 'no', rule: 'run', reasons: ['a', '1'] });
});

test('the runner policy: an older board gives none, a bad value gives the default', () => {
  for (const v of [...NOT_OBJECTS, { error: 'not found' }]) assert.equal(policyReply(v), null);
  const policy = policyReply({ hold_import_overlap: false, max_heavy_parallel: 'many', breaker: 'off', host: 'mini', source: 'x' })!;
  assert.deepEqual([policy.hold_import_overlap, policy.max_heavy_parallel, policy.host, policy.source], [false, DEFAULT_RUNNER_POLICY.max_heavy_parallel, 'mini', 'default']);
  assert.deepEqual(policy.breaker, DEFAULT_RUNNER_POLICY.breaker);
});

test('the runner starts, parks and closes nothing on a reply it cannot read', async () => {
  const lines: string[] = [], log = (l: string) => { lines.push(l); };
  assert.equal(await storedPasses({ api: answers({ passes: 'two' }), log }, 'web.t-a'), null, 'unknown passes: no pass may start');
  assert.match(lines.pop()!, /review passes not read/);
  assert.equal(await storedPasses({ api: answers({}), log }, 'web.t-a'), null);
  assert.match(lines.pop()!, /no passes list/);
  assert.deepEqual(await storedPasses({ api: answers({ card: 'web.t-a', passes: [] }), log }, 'web.t-a'), []);
  assert.equal(await readParkKey(answers({ activity: 'none' }), 'web.t-a', new Date().toISOString()), null);
  await assert.rejects(closeSuperseded({ api: answers({ error: 'x' }) }, { view: async () => null, comment: async () => false, close: async () => false }), /no card list/);
  await assert.rejects(fileRethink({ api: answers('<html>') }, 'web.t-a', '', [], 1), /no card for web\.t-a/);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-park-')), 'parked.json');
  try {
    const { park } = alarmParker({
      api: answers({ alarms: { id: 'a-00000000' } }), actor: 'runner@m', machine: 'm', file, log, live: () => new Set(), free: () => 1,
      start: () => assert.fail('nothing to start'), release: async () => assert.fail('nothing to release'), exists: () => true,
    });
    const record = { tool: 'claude', run_id: 'r', attempt: 1, job: 'j', machine: 'm', since: '', deadline: '', log: '', touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0, phase: 'building' } as const;
    assert.equal(await park({ card: 'web.t-a', session: 's', record: { ...record, touches: [] }, title: '' }, 'RESULT: alarm a-00000000'), false);
    assert.match(lines.pop()!, /not parked .*no alarms list/);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test('a goal file with fields of other types is a goal check() can name the faults of', () => {
  const goal = goalFrom({ id: 'web', title: 7, version: 'two', milestones: [{ id: 'web.m1', done_criteria: 'all of it' }, null] }, 'data/goals/web.yaml');
  assert.deepEqual([goal.title, goal.version, goal.milestones.map((m) => m.done_criteria)], ['7', undefined, [null, []]]);
  assert.deepEqual(goalFrom('text', 'f').milestones, []);
  const { root, cleanup } = tempRepo();
  try {
    const f = path.join(root, 'data/goals/beta.yaml');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/done_criteria:\n\s+- a\n/, 'done_criteria: a\n'));
    const board = loadBoard(root);
    assert.deepEqual(board.loadErrors, []);
    assert.match(check(board).errors.map((e) => e.message).join('\n'), /milestone beta\.m1: done_criteria must be a list/);
  } finally { cleanup(); }
});

test('config.json: an empty section is its defaults, a map that is no map is refused', () => {
  const { root, cleanup } = tempRepo();
  const kept = process.env.DASKS_CONFIG;
  delete process.env.DASKS_CONFIG;
  try {
    const load = (doc: unknown) => { fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(doc)); return loadConfig(root); };
    const defaults = load({});
    assert.deepEqual(load({ server: null, team: null, stuck: null }), defaults);
    assert.deepEqual(load({ team: { delegates: { providers: null } } }).team.delegates, defaults.team.delegates);
    assert.throws(() => load({ team: { delegates: { providers: ['x'] } } }), /providers must be a map/);
    assert.throws(() => load({ server: { port: '80' } }), /bad server\.port/);
  } finally {
    if (kept !== undefined) process.env.DASKS_CONFIG = kept;
    cleanup();
  }
});

test('slack-sync.db: a payload that is no object reads as empty; a sync in an unknown state is named, never guessed', () => {
  const { root, cleanup } = tempRepo();
  try {
    const sync = requestChannelSync(root, 'beta', 'C00000001', 'alex');
    assert.equal(sync.state, 'pending');
    const id = enqueueOutbox(root, { kind: 'card_reply', targetChannel: 'C00000001', payload: { text: 'hi' } });
    assert.deepEqual(dueOutbox(root).map((r) => [r.id, r.status, r.payload]), [[id, 'pending', { text: 'hi' }]]);
    closeSyncDb(root);
    const db = new DatabaseSync(path.join(root, 'run', 'slack-sync.db'));
    db.exec("UPDATE sync_outbox SET payload_json = '[1]'; UPDATE channel_syncs SET state = 'waiting'");
    db.close();
    assert.deepEqual(dueOutbox(root).map((r) => r.payload), [{}]);
    assert.throws(() => listChannelSyncs(root), (e: unknown) => messageOf(e).includes(`row ${sync.id} has an unknown state "waiting"`));
  } finally { closeSyncDb(root); cleanup(); }
});
