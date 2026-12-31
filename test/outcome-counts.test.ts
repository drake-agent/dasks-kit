// Counting a card's failed runs: what counts for which cap, and that one decision reads the stored outcomes once.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertRetryAllowed, causedRuns, countRuns, failedRuns, infraRuns, ledgerRel, type OutcomeRecord, retryAllowed, taskOutcomes } from '../src/lib/outcome-history.ts';
import { recordOutcome } from '../src/lib/outcome.ts';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard, commit, importFromDisk, openSqliteBoard, sqliteBoard } from '../src/lib/board-sqlite.ts';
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
  const now = Date.now(); t.mock.method(Date, 'now', () => now); // all just written, however slow this machine is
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

    const card = readTask(root, ID);
    assert.deepEqual([failedRuns(root, card), causedRuns(root, card), infraRuns(root, card)], [1, 1, 1], 'the counts are of what was just stored');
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

/** A board with a failed run of each card, seen from an hour later: its files are long written. */
function settled(t: TestContext) {
  const board = tempRepo([task({ id: ID, status: 'doing' }), task({ id: OTHER, status: 'doing' })]), { root } = board;
  for (const [id, job] of [[ID, 'job-1'], [OTHER, 'job-2']]) recordOutcome(root, id, { job, state: 'failed', note: 'test failed', evidence: [] }, 'job-runner');
  const real = Date.now, later = t.mock.method(Date, 'now', () => real() + 3_600_000);
  const file = (job: string) => path.join(root, ledgerRel(job)), text = (job: string) => fs.readFileSync(file(job), 'utf8');
  return { ...board, later, file, text, card: readTask(root, ID), other: readTask(root, OTHER) };
}

// Real case: a queue of cards is offered over and over: each check read every outcome the board ever stored.
test('on a board that did not change, retry checks of any card read no outcome, and one card\'s outcomes read only its own', (t) => {
  const b = settled(t), of = (...jobs: string[]) => Object.fromEntries(jobs.map((j) => [path.basename(ledgerRel(j)), 1]));
  try {
    assert.deepEqual(reads(t, b.root, () => retryAllowed(b.root, b.card)).seen, of('job-1', 'job-2'), 'the first check');
    for (const card of [b.card, b.other, b.card]) assert.deepEqual(reads(t, b.root, () => [retryAllowed(b.root, card), failedRuns(b.root, card), infraRuns(b.root, card)]), { value: [true, 1, 0], seen: {} });
    const own = reads(t, b.root, () => taskOutcomes(b.root, ID).outcomes);
    assert.deepEqual([own.seen, (own.value as OutcomeRecord[]).map((o) => o.job)], [of('job-1'), ['job-1']]);
    // What a caller does to its records is its own business.
    const [mine] = own.value as OutcomeRecord[]; mine.state = 'done'; mine.evidence.push('x');
    assert.deepEqual([failedRuns(b.root, b.card), taskOutcomes(b.root, ID).outcomes[0].state, taskOutcomes(b.root, ID).outcomes[0].evidence], [1, 'failed', []]);
    // A new outcome reads its own card's, and still knows whose every job is.
    const next = reads(t, b.root, () => recordOutcome(b.root, ID, { job: 'job-3', state: 'failed', note: 'n', evidence: [] }, 'job-runner'));
    assert.equal(next.seen[path.basename(ledgerRel('job-2'))], undefined);
    assert.equal(next.seen[path.basename(ledgerRel('job-1'))], 1);
    assert.throws(() => recordOutcome(b.root, ID, { job: 'job-2', state: 'failed', note: 'n', evidence: [] }, 'job-runner'), (e: unknown) => e instanceof HttpError && e.status === 409 && /job belongs to another card/.test(e.message));
    assert.equal(failedRuns(b.root, b.card), 2);
  } finally { b.cleanup(); }
});

// Real case: a person repairs or breaks a record by hand, or git checks out another version of it.
test('an outcome changed from outside is seen at once: the same size and time, replaced, deleted, made again, or damaged', (t) => {
  const b = settled(t), at = b.file('job-1'), good = b.text('job-1'), other = good.replace('"state":"failed"', '"state":"done"  ');
  const count = () => failedRuns(b.root, b.card), damaged = (e: unknown) => e instanceof HttpError && e.status === 503 && /is damaged/.test(e.message);
  try {
    assert.equal(other.length, good.length);
    const { atime, mtime } = fs.statSync(at), again = (write: () => void) => { write(); fs.utimesSync(at, atime, mtime); };
    const steps: [string, () => void, number][] = [
      ['written in place', () => again(() => fs.writeFileSync(at, other)), 0],
      ['replaced', () => again(() => { fs.writeFileSync(`${at}.tmp`, good); fs.renameSync(`${at}.tmp`, at); }), 1],
      ['deleted', () => fs.rmSync(at), 0],
      ['made again', () => again(() => fs.writeFileSync(at, good)), 1],
      ['another version', () => again(() => fs.writeFileSync(at, other)), 0],
      ['a link to one', () => { fs.rmSync(at); fs.writeFileSync(path.join(b.root, 'kept.json'), good); fs.symlinkSync(path.join(b.root, 'kept.json'), at); }, 1],
      ['what the link leads to', () => fs.writeFileSync(path.join(b.root, 'kept.json'), other), 0],
    ];
    assert.deepEqual([count(), count()], [1, 1]);
    for (const [how, change, runs] of steps) { change(); assert.deepEqual([count(), count()], [runs, runs], how); }
    // What cannot even be looked at is damaged too, not an error of the board: links in a loop, or to nothing.
    for (const to of [at, path.join(b.root, 'nowhere')]) {
      fs.rmSync(at); fs.symlinkSync(to, at);
      for (let i = 0; i < 2; i++) assert.throws(count, damaged, to);
    }
    fs.rmSync(at); fs.writeFileSync(at, other);
    assert.equal(count(), 0);
    // Another card's damaged file stops this one each time it is asked, and no longer once it is whole.
    const theirs = b.file('job-2'), whole = b.text('job-2');
    fs.writeFileSync(theirs, 'x'.repeat(whole.length));
    for (let i = 0; i < 2; i++) assert.throws(count, damaged);
    fs.writeFileSync(theirs, whole);
    assert.equal(count(), 0);
    fs.rmSync(path.dirname(at), { recursive: true });
    assert.equal(count(), 0);
  } finally { b.cleanup(); }
});

// Real case: a disk that keeps times in whole seconds: two writes in one of them look the same.
test('a file written a moment ago is read again, until its time tells the next write from it', (t) => {
  const b = settled(t), warm = () => Object.keys(reads(t, b.root, () => failedRuns(b.root, b.card)).seen).length;
  try {
    b.later.mock.restore();
    const times = ['job-1', 'job-2'].map((j) => fs.statSync(b.file(j)).ctimeMs), now = Math.max(...times);
    let at = Math.min(...times) + 1000; t.mock.method(Date, 'now', () => at); // the two files may be seconds apart on a busy machine
    assert.deepEqual([warm(), warm()], [2, 2]);
    at = now + 10_000;
    assert.deepEqual([warm(), warm()], [2, 0]);
    at = now - 60_000; // the clock was set back: nothing new is trusted
    fs.writeFileSync(b.file('job-1'), b.text('job-1'));
    assert.deepEqual([warm(), warm()], [1, 1]);
  } finally { b.cleanup(); }
});

test('each board has its own outcomes, and the sqlite store is always asked, also after a write that was taken back', (t) => {
  const a = settled(t), c = tempRepo([task({ id: ID, status: 'doing' })]), dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-outcomes-'));
  const count = (root = a.root) => failedRuns(root, a.card), rel = ledgerRel('job-1');
  try {
    assert.deepEqual([count(), count(c.root), count()], [1, 0, 1]);
    const good = a.text('job-1'), done = good.replace('"state":"failed"', '"state":"done"');
    openSqliteBoard(a.root, path.join(dbDir, 'board.db'), { create: true });
    const head = (...how: string[]) => execFileSync('git', ['-C', a.root, 'rev-parse', ...how, 'HEAD'], { encoding: 'utf8' }).trim();
    importFromDisk([{ rel, content: Buffer.from(good) }], { branch: head('--abbrev-ref'), head: head() });
    setBoardBackend('sqlite');
    assert.equal(count(), 1);
    commit([{ rel, content: done }], 'done');
    assert.equal(count(), 0);
    const { db } = sqliteBoard()!, put = (text: string) => db.prepare('UPDATE files SET content = ?, seq = 99 WHERE rel = ?').run(Buffer.from(text), rel);
    db.exec('BEGIN'); put(good); assert.equal(count(), 1, 'inside the write'); db.exec('ROLLBACK');
    assert.equal(count(), 0, 'taken back');
    put(good); assert.equal(count(), 1, 'the same change number with another text');
    put(done);
    setBoardBackend('git');
    assert.equal(count(), 1, 'the files on disk again');
  } finally { setBoardBackend('git'); closeSqliteBoard(); a.cleanup(); c.cleanup(); fs.rmSync(dbDir, { recursive: true, force: true }); }
});
