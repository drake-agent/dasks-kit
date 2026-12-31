// The SQLite board store (docs/storage.md): the board's data/ files as rows of one SQLite file, so a write is one
// transaction instead of lock folder + journal + git add + commit. A row holds the file's exact bytes, so import, compare
// and export are byte copies. Every write is also kept as a change row (message, time, files); bin/board-store.ts export
// replays those as git commits into the store's own export repo (a bare clone of the checkout that only this store
// writes), so git history, the digest, the decisions witness and the backup push keep working, a little later.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { codeOf, messageOf } from './unknown.ts';

// node:sqlite is loaded only when a store is opened: git mode never needs it (a Node without it still runs the board).
const sqliteModule = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

// files.seq: the change that last wrote the row (0 = imported). stat() reports it as the inode, so a cache keyed on
// ino:mtime:size sees every rewrite, even two in the same millisecond.
const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS files (rel TEXT PRIMARY KEY, content BLOB NOT NULL, mtime_ms INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, message TEXT NOT NULL, exported INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS change_files (seq INTEGER NOT NULL, rel TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY (seq, rel));
CREATE INDEX IF NOT EXISTS changes_pending ON changes (exported, seq);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
const TABLES = ['files', 'changes', 'change_files', 'meta'];
// The seal of the stored outcomes (meta outcomes_seal): a random word that the db itself changes with every row under data/outcomes that
// is written, renamed or deleted, whatever program does it. So one seal stands for one state of them: a rollback or a restored copy
// of the db brings the old outcomes back and their seal with them, and two copies written apart never share a new one. The
// triggers only UPDATE: an INSERT would take over the OR IGNORE of the statement that fired them.
const SEALED = ['INSERT', 'UPDATE', 'DELETE'].map((write) => {
  const name = `outcomes_seal_${write.toLowerCase()}`, isIn = (row: string) => `(${row}.rel >= 'data/outcomes' AND ${row}.rel < 'data/outcomes0')`;
  const rows = { INSERT: ['NEW'], UPDATE: ['OLD', 'NEW'], DELETE: ['OLD'] }[write]!;
  return { name, sql: `CREATE TRIGGER ${name} AFTER ${write} ON files WHEN ${rows.map(isIn).join(' OR ')} BEGIN UPDATE meta SET v = lower(hex(randomblob(16))) WHERE k = 'outcomes_seal'; END` };
});
// meta: db_id (random, set at creation; the export's Board-Change trailer and the export repo's marker name it), root
// (real path of the checkout the import read: the only one the store serves), branch and head (the checkout's branch and
// HEAD at the import), export_repo, export_branch, export_head (the commit the store made last there, or the imported
// HEAD before any), import_pid (the import lock), export_pid (the export lock), outcomes_seal (above).
const IMPORT_META = ['root', 'branch', 'head', 'export_repo', 'export_branch', 'export_head'];

interface Stmts { row: StatementSync; gt: StatementSync; ge: StatementSync; dirStat: StatementSync; under: StatementSync; page: StatementSync; put: StatementSync; keep: StatementSync; change: StatementSync; head: StatementSync; mark: StatementSync; count: StatementSync }
export interface SqliteBoard { root: string; realRoot: string; dbPath: string; db: DatabaseSync; q: Stmts }
let open: SqliteBoard | null = null;
let opened = 0;

const gitIn = (dir: string, args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();

/** Open the store for the board at `root` (one per process: opening another closes the first). `create: true` (only
 *  `board-store import`) makes the file and its tables. `create: false` (every other reader) never creates or writes the
 *  file and throws when it is missing, is not a board store, or cannot stand for this checkout (storeProblem). */
export function openSqliteBoard(root: string, dbPath: string, { create = false }: { create?: boolean } = {}): SqliteBoard {
  closeSqliteBoard();
  if (!create && !fs.existsSync(dbPath)) throw new Error(`no board store at ${dbPath} (only board-store import creates one)`); // not-board: the db file
  if (create) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new (sqliteModule().DatabaseSync)(dbPath);
  try {
    if (create) { db.exec(SCHEMA); db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('db_id', ?)").run(randomUUID()); sealWith(db); }
    else {
      const have = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => '?').join(', ')})`).get(...TABLES) as { n: number };
      if (Number(have.n) !== TABLES.length) {
        throw Object.assign(new Error(`${dbPath} is not a board store (no board tables)`), { code: 'DASKS_STORE_NO_TABLES' });
      }
    }
    db.exec('PRAGMA synchronous = FULL; PRAGMA busy_timeout = 15000;');
  } catch (e) { db.close(); throw e; }
  const q: Stmts = {
    row: db.prepare('SELECT content, mtime_ms, seq FROM files WHERE rel = ?'),
    gt: db.prepare('SELECT rel FROM files WHERE rel > ? AND rel < ? ORDER BY rel LIMIT 1'),
    ge: db.prepare('SELECT rel FROM files WHERE rel >= ? AND rel < ? ORDER BY rel LIMIT 1'),
    dirStat: db.prepare('SELECT MAX(mtime_ms) AS m, MAX(seq) AS s, COUNT(*) AS n FROM files WHERE rel > ? AND rel < ?'),
    under: db.prepare('SELECT rel, seq FROM files WHERE rel > ? AND rel < ? ORDER BY rel'),
    page: db.prepare('SELECT rel, content FROM files WHERE rel > ? AND rel < ? ORDER BY rel LIMIT ?'),
    put: db.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, ?, ?) ON CONFLICT(rel) DO UPDATE SET content = excluded.content, mtime_ms = excluded.mtime_ms, seq = excluded.seq'),
    keep: db.prepare('INSERT INTO change_files (seq, rel, content) VALUES (?, ?, ?)'),
    change: db.prepare('INSERT INTO changes (at, message) VALUES (?, ?)'),
    head: db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes'),
    mark: db.prepare('PRAGMA data_version'), count: db.prepare('SELECT total_changes() AS n'),
  };
  open = { root: path.resolve(root), realRoot: fs.realpathSync(root), dbPath, db, q };
  opened++; ownWrites = [];
  const why = create ? '' : storeProblem();
  if (why) {
    const code = fileCount() === 0
      ? 'DASKS_STORE_EMPTY'
      : IMPORT_META.some((k) => !meta(k))
        ? 'DASKS_STORE_UNIMPORTED'
        : 'DASKS_STORE_INVALID';
    closeSqliteBoard();
    throw Object.assign(new Error(`${dbPath}: ${why}`), { code });
  }
  return open;
}
/** Why the open store cannot stand for the board at its root, or '': no files, no recorded import, another checkout's,
 *  the checkout on another branch or off the imported history, or no export repo of its own. */
export function storeProblem(): string {
  if (fileCount() === 0) return 'the store holds no board files (fill it once with board-store import)';
  const missing = IMPORT_META.filter((k) => !meta(k));
  if (missing.length) return `the store has no recorded import (${missing.join(', ')} missing)`;
  if (meta('root') !== open!.realRoot) return `the store was imported from ${meta('root')}, not ${open!.realRoot}`;
  let branch = ''; try { branch = gitIn(open!.realRoot, ['rev-parse', '--abbrev-ref', 'HEAD']); } catch { return 'the checkout has no readable HEAD'; }
  if (meta('branch') !== branch) return `the store was imported on branch ${meta('branch')}, the checkout is on ${branch}`;
  try { gitIn(open!.realRoot, ['merge-base', '--is-ancestor', meta('head')!, 'HEAD']); } catch { return `the checkout's HEAD does not descend from the imported commit ${meta('head')}`; }
  const dir = meta('export_repo')!;
  let bare = '', gitDir = '';
  try { bare = gitIn(dir, ['rev-parse', '--is-bare-repository']); gitDir = fs.realpathSync(gitIn(dir, ['rev-parse', '--absolute-git-dir'])); } // not-board: export repo
  catch { return `the export repo ${dir} is missing or not a git repo`; }
  if (bare !== 'true' || gitDir !== dir) return `the export repo ${dir} is not a bare git repo`;
  const id = readMarker(dir);
  if (id !== meta('db_id')) return `the export repo ${dir} belongs to ${id ? `store ${id}` : 'no store'}, not this one (${meta('db_id')})`;
  let headRef = ''; try { headRef = gitIn(dir, ['symbolic-ref', 'HEAD']); } catch { /* detached */ }
  return headRef === exportRef() ? '' : `the export repo's HEAD is ${headRef || 'detached'}, not ${exportRef()}`;
}
const markerFile = (dir: string) => path.join(dir, 'board-store-db');
function readMarker(dir: string): string { try { return fs.readFileSync(markerFile(dir), 'utf8').trim(); } catch { return ''; } } // not-board: export repo marker
export function closeSqliteBoard(): void { open?.db.close(); open = null; }
export function sqliteBoard(): SqliteBoard | null { return open; }
/** Is the open store the one for this board root? (A process may touch other checkouts, tests do: those stay on git.) */
export function storeFor(root: string): boolean {
  if (!open) return false;
  const r = path.resolve(root);
  return r === open.root || r === open.realRoot;
}

/** Repo-relative path of a board path under the open root's data/ (not data/decisions/), or null (node:fs answers). */
export function relOf(p: fs.PathLike): string | null {
  if (!open) return null;
  const abs = path.resolve(p instanceof URL ? p.pathname : String(p));
  for (const base of [open.root, open.realRoot]) {
    const r = path.relative(base, abs).split(path.sep).join('/');
    if (r === 'data' || (r.startsWith('data/') && r !== 'data/decisions' && !r.startsWith('data/decisions/'))) return r;
  }
  return null;
}

const sysErr = (code: string, errno: number, msg: string, syscall: string, p: string) =>
  Object.assign(new Error(`${code}: ${msg}, ${syscall} '${p}'`), { code, errno, syscall, path: p });
type Row = { content: Uint8Array; mtime_ms: number; seq: number };
const row = (rel: string): Row | undefined => open!.q.row.get(rel) as Row | undefined;
/** `rel/` < every descendant < `rel0` ('0' is the byte after '/'). */
const range = (rel: string): [string, string] => [`${rel}/`, `${rel}0`];
const isDirRel = (rel: string): boolean => rel === 'data' || !!open!.q.gt.get(...range(rel));
/** node:fs says ENOTDIR when an ancestor is a file (`card.md/x`), ENOENT otherwise. */
function missing(syscall: string, rel: string, p: string): Error {
  for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) if (row(rel.slice(0, i))) return sysErr('ENOTDIR', -20, 'not a directory', syscall, p);
  return sysErr('ENOENT', -2, 'no such file or directory', syscall, p);
}

export function readFile(rel: string, p: string): Buffer {
  const r = row(rel);
  if (r) return Buffer.from(r.content);
  if (isDirRel(rel)) throw sysErr('EISDIR', -21, 'illegal operation on a directory', 'read', p);
  throw missing('open', rel, p);
}
/** The names directly in a folder, sorted: one indexed lookup per name, not one per file below it. */
export function readDir(rel: string, p: string): { name: string; dir: boolean }[] {
  if (row(rel)) throw sysErr('ENOTDIR', -20, 'not a directory', 'scandir', p);
  const [lo, hi] = range(rel);
  const out: { name: string; dir: boolean }[] = [];
  let r = open!.q.gt.get(lo, hi) as { rel: string } | undefined;
  while (r) {
    const rest = r.rel.slice(lo.length); const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    out.push({ name, dir: slash >= 0 });
    // past a file: the next row; past a folder: from `name0` on, after every `name/…`
    r = (slash < 0 ? open!.q.gt.get(r.rel, hi) : open!.q.ge.get(`${lo}${name}0`, hi)) as { rel: string } | undefined;
  }
  if (!out.length && rel !== 'data') throw missing('scandir', rel, p);
  return out;
}
export function exists(rel: string): boolean { return !!row(rel) || isDirRel(rel); }
/** A node:fs Stats look-alike (isFile, isDirectory, size, mtime(Ms), ino). A folder's mtime and ino are the newest of
 *  its files', so a cache keyed on a folder's stat sees every write under it. */
export function stat(rel: string, p: string): fs.Stats {
  const r = row(rel);
  let dir = false; let mtimeMs = 0; let ino = 0;
  if (r) { mtimeMs = Number(r.mtime_ms); ino = Number(r.seq); }
  else {
    const d = open!.q.dirStat.get(...range(rel)) as { m: number | null; s: number | null; n: number };
    if (!Number(d.n) && rel !== 'data') throw missing('stat', rel, p);
    dir = true; mtimeMs = Number(d.m ?? 0); ino = Number(d.s ?? 0);
  }
  const t = new Date(mtimeMs);
  return {
    isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false, isFIFO: () => false, isSocket: () => false,
    isBlockDevice: () => false, isCharacterDevice: () => false, size: r ? r.content.byteLength : 0,
    mtimeMs, mtime: t, ctimeMs: mtimeMs, ctime: t, atimeMs: mtimeMs, atime: t, birthtimeMs: mtimeMs, birthtime: t,
    dev: 0, ino, mode: dir ? 0o40755 : 0o100644, nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, blocks: 0,
  } as unknown as fs.Stats;
}

/** The newest change number (0 before any write). */
export function headSeq(): number { return Number((open!.q.head.get() as { s: number }).s); }
/** Every file under a folder (`data/tasks`), sorted, with the change that last wrote it (0 = imported). */
export function listUnder(rel: string): { rel: string; seq: number }[] {
  return (open!.q.under.all(...range(rel)) as { rel: string; seq: number }[]).map((r) => ({ rel: r.rel, seq: Number(r.seq) }));
}

/** Changes with every row written since the store was opened: by another connection (data_version), or by this one, a write that was
 *  taken back included (total_changes). A change number cannot say that: it is given again after a rollback. */
const markNow = () => `${opened}:${(open!.q.mark.get() as { data_version: number }).data_version}:${(open!.q.count.get() as { n: number }).n}`;
/** The mark for a reader that remembers what it read, or null inside a transaction: what it reads there may never have been. */
export function writeMark(): string | null { return open && !open.db.isTransaction ? markNow() : null; }
/** The latest commits of this process, each with the marks before and after it. */
let ownWrites: { from: string; to: string; rels: string[] }[] = [];
const OWN_WRITES = 256;
/** The files written since `mark`, when commit() here made every write since, else null: anything may have changed. */
export function writesSince(mark: string): string[] | null {
  const now = writeMark(), first = ownWrites.findIndex((w) => w.from === mark);
  if (mark === now) return [];
  const since = first < 0 ? [] : ownWrites.slice(first);
  return since.length && since.at(-1)!.to === now && since.every((w, i) => !i || w.from === since[i - 1].to) ? since.flatMap((w) => w.rels) : null;
}

/** The random word, null when a trigger is not there as it was made, or the word is gone. */
function sealWord(db: DatabaseSync): string | null {
  const have = new Map((db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[]).map((t) => [t.name, t.sql]));
  if (!SEALED.every((t) => have.get(t.name) === t.sql)) return null;
  return (db.prepare("SELECT v FROM meta WHERE k = 'outcomes_seal'").get() as { v: string } | undefined)?.v || null;
}
function sealWith(db: DatabaseSync): void {
  if (sealWord(db)) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of SEALED) db.exec(`DROP TRIGGER IF EXISTS ${t.name}; ${t.sql};`);
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('outcomes_seal', ?)").run(randomUUID()); // new: nobody knows what was written without the triggers
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
/** Has the open store keep its seal, for one made by an older kit. Throws when it cannot now (read-only, or another program is writing:
 *  this does not wait for it). */
export function sealOutcomes(): void {
  const { db } = open!;
  db.exec('PRAGMA busy_timeout = 0');
  try { sealWith(db); } finally { db.exec('PRAGMA busy_timeout = 15000'); }
}
/** The seal as it is now; null when the db does not keep one. With the schema's own version: triggers that were taken away for a while
 *  and put back count as another seal. */
export function outcomesSeal(): string | null {
  const { db } = open!, word = sealWord(db);
  return word && `${(db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version}.${word}`;
}

/** The next files under a folder after the one named `after` ('' = from the first), at most `limit`, with their bytes. A file is no
 *  folder, as for readDir; one that is not there has no files. */
export function pageUnder(rel: string, after: string, limit: number): { name: string; content: Uint8Array }[] {
  if (row(rel)) throw sysErr('ENOTDIR', -20, 'not a directory', 'scandir', rel);
  const [lo, hi] = range(rel);
  return (open!.q.page.all(lo + after, hi, limit) as { rel: string; content: Uint8Array }[]).map((r) => ({ name: r.rel.slice(lo.length), content: r.content }));
}

/** A write whose `expect` bytes no longer match (write.ts answers 409). */
export class StoreConflict extends Error {}
/** Write board files in one transaction and keep the change for the export. `expect`: rel -> bytes the caller based its
 *  change on (null: the file must not exist); a mismatch throws StoreConflict and writes nothing. Returns the new change number. */
export function commit(files: { rel: string; content: string | Buffer }[], message: string, expect: Record<string, Buffer | string | null> = {}): number {
  const { db, q } = open!;
  db.exec('BEGIN IMMEDIATE');
  try {
    const from = markNow(); // no other connection writes from here to the COMMIT
    for (const f of files) if (Object.hasOwn(expect, f.rel)) {
      const r = row(f.rel); const want = expect[f.rel];
      if (want === null ? !!r : !r || !Buffer.from(r.content).equals(Buffer.from(want))) throw new StoreConflict(`${f.rel} changed while this write was prepared; re-read it and retry`);
    }
    // As in git, a path is a file or a folder, never both: `data/a` and `data/a/b` cannot both be files.
    const writing = new Set(files.map((f) => f.rel));
    for (const rel of writing) {
      for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) {
        const up = rel.slice(0, i);
        if (row(up) || writing.has(up)) throw new StoreConflict(`${rel}: ${up} is a file, so it cannot hold one; nothing was written`);
      }
      if (isDirRel(rel)) throw new StoreConflict(`${rel} is a folder, so it cannot be written as a file; nothing was written`);
    }
    const now = Date.now();
    const seq = Number(q.change.run(new Date(now).toISOString(), message).lastInsertRowid);
    // the last content of a rel named twice wins, as on disk
    for (const [rel, b] of new Map(files.map((f) => [f.rel, Buffer.from(f.content)]))) { q.put.run(rel, b, now, seq); q.keep.run(seq, rel, b); }
    const to = markNow();
    db.exec('COMMIT');
    ownWrites = [...ownWrites, { from, to, rels: [...writing] }].slice(-OWN_WRITES);
    return seq;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function meta(k: string): string | null { return (open!.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null; }
const setMeta = (k: string, v: string) => open!.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, v);
export function fileCount(): number { return Number((open!.db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n); }

const alive = (pid: number) => { try { process.kill(pid, 0); return pid > 0; } catch (k) { return codeOf(k) === 'EPERM'; } };
/** Fill an empty store with the data repo's committed data/ files (`files`: HEAD's blob bytes, so the store starts
 *  from exactly what git holds, whatever the working tree's line-ending filters do), after making the store's export
 *  repo (`<db folder>/export.git`). Under the import lock (meta import_pid, claimed in the transaction that checks the
 *  store is empty), so a second import of the same db refuses instead of racing. The files and the import's meta are
 *  one transaction: an import either completed or left an empty store. */
export function importFromDisk(files: { rel: string; content: Buffer }[], at: { branch: string; head: string }): number {
  const { db, realRoot } = open!;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (fileCount() > 0) throw new Error('the store already has files; import refused');
    const held = Number(meta('import_pid') ?? 0);
    if (held && held !== process.pid && alive(held)) throw new Error(`another import (pid ${held}) is filling this store; import refused`);
    setMeta('import_pid', String(process.pid));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  try {
    const exportDir = makeExportRepo(path.join(path.dirname(path.resolve(open!.dbPath)), 'export.git'), at);
    db.exec('BEGIN IMMEDIATE');
    try {
      const put = db.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, ?, 0)');
      const now = Date.now();
      for (const f of files) put.run(f.rel, f.content, now);
      setMeta('root', realRoot); setMeta('branch', at.branch); setMeta('head', at.head);
      setMeta('export_repo', exportDir); setMeta('export_branch', at.branch); setMeta('export_head', at.head);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } finally { db.prepare("DELETE FROM meta WHERE k = 'import_pid' AND v = ?").run(String(process.pid)); }
  return fileCount();
}
/** Clone the checkout bare into `dir`, its export branch at the checkout's HEAD and HEAD naming it, marked with this
 *  db_id: built in a temp folder and renamed into place, so `dir` is a whole clone or absent. An existing `dir` is never
 *  removed (it may hold another store's exports, or this one's): the import refuses. Returns the real path. */
function makeExportRepo(dir: string, at: { branch: string; head: string }): string {
  const dbId = meta('db_id')!;
  if (fs.existsSync(dir)) { // not-board: export repo
    const id = readMarker(dir);
    throw new Error(`${dir} already exists (${id === dbId ? "left by an import of this store that stopped" : id ? `store ${id}'s export repo` : 'no store marker'}); move it away or give the db its own folder; nothing imported`);
  }
  const tmp = `${dir}.${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true }); // not-board: export repo
  try {
    gitIn(path.dirname(tmp), ['clone', '--quiet', '--bare', open!.realRoot, tmp]);
    for (const k of ['user.name', 'user.email']) {
      let v = ''; try { v = gitIn(open!.realRoot, ['config', '--get', k]); } catch { continue; }
      if (v) gitIn(tmp, ['config', k, v]);
    }
    gitIn(tmp, ['update-ref', `refs/heads/${at.branch}`, at.head]);
    gitIn(tmp, ['symbolic-ref', 'HEAD', `refs/heads/${at.branch}`]);
    fs.writeFileSync(markerFile(tmp), dbId + '\n'); // not-board: export repo marker
    fs.renameSync(tmp, dir); // not-board: export repo
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; } // not-board: export repo
  return fs.realpathSync(dir);
}
/** The store's export repo (real path), or null before an import. */
export const exportRepo = (): string | null => meta('export_repo');
/** The ref the export moves in the export repo. */
export const exportRef = (): string => `refs/heads/${meta('export_branch')}`;

/** Take the export lock for `pid` in one transaction, so two exports taking over the same dead holder cannot both win.
 *  Returns the live holder's pid when it is held, else null. */
export function takeExportLock(pid: number, alive: (p: number) => boolean): number | null {
  const db = open!.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    const held = Number(meta('export_pid') ?? 0);
    if (held && held !== pid && alive(held)) { db.exec('ROLLBACK'); return held; }
    setMeta('export_pid', String(pid));
    db.exec('COMMIT');
    return null;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export function releaseExportLock(pid: number): void { open?.db.prepare("DELETE FROM meta WHERE k = 'export_pid' AND v = ?").run(String(pid)); }
export function pendingCount(): number { return Number((open!.db.prepare('SELECT COUNT(*) AS n FROM changes WHERE exported = 0').get() as { n: number }).n); }
export interface Change { seq: number; at: string; message: string; files: { rel: string; content: Buffer }[] }
/** Changes not yet exported, oldest first, with the bytes each file had after that change. */
export function pendingChanges(limit = 500): Change[] {
  const db = open!.db;
  const rows = db.prepare('SELECT seq, at, message FROM changes WHERE exported = 0 ORDER BY seq LIMIT ?').all(limit) as { seq: number; at: string; message: string }[];
  const files = db.prepare('SELECT rel, content FROM change_files WHERE seq = ? ORDER BY rel');
  return rows.map((r) => ({ seq: Number(r.seq), at: r.at, message: r.message, files: (files.all(r.seq) as { rel: string; content: Uint8Array }[]).map((f) => ({ rel: f.rel, content: Buffer.from(f.content) })) }));
}
/** The changes of some files not yet exported, oldest first, and the commit the export stands at: one snapshot, so an
 *  export running meanwhile neither hides a change nor shows it twice. */
export function unexportedChanges(rels: string[]): { exportHead: string; changes: { seq: number; rel: string; content: Buffer }[] } {
  const db = open!.db;
  db.exec('BEGIN');
  try {
    const rows = db.prepare(`SELECT seq, rel, content FROM change_files WHERE rel IN (${rels.map(() => '?').join(', ')}) ORDER BY seq`).all(...rels) as { seq: number; rel: string; content: Uint8Array }[];
    return { exportHead: meta('export_head')!, changes: rows.map((r) => ({ seq: Number(r.seq), rel: r.rel, content: Buffer.from(r.content) })) };
  } finally { db.exec('COMMIT'); }
}
/** Change `seq` (and any before it) is in the export repo, whose branch is now at `exportHead`: marked exported, its
 *  kept bytes dropped (files keeps the current bytes) and export_head moved, in one transaction. */
export function markExported(seq: number, exportHead: string): void {
  const db = open!.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM change_files WHERE seq IN (SELECT seq FROM changes WHERE exported = 0 AND seq <= ?)').run(seq);
    db.prepare('UPDATE changes SET exported = 1 WHERE exported = 0 AND seq <= ?').run(seq);
    setMeta('export_head', exportHead);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
/** Every rel and its bytes (compare). */
export function allFiles(): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const r of open!.db.prepare('SELECT rel, content FROM files ORDER BY rel').all() as { rel: string; content: Uint8Array }[]) out.set(r.rel, Buffer.from(r.content));
  return out;
}
/** A checked copy of the open db at `dest` (checkedDbCopy). */
export function snapshotDb(dest: string, o: CopyOpts = {}): void { checkedDbCopy(open!.db, dest, o); }

/** The files SQLite may keep beside a db. */
const SIDE_FILES = ['-wal', '-shm', '-journal'];
export interface CopyOpts { /** Test seam: runs on the raw copy before it is checked. */ afterCopy?: (tmp: string) => void }
/** A copy of a board db taken before a risky step (a schema migration, a kit update), checked before anything goes on.
 *  `src`: an open connection, or a db path opened read-only (another process may be writing it; WAL readers do not
 *  block it). The copy is SQLite's own consistent snapshot (VACUUM INTO, an online copy: it sees one transaction's state,
 *  never half a write) into a temp file, switched to journal_mode DELETE so it is ONE file, then `PRAGMA integrity_check`
 *  on it must say exactly `ok`. Only then is it renamed to `dest`. Any failure removes the temp file and its side files
 *  and throws with SQLite's own words; `dest` is then not written. */
export function checkedDbCopy(src: DatabaseSync | string, dest: string, o: CopyOpts = {}): void {
  const tmp = `${dest}.${process.pid}.tmp`;
  const drop = () => { for (const f of [tmp, ...SIDE_FILES.map((s) => tmp + s)]) fs.rmSync(f, { force: true }); }; // not-board: db copy
  drop();
  try {
    // VACUUM INTO takes an empty file: made first, owner-only, so the copy is never readable by more than its owner.
    fs.writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' }); // not-board: db copy
    if (typeof src === 'string') {
      const db = new (sqliteModule().DatabaseSync)(src, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 15000;'); db.prepare('VACUUM INTO ?').run(tmp); } finally { db.close(); }
    } else src.prepare('VACUUM INTO ?').run(tmp);
    o.afterCopy?.(tmp);
    const c = new (sqliteModule().DatabaseSync)(tmp);
    let mode = ''; let lines: string[] = []; let board = false;
    try {
      mode = String((c.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode?: unknown } | undefined)?.journal_mode ?? '');
      lines = (c.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[]).map((r) => String(Object.values(r)[0]));
      if (lines.length === 1 && lines[0] === 'ok') {
        const have = c.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => '?').join(', ')})`).get(...TABLES) as { n: number };
        board = Number(have.n) === TABLES.length
          && Number((c.prepare(`SELECT COUNT(*) AS n FROM meta WHERE k IN ('db_id', ${IMPORT_META.map(() => '?').join(', ')})`).get(...IMPORT_META) as { n: number }).n) === IMPORT_META.length + 1
          && !!c.prepare('SELECT 1 FROM files LIMIT 1').get();
      }
    } finally { c.close(); }
    if (mode.toLowerCase() !== 'delete') throw new Error(`journal_mode on the copy is ${mode || 'unknown'}, not delete`);
    if (lines.length !== 1 || lines[0] !== 'ok') throw new Error(`integrity_check on the copy said: ${lines.slice(0, 3).join('; ') || 'nothing'}`);
    // An empty or foreign SQLite file passes integrity_check too, but restores no board.
    if (!board) throw new Error('the copy is not a board store (no board tables, store id, import record or files)');
    for (const s of SIDE_FILES) fs.rmSync(tmp + s, { force: true }); // not-board: db copy
    fs.renameSync(tmp, dest); // not-board: db copy
  } catch (e) {
    drop();
    throw new Error(`the copy of ${typeof src === 'string' ? src : 'the board db'} failed (${messageOf(e).split('\n')[0]}); nothing kept`);
  }
}

/** Keep the `keep` newest copies in `dir` whose names match `re` (names start with an ISO time, so the name sorts by
 *  age), always counting `taken` (the copy just made, kept whatever sorts after it, e.g. after the clock was set back),
 *  and remove the rest; also every -wal/-shm/-journal beside a matching name (a checked copy is one file, so any
 *  side file is a leftover) and temp files of copies whose process is gone. Returns the names removed. Never throws. */
export function pruneCopies(dir: string, re: RegExp, keep: number, taken = ''): string[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; } // not-board: backups folder
  const gone: string[] = [];
  const rm = (n: string) => { try { fs.rmSync(path.join(dir, n), { force: true }); gone.push(n); } catch { /* left for the next prune */ } }; // not-board: backups folder
  const copies = names.filter((n) => re.test(n) && n !== taken).sort().reverse();
  for (const n of copies.slice(Math.max(0, keep - (taken && names.includes(taken) ? 1 : 0)))) rm(n);
  for (const n of names) {
    const side = /^(.*?)(-wal|-shm|-journal)$/.exec(n);
    if (side && re.test(side[1])) { rm(n); continue; }
    const t = /^(.*)\.(\d+)\.tmp(?:-wal|-shm|-journal)?$/.exec(n);
    if (t && re.test(t[1]) && Number(t[2]) !== process.pid && !alive(Number(t[2]))) rm(n);
  }
  return gone;
}
