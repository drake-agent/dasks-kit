// Board files (docs/storage.md): the one door to the board's git-tracked data/ files. Every read, list, stat and write
// of a file under <root>/data/ (not the gitignored data/decisions/) goes through here, so the store behind the board can
// change in one place. The calls mirror node:fs: same arguments, same return values, same ENOENT/ENOTDIR errors, so a
// caller changes `fs.readFileSync(p)` to `boardFiles.readFileSync(p)` and nothing else. A path that is not a board file
// (run/, config.json, a log) passes straight through to node:fs.
//
// Store `git` (the default): plain node:fs for reads. Writes go through write.ts commitFiles inside withRepoLock.
// Store `sqlite` (config store.mode): a path under the opened board's data/ is answered from src/lib/board-sqlite.ts;
// commitFiles and withRepoLock switch themselves for that root.
import fs from 'node:fs';
import path from 'node:path';
import * as store from './board-sqlite.ts';
import { codeOf } from './unknown.ts';

export type BoardBackend = 'git' | 'sqlite';
let backend: BoardBackend = 'git';
/** Which store answers (set once at start from config store.mode; `sqlite` needs openSqliteBoard first). */
export function setBoardBackend(b: BoardBackend): void {
  if (b === 'sqlite' && !store.sqliteBoard()) throw new Error('sqlite store: open it first (openSqliteBoard)');
  backend = b;
}
export function boardBackend(): BoardBackend { return backend; }
/** The store's rel for a board path in sqlite mode, else null (node:fs answers). */
const rel = (p: unknown): string | null => backend === 'sqlite' && (typeof p === 'string' || p instanceof URL) ? store.relOf(p) : null;
const dirent = (name: string, dir: boolean, parent: string) => ({
  name, parentPath: parent, path: parent, isDirectory: () => dir, isFile: () => !dir, isSymbolicLink: () => false,
  isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false,
}) as unknown as fs.Dirent;

// Each call takes the forms of its node:fs twin that the board uses, with the same result types.
/** fs.readFileSync of a board file. */
export function readFileSync(p: fs.PathOrFileDescriptor, o?: { encoding?: null; flag?: string } | null): Buffer;
export function readFileSync(p: fs.PathOrFileDescriptor, o: { encoding: BufferEncoding; flag?: string } | BufferEncoding): string;
export function readFileSync(p: fs.PathOrFileDescriptor, o?: { encoding?: BufferEncoding | null; flag?: string } | BufferEncoding | null): string | Buffer {
  const r = rel(p); if (r === null) return fs.readFileSync(p, o);
  const b = store.readFile(r, String(p)), enc = typeof o === 'string' ? o : o?.encoding;
  return enc ? b.toString(enc) : b;
}
/** fs.readdirSync of a board folder (names, or Dirents with withFileTypes). */
export function readdirSync(p: fs.PathLike, o?: { withFileTypes?: false }): string[];
export function readdirSync(p: fs.PathLike, o: { withFileTypes: true }): fs.Dirent[];
export function readdirSync(p: fs.PathLike, o?: { withFileTypes?: boolean }): string[] | fs.Dirent[] {
  const r = rel(p), typed = o?.withFileTypes === true;
  if (r === null) return typed ? fs.readdirSync(p, { withFileTypes: true }) : fs.readdirSync(p);
  const ents = store.readDir(r, String(p));
  return typed ? ents.map((e) => dirent(e.name, e.dir, path.resolve(String(p)))) : ents.map((e) => e.name);
}
/** Is there such a board path? Unlike fs.existsSync, which says no to every failure, a look that failed throws: whoever makes or replaces
 *  a file must know that there is none. */
export const existsSync: typeof fs.existsSync = (p) => { const r = rel(p); return r === null ? !!fs.statSync(p, { throwIfNoEntry: false }) : store.exists(r); };
/** fs.statSync of a board path (size, mtime, isDirectory, isFile; `throwIfNoEntry: false` honoured). */
export function statSync(p: fs.PathLike, o?: { throwIfNoEntry?: true }): fs.Stats;
export function statSync(p: fs.PathLike, o: { throwIfNoEntry: false }): fs.Stats | undefined;
export function statSync(p: fs.PathLike, o?: { throwIfNoEntry?: boolean }): fs.Stats | undefined {
  const r = rel(p); if (r === null) return fs.statSync(p, o);
  try { return store.stat(r, String(p)); } catch (e) { if (codeOf(e) === 'ENOENT' && o?.throwIfNoEntry === false) return undefined; throw e; }
}

/** sqlite mode for this root: the store's head (`sqlite:<seq>`, moves on every write), else null (read git as before).
 *  For the readers that read committed board files from git (spec-state.ts) and the decisions witness. */
export function storeHead(root: string): string | null { return backend === 'sqlite' && store.storeFor(root) ? `sqlite:${store.headSeq()}` : null; }
/** sqlite mode for this root: what a reader needs that remembers what it read. `mark` changes with every write by anyone (null inside a
 *  transaction: remember nothing); `since` names the files written since one, null = it cannot say. null in git mode. */
export function storeWrites(root: string): { mark: string | null; since: (mark: string) => store.Written | null } | null {
  return backend === 'sqlite' && store.storeFor(root) ? { mark: store.writeMark(), since: store.writesSince } : null;
}
/** sqlite mode for this root: the files under a folder with their bytes, `limit` at a time, by name after `after`: one query a page,
 *  and none left open between two. null in git mode. */
export function storePage(root: string, relDir: string, after: string, limit: number): { name: string; content: Uint8Array }[] | null {
  return backend === 'sqlite' && store.storeFor(root) ? store.pageUnder(relDir, after, limit) : null;
}
/** sqlite mode for this root: the store's files now, for a reader that wants to know after a restart whether anybody wrote to it meanwhile.
 *  null in git mode, or when it cannot be told. */
export function storeFiles(root: string): store.StoreFiles | null { return backend === 'sqlite' && store.storeFor(root) ? store.storeFiles() : null; }
/** sqlite mode for this root: where the store stands, to keep over a restart, and what was written since. null = it cannot be told. */
export function storeStanding(root: string): ReturnType<typeof store.standingNow> { return backend === 'sqlite' && store.storeFor(root) ? store.standingNow() : null; }
export function storeWrittenSince(root: string, kept: string): ReturnType<typeof store.writtenSince> { return kept && backend === 'sqlite' && store.storeFor(root) ? store.writtenSince(kept) : null; }
/** sqlite mode for this root: the names in a folder, null in git mode. */
export function storeNames(root: string, relDir: string): string[] | null { return backend === 'sqlite' && store.storeFor(root) ? store.namesIn(relDir) : null; }
/** Brings the store's files to rest before the process ends, so that what storeFiles says then still holds at the next start. */
export function settleStore(root: string): void { if (backend === 'sqlite' && store.storeFor(root)) store.settleStore(); }
/** Where the board's git history is: in sqlite mode the store's export repo (the checkout's data/ commits stop at the
 *  import), else `root`. For the git-history readers (digest.ts, the decisions witness). */
export function historyRoot(root: string): string { return storeHead(root) === null ? root : store.exportRepo() ?? root; }
/** The whole written past of some board files: the git history up to `rev` in `repo`, then the store's changes it does not
 *  hold yet, oldest first (none in git mode). */
export function fileHistory(root: string, rels: string[]): { repo: string; rev: string; pending: { seq: number; rel: string; content: Buffer }[] } {
  if (storeHead(root) === null) return { repo: root, rev: 'HEAD', pending: [] };
  const { exportHead, changes } = store.unexportedChanges(rels);
  return { repo: historyRoot(root), rev: exportHead, pending: changes };
}
/** sqlite mode: files under a folder (`data/tasks`) with the change that last wrote each. */
export const storeList = (relDir: string) => store.listUnder(relDir);

// The git-store server's stat sweep of data/ (docs/storage.md "Outside edits"). macOS FSEvents can drop file events on a
// busy machine, so the file watcher alone could leave an outside edit (a hand edit, another process's commit) unseen
// until the 10-minute full reload. The server compares a stat of every watched file under data/ every 2 s and reports
// each file that changed since the last sweep or watcher event through its usual reload path. Stat only, no reads.

/** The most files a sweep stats; past it the sweep stops (the watcher and the 10-minute reload still run). */
export const SWEEP_MAX_FILES = 300_000;
/** So many files are looked at in one go (some 5 ms), before others may run. */
const SWEEP_STEP = 1000;

/** Files the watcher and the sweep skip: temp files, dot files and folders, decisions/ (the ledger). `f` is relative to
 *  data/ in the platform's separators, as fs.watch names it. */
export function unwatched(f: string): boolean {
  return f.endsWith('.tmp') || f.startsWith('.') || f.includes(`${path.sep}.`) || f === 'decisions' || f.startsWith(`decisions${path.sep}`);
}

/** One look at a file on disk, null = it cannot be looked at (gone, no permission, a loop of links). */
function lookAt(file: string): fs.BigIntStats | null { try { return fs.statSync(file, { bigint: true }); } catch { return null; } }
const stampFrom = (s: fs.BigIntStats) => `${s.mtimeNs}:${s.size}:${s.ino}`;
const changeFrom = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');

/** A file's stamp: changes with every write (mtime, size, inode), not with a mode or extended-attribute change. */
export function stampOf(file: string): string | null { const s = lookAt(file); return s?.isFile() ? stampFrom(s) : null; }

/** What tells one writing of a board file from the next, for a reader that remembers what it read: changes with every write, replacement
 *  and metadata edit, as no program can set a file's change time (ctime). `changed`: that time, in ms. null = nothing may be
 *  remembered, only reading the file says what it is: it cannot be looked at, or the sqlite store has it, whose change number is
 *  given again when the write that took it is rolled back. */
export function changeOf(file: string): { stamp: string; changed: number } | null {
  const s = rel(file) === null ? lookAt(file) : null;
  return s && { stamp: changeFrom(s), changed: Number(s.ctimeMs) };
}

/** What a sweep saw of one folder: every name in it, and the change stamp (changeOf) of each file it looked at. A name without one (a
 *  link, a folder, a dot file, one that was gone a moment later) was not looked at. */
export interface FolderSight { names: string[]; changes: Map<string, string> }
export interface DataStamps { /** Every watched file under <root>/data -> its stamp (keys relative to data/, platform separators). */ files: Map<string, string>; /** The folder asked for, null = it was not seen: it is not there, or no real folder. */ closely: FolderSight | null }
/** The names in a folder that changed between two sweeps, null = it cannot be told. */
export function sightChanges(was: FolderSight | null, now: FolderSight | null): string[] | null {
  if (!was || !now) return was === now ? [] : null;
  const names = new Set([...was.names, ...now.names]), before = new Set(was.names), after = new Set(now.names);
  return [...names].filter((n) => before.has(n) !== after.has(n) || was.changes.get(n) !== now.changes.get(n));
}

/** One stat of every watched file under <root>/data, or null when there are more than `max` files (the sweep is then skipped, never
 *  half done: a file it did not reach is not "removed"). `closely`: a folder directly in data/ whose reader remembers what it read. */
export function dataStamps(root: string, closely = '', max = SWEEP_MAX_FILES): DataStamps | null {
  const sweep = sweepStamps(root, closely, max);
  let step = sweep.next();
  while (!step.done) step = sweep.next();
  return step.value;
}
/** The same, a step at a time. A file that changes between two steps is seen as it was or as it is; the next sweep tells. */
export function* sweepStamps(root: string, closely = '', max = SWEEP_MAX_FILES): Generator<void, DataStamps | null> {
  const files = new Map<string, string>();
  let sight: FolderSight | null = null, over = false;
  const walk = function* (dir: string, rel: string): Generator<void, void> {
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[] = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const changes = rel && rel === closely ? new Map<string, string>() : null;
    if (changes) sight = { names: entries.map((e) => e.name), changes };
    for (const e of entries) {
      if (over) return;
      const r = rel ? path.join(rel, e.name) : e.name;
      if (unwatched(r)) continue;
      if (e.isDirectory()) yield* walk(path.join(dir, e.name), r);
      else if (e.isFile()) {
        if (files.size >= max) { over = true; return; }
        const s = lookAt(path.join(dir, e.name));
        if (!s?.isFile()) continue;
        files.set(r, stampFrom(s));
        changes?.set(e.name, changeFrom(s));
        if (files.size % SWEEP_STEP === 0) yield;
      }
    }
  };
  yield* walk(path.join(root, 'data'), '');
  return over ? null : { files, closely: sight };
}
