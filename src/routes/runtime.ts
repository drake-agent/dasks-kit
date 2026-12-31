import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { loadBoard, loadGoals, reloadTaskFiles } from '../lib/load.ts';
import { boardRoot, expandHome, intakeConfigErrors, isLoopback, loadConfig } from '../lib/config.ts';
import { randomBytes } from 'node:crypto';
import { git, HttpError, isOwnEcho, lastCommitted, committedSinceReload, recoverRepo } from '../lib/write-commit.ts';
import { type Board, goalIdsOf, isClosedStatus } from '../lib/schema.ts';
import {
  type Authenticator, LoginLimiter, loadKey, PassphraseAuth, passphraseFile, secretsDir, Sessions, sessionTtlMs,
  UNSAFE_OWN_PASSPHRASE,
} from '../lib/auth.ts';
import { type Decision, ledgerPath, verifiedEntries, WITNESS_REL, witnessProblem } from '../lib/decisions.ts';
import { isMember, isTeamMode } from '../lib/team.ts';
import { checkTeamToken, isTeamTokenLive, revokeTeamToken, type TeamTokenCheck } from '../lib/team-tokens.ts';
import { approvalsLedgerPath } from '../lib/team-approvals.ts';
import { LiveStore } from '../lib/live-window.ts';
import { committedSpecIndex, headSha, type SpecIndex } from '../lib/spec-state.ts';
import { migrateBoard, SchemaTooNew } from '../lib/migrate.ts';
import { nodeProblem } from '../lib/node-floor.ts';
import * as boardFiles from '../lib/board-files.ts';
import { dataStamps, type DataStamps, sightChanges, stampOf, SWEEP_MAX_FILES, sweepStamps, unwatched } from '../lib/board-files.ts';
import { openBoardStore } from '../lib/board-store-open.ts';
import { waitAtMost } from '../lib/board-sqlite.ts';
import { outcomesChanged, serveOutcomes } from '../lib/outcome-history.ts';
import { codeOf, fieldsOf, messageOf } from '../lib/unknown.ts';

export const ROOT = boardRoot();
export const NODE_PROBLEM = nodeProblem(process.versions.node);
if (NODE_PROBLEM) console.error(`warning: ${NODE_PROBLEM}`);
export const cfg = loadConfig(ROOT);
export const TEAM_MODE = isTeamMode(cfg.team);
export const TEAM_PUBLIC_ORIGIN = TEAM_MODE && cfg.team.tailscale_host ? `https://${cfg.team.tailscale_host.toLowerCase()}` : undefined;
export const tailscaleProxyReq = new WeakSet<http.IncomingMessage>();
export const tokenOwnerMember = new WeakMap<http.IncomingMessage, string>();
export const tokenIdOf = new WeakMap<http.IncomingMessage, string>();
export const tokenExpiresMs = new WeakMap<http.IncomingMessage, number | null>();
export const APPROVALS_LEDGER = approvalsLedgerPath(ROOT);
export const approvalsHead = () => path.join(secretsDir(), 'approvals.head');
export const STORE_MODE = openBoardStore(ROOT, cfg); // git or sqlite (docs/storage.md)
{
  const i = process.argv.indexOf('--listen');
  const listen = i > 0 ? process.argv[i + 1] : process.env.DASKS_LISTEN;
  if (listen !== undefined && listen !== '') {
    if (!net.isIP(listen)) { console.error(`--listen must be an IP address (got ${JSON.stringify(listen)})`); process.exit(2); }
    cfg.server.listen = listen;
  }
}
/** Test only: serve server.listen as a network address even when it is loopback (::1), so tests never open a real port. */
const LISTEN_AS_NETWORK = process.env.DASKS_TEST_LISTEN_AS_NETWORK === '1';
export const NETWORK = LISTEN_AS_NETWORK || !isLoopback(cfg.server.listen);
if (NETWORK && cfg.auth.mode !== 'enforce') {
  console.error(`refusing to start: serving ${cfg.server.listen} (beyond this Mac) needs auth.mode "enforce" (it is "${cfg.auth.mode}"). Every machine then writes with its own token (dasks machine add <name>).`);
  process.exit(1);
}
// Beyond this Mac, tokens, the passphrase and every card cross the network: TLS, unless the owner said plainly not to.
if (!isLoopback(cfg.server.listen) && !cfg.server.tls && !cfg.server.allow_plain_http) {
  console.error(`refusing to start: serving ${cfg.server.listen} (beyond this Mac) needs TLS: set server.tls {"cert", "key"} in config.json (install.sh --tls-cert F --tls-key F). To send tokens and the passphrase in clear anyway (unsafe), set server.allow_plain_http: true.`);
  process.exit(1);
}
/** Certificate and key when server.tls is set: every listener is HTTPS then (loopback too). Read once, at start. */
export const TLS = (() => {
  if (!cfg.server.tls) return null;
  try { return { cert: fs.readFileSync(expandHome(cfg.server.tls.cert)), key: fs.readFileSync(expandHome(cfg.server.tls.key)) }; } // not-board: TLS files
  catch (e) { console.error(`refusing to start: server.tls: ${codeOf(e) === 'ENOENT' ? `no file ${fieldsOf(e).path}` : messageOf(e)}`); process.exit(1); }
})();
export const SCHEME = TLS ? 'https' : 'http';
// intake.goal_limits keys must be goals of this board (data/goals): refused at startup like any other config error.
for (const e of intakeConfigErrors(cfg.intake, goalIdsOf(loadGoals(ROOT)))) throw new Error(`config: ${e}`);
// Code (UI, client files) comes from this checkout; data comes from DASKS_ROOT (a test copy can point elsewhere).
export const CODE = path.resolve(import.meta.dirname, '../..');
export const PUBLIC = path.join(CODE, 'public');
export const headOf = () => { try { return git(ROOT, ['rev-parse', 'HEAD']).trim(); } catch { return ''; } };

// ---------- human login + decision ledger (docs/auth.md) ----------
// Sessions live only in this process's memory (auth.ts). The ledger key lives outside the repo, loaded on first use by a
// human route, so a board that only serves agents (and every test server) never creates key files. If it cannot be read
// the board keeps serving agents, but every human route (login, "user" writes, decisions) answers 503 instead of opening up.
export let secrets: { sessions: Sessions; ledgerKey: Buffer } | null = null;
export function humanSecrets(): { sessions: Sessions; ledgerKey: Buffer } | null {
  if (secrets) return secrets;
  try {
    secrets = { sessions: new Sessions(sessionTtlMs()), ledgerKey: loadKey(secretsDir(), 'ledger.key') };
  } catch (e) { console.error(`human login unavailable: ${messageOf(e)}`); }
  return secrets;
}
export const sessionsOrNull = () => humanSecrets()?.sessions ?? null;
export const authenticators: Authenticator[] = [new PassphraseAuth(passphraseFile())];
if (process.env[UNSAFE_OWN_PASSPHRASE] === '1') console.error(`WARNING: ${UNSAFE_OWN_PASSPHRASE}=1: login trusts a passphrase file this account can write (tests only)`);
// SIGUSR1 would open the Node inspector: any process of this account could then run code inside the server and act as
// the human without a passphrase. A listener turns that off.
process.on('SIGUSR1', () => console.error('SIGUSR1 ignored (the inspector stays off)'));
export const loginLimiter = new LoginLimiter();
export const LEDGER = ledgerPath(ROOT);

// ---------- board cache + live reload ----------
// A crash between writing a file and committing it leaves staged paths, stray temp files or a stale index.lock that would
// make every later write fail: tidy that up (and say so loudly) before serving.
if (STORE_MODE === 'git') for (const line of recoverRepo(ROOT)) console.error(`recovery: ${line}`);
/** '' = the board's files follow this kit's schema. A board newer than the kit is not served at all. */
export let schemaProblem = '';
try {
  const m = migrateBoard(ROOT);
  if (m.applied.length) console.error(`migrate: board schema ${m.from} -> ${m.to} (${m.applied.join('; ')}); backup before it: ${m.backup}`);
} catch (e) {
  if (e instanceof SchemaTooNew) { console.error(`dasks: ${messageOf(e)}`); process.exit(1); }
  schemaProblem = messageOf(e).split('\n')[0]; console.error(`migrate: the board was not migrated (${schemaProblem}); /api/health is not ready until it is`); }
// The whole server stands still while one write waits for another program's: from here on not for long, then 503 "try again".
if (STORE_MODE === 'sqlite') waitAtMost(2000);
/** data/ as the stat sweep last saw it (lib/board-files.ts; git store only), taken before the first load so an edit
 *  made during it is not missed. null: not taken (sqlite store, or more files than a sweep stats). */
let dataSeen: DataStamps | null = STORE_MODE === 'git' ? dataStamps(ROOT, 'outcomes') : null;
export let board: Board = loadBoard(ROOT);
serveOutcomes(ROOT, dataSeen?.closely); // a change after that sweep is told below (the sqlite store tells its own)
/** Spec state per task for the read routes, from one pinned commit (lib/spec-state.ts committedSpecIndex). */
export let specIndex: SpecIndex = { head: '', facts: new Map() };
/** Why the last rebuild failed ('' = the index is current). Read routes keep serving the last good index meanwhile;
 *  claims and spec writes answer 503 until a rebuild succeeds. */
export let specIndexFailed = '';
/** Back-off while a rebuild fails: the HEAD last TRIED (with a broken
 *  HEAD `headSha` is '' every time, so the last GOOD head can't tell a change), the earliest next try, and every
 *  committedSpecIndex call (reported on /api/health, so the back-off is measured from outside). */
let lastTriedHead = '';
let nextRetryAt = 0;
export let specIndexAttempts = 0;
/** Rebuild it when HEAD moved (a ref-file read, no git process): an external commit touches no data/ file. While a
 *  rebuild fails, try again only when forced (the write guard), when HEAD moved since the last try, or after 1 s. */
export function refreshSpecIndex(force = false): boolean {
  const head = headSha(ROOT);
  if (!specIndexFailed) { if (head && head === specIndex.head) return false; }
  else if (!force && head === lastTriedHead && Date.now() < nextRetryAt) return false;
  lastTriedHead = head; specIndexAttempts++;
  try { specIndex = committedSpecIndex(ROOT, head); specIndexFailed = ''; nextRetryAt = 0; return true; }
  catch (e) {
    const why = messageOf(e).split('\n')[0];
    if (why !== specIndexFailed) console.error(`spec index rebuild failed (serving the last good index for reads): ${why}`);
    specIndexFailed = why; nextRetryAt = Date.now() + 1000; return false;
  }
}
/** Claims and spec writes wait for a spec index that matches HEAD: 503 with Retry-After, after the route's own 400/404.
 *  While failed, one forced rebuild first, so a write recovers on the first request after the repo is healthy again. */
export function specIndexGuard(res: http.ServerResponse): () => void {
  return () => {
    if (!specIndexFailed) return;
    if (refreshSpecIndex(true)) { publishChange(); return; }
    void res; // the error handler sets Retry-After from retry_after
    throw new HttpError(503, `the board can't read its committed spec state right now (${specIndexFailed}); retry in a moment`, { retry_after: 5, rule: 'spec-index' });
  };
}
refreshSpecIndex(); // the first build (a failure leaves an empty index: reads show none, writes wait)
export let version = 1;
/** Changes with every start: a client that sees a new boot id after reconnecting reloads (it may have missed changes). */
export const BOOT = randomBytes(4).toString('hex');
export const clients = new Set<http.ServerResponse>();
/** Live windows of running cards (src/lib/live-window.ts): memory only. */
export const liveWindows = new LiveStore();
export const MAX_LISTENERS = 128;
export const MAX_TOKEN_LISTENERS = 64;
export const MAX_LISTENERS_PER_TOKEN = 8;
export const MAX_TIMEOUT_MS = 20 * 24 * 3600 * 1000;

export interface SseEntry {
  res: http.ServerResponse;
  tokenId: string;
  cardScope: string;
  projectScope: string;
  expiresMs: number | null;
  expireTimer: NodeJS.Timeout | null;
  markCut: () => void;
  expire: () => void;
}
export interface WaitHandle {
  res: http.ServerResponse;
  tokenId: string | null;
  expiresMs: number | null;
  project: string;
  card: string;
  timer: NodeJS.Timeout;
  expireTimer: NodeJS.Timeout | null;
  done: boolean;
  wake: () => void;
  revoke: () => void;
  expire: () => void;
}
export interface MsgWaitEntry {
  tokenId: string;
  revoke: () => void;
  expire: () => void;
}
export const waitHandles = new Set<WaitHandle>();
export const sseEntryByRes = new WeakMap<http.ServerResponse, SseEntry>();
export const tokenSseMap = new Map<string, Set<SseEntry>>();
export const tokenWaitMap = new Map<string, Set<WaitHandle>>();
export const tokenMsgWaitMap = new Map<string, Set<MsgWaitEntry>>();
export const tokenLastHeard = new Map<string, number>();
const LISTENING_GRACE_MS = 15_000;

export function tokenOpenCount(id: string): number {
  return (tokenSseMap.get(id)?.size ?? 0) + (tokenWaitMap.get(id)?.size ?? 0) + (tokenMsgWaitMap.get(id)?.size ?? 0);
}
export function totalTokenListeners(): number {
  let n = 0;
  for (const s of tokenSseMap.values()) n += s.size;
  for (const s of tokenWaitMap.values()) n += s.size;
  for (const s of tokenMsgWaitMap.values()) n += s.size;
  return n;
}
export function markTokenHeard(id: string | undefined, nowMs = Date.now()) {
  if (id) tokenLastHeard.set(id, nowMs);
}
export function tokenListeningInfo(id: string, nowMs = Date.now()): { listening: boolean; open_connections: number; last_heard_at: string | null } {
  const open = tokenOpenCount(id);
  const heard = tokenLastHeard.get(id) ?? 0;
  return {
    listening: open > 0 || (heard > 0 && nowMs - heard < LISTENING_GRACE_MS),
    open_connections: open,
    last_heard_at: heard > 0 ? new Date(heard).toISOString() : null,
  };
}
export function disconnectTokenListeners(id: string): number {
  let cut = 0;
  const sseSet = tokenSseMap.get(id);
  if (sseSet) {
    tokenSseMap.delete(id);
    for (const entry of [...sseSet]) {
      entry.markCut();
      if (entry.expireTimer) clearTimeout(entry.expireTimer);
      clients.delete(entry.res);
      try { entry.res.write(`event: revoked\ndata: ${JSON.stringify({ revoked: true })}\n\n`); } catch { /* ignore */ }
      try { entry.res.end(); } catch { /* ignore */ }
      cut++;
    }
  }
  const waitSet = tokenWaitMap.get(id);
  if (waitSet) {
    tokenWaitMap.delete(id);
    for (const h of [...waitSet]) {
      h.revoke();
      cut++;
    }
  }
  const msgWaitSet = tokenMsgWaitMap.get(id);
  if (msgWaitSet) {
    tokenMsgWaitMap.delete(id);
    for (const mw of [...msgWaitSet]) {
      mw.revoke();
      cut++;
    }
  }
  tokenLastHeard.delete(id);
  return cut;
}
export function revokeTokenAndDisconnect(id: string, callerMember: string, callerIsOwner: boolean) {
  const rec = revokeTeamToken(ROOT, id, callerMember, callerIsOwner);
  const disconnected = disconnectTokenListeners(id);
  return { rec, disconnected };
}
export function waitTasksPayload(project: string, card: string) {
  let list = board.tasks;
  if (project) list = list.filter((t) => t.goal === project);
  if (card) list = list.filter((t) => t.id === card);
  return list.filter((t) => !isClosedStatus(t.status)).slice(0, 50).map((t) => ({
    id: t.id,
    goal: t.goal,
    title: t.title,
    status: t.status,
    priority: t.priority,
    claimed_by: t.claimed_by ?? '',
    updated: t.updated,
    version: t.version,
  }));
}
export function checkActiveTeamToken(bearer: string | null, opts: Parameters<typeof checkTeamToken>[2]): TeamTokenCheck {
  const tr = checkTeamToken(ROOT, bearer, opts);
  if (tr.ok && !isMember(tr.ownerMember, cfg.team)) {
    return { ok: false, reason: 'revoked' };
  }
  return tr;
}
export function teamListenerAlive(tokenId: string | null, now: number): 'ok' | 'revoked' | 'expired' {
  if (!tokenId) return 'ok';
  const st = isTeamTokenLive(ROOT, tokenId, now);
  if (!st.live) return st.reason ?? 'revoked';
  if (st.ownerMember && !isMember(st.ownerMember, cfg.team)) return 'revoked';
  return 'ok';
}
function wakeWaiters() {
  const now = Date.now();
  for (const h of [...waitHandles]) {
    if (h.expiresMs && now >= h.expiresMs) { h.expire(); continue; }
    const live = teamListenerAlive(h.tokenId, now);
    if (live === 'revoked') { h.revoke(); continue; }
    if (live === 'expired') { h.expire(); continue; }
    h.wake();
  }
}

/** Full and incremental reloads since start (the startup load is not counted); reported on /api/health. */
export const reloadStats = { full: 0, incremental: 0 };
export function reload() {
  try {
    board = loadBoard(ROOT); committedSinceReload.clear(); reloadStats.full++;
    refreshSpecIndex(); version++;
  } catch (e) { console.error('reload failed', e); return; }
  announce();
}
/** Re-read only these repo-relative files (lib/load.ts reloadTaskFiles). false = they need a full reload, not done here;
 *  true = the board is current (incrementally, or by a full reload after an unexpected error). */
function reloadFiles(rels: string[]): boolean {
  let next: Board | null = null;
  try { next = reloadTaskFiles(ROOT, board, rels); } catch { next = null; }
  if (!next) return false;
  try {
    board = next;
    for (const f of rels) committedSinceReload.delete(f);
    reloadStats.incremental++;
    refreshSpecIndex(); publishChange();
  } catch (e) { console.error('incremental reload failed; reloading the whole board', e); reload(); }
  return true;
}
/** Send one SSE event to the open pages. A page on an expired or revoked team token is cut off instead; `mayHear` leaves
 *  out other token pages (their scope). */
export function broadcast(event: string, data: unknown, mayHear: (page: SseEntry) => boolean = () => true) {
  const now = Date.now();
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of [...clients]) {
    const entry = sseEntryByRes.get(c); // set for team-token pages only
    if (entry) {
      if (entry.expiresMs && now >= entry.expiresMs) { entry.expire(); continue; }
      const live = teamListenerAlive(entry.tokenId, now);
      if (live === 'revoked') { disconnectTokenListeners(entry.tokenId); continue; }
      if (live === 'expired') { entry.expire(); continue; }
      if (!mayHear(entry)) continue;
    }
    try { c.write(msg); } catch { clients.delete(c); }
  }
}
/** Tell the open pages something changed (a reload, or a commit that moved HEAD: the spec facts changed). */
function announce() {
  broadcast('change', { version, boot: BOOT });
  wakeWaiters();
}
let reloadTimer: NodeJS.Timeout | null = null;
/** Files the watcher reported since the last reload (relative to data/; null = unknown, e.g. the platform gave no name). */
export let pending: Set<string> | null = new Set();
/** After a write: re-read the files this server committed. The watcher's queue is left alone there, so a hand edit it
 *  already reported still arrives; a full reload covers the queue too. */
export function reloadAfterWrite() { if (!reloadFiles([...committedSinceReload])) { reload(); pending = new Set(); } }
const relInRepo = (inData: string) => `data/${inData.split(path.sep).join('/')}`;
/** Test-only (DASKS_RELOAD_GATE names a file): while that file exists the watcher holds its reload, keeping the reported
 *  files, so a test can read the board while it still holds a working-tree write. No effect when unset or absent. */
const RELOAD_GATE = process.env.DASKS_RELOAD_GATE || '';
function scheduleReload(file: string | null) {
  outcomesChanged(ROOT, file && relInRepo(file));
  if (pending) { if (file) pending.add(relInRepo(file)); else pending = null; }
  armReload(150);
}
/** The debounce restarts on every event, but never past this: constant events (an append every 100 ms) would otherwise
 *  hold a hand edit back until the 10-minute full reload. */
const RELOAD_MAX_WAIT_MS = 1000;
let reloadArmedAt = 0;
function armReload(delay: number) {
  if (reloadTimer && Date.now() - reloadArmedAt >= RELOAD_MAX_WAIT_MS) return;
  if (reloadTimer) clearTimeout(reloadTimer); else reloadArmedAt = Date.now();
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    if (RELOAD_GATE && fs.existsSync(RELOAD_GATE)) return armReload(50); // not-board: reload gate
    const files = pending; pending = new Set();
    // The watcher also reports our own writes, already reloaded: skip that echo only when every reported file is one this
    // server just committed. Anything else (a hand edit, another process's commit) reloads.
    if (files && files.size && Date.now() - lastCommitted.at < 2000 && [...files].every((f) => isOwnEcho(ROOT, f))) return;
    if (files && files.size && reloadFiles([...files])) return;
    reload(); // no file names (files null), or a file that needs the whole board
  }, delay);
}
// A full reload every 10 minutes too: a lost file event must not leave a card stale until the next restart.
const reloadAll = () => { outcomesChanged(ROOT, null); reload(); };
setInterval(reloadAll, 10 * 60_000).unref();
/** Every 2 s (git store) a stat sweep of data/ reports each file that changed since the last sweep or watcher event,
 *  through the same reload path: macOS drops file events on a busy machine. A file is never skipped for holding what
 *  this server last wrote (a hand rm then `git restore` brings back exactly those bytes and the card must show again);
 *  armReload already drops the echo of a write made within 2 s. Stops when the server stops. */
const SWEEP_MS = 2000;
let sweepCapSaid = false;
/** `done`: a sweep just made, else one is made here. false: it did not run (over the file cap, or it failed); the caller falls back to a reload. */
function sweepData(done?: DataStamps | null): boolean {
  try {
    const now = done === undefined ? dataStamps(ROOT, 'outcomes') : done;
    if (!now) {
      if (!sweepCapSaid) console.error(`data sweep: more than ${SWEEP_MAX_FILES} files under data/; the sweep is off (the file watcher and the 10-minute reload still run)`);
      sweepCapSaid = true; dataSeen = null; return false;
    }
    if (dataSeen) {
      for (const [f, stamp] of now.files) if (dataSeen.files.get(f) !== stamp) scheduleReload(f);
      for (const f of dataSeen.files.keys()) if (!now.files.has(f)) scheduleReload(f);
      // An outcome is also told when only its change time moved: an edit that put the old mtime back. That reloads no board.
      const outcomes = sightChanges(dataSeen.closely, now.closely);
      if (!outcomes) outcomesChanged(ROOT, null); else for (const f of outcomes) outcomesChanged(ROOT, `data/outcomes/${f}`);
    } else if (sweepCapSaid) reloadAll(); // back under the cap after it was off: one full reload, then compare from here
    dataSeen = now;
    return true;
  } catch (e) { console.error(`data sweep: ${messageOf(e)}`); return false; }
}
/** The timer's sweep: other requests run between its steps, and on a large board it takes a tenth of the time at most. */
async function sweepSlowly(): Promise<void> {
  const before = dataSeen, sweep = sweepStamps(ROOT, 'outcomes');
  let took = 0;
  try {
    for (;;) {
      const at = performance.now(), step = sweep.next();
      took += performance.now() - at;
      if (step.done) { if (dataSeen === before) sweepData(step.value); break; } // else a sweep for the watcher was done meanwhile
      await new Promise((r) => setImmediate(r));
      if (stopping) return;
    }
  } catch (e) { console.error(`data sweep: ${messageOf(e)}`); }
  if (!stopping) setTimeout(() => void sweepSlowly(), Math.max(SWEEP_MS, 9 * took)).unref();
}
/** A file the watcher named: note its stamp so the next sweep does not report it again. false = it is there with the
 *  stamp already seen, so its content did not change: macOS also reports a mode or extended-attribute change and can
 *  deliver a late event for a write made before this server started. The first load, a sweep or an earlier event has
 *  that version already; for a goal file it would cost a full reload. */
function noteSeen(f: string): boolean {
  if (!dataSeen) return true;
  const stamp = stampOf(path.join(ROOT, 'data', f));
  if (stamp === null) { dataSeen.files.delete(f); return true; }
  if (dataSeen.files.get(f) === stamp) return false;
  dataSeen.files.set(f, stamp);
  return true;
}
/** Does the watcher's name stand for a folder (now, or one that held files the sweep saw and is gone)? */
function namesDirectory(f: string): boolean {
  try { return boardFiles.statSync(path.join(ROOT, 'data', f)).isDirectory(); } catch {
    const prefix = f + path.sep;
    for (const file of dataSeen?.files.keys() ?? []) if (file.startsWith(prefix)) return true;
    return false;
  }
}
if (STORE_MODE === 'git') try { // sqlite: cards are not under data/; nothing edits the store by hand; writes reload themselves
  fs.watch(path.join(ROOT, 'data'), { recursive: true }, (_e, f) => {
    const name = f ? String(f) : null;
    if (name && unwatched(name)) return;
    // No name, or a folder's name (macOS can fold the changes under a folder into one event): sweep now, which names
    // each changed file, instead of reloading the whole board.
    if (name === null || namesDirectory(name)) { if (!sweepData()) scheduleReload(name); return; }
    outcomesChanged(ROOT, relInRepo(name)); // also when the stamp says that nothing did: reading one file costs less than being wrong
    if (noteSeen(name)) scheduleReload(name);
  });
  setTimeout(() => void sweepSlowly(), SWEEP_MS).unref();
} catch (e) { console.error('file watcher unavailable; falling back to polling', e); setInterval(reloadAll, 5000); }
setInterval(() => {
  const now = Date.now();
  for (const c of [...clients]) {
    const entry = sseEntryByRes.get(c);
    if (entry?.tokenId) {
      const live = teamListenerAlive(entry.tokenId, now);
      if (live === 'revoked') { disconnectTokenListeners(entry.tokenId); continue; }
      if (live === 'expired') { entry.expire(); continue; }
    }
    try { c.write(': ping\n\n'); } catch { clients.delete(c); }
  }
  for (const [tid, set] of [...tokenMsgWaitMap]) {
    const live = teamListenerAlive(tid, now);
    if (live === 'revoked') disconnectTokenListeners(tid);
    else if (live === 'expired') {
      tokenMsgWaitMap.delete(tid);
      for (const mw of [...set]) mw.expire();
    }
  }
}, 25_000).unref();

// ---------- verified ledger (merge OK reads, decisions) ----------
/** The ledger's entries when it verifies (chain, HMACs, head, git witness), else null. No ledger file = no decisions yet,
 *  without touching the key (a board that only serves agents never creates key files), unless the git witness vouches for
 *  some: then the ledger was deleted. Recomputed when the ledger, its
 *  head or the witness file changes, and at least once a minute. */
let verifiedCache: { key: string; entries: Decision[] | null } | null = null;
export function verifiedLedger(fresh = false): Decision[] | null {
  const k = [statKey(LEDGER), statKey(ledgerHead()), statKey(path.join(ROOT, WITNESS_REL)), Math.floor(Date.now() / 60_000)].join('|');
  if (fresh || verifiedCache?.key !== k) {
    const none = !fs.existsSync(LEDGER); // not-board: the gitignored ledger
    const key = none ? null : humanSecrets()?.ledgerKey;
    verifiedCache = { key: k, entries: none ? (witnessProblem(ROOT, LEDGER) ? null : []) : key ? verifiedEntries(ROOT, LEDGER, key, ledgerHead()) : null };
  }
  return verifiedCache.entries;
}

export const statKey = (f: string) => { try { const s = boardFiles.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return 'none'; } };
export const ledgerHead = () => path.join(secretsDir(), 'ledger.head');

export let stopping = false;
export function beginShutdown() { stopping = true; }
export function publishChange() { version++; announce(); }
