import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { loadConfig } from './config.ts';
import { ACTOR_RE } from './schema.ts';
import * as boardFiles from './board-files.ts';
import { isThere } from './git-checkouts.ts';
import * as sqliteStore from './board-sqlite.ts';
import { codeOf, messageOf, outputOf, statusOf, stderrOf } from './unknown.ts';

// All writes go through here: validate → atomic file write → `git commit -m "<actor>: <change>"`.
// A repo-wide lock (.git/dasks.lock) serializes writers across processes (server, seed, digest).
export class HttpError extends Error {
  status: number;
  data?: Record<string, unknown>;
  constructor(status: number, message: string, data?: Record<string, unknown>) { super(message); this.status = status; this.data = data; }
}
/** Git could not tell whether the commit landed: the write is neither undone nor reported as done. */
class UndecidedCommit extends HttpError {}

export function isoLocal(d = new Date()): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(off / 60)}:${p(off % 60)}`;
}

/** Actor for commits and the activity log. A client that sends no (or a bad) X-Dasks-Actor is labelled "dasks", an
 *  unattributed caller. Known callers send a real actor. */
export function sanitizeActor(a: unknown, fallback = 'dasks'): string {
  const s = typeof a === 'string' ? a.trim() : '';
  return ACTOR_RE.test(s) ? s : fallback;
}

/** A board file's text, '' when there is no such file. Any other failure throws: a write that adds to what is there must not take a file
 *  it could not read for an empty one, and a reader must not show it as one. */
export function boardText(root: string, rel: string): string {
  try { return boardFiles.readFileSync(path.join(root, rel), 'utf8'); }
  catch (e) { if (codeOf(e) === 'ENOENT') return ''; throw unread(rel, e); }
}
/** What to add to a JSONL file that holds `text`, for these rows. Each starts on a line of its own: a last line without a newline (a crash
 *  or a full disk while it was written, an edit by hand) would take in the next row, and every reader would drop both. */
export const rowsAfter = (text: string, rows: readonly unknown[]): string => (text === '' || text.endsWith('\n') ? '' : '\n') + rows.map((r) => JSON.stringify(r) + '\n').join('');
/** Is there such a board file? A look that failed is a 503. */
export function hasBoardFile(root: string, rel: string): boolean {
  try { return boardFiles.existsSync(path.join(root, rel)); } catch (e) { throw unread(rel, e); }
}
/** What a file or folder that is there but cannot be read is answered with. */
export const unread = (rel: string, e: unknown) => new HttpError(503, `${rel} cannot be read right now (${codeOf(e) ?? messageOf(e)})`, { retry_after: 5 });

/** One-line, length-capped text for commit messages. */
export function oneLine(s: string, max = 72): string {
  const t = s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// ---------- lock ----------
/** What the 503 of a lock that was not free in time says: nothing was written. The clients send such a write again (mcp/board-client.mjs
 *  BOARD_BUSY), so these words stay. */
const BUSY = 'repo is busy (lock held), try again';
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A name next to a lock that no other process uses. */
const besideLock = (lock: string) => `${lock}.${process.pid}.${randomBytes(6).toString('hex')}`;
/** Take a lock folder with its owner already in it: a maker that is stopped halfway has taken nothing. False = there is one already. */
function publishLock(lock: string): boolean {
  if (isThere(lock)) return false; // rename() would replace an empty folder: the lock of an older kit's maker
  const made = besideLock(lock);
  try {
    fs.mkdirSync(made); fs.writeFileSync(path.join(made, 'owner'), ownerLine()); fs.renameSync(made, lock); // not-board: lock folder
    return true;
  } catch (e) { if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(codeOf(e) ?? '')) return false; throw e; }
  finally { fs.rmSync(made, { recursive: true, force: true }); } // not-board: lock folder
}
/** Remove a lock in one step, so that nobody finds it half removed. */
function removeLock(lock: string): void {
  const gone = besideLock(lock);
  fs.renameSync(lock, gone); fs.rmSync(gone, { recursive: true, force: true }); // not-board: lock folder
}

/** Remove an abandoned lock, but only while holding a breaker mutex and only if abandoned() still says so, so a successor's fresh lock is
 *  never removed. The breaker too is freed only when its process is gone, however long that one is stopped. */
export function breakIfOwner(target: string, abandoned: () => boolean): boolean {
  const breaker = `${target}.dasks-break`;
  try { for (let i = 0; !publishLock(breaker); i++) { if (i > 100) return false; freeDeadBreaker(breaker); sleep(20); } } catch { return false; }
  try {
    if (!abandoned()) return false;
    removeLock(target);
    return true;
  } finally { try { removeLock(breaker); } catch { /* gone */ } }
}
/** Free a breaker whose process died in it. Several may see that; a late one must not remove the breaker taken since. So the folder is
 *  moved to a name made from its dead owner, and stays there: a second move onto it fails. One without an owner (an older kit's) goes by
 *  rmdir, which a breaker with an owner refuses. */
function freeDeadBreaker(breaker: string): void {
  try {
    const text = ownerText(path.join(breaker, 'owner'));
    if (!isAbandoned(text, Date.now() - fs.statSync(breaker).mtimeMs, breaker, 30_000)) return; // not-board: lock folder
    if (text?.trim()) fs.renameSync(breaker, `${breaker}.gone-${text.trim().replace(/\W+/g, '-')}`); else fs.rmdirSync(breaker); // not-board: lock folder
  } catch { /* gone, or freed by another */ }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return codeOf(e) === 'EPERM'; }
}

/** Run a transition/evidence check. gates "enforce": a refusal is thrown (409). gates "warn": the write goes through, the
 *  writer gets the reason as a warning, and the refusal is logged to run/gate-warnings.jsonl so a switch to enforce can be
 *  checked against real traffic first. Other errors always throw. */
export function gate(root: string, id: string, actor: string, warnings: string[] | undefined, check: () => void): void {
  try { check(); } catch (e) {
    if (!(e instanceof HttpError) || e.data?.rule !== 'transition' || loadConfig(root).gates === 'enforce') throw e;
    warnings?.push(`not enforced yet (gates: warn): ${e.message}`);
    try {
      const f = path.join(root, 'run', 'gate-warnings.jsonl');
      fs.mkdirSync(path.dirname(f), { recursive: true }); // not-board: run/ log
      fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), id, actor, from: e.data.from ?? null, to: e.data.to ?? null, reason: e.message }) + '\n'); // not-board: run/ log
    } catch { /* the log is best effort; the write itself must not fail on it */ }
  }
}
/** The repo lock is a directory with an `owner` file ("<pid> <boot minute> <start second>"). It is only broken if that
 *  owner is gone: the pid is dead, it is from an earlier boot (pids are reused after a reboot), its pid now belongs to a
 *  later process, or it is this very process without holding it. */
export function withRepoLock<T>(root: string, fn: () => T, timeoutMs = 15000): T {
  // sqlite store (docs/storage.md): the store's own write lock, from before the first read, so that another program's write
  // cannot come between what is decided on and what is stored. No lock folder, journal or recovery; nesting as before.
  if (boardFiles.storeHead(root) !== null) {
    try { return sqliteStore.exclusively(fn); }
    catch (e) { if (e instanceof sqliteStore.StoreBusy) throw new HttpError(503, BUSY, { retry_after: 2, detail: `another program is writing to the board's store (${e.message})` }); throw e; }
  }
  const lock = path.join(gitCommonDir(root), 'dasks.lock');
  const outer = !held.has(lock);
  return withDirLock(lock, () => {
    // First thing after taking the lock, before anything is read: put back an earlier write that could not be rolled
    // back (its journal is still here). If that fails (git busy), nothing is written now: 503, try again.
    if (outer && isThere(journalPath(root))) { // not-board: git journal
      try { const r = recoverJournal(root); if (r) console.error(`recovery: ${r}`); }
      catch (e) { if (e instanceof UndecidedCommit) throw e; throw new HttpError(503, `an earlier unfinished write could not be undone yet (${messageOf(e).split('\n')[0]}); try again`, { retry_after: 2 }); }
    }
    if (outer) { const kept = corruptJournals(root); if (kept.length) throw new HttpError(503, corruptJournalHelp(root, kept), { rule: 'corrupt-journal' }); }
    return fn();
  }, timeoutMs);
}

/** For a read alone. git store: under the repo lock, as a write of another process may still be rolled back. sqlite store: nothing is
 *  seen before it is committed, so a reader waits for no writer. */
export const withRepoRead = <T>(root: string, fn: () => T): T => (boardFiles.storeHead(root) !== null ? fn() : withRepoLock(root, fn));

/** A git index.lock older than maxAgeMs while we hold the repo lock was left by a killed git (a live commit holds it for
 *  far less): remove it. Returns true when one was removed. */
export function clearStaleIndexLock(root: string, maxAgeMs = 30_000): boolean {
  let idx = '';
  try { idx = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index.lock']).trim()); } catch { return false; }
  try { if (Date.now() - fs.statSync(idx).mtimeMs > maxAgeMs) { fs.rmSync(idx, { force: true }); console.error(`recovery: removed a stale ${idx}`); return true; } } catch { /* none */ } // not-board: .git
  return false;
}

/** The repo's shared git dir: <root>/.git, or for a linked worktree (where .git is a file) the main repo's git dir. */
export function gitCommonDir(root: string): string {
  const dotgit = path.join(root, '.git');
  try {
    if (fs.statSync(dotgit).isFile()) { // not-board: .git
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8')); // not-board: .git
      if (m) {
        const gd = path.resolve(root, m[1].trim());
        try { return path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim()); } catch { return gd; } // not-board: .git
      }
    }
  } catch { /* no .git yet: fall through */ }
  return dotgit;
}

/** This boot, to the minute (os.uptime drifts by well under a minute). */
const bootMinute = (): number => Math.round((Date.now() - os.uptime() * 1000) / 60000);
/** This process's start, to the second: with the pid it tells the owner from a later process that got the same pid. */
const ownStart = Math.round((Date.now() - process.uptime() * 1000) / 1000);
const ownerLine = (): string => `${process.pid} ${bootMinute()} ${ownStart}`;
/** Parse an owner file: pid, boot minute (0 = not written, pid only) and the owner's start in seconds (0 = not written). */
function parseOwner(s: string): { pid: number; boot: number; start: number } {
  const [p, b, st] = s.trim().split(/\s+/);
  return { pid: Number(p) || 0, boot: Number(b) || 0, start: Number(st) || 0 };
}
/** When a process started (epoch seconds, from `ps`, whose dates follow the locale), or 0 when unknown. */
export function procStartSec(pid: number): number {
  try { const t = Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } }).trim()); return Number.isNaN(t) ? 0 : Math.round(t / 1000); } catch { return 0; }
}
/** Is a pid still the process that started at `start`? Null when nobody can tell: no start was stored, or `ps` shows none. `slack`: the
 *  seconds two readings of one start may differ. One second when procStartSec read both; a lock's owner reads its own by its uptime. */
export function isSameProcess(pid: number, start: number, slack = 1): boolean | null {
  const now = start > 0 ? procStartSec(pid) : 0;
  return now > 0 ? Math.abs(now - start) <= slack : null;
}
/** A lock owner that cannot be holding it any more. */
function ownerGone(o: { pid: number; boot: number }, lock: string): boolean {
  if (o.pid <= 0) return false;
  if (o.boot && Math.abs(o.boot - bootMinute()) > 2) return true; // written before this boot
  if (o.pid === process.pid) return !held.has(lock);          // ours, but no call of ours holds it (left by a crash path)
  return !pidAlive(o.pid);
}

/** A live pid that is not the owner: the holder crashed and the OS gave its pid to a process that started later. Asked
 *  only of a lock older than 30 s (one `ps`); a lock without a recorded start is never judged this way. */
const reusedSeen = new Map<string, { at: number; reused: boolean }>(); // pid + start → answer, asked again after 10 s
const pidReused = (o: { pid: number; start: number }, age: number) => {
  if (o.pid <= 0 || o.pid === process.pid || !o.start || age < 30_000) return false;
  const k = `${o.pid} ${o.start}`; const c = reusedSeen.get(k);
  if (c && Date.now() - c.at < 10_000) return c.reused;
  const reused = isSameProcess(o.pid, o.start, 5) === false;
  reusedSeen.set(k, { at: Date.now(), reused });
  return reused;
};

/** An owner file's text: '' when there is none (an older kit writes it after the lock), null when it cannot be read. */
function ownerText(owner: string): string | null {
  try { return fs.readFileSync(owner, 'utf8'); } catch (e) { return codeOf(e) === 'ENOENT' ? '' : null; } // not-board: lock folder
}
/** The one rule for a lock that is there (the board's folder, the runner's file): it is free only when its recorded process is verified
 *  gone, or when no process is recorded and its maker had 5 seconds to do so. An owner that cannot be read holds it. */
function isAbandoned(text: string | null, age: number, lock: string, unnamedMs = 5000): boolean {
  if (text === null) return false;
  const o = parseOwner(text);
  return o.pid <= 0 ? age > unnamedMs : ownerGone(o, lock) || pidReused(o, age);
}
/** Removes this lock if it is abandoned; true = it is gone, try to take it. Judged again under the breaker mutex, so that a successor's
 *  fresh lock is never removed. `owner`: the file that names its process (for the runner the lock itself). */
export function breakAbandoned(lock: string, owner: string): boolean {
  const ageNow = () => Date.now() - fs.statSync(lock).mtimeMs; // not-board: lock folder
  try {
    const text = ownerText(owner);
    return isAbandoned(text, ageNow(), lock) && breakIfOwner(lock, () => { const now = ownerText(owner); return now?.trim() === text?.trim() && isAbandoned(now, ageNow(), lock); });
  } catch (e) { return codeOf(e) === 'ENOENT'; }
}

/** Locks this process holds right now. Writes are synchronous, so a nested withDirLock on the same lock (e.g. promoting
 *  an idea creates a task) simply runs inside the outer one instead of waiting for itself. */
export const held = new Map<string, number>();

export function withDirLock<T>(lock: string, fn: () => T, timeoutMs = 15000): T {
  const depth = held.get(lock) ?? 0;
  if (depth > 0) {
    held.set(lock, depth + 1);
    try { return fn(); } finally { held.set(lock, held.get(lock)! - 1); }
  }
  fs.mkdirSync(path.dirname(lock), { recursive: true }); // not-board: lock folder
  const owner = path.join(lock, 'owner');
  const start = Date.now();
  while (!publishLock(lock)) {
    if (breakAbandoned(lock, owner)) continue;
    if (Date.now() - start > timeoutMs) throw new HttpError(503, BUSY, { retry_after: 1 });
    sleep(50);
  }
  held.set(lock, 1);
  try { return fn(); } finally {
    held.delete(lock);
    try { if (parseOwner(fs.readFileSync(owner, 'utf8')).pid === process.pid) removeLock(lock); } catch { /* already gone */ } // not-board: lock folder
  }
}

// ---------- recovery ----------
/** The id git stores each text under (rel -> blob id): only git can say it, as line ends (core.autocrlf) and filters change what it stores. */
const blobIds = (root: string, texts: Record<string, string>) => Object.fromEntries(Object.entries(texts).map(([rel, text]) => [rel, git(root, ['hash-object', '--stdin', '--path', rel], text).trim()]));
/** The commit a revision names, '' when there is none or git cannot read it. Only git's own no (exit 1) says so. Any other failure
 *  throws, so that no caller undoes a write it cannot see. */
const idOf = (root: string, rev: string): string => { try { return git(root, ['rev-parse', '-q', '--verify', rev]).trim(); } catch (e) { if (statusOf(e) === 1) return ''; throw e; } };
/** The blobs a commit holds at these paths (rel -> id; a path that is not in it has none). A commit or folder of it that git cannot read
 *  throws: `rev-parse <commit>:<path>` answers the same for those as for a path that is not there. */
const blobsIn = (root: string, commit: string, rels: string[]) => Object.fromEntries(git(root, ['ls-tree', '-z', commit, '--', ...rels]).split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.split(/[ \t]/)[2]]));
const hasHead = (root: string) => idOf(root, 'HEAD') !== '';
const realRoot = (root: string) => { try { return fs.realpathSync(root); } catch { return path.resolve(root); } }; // not-board: the checkout root

/** Put the files of this checkout's unfinished write back to HEAD (copy of what was found kept in the git dir).
 *  Caller holds the repo lock. Returns a log line, or '' when there was nothing to do. */
export function recoverJournal(root: string): string {
  const journal = journalPath(root);
  let txn: { rels?: string[]; message?: string; root?: string; head?: string; after?: Record<string, string>; /** blob ids, from an older kit */ written?: Record<string, string>; before?: Record<string, string | null> } | null = null;
  let text: string;
  try { text = fs.readFileSync(journal, 'utf8'); } catch (e) { if (codeOf(e) === 'ENOENT') return ''; throw e; } // not-board: git journal
  try {
    txn = JSON.parse(text);
    if (!txn || typeof txn !== 'object' || Array.isArray(txn) || !Array.isArray(txn.rels)) throw new Error('not a write journal');
  } catch (e) {
    // It names files a write left half done; without it nobody knows which. Kept, never deleted: writes stop until a
    // human has looked (corruptJournals, `dasks check`).
    const aside = `${journal}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.renameSync(journal, aside); // not-board: git journal
    return `the write journal is unreadable (${messageOf(e).split('\n')[0].slice(0, 120)}): kept as ${aside}; writes are stopped until it is resolved (dasks check)`;
  }
  if (txn?.root && txn.root !== realRoot(root)) return `journal belongs to ${txn.root}, not this checkout: left alone`;
  const rels = (txn?.rels ?? []).filter((r) => typeof r === 'string' && /^data\//.test(r) && !r.includes('..'));
  clearStaleIndexLock(root);
  // The commit may have landed after all (the process died, or the journal could not be removed, after `git commit`):
  // a commit after the journal's parent (head; '' = the repo had none) holds exactly the bytes this write wrote, even if a
  // later commit changed them again. Then there is nothing to undo; putting the before-images back would revert it.
  const { after, written } = txn ?? {};
  if (typeof txn?.head === 'string' && (after || written) && rels.length) {
    const landed = writeLanded(root, txn.head, rels, () => (after ? blobIds(root, after) : written!));
    if (landed === null) throw new UndecidedCommit(503, `git cannot tell whether an earlier write was committed, so nothing was undone and nothing is written now. Its journal is kept: ${journal}. `
      + `If this stays, \`git -C ${root} fsck\` names what git cannot read${txn.head ? ` (that write came after commit ${txn.head})` : ''}: put it back, and the next write goes on by itself. `
      + `If it is gone for good, commit or restore ${rels.join(', ')} by hand, then delete the journal`, { retry_after: 2 });
    if (landed) {
      fs.rmSync(journal, { force: true }); // not-board: git journal
      return `a finished write left its journal ("${String(txn.message ?? '').slice(0, 80)}"): already committed, nothing undone`;
    }
  }
  const keep = path.join(path.dirname(journal), 'dasks-recovered', new Date().toISOString().replace(/[:.]/g, '-'));
  const before = txn?.before;
  for (const rel of rels) {
    const abs = path.join(root, rel);
    if (isThere(abs)) { fs.mkdirSync(path.dirname(path.join(keep, rel)), { recursive: true }); fs.copyFileSync(abs, path.join(keep, rel)); } // not-board: git journal
    // Index back to HEAD (git errors propagate: the journal then stays and the next lock taker tries again).
    if (hasHead(root)) git(root, ['reset', '-q', '--', rel]);
    if (before && Object.hasOwn(before, rel)) {
      // Exactly what was there before the write (including someone's unstaged edit), or nothing.
      if (before[rel] === null) fs.rmSync(abs, { force: true }); else atomicWrite(abs, Buffer.from(before[rel]!, 'base64')); // not-board: git journal
    } else {
      // No before-image for this path (only a damaged journal lacks one): HEAD is the safe state.
      if (hasHead(root) && blobsIn(root, 'HEAD', [rel])[rel]) git(root, ['checkout', '-q', 'HEAD', '--', rel]); else fs.rmSync(abs, { force: true }); // not-board: git journal
    }
  }
  fs.rmSync(journal, { force: true }); // not-board: git journal
  return rels.length ? `undid an unfinished write ("${String(txn?.message ?? '').slice(0, 80)}"): ${rels.join(', ')}; the files as found are in ${keep}` : '';
}

/** Did a commit after `head` ('' = the repo had none) land exactly these blobs (rel -> git blob id; asked only when there is one)? A later commit may
 *  have changed the files again; one commit holding all of them is enough. null = git could not tell: also when it cannot
 *  read `head`, or finds no commit at all where there was one. */
function writeLanded(root: string, head: string, rels: string[], ids: () => Record<string, string>): boolean | null {
  try {
    if (head && !idOf(root, `${head}^{commit}`)) return null;
    if (!hasHead(root)) return head ? null : false;
    const commits = git(root, ['log', '--format=%H', head ? `${head}..HEAD` : 'HEAD', '--', ...rels]).split('\n').filter(Boolean);
    const written = commits.length ? ids() : {};
    return commits.some((c) => { const held = blobsIn(root, c, rels); return rels.every((rel) => held[rel] && written[rel] === held[rel]); });
  } catch { return null; }
}

/** Unreadable write journals kept aside by recoverJournal (absolute paths). While one is there, no write runs. */
export function corruptJournals(root: string): string[] {
  if (boardFiles.storeHead(root) !== null) return []; // sqlite store: no git write journal (one left from git mode is not this store's)
  const j = journalPath(root), dir = path.dirname(j), base = path.basename(j) + '.corrupt-';
  try { return fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort().map((f) => path.join(dir, f)); } catch (e) { if (codeOf(e) === 'ENOENT') return []; throw unread(dir, e); } // not-board: git journal
}
/** What a human does about a kept journal (shared by the write refusal, /api/health and `dasks check`). */
export function corruptJournalHelp(root: string, kept: string[]): string {
  return `a write journal could not be read and is kept at ${kept.join(', ')}; writes are stopped until a human resolves it: `
    + `look at \`git -C ${root} status -- data\` and restore or commit any half-written file, then delete the kept journal`;
}

/** Startup tidy-up after a crash mid-write (server start, before serving), under the repo lock:
 *  - the files of this checkout's unfinished write (journal) go back to HEAD; what was on disk is kept next to the journal
 *    in dasks-recovered/<time>/ (half a multi-file write must not be committed later by someone else);
 *  - a git index.lock older than 30 seconds is removed; our stray temp files are deleted.
 *  Paths staged by anyone else are left alone. Returns what it did, for the log. */
export function recoverRepo(root: string): string[] {
  const done: string[] = [];
  try {
    // The plain lock (not withRepoLock): recovery is done here, step by step, so the log can say what happened.
    withDirLock(path.join(gitCommonDir(root), 'dasks.lock'), () => {
      if (clearStaleIndexLock(root)) done.push('removed a stale index.lock');
      const r = recoverJournal(root);
      if (r) done.push(r);
      const dirty = git(root, ['status', '--porcelain', '--', 'data']).split('\n').filter(Boolean);
      if (dirty.length) done.push(`uncommitted data not written by the server (left alone): ${dirty.slice(0, 10).join(' | ')}`);
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { // not-board: git recovery
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/^\..+\.\d+\.[0-9a-f]{12}\.tmp$/.test(e.name) && Date.now() - fs.statSync(f).mtimeMs > 60_000) { fs.rmSync(f, { force: true }); done.push(`removed temp file ${path.relative(root, f)}`); } // not-board: git recovery
      } };
      try { walk(path.join(root, 'data')); } catch { /* no data dir */ }
    }, 30_000);
  } catch (e) { done.push(`skipped (${messageOf(e)})`); }
  return done;
}

// ---------- git ----------
/** Every git the board runs is bounded. Writes stay synchronous (the repo lock, the journal and "nothing else runs between
 *  the check and the append" all rest on that), so a hung git would stop the whole server: it is killed after this long
 *  instead (SIGKILL: a git stuck in I/O may ignore SIGTERM, and execFileSync waits for the exit). To the write that ran
 *  it, that is one more git failure: rolled back, or its journal left for recovery, and a 503. DASKS_GIT_TIMEOUT_MS. */
export const GIT_TIMEOUT_MS = Number(process.env.DASKS_GIT_TIMEOUT_MS) || 15_000;
export const GIT_BOUND = { timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' } as const;
/** A git killed by GIT_BOUND says so (its own stderr is empty): the 503 then names the cause. */
export function gitTimeoutNamed(e: unknown, args: readonly string[]): never {
  if (e instanceof Error && codeOf(e) === 'ETIMEDOUT') { e.message = `git ${args.find((a) => !a.startsWith('-') && a !== '-C') ?? ''} did not finish in ${GIT_TIMEOUT_MS / 1000} s and was stopped`; Object.assign(e, { stderr: e.message }); }
  throw e;
}

export function git(root: string, args: string[], input?: string): string {
  try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...GIT_BOUND }); }
  catch (e) { return gitTimeoutNamed(e, args); }
}

/** The paths of this process's latest commit (the server uses it to tell its own file events from anyone else's). */
export let lastCommitted: { files: Map<string, string>; at: number } = { files: new Map(), at: 0 };
/** Every path this process committed since the server's last reload (it re-reads just these after a write). */
export const committedSinceReload = new Set<string>();
/** Is this file (repo-relative) exactly what this process last committed? Then a watcher event for it is our own echo. */
export function isOwnEcho(root: string, rel: string): boolean {
  const h = lastCommitted.files.get(rel);
  if (!h) return false;
  try { return createHash('sha1').update(boardFiles.readFileSync(path.join(root, rel))).digest('hex') === h; } catch { return false; }
}

/** The files of the write in progress, so a restart after a crash mid-write knows exactly which paths were ours. */
/** Per worktree (git's own dir for this checkout, not the shared one): recovery must only ever touch this checkout. */
export const journalPath = (root: string) => {
  const dotgit = path.join(root, '.git');
  try { if (fs.statSync(dotgit).isDirectory()) return path.join(dotgit, 'dasks-txn.json'); } catch { /* worktree or no repo */ } // not-board: git journal
  try { return path.resolve(root, git(root, ['rev-parse', '--git-path', 'dasks-txn.json']).trim()); } catch { return path.join(dotgit, 'dasks-txn.json'); }
};

/** Test-only fault injection (test/crash-recovery.test.ts): DASKS_TEST_CRASH_AT=<point> SIGKILLs the process there; inert otherwise. */
function crashPoint(point: 'before-commit' | 'after-commit'): void {
  if (process.env.DASKS_TEST_CRASH_AT === point) process.kill(process.pid, 'SIGKILL');
}

const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Fast HEAD commit id from ref files (no git spawn); returns null on anything unusual so callers fall back to git. */
function fastHeadSha(root: string): string | null {
  try {
    const common = gitCommonDir(root);
    const dotgit = path.join(root, '.git');
    const own = fs.statSync(dotgit).isFile() // not-board: git refs
      ? path.resolve(root, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'))![1].trim()) // not-board: git refs
      : dotgit;
    let v = fs.readFileSync(path.join(own, 'HEAD'), 'utf8').trim(); // not-board: git refs
    for (let hop = 0; hop < 8; hop++) {
      if (OID_RE.test(v)) return v;
      const ref = /^ref:\s*(.+)$/.exec(v)?.[1];
      if (!ref) return null;
      let next: string | undefined;
      try { next = fs.readFileSync(path.join(common, ref), 'utf8').trim(); } catch (e) { if (codeOf(e) !== 'ENOENT') return null; /* packed */ } // not-board: git refs
      if (next === undefined) {
        let packed = ''; try { packed = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8'); } catch { /* none */ } // not-board: git refs
        next = packed.split('\n').find((l) => l.endsWith(' ' + ref))?.split(' ')[0];
      }
      if (next === undefined) return null;
      v = next;
    }
  } catch { /* fall back */ }
  return null;
}

/** `expect`: repo-relative path -> the bytes the caller read and based its change on. If the file differs now (e.g. a
 *  hand commit landed meanwhile), nothing is written: 409. */
/** Atomically write files and commit exactly those paths. Rolls back on any failure before the commit lands. */
export function commitFiles(root: string, files: { rel: string; content: string }[], message: string, expect: Record<string, Buffer | string | null> = {}): string {
  if (boardFiles.storeHead(root) !== null) return commitToStore(root, files, message, expect);
  const backups = files.map((f) => {
    const abs = safeAbs(root, f.rel);
    return { ...f, abs, old: hasBoardFile(root, f.rel) ? fs.readFileSync(abs) : null }; // not-board: git store write
  });
  const rels = backups.map((f) => f.rel);
  for (const f of backups) if (Object.hasOwn(expect, f.rel) && (expect[f.rel] === null ? f.old !== null : !(f.old && f.old.equals(Buffer.from(expect[f.rel]!)))))
    throw new HttpError(409, `${f.rel} changed on disk while this write was prepared; re-read it and retry`);
  // Refuse rather than clobber someone else's staged-but-uncommitted edits to the same paths.
  try { git(root, ['diff', '--cached', '--quiet', '--', ...rels]); }
  catch (e) {
    if (statusOf(e) === 1) throw new HttpError(409, `staged changes pending on ${rels.join(', ')}; commit or unstage them first`);
    throw new HttpError(503, `git could not say whether changes are staged on ${rels.join(', ')}: ${oneLine(outputOf(e), 200)}`, { retry_after: 2 });
  }
  let committed = false;
  const journal = journalPath(root);
  // (A journal left by an earlier failed rollback was already undone when the repo lock was taken, before any read.)
  if (isThere(journal)) throw new HttpError(503, 'an earlier unfinished write is still being undone; try again', { retry_after: 2 }); // not-board: git store write
  const kept = corruptJournals(root);
  if (kept.length) throw new HttpError(503, corruptJournalHelp(root, kept), { rule: 'corrupt-journal' });
  let consistent = false; // committed, or fully rolled back
  let head = '';
  const after = Object.fromEntries(backups.map((f) => [f.rel, f.content]));
  try {
    // The journal keeps each file's bytes from before this write (null = did not exist): recovery restores exactly
    // those, so an unrelated unstaged edit that was there is not lost either.
    const before = Object.fromEntries(backups.map((f) => [f.rel, f.old === null ? null : f.old.toString('base64')]));
    // head + after (the texts written): recovery can tell a commit that landed from one that did not
    head = fastHeadSha(root) ?? '';
    if (!head) head = idOf(root, 'HEAD'); // '' before the first commit
    atomicWrite(journal, JSON.stringify({ pid: process.pid, root: realRoot(root), at: new Date().toISOString(), message, rels, before, head, after }) + '\n');
    for (const f of backups) atomicWrite(f.abs, f.content);
    try { git(root, ['add', '--', ...rels]); }
    catch (e) { if (/index\.lock/.test(stderrOf(e)) && clearStaleIndexLock(root)) git(root, ['add', '--', ...rels]); else throw e; }
    // Every server write is validated in-process first (task schema + references, views, ideas, nodes), so the commit
    // skips the whole-board pre-commit hook: one bad file elsewhere must not block every writer. The hook still guards
    // commits made by hand.
    crashPoint('before-commit');
    // cheat-ok: Board writes validate their own files before commit, independently of unrelated manual edits.
    try { git(root, ['commit', '-q', '--no-verify', '-m', message, '--', ...rels]); }
    catch (e) {
      // git can fail after the commit landed: a post-commit hook that is slow and gets the
      // git killed by the timeout, or fails. Then the write is done; putting the old files back would leave HEAD and the
      // files apart. Undecidable: the journal stays and writes stop until recovery can tell.
      const landed = writeLanded(root, head, rels, () => blobIds(root, after));
      if (landed === null) { consistent = false; throw new UndecidedCommit(503, 'commit state unknown: the journal is kept and the next write recovers it first', { retry_after: 2 }); }
      if (!landed) throw e;
      console.error(`commit of "${message}" landed although git failed after it (${messageOf(e).split('\n')[0]})`);
    }
    crashPoint('after-commit');
    committed = true; consistent = true;
    lastCommitted = { files: new Map(backups.map((f) => [f.rel.split(path.sep).join('/'), createHash('sha1').update(f.content).digest('hex')])), at: Date.now() };
    for (const rel of lastCommitted.files.keys()) committedSinceReload.add(rel);
  } catch (e) {
    if (!committed && !(e instanceof UndecidedCommit)) {
      try {
        for (const f of backups) {
          if (f.old === null) { try { fs.unlinkSync(f.abs); } catch (u) { if (codeOf(u) !== 'ENOENT') throw u; } } else atomicWrite(f.abs, f.old); // not-board: git store write
        }
        if (hasHead(root)) git(root, ['reset', '-q', '--', ...rels]); // index back to HEAD (it was clean for these paths)
        consistent = true; // files and index put back; otherwise the journal stays for recovery
      } catch (r) { console.error(`rollback of "${message}" incomplete (${messageOf(r).split('\n')[0]}); the journal stays for recovery`); }
    }
    if (e instanceof HttpError) throw e;
    // Not a conflict with another writer but git itself failing (index.lock, disk, …): 503, so clients do not
    // "re-read and retry" a version conflict that is not there.
    const detail = outputOf(e).split('\n').slice(-8).join('\n');
    throw new HttpError(503, `commit failed: ${detail}`, { retry_after: 2 });
  } finally {
    // Committed or fully rolled back: consistent again. Otherwise the journal stays, and the next write (or a restart)
    // puts those files back to HEAD before anything else happens.
    if (consistent) try { fs.rmSync(journal, { force: true }); } catch { /* gone */ } // not-board: git store write
  }
  const sha = fastHeadSha(root);
  if (sha) return sha;
  try { return git(root, ['rev-parse', 'HEAD']).trim(); } catch { return ''; }
}

/** commitFiles in sqlite mode: the same path rule (under data/, not the ledger), one store transaction and the same
 *  reload bookkeeping; no git, journal or lock files. Returns `sqlite:<seq>`. */
function commitToStore(root: string, files: { rel: string; content: string }[], message: string, expect: Record<string, Buffer | string | null>): string {
  for (const f of files) if (f.rel.split('/').some((s) => s === '..' || s === '.' || s === '') || sqliteStore.relOf(path.join(root, f.rel)) !== f.rel || f.rel === 'data')
    throw new HttpError(400, 'path outside data/');
  let seq: number;
  try { seq = sqliteStore.commit(files, message, expect); }
  catch (e) { if (e instanceof sqliteStore.StoreConflict) throw new HttpError(409, e.message); throw new HttpError(503, `store write failed: ${(e as Error).message}`, { retry_after: 2 }); }
  lastCommitted = { files: new Map(files.map((f) => [f.rel, createHash('sha1').update(f.content).digest('hex')])), at: Date.now() };
  for (const rel of lastCommitted.files.keys()) committedSinceReload.add(rel);
  return `sqlite:${seq}`;
}

/** Resolve a repo-relative path and make sure it (and every existing ancestor, symlinks resolved) stays inside data/. */
export function safeAbs(root: string, rel: string): string {
  const dataReal = fs.realpathSync(path.resolve(root, 'data')); // not-board: git store write
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(path.resolve(root, 'data') + path.sep)) throw new HttpError(400, 'path outside data/');
  try { if (fs.lstatSync(abs).isSymbolicLink()) throw new HttpError(400, 'refusing to write through a symlink'); } catch (e) { if (e instanceof HttpError) throw e; } // not-board: git store write
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir)) dir = path.dirname(dir); // not-board: git store write
  const real = fs.realpathSync(dir); // not-board: git store write
  if (real !== dataReal && !real.startsWith(dataReal + path.sep)) throw new HttpError(400, 'path escapes data/ via a symlink');
  return abs;
}

/** Write via a temp file and rename, durable across a power loss, not only a process crash: the temp file's bytes are
 *  fsynced before the rename (else the new name can point at an empty file), and the directory after it (else the rename
 *  itself can be lost). */
export function atomicWrite(abs: string, content: string | Buffer): void {
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true }); // not-board: git store write
  const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd = -1;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644); // not-board: git store write
    fs.writeFileSync(fd, content); // not-board: git store write
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = -1;
    fs.renameSync(tmp, abs); // not-board: git store write
    fsyncDir(dir);
  } catch (e) {
    if (fd >= 0) try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(tmp); } catch { /* none */ } // not-board: git store write
    throw e;
  }
}

export function fsyncDir(dir: string): void {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY); // not-board: git store write
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
