// What the sqlite store's write-ahead log tells of writes: the names it gives must hold every file that changed, however it was written,
// or it must say that it cannot tell. A name too many costs a read; one too few would let a claim through that a stored run forbids.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { readLog } from '../src/lib/board-log.ts';
import { closeSqliteBoard, commit, exclusively, fileCount, importFromDisk, namesIn, openSqliteBoard, snapshotDb, sqliteBoard, standingNow, StoreConflict, storeFiles, writeMark, writesSince, writtenSince } from '../src/lib/board-sqlite.ts';
import { updateTask } from '../src/lib/card-update.ts';
import { recordJobOutcome } from '../src/lib/job-outcome.ts';
import { recordOutcome } from '../src/lib/outcome.ts';
import { readReviewRuns } from '../src/lib/review-runs.ts';
import type * as History from '../src/lib/outcome-history.ts';
import { failedRuns, ledgerRel, type OutcomeRecord, retryAllowed } from '../src/lib/outcome-history.ts';
import { committedSpecIndex } from '../src/lib/spec-facts.ts';
import { HttpError, readTask, withRepoLock } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';

const A = 'beta.t-a', B = 'beta.t-b', N = 300, KIT = path.resolve(import.meta.dirname, '..');
const text = (id: string, job: string, o: Partial<OutcomeRecord> = {}) => JSON.stringify({ id, job, actor: 'a', at: '2026-01-01T00:00:00Z', version: 1, state: 'failed', note: 'n', evidence: [], ...o });
const damaged = (e: unknown) => e instanceof HttpError && e.status === 503 && /is damaged/.test(e.message);
let starts = 0;
/** The module as a new process has it: nothing in memory. */
async function start(root: string): Promise<typeof History> {
  const h = await import(`../src/lib/outcome-history.ts?log=${++starts}`) as typeof History;
  h.serveOutcomes(root); await h.outcomesReady(root);
  return h;
}
/** A store with N outcomes of other cards and one of A, written long ago, and another program's connection to it. */
function store(t: TestContext, more: { rel: string; content: Buffer }[] = []) {
  const b = tempRepo([task({ id: A, status: 'doing' }), task({ id: B, status: 'doing' })]), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-log-')), db = path.join(dir, 'board.db');
  const now = Date.now; t.mock.method(Date, 'now', () => now() + 3_600_000);
  const git = (...a: string[]) => execFileSync('git', ['-C', b.root, ...a], { encoding: 'utf8' }).trim();
  const files: { rel: string; content: Buffer }[] = git('ls-files', 'data').split('\n').map((rel) => ({ rel, content: fs.readFileSync(path.join(b.root, rel)) }));
  for (let i = 0; i < N; i++) files.push({ rel: ledgerRel(`old-${i}`), content: Buffer.from(text(`beta.t-old${i}`, `old-${i}`, { note: 'x'.repeat(i % 7 ? 300 : 9000) })) });
  files.push({ rel: ledgerRel('a-1'), content: Buffer.from(text(A, 'a-1')) }, ...more);
  openSqliteBoard(b.root, db, { create: true });
  importFromDisk(files, { branch: git('rev-parse', '--abbrev-ref', 'HEAD'), head: git('rev-parse', 'HEAD') });
  closeSqliteBoard();
  const open = () => { openSqliteBoard(b.root, db); setBoardBackend('sqlite'); }, close = () => { setBoardBackend('git'); closeSqliteBoard(); };
  open();
  return { ...b, db, dir, open, close, done: () => { close(); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
/** The outcomes whose bytes are fetched while `run` runs. */
function fetched(run: () => unknown): number {
  const { q } = sqliteBoard()!, real = { page: q.page.all, row: q.row.get };
  let n = 0;
  q.page.all = function (this: unknown, ...a: unknown[]) { const rows = Reflect.apply(real.page, q.page, a) as { rel: string }[]; n += rows.filter((r) => r.rel.startsWith('data/outcomes/')).length; return rows; } as typeof q.page.all;
  q.row.get = function (this: unknown, ...a: unknown[]) { if (String(a[0]).startsWith('data/outcomes/')) n++; return Reflect.apply(real.row, q.row, a); } as typeof q.row.get;
  try { run(); } finally { q.page.all = real.page; q.row.get = real.row; }
  return n;
}

// Real case: a person's script, an older kit's export or the sqlite3 tool writes to the store while the board serves it.
test('through any writes of others and of its own, no file that changed goes unnamed', (t) => {
  const b = store(t), other = new DatabaseSync(b.db), told = { named: 0, unknown: 0, few: 0 };
  let seed = 7; const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % n; };
  const all = () => new Map((sqliteBoard()!.db.prepare('SELECT rel, content FROM files').all() as { rel: string; content: Uint8Array }[]).map((r) => [r.rel, Buffer.from(r.content).toString('latin1')]));
  const name = () => `data/${['outcomes', 'lessons', 'tasks/beta'][rnd(3)]}/f${rnd(60)}`, bytes = () => Buffer.alloc([10, 200, 3000, 4050, 4070, 9000, 40000][rnd(7)], 97 + rnd(20));
  const sql = (s: string, ...a: (string | Buffer)[]) => { try { other.prepare(s).run(...a); } catch (e) { assert.match(String(e), /UNIQUE/); } };
  const ops: (() => void)[] = [
    () => sql('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0) ON CONFLICT(rel) DO UPDATE SET content = excluded.content', name(), bytes()),
    () => sql('UPDATE files SET content = ? WHERE rel = ?', bytes(), name()), () => sql('UPDATE files SET mtime_ms = mtime_ms + 1 WHERE rel LIKE ?', `${name()}%`),
    // The same length: SQLite writes only the pages that differ, which can be the overflow pages alone.
    () => sql("UPDATE files SET content = CAST(substr(content, 1, length(content) - 3) || 'zzz' AS BLOB) WHERE rel = ?", name()),
    () => sql('DELETE FROM files WHERE rel = ?', name()), () => sql('UPDATE files SET rel = ? WHERE rel = ?', name(), name()), () => sql('INSERT OR REPLACE INTO files (rowid, rel, content, mtime_ms, seq) SELECT rowid, ?, ?, 0, 0 FROM files WHERE rel = ?', name(), bytes(), name()),
    () => { other.exec('BEGIN'); sql('DELETE FROM files WHERE rel = ?', name()); sql('INSERT OR REPLACE INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)', name(), bytes()); other.exec(rnd(2) ? 'ROLLBACK' : 'COMMIT'); },
    () => { try { commit([{ rel: name(), content: bytes() }], 'own'); } catch { /* a file where a folder is */ } },
    () => sql('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', `x${rnd(5)}`, bytes()), () => sql('DELETE FROM change_files WHERE seq % 2 = ?', String(rnd(2))),
    () => { if (!rnd(12)) other.exec(`PRAGMA wal_checkpoint(${['PASSIVE', 'RESTART', 'TRUNCATE'][rnd(3)]})`); }, () => { if (!rnd(40)) other.exec('VACUUM'); },
  ];
  try {
    let mark = writeMark()!, was = all(), kept = standingNow()!.text;
    for (let i = 0; i < 2500; i++) {
      for (let k = rnd(4); k >= 0; k--) ops[rnd(ops.length)]();
      if (rnd(9) === 0) standingNow();
      const written = writesSince(mark), at = writeMark()!, now = all(), changed = [...new Set([...was.keys(), ...now.keys()])].filter((r) => was.get(r) !== now.get(r));
      for (const w of [written, rnd(20) ? null : writtenSince(kept)?.written]) if (w) {
        const names = new Set(w.rels);
        for (const rel of w === written ? changed : []) assert.ok(names.has(rel) || (!w.isWhole && !now.has(rel)), `step ${i}: ${rel} changed, and nothing says so`);
      }
      if (written) { told.named++; if (written.rels.length < 60) told.few++; } else told.unknown++;
      mark = at; was = now; kept = standingNow()?.text ?? kept;
    }
    assert.ok(told.named > 1500 && told.few > 1000, JSON.stringify(told));
  } finally { other.close(); b.done(); }
});

/** Python's sqlite3 writes a BLOB where it is, through SQLite's own incremental BLOB calls, which node:sqlite does not have. */
const python = ['python3', 'python3.14', 'python3.13', 'python3.12', 'python3.11'].find((p) => { try { execFileSync(p, ['-c', 'import sqlite3; sqlite3.Connection.blobopen'], { stdio: 'ignore' }); return true; } catch { return false; } });
function writeBlob(db: string, rel: string, from: string, to: string): void {
  assert.equal(from.length, to.length);
  execFileSync(python!, ['-c', `import sys, sqlite3
db = sqlite3.connect(sys.argv[1])
row, = db.execute("SELECT rowid FROM files WHERE rel = ?", (sys.argv[2],)).fetchone()
with db.blobopen("files", "content", row) as b:
    at = b.read().index(sys.argv[3].encode())
    b.seek(at)
    b.write(sys.argv[4].encode())
db.commit()
db.close()`, db, rel, from, to]);
}
// Real case: a program wrote a run's state in place, which fires no trigger and moves no change number, and a claim over the cap went through.
for (const [size, note] of [['on its row\'s own page', 'n'], ['on an overflow page', 'n'.repeat(20_000)]] as const) test(`a BLOB written in place (${size}) counts for the retry cap, in a running server and after a restart`, { skip: !python && !process.env.CI && 'no python3 with sqlite3 blobopen (3.11+)' }, async (t) => {
  assert.ok(python, 'CI must have a python3 with sqlite3 blobopen (3.11+)');
  // The state is behind the note, so that a long note puts it on an overflow page alone.
  const content = JSON.stringify({ id: A, job: 'a-2', actor: 'a', at: '2026-01-01T00:00:00Z', version: 1, note, evidence: [], state: 'done' }).replace('"done"', '"done"  '), rel = ledgerRel('a-2');
  const b = store(t, [{ rel, content: Buffer.from(content) }]), card = task({ id: A }), done = '"done"  ', failed = '"failed"';
  try {
    let h = await start(b.root);
    assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [1, true]);
    writeBlob(b.db, rel, done, failed);
    assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [2, false], 'live');
    assert.throws(() => h.assertRetryAllowed(b.root, card), (e) => e instanceof HttpError && e.status === 409);
    writeBlob(b.db, rel, failed, done);
    assert.equal(h.retryAllowed(b.root, card), true, 'live, and back');
    commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'own'); writeBlob(b.db, rel, done, failed); commit([{ rel: 'data/lessons/x.md', content: 'y' }], 'own');
    assert.equal(h.retryAllowed(b.root, card), false, 'between two writes of the server');
    for (const [from, to, allowed] of [[failed, done, true], [done, failed, false]] as const) {
      h.outcomesServed(b.root); b.close(); writeBlob(b.db, rel, from, to); b.open(); h = await start(b.root);
      assert.equal(h.retryAllowed(b.root, card), allowed, `restarted: ${to}`);
    }
  } finally { b.done(); }
});

/** Another program that writes with Python's sqlite3 and commits only `ms` after it has the write lock. Resolves once it has written. */
async function holds(db: string, write: string, args: string[], ms = 650) {
  const p = spawn(python!, ['-c', `import sys, sqlite3, time
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("BEGIN IMMEDIATE")
${write}
print("written", flush=True)
time.sleep(${ms / 1000})
db.execute("COMMIT")
db.close()`, db, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r, no) => { p.stdout.once('data', r); p.once('exit', () => no(new Error('it wrote nothing'))); });
  return () => new Promise<void>((r) => { if (p.exitCode !== null) r(); else p.once('exit', () => r()); });
}
const skip = !python && !process.env.CI && 'no python3 with sqlite3 blobopen (3.11+)', REFUSED = (rule: string) => (e: unknown) => e instanceof HttpError && e.status === 409 && e.data?.rule === rule;
const stored = (rel: string) => (sqliteBoard()!.db.prepare('SELECT content FROM files WHERE rel = ?').get(rel) as { content: Uint8Array } | undefined)?.content;

// Real case: a repair script was about to commit a failed run while a claim came in: the claim counted the runs as they were before, waited
// for the script at the store's lock, and went through over the retry cap.
test('a claim that meets another program\'s open write counts what that write stores', { skip }, async (t) => {
  const done = '"done"  ', content = text(A, 'a-2', { state: 'done' }).replace('"done"', done), rel = ledgerRel('a-2'), b = store(t, [{ rel, content: Buffer.from(content) }]);
  try {
    assert.deepEqual([failedRuns(b.root, readTask(b.root, A)), retryAllowed(b.root, readTask(b.root, A))], [1, true]);
    const ended = await holds(b.db, `row, = db.execute("SELECT rowid FROM files WHERE rel = ?", (sys.argv[2],)).fetchone()
with db.blobopen("files", "content", row) as blob:
    at = blob.read().index(sys.argv[3].encode())
    blob.seek(at)
    blob.write(sys.argv[4].encode())`, [rel, done, '"failed"']);
    assert.throws(() => updateTask(b.root, A, {}, 'claude-code@desktop', { claim: { op: 'claim', who: 'claude-code@desktop' } }), REFUSED('retry-cap'));
    await ended();
    assert.deepEqual([readTask(b.root, A).claimed_by ?? '', failedRuns(b.root, readTask(b.root, A))], ['', 2]);
  } finally { b.done(); }
});

// Real case: a script stored an outcome of card A for a job while a runner reported the same job for card B: B's took its place, unseen.
for (const [what, run, rule] of [['the job of another card', (root: string) => recordOutcome(root, B, { job: 'external-job', state: 'failed', note: 'from B', evidence: [] }, 'job-runner'), 'outcome-job'],
  ['another result of the same job', (root: string) => recordOutcome(root, A, { job: 'external-job', state: 'failed', note: 'other words', evidence: [] }, 'job-runner'), 'outcome-conflict'],
  ['a job result', (root: string) => recordJobOutcome(root, 'job-x', { run_id: 'r', state: 'failed', note: 'ours', evidence: [] }, 'x@y'), 'outcome-conflict']] as const)
  test(`an outcome that meets another program's open write of ${what} is refused, and the other one stays`, { skip }, async (t) => {
    const b = store(t), isJob = what === 'a job result', rel = isJob ? `data/job-outcomes/${createHash('sha256').update(JSON.stringify(['job-x', 'r'])).digest('hex')}.json` : ledgerRel('external-job');
    const theirs = isJob ? JSON.stringify({ job: 'job-x', run_id: 'r', state: 'failed', note: 'theirs', evidence: [], actor: 'a@b', at: '2026-01-01T00:00:00Z' }) : text(A, 'external-job');
    try {
      failedRuns(b.root, task({ id: A }));
      const ended = await holds(b.db, 'db.execute("INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)", (sys.argv[2], sys.argv[3].encode()))', [rel, theirs]);
      assert.throws(() => run(b.root), REFUSED(rule));
      await ended();
      assert.equal(Buffer.from(stored(rel)!).toString(), theirs);
    } finally { b.done(); }
  });

test('a write that does not depend on the other program\'s goes through after it, and both are kept', { skip }, async (t) => {
  const b = store(t);
  try {
    const ended = await holds(b.db, 'db.execute("INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)", (sys.argv[2], sys.argv[3].encode()))', [ledgerRel('theirs'), text(B, 'theirs')], 300);
    recordOutcome(b.root, A, { job: 'ours', state: 'failed', note: 'n', evidence: [] }, 'job-runner'); await ended();
    assert.deepEqual([failedRuns(b.root, task({ id: A })), failedRuns(b.root, task({ id: B }))], [2, 1]);
  } finally { b.done(); }
});

test('exclusively: nobody else writes from the first read to the commit; after a commit another\'s write refuses the next one; a refusal keeps no lock', (t) => {
  const b = store(t), other = new DatabaseSync(b.db), put = (rel: string) => other.prepare('INSERT OR REPLACE INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(rel, Buffer.from('x')), locked = /database is locked/;
  other.exec('PRAGMA busy_timeout = 0');
  try {
    const reads = fetched(() => exclusively(() => { assert.throws(() => put('data/lessons/o.md'), locked); assert.equal(failedRuns(b.root, task({ id: A })), 1); exclusively(() => commit([{ rel: 'data/lessons/a.md', content: '1' }], 'one')); assert.throws(() => put('data/lessons/o.md'), locked); commit([{ rel: 'data/lessons/a.md', content: '2' }], 'two'); }));
    assert.ok(reads >= N, 'the first look at all'); put('data/lessons/o.md');
    assert.throws(() => exclusively(() => { throw new Error('refused'); }), /refused/); put('data/lessons/o.md');
    // Somebody gets in between two commits: only possible while the section has not taken its lock again.
    const { db } = sqliteBoard()!;
    assert.throws(() => exclusively(() => { commit([{ rel: 'data/lessons/a.md', content: '3' }], 'three'); db.exec('ROLLBACK'); put('data/lessons/o.md'); commit([{ rel: 'data/lessons/a.md', content: '4' }], 'four'); }), StoreConflict);
    assert.equal(Buffer.from(stored('data/lessons/a.md')!).toString(), '3', 'the first stands, the second wrote nothing');
    exclusively(() => { snapshotDb(path.join(b.dir, 'copy.db')); assert.throws(() => put('data/lessons/o.md'), locked); });
    assert.ok(fs.existsSync(path.join(b.dir, 'copy.db')));
    other.exec('BEGIN IMMEDIATE'); db.exec('PRAGMA busy_timeout = 1');
    assert.throws(() => withRepoLock(b.root, () => assert.fail('nothing may be read')), (e) => e instanceof HttpError && e.status === 503);
    assert.deepEqual(readReviewRuns(b.root, A), [], 'who only reads waits for nobody'); other.exec('ROLLBACK');
  } finally { other.close(); b.done(); }
});

// Real case: two questions of one second changed places in the day's list with every restart.
test('outcomes of one second and version are in the order of their names, in a running server and after a restart', async (t) => {
  const b = store(t), ask = (job: string) => text(A, job, { state: 'needs-user' }), names = ['q-1', 'q-2', 'q-3', 'q-4'], isAsk = (o: { state: string }) => o.state === 'needs-user';
  try {
    let h = await start(b.root);
    for (const job of names) commit([{ rel: ledgerRel(job), content: ask(job) }], job);
    const want = names.toSorted((x, y) => (ledgerRel(x) < ledgerRel(y) ? -1 : 1)), order = () => [h.outcomesWhere(b.root, isAsk), h.taskOutcomes(b.root, A).outcomes.filter(isAsk), h.allOutcomes(b.root).filter(isAsk)].map((l) => l.map((o) => o.job));
    assert.notDeepEqual(want, names, 'names that were not written in order');
    assert.deepEqual(order(), [want, want, want], 'warm');
    commit([{ rel: ledgerRel(want[0]), content: `${ask(want[0])} ` }], 'read again'); assert.deepEqual(order(), [want, want, want], 'after one was read again');
    h.outcomesServed(b.root); b.close(); b.open(); h = await start(b.root); assert.deepEqual(order(), [want, want, want], 'restarted');
  } finally { b.done(); }
});

test('a log longer than what is kept in memory is followed to its end, and its pages are not known: every row is read once', (t) => {
  const b = store(t), other = new DatabaseSync(b.db), log = `${b.db}-wal`;
  try {
    commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'x'); const was = readLog(log, undefined).end;
    other.exec('PRAGMA wal_autocheckpoint = 0'); for (let i = 0; i < 40; i++) other.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(`data/lessons/big${i}.md`, Buffer.alloc(100_000, 'x'));
    const all = readLog(log, was), some = readLog(log, was, 1 << 20);
    assert.ok(all.pages!.size > 900); assert.ok(some.pages === null, 'not kept'); assert.deepEqual([some.end, some.size], [all.end, all.size]);
    assert.deepEqual(readLog(log, some.end, 1 << 20).pages, new Map(), 'from its end on it is known again');
  } finally { other.close(); b.done(); }
});

// Real case: every backup exports the store's changes from a process of its own, and the next card opened read every outcome again.
test('after an export by another process, and after writes that touch no outcome, no outcome is read again but a page\'s neighbours', async (t) => {
  const b = store(t), card = task({ id: A }), config = path.join(b.dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ store: { mode: 'sqlite', sqlite_path: b.db } }));
  try {
    const h = await start(b.root), count = () => h.failedRuns(b.root, card);
    assert.equal(fetched(count), 0);
    for (let i = 0; i < 12; i++) commit([{ rel: `data/lessons/l${i}.md`, content: String(i).repeat(6000) }], `lesson ${i}`);
    assert.equal(fetched(count), 0, 'its own writes');
    const said = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(KIT, 'bin/board-store.ts'), 'export', '--root', b.root], { encoding: 'utf8', env: { ...process.env, DASKS_CONFIG: config } });
    assert.match(said, /exported 12 change/);
    assert.equal(fetched(() => assert.equal(count(), 1)), 0, 'an export');
    for (let i = 0; i < 1500; i++) commit([{ rel: 'data/lessons/l0.md', content: String(i) }], 'the same lesson');
    assert.equal(fetched(count), 0, 'many writes of its own between two looks');
    const other = new DatabaseSync(b.db);
    try {
      other.exec("UPDATE files SET content = content || 'x' WHERE rel LIKE 'data/goals/%'");
      assert.ok(fetched(count) < 20, 'an edit of a goal');
      other.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(ledgerRel('a-2'), Buffer.from(text(A, 'a-2')));
      assert.ok(fetched(() => assert.equal(count(), 2)) < 20, 'one new outcome');
      other.prepare('DELETE FROM files WHERE rel = ?').run(ledgerRel('a-2'));
      assert.ok(fetched(() => assert.equal(count(), 1)) < 20, 'one gone');
      for (const n of [40_000, 10]) other.prepare("UPDATE files SET content = ? WHERE rel = 'data/lessons/l1.md'").run(Buffer.alloc(n, 'x'));
      assert.ok(fetched(count) < 20, 'pages written, then freed');
      other.exec('VACUUM');
      assert.ok(fetched(() => assert.equal(count(), 1)) >= N, 'every page is another one: all are read');
      assert.equal(fetched(count), 0);
    } finally { other.close(); }
  } finally { b.done(); }
});

// Real case: a busy board writes a few megabytes, the log is started over, and only then does a backup export run.
test('the log started over after the last look is followed once, and only when nothing was written before that', async (t) => {
  const b = store(t), other = new DatabaseSync(b.db), h = await start(b.root), count = () => h.failedRuns(b.root, task({ id: A }));
  const put = (job: string) => other.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(ledgerRel(job), Buffer.from(text(A, job)));
  const salt = () => fs.readFileSync(`${b.db}-wal`).toString('hex', 16, 24);
  try {
    for (let i = 0; i < 20; i++) commit([{ rel: 'data/lessons/x.md', content: 'x'.repeat(9000 + i) }], 'x');
    other.exec('PRAGMA wal_checkpoint(PASSIVE)'); count();
    const first = salt(); put('a-2');
    assert.notEqual(salt(), first, 'started over');
    assert.ok(fetched(() => assert.equal(count(), 2)) < 20);
    // A write, then the log is started over by the next one: the first is no longer in it.
    for (let i = 0; i < 20; i++) commit([{ rel: 'data/lessons/x.md', content: 'x'.repeat(9000 + i) }], 'x');
    count(); const second = salt(); put('a-3'); other.exec('PRAGMA wal_checkpoint(PASSIVE)'); put('a-4');
    assert.notEqual(salt(), second);
    assert.ok(fetched(() => assert.equal(count(), 4)) >= N);
    // Started over twice: the first new log is gone, though it never came as far as the last look.
    for (let i = 0; i < 20; i++) commit([{ rel: 'data/lessons/x.md', content: 'x'.repeat(9000 + i) }], 'x');
    other.exec('PRAGMA wal_checkpoint(PASSIVE)'); count(); put('a-5'); other.exec('PRAGMA wal_checkpoint(PASSIVE)'); put('a-6');
    assert.ok(fetched(() => assert.equal(count(), 6)) >= N);
  } finally { other.close(); b.done(); }
});

// Real case: the server was just started, so there is no log yet, when another program writes.
test('from no log at all, its first writes are followed, and not when it was emptied since', async (t) => {
  const b = store(t), other = new DatabaseSync(b.db), put = (job: string) => other.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(ledgerRel(job), Buffer.from(text(A, job)));
  try {
    const h = await start(b.root), count = () => h.failedRuns(b.root, task({ id: A }));
    assert.equal(count(), 1); put('a-2'); assert.ok(fetched(() => assert.equal(count(), 2)) < 20);
    b.close(); other.exec('PRAGMA wal_checkpoint(TRUNCATE)'); b.open();
    const again = await start(b.root), runs = () => again.failedRuns(b.root, task({ id: A }));
    assert.equal(runs(), 2); put('a-3'); other.exec('PRAGMA wal_checkpoint(TRUNCATE)'); put('a-4');
    assert.ok(fetched(() => assert.equal(runs(), 4)) >= N);
  } finally { other.close(); b.done(); }
});

// Real case: the board's Mac loses the server (kill -9) after some writes, and it starts again.
test('after a kill, the next start reads what the log says was written, whoever wrote it', async (t) => {
  const b = store(t);
  try {
    let h = await start(b.root); h.outcomesServed(b.root); b.close();
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      import { commit, openSqliteBoard } from ${JSON.stringify(path.join(KIT, 'src/lib/board-sqlite.ts'))};
      openSqliteBoard(${JSON.stringify(b.root)}, ${JSON.stringify(b.db)});
      commit([{ rel: ${JSON.stringify(ledgerRel('a-2'))}, content: ${JSON.stringify(text(A, 'a-2'))} }], 'x');
      console.log('written'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout.once('data', r));
    const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGKILL'); await gone;
    b.open(); assert.ok(fs.statSync(`${b.db}-wal`).size > 0);
    const { q } = sqliteBoard()!, page = t.mock.method(q.page, 'all');
    h = await start(b.root);
    assert.equal(h.failedRuns(b.root, task({ id: A })), 2);
    assert.equal(page.mock.callCount(), 0, 'no look at every row'); page.mock.restore();
  } finally { b.done(); }
});

// Real case: a hand edit spoiled the time of one card's outcome, and no card of the board could be opened.
for (const mode of ['sqlite', 'git'] as const) test(`${mode}: damage stops the decisions on the card it is of, or may be of, and whoever sends its job; every card is shown, and says when it may lack some`, async (t) => {
  const b = store(t), said = t.mock.method(console, 'error', () => {}); if (mode === 'git') b.close();
  const file = (rel: string) => path.join(b.root, rel);
  let h: typeof History;
  const put = (rel: string, content: string | null) => {
    if (mode === 'sqlite') { const other = new DatabaseSync(b.db); if (content === null) other.prepare('DELETE FROM files WHERE rel = ?').run(rel); else other.prepare('INSERT OR REPLACE INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(rel, Buffer.from(content)); other.close(); return; }
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); if (content === null) fs.rmSync(file(rel)); else fs.writeFileSync(file(rel), content);
    h?.outcomesChanged(b.root, rel);
  };
  const run = { id: B, job: 'job', run_id: 'run-1', attempt: 1 }, ofRun = `data/outcomes/${(await import('../src/lib/outcome-history.ts')).outcomeRel(run).split('/').at(-1)}`, rel = ledgerRel('b-1');
  try {
    put(ledgerRel('a-1'), text(A, 'a-1')); h = await start(b.root);
    const shows = (id: string) => { const { outcomes, isIncomplete } = h.taskOutcomes(b.root, id); return [outcomes.map((o) => o.job), isIncomplete]; }, card = task({ id: A });
    const decides = (id: string) => [() => h.failedRuns(b.root, task({ id })), () => h.retryAllowed(b.root, task({ id })), () => h.outcomesFor(b.root, id)], ofAll = [() => h.allOutcomes(b.root), () => h.outcomesWhere(b.root, () => false)];
    for (const [where, content] of [[rel, text(B, 'b-1', { at: 'no time' })], [rel, text(B, 'b-1', { state: 'odd' as 'done' })], [ofRun, text(B, 'job', { ...run, version: -1 })]] as const) for (const again of [false, true]) {
      put(where, content); if (again) h = await start(b.root);
      assert.deepEqual([shows(A), shows('beta.t-none'), shows(B)], [[['a-1'], false], [[], false], [[], true]], content);
      for (const f of [...decides(B), ...ofAll]) assert.throws(f, (e) => damaged(e) && String(e).includes(path.basename(where)));
      assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [1, true]);
      // Its job stays its own, whoever sends it; any other is nobody's.
      const { outcomes, cardOfJob } = h.outcomesFor(b.root, A), { job } = JSON.parse(content) as OutcomeRecord;
      assert.deepEqual([outcomes.length, cardOfJob('a-1'), cardOfJob('free')], [1, A, undefined]); assert.throws(() => cardOfJob(job), damaged);
      put(where, null); assert.deepEqual(shows(B), [[], false]); assert.equal(h.failedRuns(b.root, card), 1);
    }
    assert.ok(said.mock.calls.some((c) => /is damaged.*shown without it meanwhile/.test(String(c.arguments[0]))), 'it is told, not only left out');
    // Nothing sure: no JSON, no card, or one that names another job, run or attempt than its file is named after.
    for (const content of ['{', '', `<<<<<<< HEAD\n${text(B, 'b-1')}\n=======\n${text(B, 'b-1', { version: 2 })}\n>>>>>>> x\n`, text(B, 'b-1').slice(0, -1), text('no card', 'b-1'), text(B, 'b-2', { at: 'x' }), text(B, 'b-1', { at: 'x', run_id: 'run-1' })]) {
      put(rel, content);
      assert.deepEqual([shows(A), shows(B), shows('beta.t-none')], [[['a-1'], true], [[], true], [[], true]], content);
      for (const f of [...decides(A), ...decides(B), ...ofAll]) assert.throws(f, (e) => damaged(e) && String(e).includes(path.basename(rel)), content);
      put(rel, null); assert.deepEqual(shows(A), [['a-1'], false]);
    }
    // The card is B's, but the answer stored in it is A's: it may be A's.
    put(rel, text(B, 'b-1', { response: { id: A, version: 1, status: 'todo', body: '' } as unknown as OutcomeRecord['response'] })); assert.throws(() => h.failedRuns(b.root, card), damaged); put(rel, null);
    // Two at once: one of B is no reason to pass over one that nobody knows the card of.
    put(rel, text(B, 'b-1', { at: 'x' })); put(ledgerRel('z'), '{');
    assert.throws(() => h.failedRuns(b.root, card), damaged); assert.deepEqual(shows(A), [['a-1'], true]); put(ledgerRel('z'), null); assert.deepEqual([h.failedRuns(b.root, card), shows(A)], [1, [['a-1'], false]]);
    // The writes themselves: a claim and an outcome of A go through, one for the damaged job is refused and its file stays.
    updateTask(b.root, A, {}, 'claude-code@desktop', { claim: { op: 'claim', who: 'claude-code@desktop', force: true } });
    const send = (id: string, job: string) => recordOutcome(b.root, id, { job, state: 'failed', note: 'n', evidence: [] }, 'job-runner');
    for (const id of [A, B]) assert.throws(() => send(id, 'b-1'), damaged);
    assert.throws(() => send(B, 'b-2'), damaged); send(A, 'a-2');
    assert.equal(h.failedRuns(b.root, card), 2); put(rel, null);
  } finally { b.done(); }
});

/** The files table made again as another program may leave it, with the same rows. */
const COLS = 'rel, content, mtime_ms, seq', rebuilt = (def: string) => `CREATE TABLE f2 (${def}; INSERT INTO f2 (${COLS}) SELECT ${COLS} FROM files; DROP TABLE files; ALTER TABLE f2 RENAME TO files;`;
const [REL, CONTENT, REST] = ['rel TEXT PRIMARY KEY', 'content BLOB NOT NULL', 'seq INTEGER NOT NULL DEFAULT 0'], MTIME = 'mtime_ms INTEGER NOT NULL';
const MORE = `CREATE TRIGGER more AFTER INSERT ON files WHEN new.rel = 'data/lessons/x.md' BEGIN INSERT INTO files (${COLS}) VALUES ('${ledgerRel('a-2')}', CAST('${text(A, 'a-2')}' AS BLOB), 0, 0); END;`;
// Real case: a table made again by a repair tool, or a trigger of an audit script, hid a failed run, and a claim went over the retry cap.
for (const [what, schema, byTrigger] of [['WITHOUT ROWID', rebuilt(`${REL}, ${CONTENT}, ${MTIME}, ${REST}) WITHOUT ROWID`), false], ['with its columns in another order', rebuilt(`${MTIME}, ${REL}, ${CONTENT}, ${REST})`), false], ['with a trigger that writes more', MORE, true]] as const)
  for (const when of ['before the start', 'while the board runs']) test(`a files table ${what}, made ${when}: every change is seen`, async (t) => {
    const b = store(t), alter = () => { const d = new DatabaseSync(b.db); d.exec(schema); d.close(); }, card = task({ id: A });
    try {
      if (when === 'before the start') { b.close(); alter(); b.open(); }
      const h = await start(b.root); assert.equal(h.failedRuns(b.root, card), 1);
      if (when !== 'before the start') { alter(); assert.equal(h.failedRuns(b.root, card), 1); }
      if (byTrigger) commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'x');
      else { const d = new DatabaseSync(b.db); d.prepare(`INSERT INTO files (${COLS}) VALUES (?, ?, 0, 0)`).run(ledgerRel('a-2'), Buffer.from(text(A, 'a-2'))); d.close(); }
      assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [2, false]);
      if (!byTrigger) return;
      // Without the trigger the store is as it was made: the commit's own list is all again.
      const d = new DatabaseSync(b.db); d.exec('DROP TRIGGER more'); d.close(); h.failedRuns(b.root, card);
      commit([{ rel: 'data/lessons/y.md', content: 'y' }], 'y'); assert.equal(fetched(() => h.failedRuns(b.root, card)), 0);
    } finally { b.done(); }
  });

// Real case: a person moved a restored copy over the store while the board ran; its restart allowed a claim that two stored failures forbid.
test('another file in the place of the open store: nothing is kept for the next start, which reads every row', async (t) => {
  const b = store(t), card = task({ id: A }), copy = path.join(b.dir, 'copy.db');
  try {
    let h = await start(b.root); assert.equal(h.failedRuns(b.root, card), 1);
    snapshotDb(copy); const d = new DatabaseSync(copy); d.prepare(`INSERT INTO files (${COLS}) VALUES (?, ?, 0, 0)`).run(ledgerRel('a-2'), Buffer.from(text(A, 'a-2'))); d.close();
    fs.renameSync(copy, b.db);
    assert.deepEqual([storeFiles(), standingNow()], [null, null]);
    h.outcomesServed(b.root); b.close(); for (const f of ['-wal', '-shm']) fs.rmSync(b.db + f, { force: true });
    b.open(); h = await start(b.root);
    assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [2, false]);
    h.outcomesServed(b.root); b.close(); b.open(); h = await start(b.root);
    assert.equal(fetched(() => assert.equal(h.failedRuns(b.root, card), 2)), 0, 'and from then on as ever');
  } finally { b.done(); }
});

// Real case: each lesson, message or evidence stored on a board of thousands of cards listed all of them for their spec states.
test('the spec index is built again only after a write that may change it', (t) => {
  const b = store(t), { q } = sqliteBoard()!, listed = t.mock.method(q.under, 'all'), index = () => { const n = listed.mock.callCount(); committedSpecIndex(b.root); return listed.mock.callCount() - n; };
  try {
    assert.ok(index() > 0);
    commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'x'); assert.equal(index(), 0);
    commit([{ rel: 'data/specs/beta/t-a/versions/1.md', content: 'x' }], 'x'); assert.ok(index() > 0);
    const other = new DatabaseSync(b.db); other.exec("UPDATE meta SET v = v"); other.close(); assert.ok(index() > 0, 'another program');
    assert.ok(fileCount() > N && namesIn('data/outcomes').length === N + 1);
  } finally { listed.mock.restore(); b.done(); }
});
