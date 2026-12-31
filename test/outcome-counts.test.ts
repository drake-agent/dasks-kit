// Counting a card's failed runs: what counts for which cap, and that one decision reads the stored outcomes once.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { assertRetryAllowed, causedRuns, countRuns, failedRuns, infraRuns, ledgerRel, type OutcomeRecord, retryAllowed } from '../src/lib/outcome-history.ts';
import { recordOutcome } from '../src/lib/outcome.ts';
import { HttpError, readTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';

const ID = 'beta.t-count', OTHER = 'beta.t-other';
const row = (o: Partial<OutcomeRecord>): OutcomeRecord => ({ id: ID, job: 'j', actor: 'a', at: '2026-01-01T00:00:00Z', version: 1, state: 'failed', note: 'n', evidence: [], ...o });

test('each failed run counts once, for the cap of its cause and only in its reset epoch', () => {
  const rows = [
    row({ job: 'a', run_id: 'r1' }), row({ job: 'b', run_id: 'r1' }), row({ job: 'c', run_id: 'r2' }),
    row({ job: 'old' }), row({ job: 'old', run_id: '' }), row({ job: 'old', run_id: 'implicit:old' }), // one run, as three kits stored it
    row({ job: 'd', run_id: 'r3', cause: 'quota' }), row({ job: 'e', run_id: 'r3', cause: 'rate-limit' }), row({ job: 'f', run_id: 'r4', cause: 'rate-limit' }),
    row({ job: 'g', run_id: 'r5', cause: 'infra' }), row({ job: 'h', run_id: 'r6', state: 'needs-user', as_state: 'failed', as_cause: 'infra' }), row({ job: 'i', run_id: 'r7', cause: 'infra', as_state: 'needs-spec', as_cause: 'infra' }),
    row({ job: 'k', run_id: 'r1', cause: 'quota' }), // the same run under another cause counts there too
    row({ job: 'l', run_id: 'r8', state: 'done' }), row({ job: 'm', run_id: 'r9', state: 'needs-spec' }), row({ job: 'n', run_id: 'r10', as_state: 'needs-spec' }), row({ job: 'o', run_id: 'r11', reset_epoch: 1 }),
  ];
  const before = structuredClone(rows);
  assert.deepEqual(countRuns(rows, {}), { failed: 3, caused: 3, infra: 3 });
  assert.deepEqual(countRuns([...rows].reverse(), { reset_epoch: '0' }), { failed: 3, caused: 3, infra: 3 }, 'in any order');
  assert.deepEqual(countRuns(rows, { reset_epoch: '1' }), { failed: 1, caused: 0, infra: 0 });
  assert.deepEqual(countRuns([], {}), { failed: 0, caused: 0, infra: 0 });
  assert.deepEqual(rows, before);
});

/** How often each file of data/outcomes is read while `run` runs, and what it returned or threw. */
function reads(t: TestContext, root: string, run: () => unknown) {
  const dir = path.join(root, 'data/outcomes') + path.sep, seen: Record<string, number> = {}, real = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real>) => { const f = String(a[0]); if (f.startsWith(dir)) seen[path.basename(f)] = (seen[path.basename(f)] ?? 0) + 1; return real(...a); });
  try { return { value: run(), seen }; } finally { mock.mock.restore(); }
}

// Real case: every recorded outcome read and checked all stored outcomes of the board four times over, a claim three times.
test('recording an outcome and deciding on a retry each read every stored outcome once', (t) => {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing' }), task({ id: OTHER, status: 'doing' })]);
  try {
    const failed = (id: string, job: string, more = {}) => recordOutcome(root, id, { job, state: 'failed', note: 'test failed', evidence: [], ...more }, 'job-runner');
    failed(ID, 'job-1'); failed(ID, 'job-2', { cause: 'quota' }); failed(OTHER, 'job-3');
    const once = (...jobs: string[]) => Object.fromEntries(jobs.map((j) => [path.basename(ledgerRel(j)), 1]));
    const stored = once('job-1', 'job-2', 'job-3');

    const allowed = reads(t, root, () => retryAllowed(root, readTask(root, ID)));
    assert.deepEqual([allowed.value, allowed.seen], [true, stored]);
    const recorded = reads(t, root, () => failed(ID, 'job-4', { cause: 'infra' }));
    const { [path.basename(ledgerRel('job-4'))]: _new, ...earlier } = recorded.seen;
    assert.deepEqual(earlier, stored);

    const now = readTask(root, ID);
    assert.deepEqual([failedRuns(root, now), causedRuns(root, now), infraRuns(root, now)], [1, 1, 1], 'the counts are of what was just stored');
  } finally { cleanup(); }
});

test('a damaged outcome, of any card, still stops a decision; a card in the terminal lane is refused without reading', (t) => {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing' }), task({ id: OTHER, status: 'doing' })]);
  try {
    recordOutcome(root, OTHER, { job: 'job-1', state: 'failed', note: 'test failed', evidence: [] }, 'job-runner');
    fs.writeFileSync(path.join(root, ledgerRel('job-1')), '{"id":');
    const card = readTask(root, ID), damaged = (e: unknown) => e instanceof HttpError && e.status === 503 && /is damaged/.test(e.message);
    for (const count of [failedRuns, causedRuns, infraRuns, retryAllowed, assertRetryAllowed]) assert.throws(() => count(root, card), damaged, count.name);
    assert.throws(() => recordOutcome(root, ID, { job: 'job-2', state: 'failed', note: 'n', evidence: [] }, 'job-runner'), damaged);
    const terminal = reads(t, root, () => retryAllowed(root, { ...card, lane: 'failed-terminal' }));
    assert.deepEqual([terminal.value, terminal.seen], [false, {}]);
  } finally { cleanup(); }
});
