// The two decisions behind a recorded outcome, on plain values: which run it belongs to (src/lib/outcome-run.ts) and where it takes the
// card (src/lib/outcome-move.ts). The routes and what is stored are in outcome*.test.ts, retry-cap.test.ts and hands-off.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type OutcomeInput, type OutcomeRecord } from '../src/lib/outcome-history.ts';
import { decideMove, movedContext, movedFields, type MoveFacts } from '../src/lib/outcome-move.ts';
import { resolveRun } from '../src/lib/outcome-run.ts';
import { type Task } from '../src/lib/schema.ts';
import { task } from './helpers.ts';

const CARD = 'beta.t-smpl', LOG = ['run/x.log'];
const input = (over: Partial<OutcomeInput> = {}): OutcomeInput => ({ state: 'failed', note: 'it broke', evidence: LOG, ...over });
const running = (over: Partial<Task> = {}) => task({ status: 'doing', run_id: 'r2', attempt: '2', started_at: '2026-12-01T10:00:00+09:00', claimed_by: 'runner@mini', version: '5', ...over });
const stored = (over: Partial<OutcomeRecord> = {}): OutcomeRecord => ({ ...input(), id: CARD, job: 'job-2', run_id: 'r2', attempt: 2, at: '2026-12-01T11:00:00+09:00', actor: 'runner@mini', version: 6, response: task({ status: 'todo' }), ...over });
const resolve = (i: OutcomeInput, card: Task, outcomes: OutcomeRecord[] = [], missingOnly = false, owner?: string) => resolveRun(i, card, { outcomes, cardOfJob: () => owner }, missingOnly);
const refusal = (rule: string) => ({ status: 409, data: { rule } });

test('an outcome belongs to the current run: by its id, or by the job of the open claim', () => {
  assert.deepEqual(resolve(input({ run_id: 'r2', attempt: 2, job: 'job-2' }), running()), { run: { job: 'job-2', run_id: 'r2', attempt: 2 } });
  assert.deepEqual(resolve(input(), running()), { run: { job: `${CARD}:r2`, run_id: 'r2', attempt: 2 } }, 'no job: the run names it');
  for (const old of [{ run_id: 'r1' }, { run_id: 'r2', attempt: 1 }]) assert.throws(() => resolve(input(old), running()), refusal('stale-outcome'));
  const claimed = running({ body: '\nclaim: #job-1 open\nclaim: #job-1 closed\nclaim: #job-2 open\n' });
  assert.throws(() => resolve(input({ job: 'job-1' }), claimed), refusal('stale-outcome'), 'a late write of an older job');
  assert.ok('run' in resolve(input({ job: 'job-2' }), claimed));
  assert.throws(() => resolve(input(), task({ reset_epoch: '1' })), refusal('stale-outcome'), 'attempts were reset: no run to bind to');
  assert.throws(() => resolve(input({ job: 'job-2' }), running(), [], false, 'beta.t-other'), refusal('outcome-job'));
});

test('a run has one outcome: the same again is answered with the first, another is refused, a question replaces only the launcher\'s own', () => {
  const first = stored(), again = input({ run_id: 'r2', attempt: 2, job: 'job-2' }), question = input({ state: 'needs-spec', note: 'which format?', run_id: 'r2', attempt: 2 });
  assert.deepEqual(resolve(again, running(), [first]), { answer: first.response });
  assert.throws(() => resolve({ ...again, note: 'other words' }, running(), [first]), refusal('outcome-conflict'));
  assert.deepEqual(resolve({ ...again, note: 'other words' }, running(), [first], true), { answer: first.response }, 'outcome-or-fail asks only whether there is one');
  assert.throws(() => resolve(question, running(), [first]), refusal('outcome-conflict'), 'an agent\'s own outcome stays');
  assert.ok('run' in resolve(question, running(), [stored({ fallback: true })]));
});

test('a card without a run: the job is its version, used again only for a lost reply', () => {
  const card = (version: number) => task({ version: String(version) }), first = stored({ job: `${CARD}:version-1`, run_id: `implicit:${CARD}:version-1`, attempt: 1, version: 2 });
  const run = (version: number, attempt: number) => ({ run: { job: `${CARD}:version-${version}`, run_id: `implicit:${CARD}:version-${version}`, attempt } });
  assert.deepEqual(resolve(input(), card(1)), run(1, 1));
  assert.deepEqual(resolve(input(), card(2), [first]), { answer: first.response });
  assert.deepEqual(resolve(input({ note: 'other words' }), card(2), [first]), run(2, 2));
  assert.deepEqual(resolve(input(), card(4), [first]), run(4, 2), 'edited since');
  assert.deepEqual(resolve(input(), card(4), [first], true), { answer: first.response }, 'outcome-or-fail: later edits do not matter');
});

test('a closed card: outcome-or-fail writes nothing, and a new outcome must name the current run and attempt', () => {
  const done = running({ status: 'done' });
  assert.deepEqual(resolve(input({ run_id: 'gone' }), done, [], true), { answer: done });
  assert.deepEqual(resolve(input(), done, [stored()], true), { answer: stored().response });
  for (const vague of [{}, { job: 'job-2' }, { run_id: 'r2' }]) assert.throws(() => resolve(input(vague), done), refusal('stale-outcome'));
  assert.ok('run' in resolve(input({ run_id: 'r2', attempt: 2 }), done));
});

const facts = (over: Partial<MoveFacts> = {}): MoveFacts => ({ input: input(), card: running(), jobEnd: null, runs: { failed: 0, caused: 0, infra: 0 }, caps: { retry_cap: 2, quota_retry_cap: 3, infra_retry_cap: 2 }, handsOff: false, hasLiveAsk: false, ...over });
const went = (over: Partial<MoveFacts>) => { const m = decideMove(facts(over)); return [m.status, m.lane ?? '', m.nextOwner, m.route, m.state]; };

test('each cause counts toward its own cap, and an infra cap is the owner\'s to fix', () => {
  const quota = input({ cause: 'quota' }), infra = input({ cause: 'infra' }), capped = ['blocked-on-user', 'failed-terminal', 'beta-lead', 'failed-terminal', 'failed'];
  assert.deepEqual(went({}), ['todo', '', 'fix', 'fix', 'failed']);
  assert.deepEqual(went({ input: quota, runs: { failed: 1, caused: 1, infra: 9 } }), ['todo', '', 'retry', 'retry', 'failed']);
  assert.deepEqual(went({ runs: { failed: 1, caused: 0, infra: 0 } }), capped);
  assert.deepEqual(went({ input: quota, runs: { failed: 0, caused: 2, infra: 0 } }), capped);
  assert.deepEqual(went({ input: infra, runs: { failed: 2, caused: 0, infra: 0 } }), capped, 'a cap lowered since holds for any failure');
  assert.deepEqual(went({ input: infra, runs: { failed: 0, caused: 0, infra: 1 } }), ['todo', 'spec-rework', 'beta-lead', 'spec-rework', 'needs-spec']);
  assert.match(decideMove(facts({ runs: { failed: 1, caused: 0, infra: 0 } })).reason, /^retry cap reached after 2 failed runs/);
});

test('a question reaches the user only when it is a real one, and in hands-off mode only when it is personal', () => {
  const ask = (note: string, over: Partial<MoveFacts> = {}) => went({ input: input({ state: 'needs-user', note, evidence: [] }), ...over });
  const parked = ['blocked-on-user', '', 'beta-lead', 'needs-user', 'needs-user'], rework = ['todo', 'spec-rework', 'beta-lead', 'spec-rework', 'needs-spec'];
  assert.deepEqual(ask('approve the merge'), parked);
  assert.deepEqual(ask('npm install failed'), ['todo', '', 'retry', 'retry', 'failed']);
  assert.deepEqual(ask('which format should it be'), rework);
  assert.deepEqual(ask('which format should it be', { hasLiveAsk: true }), parked);
  assert.deepEqual(ask('approve the merge', { handsOff: true }), rework);
  assert.deepEqual(ask('pay the invoice', { handsOff: true }), parked);
  const card = running({ status: 'review' }), said = input({ state: 'needs-user', note: 'approve the merge', evidence: [] }), move = decideMove(facts({ input: said, card, handsOff: true }));
  assert.deepEqual([move.staysInReview, movedContext(card, move), movedFields(said, card, move)], [true, undefined, { next_owner: 'reviewer', needs_user: '', result: 'approve the merge' }], 'the captain\'s review goes on');
});

test('a status that is kept: the outcome changes the result and nothing of where the card is', () => {
  const card = running({ status: 'done', pr: 'https://github.com/a/b/pull/1', pr_summary: '' });
  for (const state of ['failed', 'needs-user', 'needs-spec', 'needs-review'] as const) {
    const said = input({ state, note: 'late words' }), move = decideMove(facts({ input: said, card, runs: { failed: 9, caused: 9, infra: 9 } }));
    assert.deepEqual([move.kept, move.status, movedFields(said, card, move)], ['closed', 'done', { result: 'late words\nrun/x.log', pr_summary: 'late words' }], state);
  }
  // The run's job end moved the card first. Only a question may still move it, and only from where that job end left it.
  const spec = input({ state: 'needs-spec', note: 'which format?' }), left = running({ status: 'todo', claimed_by: '' }), kept = (over: Partial<MoveFacts>) => decideMove(facts({ card: left, jobEnd: { to: 'todo' }, ...over })).kept;
  assert.equal(kept({}), 'job-end');
  assert.equal(kept({ input: spec }), null);
  for (const over of [{ jobEnd: { to: 'review' } }, { jobEnd: {} }, { card: running({ status: 'todo' }) }]) assert.equal(kept({ input: spec, ...over }), 'job-end');
});
