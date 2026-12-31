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
import { codeOf, fieldsOf, isFields, messageOf, parseJson } from './unknown.ts';
import { isPlain, type LogEnd, namesOn, readLog } from './board-log.ts';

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
/** The tables' text as SQLite keeps it in sqlite_master. */
const TABLE_TEXTS = SCHEMA.split('\n').filter((l) => l.startsWith('CREATE TABLE')).map((l) => l.replace('IF NOT EXISTS ', '').replace(/;$/, ''));
// meta: db_id (random, set at creation; the export's Board-Change trailer and the export repo's marker name it), root
// (real path of the checkout the import read: the only one the store serves), branch and head (the checkout's branch and
// HEAD at the import), export_repo, export_branch, export_head (the commit the store made last there, or the imported
// HEAD before any), import_pid (the import lock), export_pid (the export lock).
const IMPORT_META = ['root', 'branch', 'head', 'export_repo', 'export_branch', 'export_head'];

interface Stmts { row: StatementSync; gt: StatementSync; ge: StatementSync; dirStat: StatementSync; under: StatementSync; page: StatementSync; put: StatementSync; keep: StatementSync; change: StatementSync; head: StatementSync; mark: StatementSync; count: StatementSync; names: StatementSync; schema: StatementSync }
export interface SqliteBoard { root: string; realRoot: string; dbPath: string; db: DatabaseSync; q: Stmts; /** board-log.ts can read this db's pages. */ isPlain: boolean; /** The db file it has open (fileAt), '' = not sure. */ file: string; /** isOurs() at a schema_version. */ ours: { version: number; is: boolean } | null }
let open: SqliteBoard | null = null;
let opened = 0;
/** How long a write waits for another program's. A program that does one thing (import, export, a migration) can wait. */
const PROGRAM_WAIT_MS = 15_000;
let waitMs = PROGRAM_WAIT_MS;
/** From here on this process, which answers others meanwhile, waits no longer than this for another program's write. */
export function waitAtMost(ms: number): void { waitMs = ms; open?.db.exec(`PRAGMA busy_timeout = ${ms}`); }

const gitIn = (dir: string, args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();

/** The file at a path now, '' = none. Another file put there has another inode, as long as this one is open. */
const idOf = (s: fs.BigIntStats | undefined) => (s ? `${s.dev}:${s.ino}` : '');
const fileAt = (dbPath: string) => idOf(fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false })); // not-board: the db file
/** Looked at before the db is opened: closing a file here drops every lock that SQLite holds on it in this process. */
function firstPageIsPlain(dbPath: string): boolean {
  let fd = -1; const head = Buffer.alloc(100);
  try { fd = fs.openSync(dbPath, 'r'); return !fs.readSync(fd, head, 0, 100, 0) || isPlain(head); } catch (e) { return codeOf(e) === 'ENOENT'; } finally { if (fd >= 0) fs.closeSync(fd); } // not-board: the db file
}

/** Open the store for the board at `root` (one per process: opening another closes the first). `create: true` (only
 *  `board-store import`) makes the file and its tables. `create: false` (every other reader) never creates or writes the
 *  file and throws when it is missing, is not a board store, or cannot stand for this checkout (storeProblem). */
export function openSqliteBoard(root: string, dbPath: string, { create = false }: { create?: boolean } = {}): SqliteBoard {
  closeSqliteBoard();
  if (!create && !fs.existsSync(dbPath)) throw new Error(`no board store at ${dbPath} (only board-store import creates one)`); // not-board: the db file
  if (create) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const plain = firstPageIsPlain(dbPath), before = fileAt(dbPath), db = new (sqliteModule().DatabaseSync)(dbPath);
  try {
    if (create) { db.exec(SCHEMA); db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('db_id', ?)").run(randomUUID()); }
    else {
      const have = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => '?').join(', ')})`).get(...TABLES) as { n: number };
      if (Number(have.n) !== TABLES.length) {
        throw Object.assign(new Error(`${dbPath} is not a board store (no board tables)`), { code: 'DASKS_STORE_NO_TABLES' });
      }
    }
    waitMs = PROGRAM_WAIT_MS; db.exec(`PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${waitMs};`);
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
    names: db.prepare('SELECT rel FROM files WHERE rel > ? AND rel < ? ORDER BY rel'), schema: db.prepare('PRAGMA schema_version'),
  };
  const file = fileAt(dbPath);
  open = { root: path.resolve(root), realRoot: fs.realpathSync(root), dbPath, db, q, isPlain: plain, file: !before || before === file ? file : '', ours: null };
  opened++; known = []; seen = null;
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
/** A piece of work that reads, decides and writes (exclusively). `mark`: what its reads are of, with its own writes. */
let section: { mark: string } | null = null;
/** Inside a transaction that is not a section's: what is read there may never have been. A section's holds no write between two commits. */
const isInWrite = () => open!.db.isTransaction && !section;
/** The mark for a reader that remembers what it read, or null inside a write. */
export function writeMark(): string | null { return open && !isInWrite() ? look() : null; }

/** What was written between two marks. `isWhole`: these are all; else a file may also be gone, or have another name, without being named. */
export interface Written { rels: string[]; isWhole: boolean }
/** The last steps from one mark to the next: this process's own commits, and what the log told of others' (board-log.ts). */
let known: ({ from: string; to: string } & Written)[] = [];
const KNOWN_STEPS = 5000;
const step = (from: string, to: string, w: Written) => { known.push({ from, to, ...w }); if (known.length > 2 * KNOWN_STEPS) known = known.slice(-KNOWN_STEPS); };
/** The files written since `mark`, null = anything may have changed. */
export function writesSince(mark: string): Written | null { return between(mark, writeMark()); }
function between(mark: string, now: string | null): Written | null {
  if (mark === now) return { rels: [], isWhole: true };
  const first = known.findIndex((w) => w.from === mark);
  const since = first < 0 ? [] : known.slice(first);
  if (since.at(-1)?.to !== now || !since.every((w, i) => !i || w.from === since[i - 1].to)) return null;
  return { rels: since.flatMap((w) => w.rels), isWhole: since.every((w) => w.isWhole) };
}

/** Are the tables exactly the ones made here, with no trigger? Only then is a changed file's name where board-log.ts looks for it, and
 *  did a commit write just the files it was given. Looked at again when the schema changes. */
function isOurs(version: number): boolean {
  const s = open!;
  if (s.ours?.version !== version) {
    const texts = (s.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table'").all() as { sql: string }[]).map((r) => r.sql);
    s.ours = { version, is: TABLE_TEXTS.every((t) => texts.includes(t)) && !s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger'").get() };
  }
  return s.ours.is;
}
const schemaNow = () => (open!.q.schema.get() as { schema_version: number }).schema_version;

/** Where the store stands, told without its content. `db`: the db file's stamp, '' while a write right after this look could leave it as it is. */
interface Standing { log: LogEnd | null; db: string; schema: number }
/** The last mark given out, and where the store stood then or earlier; null = nobody could look. */
let seen: { mark: string; at: Standing | null } | null = null;
/** Looks where the store stands, and at what was written since `was`. Only while nobody can write: inside BEGIN IMMEDIATE. */
function standing(was: Standing | null, isSameDb = false): { at: Standing; written: Written | null } | null {
  try {
    const { dbPath } = open!, file = fs.realpathSync(dbPath), stat = fs.statSync(file, { bigint: true }); // not-board: the db file
    if (idOf(stat) !== open!.file) return null; // another file was put in its place
    const { end, pages, size } = readLog(`${file}-wal`, was?.log), first = pages?.get(1);
    if (first && !isPlain(first)) open!.isPlain = false;
    const at = { log: end, db: isOld(stat) ? stampFrom(stat) : '', schema: schemaNow() };
    // Without a log then, only a db file nobody touched since says that the log of now has every write since.
    if (!was || !pages || !open!.isPlain || !isOurs(at.schema) || at.schema !== was.schema || ((isSameDb || !was.log) && (!was.db || was.db !== at.db))) return { at, written: null };
    const names = pages.size ? namesOn({ pages, size }) : [];
    return { at, written: names && { rels: [...names].filter((n) => n.startsWith('data/')), isWhole: !pages.size } };
  } catch { return null; }
}
/** Runs `run` while nobody can write; null when somebody does for longer than `forMs`, or this user may not. */
function whileStill<T>(run: () => T, forMs = 250): T | null {
  const { db } = open!;
  if (section && db.isTransaction) return run(); // nobody can already
  db.exec(`PRAGMA busy_timeout = ${forMs}`);
  try { db.exec('BEGIN IMMEDIATE'); } catch { return null; } finally { db.exec(`PRAGMA busy_timeout = ${waitMs}`); }
  try { return run(); } finally { db.exec('ROLLBACK'); }
}
/** The mark of now. When it is a new one, somebody wrote: what, is looked up at once, before the log is started over. */
function look(): string {
  if (seen?.mark === markNow()) return seen.mark;
  if (!whileStill(() => { follow(); return true; })) seen = { mark: markNow(), at: null };
  return seen!.mark;
}
/** Inside BEGIN IMMEDIATE: brings `seen` up to now. */
function follow(): void {
  const mark = markNow(), now = standing(seen?.at ?? null);
  if (seen && seen.mark !== mark && now?.written) step(seen.mark, mark, now.written);
  seen = { mark, at: now?.at ?? null };
}
/** Where the store stands, to keep over a restart; null = it cannot be told. */
export function standingNow(): { mark: string; text: string } | null {
  if (!open || isInWrite()) return null;
  return whileStill(() => { follow(); return seen?.at ? { mark: seen.mark, text: JSON.stringify(seen.at) } : null; });
}
/** What was written since a kept standing, with the mark of now; null = anything may have changed. The db file itself must be as it was:
 *  while the server is stopped other things than SQLite can change it. */
export function writtenSince(kept: string): { mark: string; written: Written } | null {
  const was = standingFrom(kept);
  if (!was || !open || isInWrite()) return null;
  return whileStill(() => { follow(); const w = standing(was, true)?.written; return w ? { mark: seen!.mark, written: w } : null; });
}
function standingFrom(kept: string): Standing | null {
  try {
    const { log, db, schema } = fieldsOf(parseJson(kept));
    if (typeof db !== 'string' || typeof schema !== 'number') return null;
    if (log === null) return { log, db, schema };
    return isFields(log) && typeof log.salt === 'string' && typeof log.frame === 'number' && typeof log.sum === 'string' ? { log: { salt: log.salt, frame: log.frame, sum: log.sum }, db, schema } : null;
  } catch { return null; }
}

/** The store's files as they were at `mark`. `stamp`: two of them are the same only when no program wrote to the store in between, however
 *  it did: no SQL says that (a BLOB written in place fires no trigger), but each write moves a change time (ctime), which no program can
 *  set. `isSettled`: also a write that comes right after this look will move it; keep no stamp that is not. */
export interface StoreFiles { mark: string; stamp: string; isSettled: boolean }
/** A write this soon after another can get the same change time, by the tick of the disk's clock; or by its second, when it keeps no more. */
const TICK_MS = 50, COARSE_MS = 2000;
const ageOf = (changed: bigint) => Date.now() - Number(changed / 1_000_000n);
const isOld = (s: fs.BigIntStats) => ageOf(s.ctimeNs) > (s.ctimeNs % 1_000_000_000n ? TICK_MS : COARSE_MS);
const stampFrom = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
/** The db and its write-ahead log, which counts only while it holds something: every open and close makes or removes an empty one. */
function lookAtFiles(): fs.BigIntStats[] {
  const db = fs.realpathSync(open!.dbPath); // not-board: the db file; SQLite keeps the log beside the real one
  return [db, `${db}-wal`].flatMap((f) => { const s = fs.statSync(f, { bigint: true, throwIfNoEntry: false }); return s?.size ? [s] : []; }); // not-board: the db file
}
/** null = it cannot be told now: inside a transaction, when somebody writes meanwhile, or when the db file is not the one that was opened. */
export function storeFiles(): StoreFiles | null {
  const mark = writeMark();
  if (!mark) return null;
  try {
    const files = lookAtFiles(), stamp = files.map(stampFrom).join('|');
    if (idOf(files[0]) !== open!.file) return null;
    const isSettled = files.every(isOld);
    return writeMark() === mark ? { mark, stamp, isSettled } : null;
  } catch { return null; }
}
/** Before the store is closed: empties the write-ahead log into the db, as the last close would, and lets the disk's clock go on, so that
 *  storeFiles() is settled and stays true. When another program is at work it waits for nothing, and the files just change once more. */
export function settleStore(): void {
  const { db } = open!;
  db.exec('PRAGMA busy_timeout = 0');
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* read-only, or in use */ } finally { db.exec(`PRAGMA busy_timeout = ${waitMs}`); }
  try {
    const young = Math.min(...lookAtFiles().map((s) => ageOf(s.ctimeNs)));
    if (young >= 0 && young <= TICK_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TICK_MS + 1 - young);
  } catch { /* gone: nothing is kept */ }
}

/** The names directly in a folder, in no order, from the index alone: no row is looked at. */
export function namesIn(rel: string): string[] {
  const [lo, hi] = range(rel);
  return [...new Set((open!.q.names.all(lo, hi) as { rel: string }[]).map((r) => r.rel.slice(lo.length).split('/', 1)[0]))];
}
/** The next files under a folder after the one named `after` ('' = from the first), at most `limit`, with their bytes. A file is no
 *  folder, as for readDir; one that is not there has no files. */
export function pageUnder(rel: string, after: string, limit: number): { name: string; content: Uint8Array }[] {
  if (row(rel)) throw sysErr('ENOTDIR', -20, 'not a directory', 'scandir', rel);
  const [lo, hi] = range(rel);
  return (open!.q.page.all(lo + after, hi, limit) as { rel: string; content: Uint8Array }[]).map((r) => ({ name: r.rel.slice(lo.length), content: r.content }));
}

/** A write whose `expect` bytes no longer match, or whose section read what is no longer so (write.ts answers 409). */
export class StoreConflict extends Error {}
/** Another program held the store's write lock too long: nothing was read or written. */
export class StoreBusy extends Error {}
/** Run `work`, which reads, decides and writes, while no other program can write: what it decides on is still so when it is stored. The
 *  lock is taken before anything is read, and again right after each commit; should somebody have written in between, the next commit
 *  refuses. Nested, it is part of the outer one. `work` waits for no other writer of the store. */
export function exclusively<T>(work: () => T): T {
  const { db } = open!;
  if (section || db.isTransaction) return work();
  try { db.exec('BEGIN IMMEDIATE'); } catch (e) { throw new StoreBusy(messageOf(e)); }
  try { follow(); section = { mark: seen!.mark }; return work(); } finally { section = null; if (db.isTransaction) db.exec('ROLLBACK'); }
}
/** Did nobody else write a file since the section's reads? */
function isAsRead(): boolean { const others = section && between(section.mark, seen!.mark); return !section || (!!others && others.isWhole && !others.rels.length); }
const CHANGED = 'the board changed while this write was prepared; re-read it and retry';
/** Write board files in one transaction and keep the change for the export. `expect`: rel -> bytes the caller based its
 *  change on (null: the file must not exist); a mismatch throws StoreConflict and writes nothing. Returns the new change number. */
export function commit(files: { rel: string; content: string | Buffer }[], message: string, expect: Record<string, Buffer | string | null> = {}): number {
  const { db, q } = open!; let change: number;
  if (!section || !db.isTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    follow(); // no other connection writes from here to the COMMIT
    if (!isAsRead()) throw new StoreConflict(CHANGED);
    const from = seen!.mark;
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
    const to = markNow(), isAll = isOurs(schemaNow());
    db.exec('COMMIT');
    if (isAll) step(from, to, { rels: [...writing], isWhole: true });
    seen = { mark: to, at: seen!.at }; // where it stood before: right too, a later look then finds this commit's rows in the log once more
    if (section) section.mark = to;
    change = seq;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  // The write stands whatever comes of this: the section's lock again, or a look at where the store is now.
  try { if (section) { db.exec('BEGIN IMMEDIATE'); follow(); } else whileStill(follow, 0); } catch { /* the next commit takes the lock itself */ }
  return change;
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
  const db = open!.db, isOwn = !db.isTransaction; // inside a section it is one snapshot already
  if (isOwn) db.exec('BEGIN');
  try {
    const rows = db.prepare(`SELECT seq, rel, content FROM change_files WHERE rel IN (${rels.map(() => '?').join(', ')}) ORDER BY seq`).all(...rels) as { seq: number; rel: string; content: Uint8Array }[];
    return { exportHead: meta('export_head')!, changes: rows.map((r) => ({ seq: Number(r.seq), rel: r.rel, content: Buffer.from(r.content) })) };
  } finally { if (isOwn) db.exec('COMMIT'); }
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
/** A checked copy of the open db at `dest` (checkedDbCopy). SQLite copies no db inside a transaction: a section gives its lock up for it,
 *  and goes on only when nobody wrote a file meanwhile. */
export function snapshotDb(dest: string, o: CopyOpts = {}): void {
  const { db } = open!, isLocked = !!section && db.isTransaction;
  if (isLocked) db.exec('ROLLBACK');
  checkedDbCopy(db, dest, o);
  if (!isLocked) return;
  db.exec('BEGIN IMMEDIATE'); follow();
  if (!isAsRead()) throw new StoreConflict(CHANGED);
}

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
