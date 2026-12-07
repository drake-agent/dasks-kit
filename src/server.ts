// Dasks server: thin HTTP API + static UI over data/, SSE live reload.
// Per-project pages at /p/<project> (one per goal), laid out by data/views/<project>.json (agents write it via
// /api/views/<project>), with the project's "Ideas for later" from data/ideas/<project>.json (/api/ideas/<project>) and its
// lessons from data/lessons/<project>.json (/api/lessons/<project>; a task read carries the relevant ones).
// Binds 127.0.0.1, plus one network address only when server.listen (or --listen) names one (docs/fleet.md): then agent
// tokens must be enforced and every request on that address needs a machine token or the human's login.
import { allOutcomes, recordOutcome, resetAttempts, taskOutcomes, handoffOf, decisionsToday, jobEndRel, runOutcome } from './lib/outcome.ts';
import { jobOutcomes, recordJobOutcome } from './lib/job-outcome.ts';
import { readyQueue } from './lib/ready.ts';
import { stuckReport } from './lib/stuck.ts';
import { statusRoute } from './lib/project-status.ts';
import { laneList, lanesKey } from './lib/lanes.ts';
import { taskEvidence } from './lib/transitions.ts';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { loadBoard, loadGoals, loadStats, reloadTaskFiles } from './lib/load.ts';
import { check } from './lib/check.ts';
import { rollup } from './lib/rollup.ts';
import { versionRows, versionTargets } from './lib/version-mode.ts';
import { gatesDue, makeGate } from './lib/version-gate.ts';
import { boardRoot, expandHome, intakeConfigErrors, isAllowedBindHost, isLoopback, isWildcard, loadConfig } from './lib/config.ts';
import { deadRunnerCards, Fleet, kitCommitOf, parseHeartbeat } from './lib/fleet.ts';
import { Backup, backupView, remoteShown } from './lib/backup.ts';
import { buildSummary, readSummary, saveSummary, summaryDue } from './lib/summary.ts';
import { buildTriage } from './lib/triage.ts';
import { openRethinkTargets, replacedByRethink } from './lib/rethink.ts';
import { cardPr, PrStatusCache, prReady } from './lib/pr-status.ts';
import { runFence, runOf } from './lib/run-fence.ts';
import { machineName } from './lib/connection.mjs';
import { execFileSync } from 'node:child_process';
import { CaptainChat, CaptainLease } from './lib/captain.ts';
import { intakeReport } from './lib/intake.ts';
import { digestText } from './lib/digest.ts';
import { capFile } from './lib/file-cap.ts';
import { createHash, randomBytes } from 'node:crypto';
import { sameBytes } from './lib/same-bytes.ts';
import { gzip, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { acceptsGzip, closeIds, etagMatches, filterTaskList, pageTasks, parseTaskQuery, projectTask, unknownGoals } from './lib/task-reads.ts';
import { cardCriterionWarning, milestoneCriteriaCheck, milestonesView } from './lib/milestones.ts';
import { addGoal, addMilestone } from './lib/node-add.ts';
import { apiIndex } from './lib/api-index.ts';
import { corruptJournalHelp, corruptJournals, createTaskOrIdea, type CreateOpts, git, HttpError, isOwnEcho, lastCommitted, committedSinceReload, readTask, recoverRepo, sanitizeActor, updateNode, updateTask, type UpdateOpts, commitFiles, withRepoLock } from './lib/write.ts';
import { localDate } from './lib/rollup.ts';
import { pickContext, readActivity } from './lib/collab.ts';
import { holderSeenAt } from './lib/lease.ts';
import { ALARM_ACTOR, type AlarmIo, alarmTickMs, cardAlarms, ringAlarms, startAlarmTick } from './lib/alarms.ts'; // card alarms (docs/cards.md "Alarms")
import { claimHeldByAlarm } from './lib/alarm-store.ts';
import { alarmRead, alarmWrite, type AlarmRouteCtx } from './lib/alarm-routes.ts';
import { stageStall } from './lib/stage.ts'; // card stage (docs/cards.md "Stage")
import { type Board, type Task, ACTOR_RE, goalIdsOf, isClosedStatus, isTaskId, cardOwner } from './lib/schema.ts';
import { assertProject, projectIds, milestonesOf, readView, readViewActivity, viewSummaries, writeView } from './lib/views.ts';
import { filterMessages, looksSecret, parseFilter, parseTimeout, participants, postMessage, readMessages, ROLES as MSG_ROLES, touch, waitMessages } from './lib/messages.ts'; // card messages (informational; no gate reads them)
import { addLesson, DEFAULT_RELEVANT, LESSON_STATUSES, lessonFiles, MAX_TASK_FILES, lessonSummaries, promoteLessonToGuardrail, readLessons, relevantLessons, taskFiles, updateLesson } from './lib/lessons.ts';
import { addIdea, ideaSummaries, IDEA_STATUSES, promoteIdea, readIdeaActivity, readIdeas, updateIdea } from './lib/ideas.ts';
import { type Authenticator, cookieHeader, hasLogoutCookie, LoginLimiter, loadKey, logoutCookieHeader, PassphraseAuth, passphraseFile, requireHuman, sameOrigin, secretsDir, sessionCookie, Sessions, sessionTtlMs, tailscaleLoginOf, UNSAFE_OWN_PASSPHRASE } from './lib/auth.ts';
import { type AuthReason, bearerOf, checkToken, TokenStore, tokenStoreConfig, tokenStoreReport } from './lib/auth.ts';
import { acquireLease, activeLeaseFor, assertLeaseHeld, closeLeasesDb, listLeases, releaseLease, renewLease, sweepExpiredLeases } from './lib/leases-store.ts';
import { resolveRunnerConfig } from './lib/runner-config.ts';
import { appendDecision, CHOICES, type Decision, decisionRequest, entryId, findDecision, ledgerPath, readLedger, sha256, verifiedEntries, WITNESS_REL, witnessContent, witnessProblem } from './lib/decisions.ts';
import { mergeOkAt, SHA40_RE } from './lib/merge-ok.ts';
import { displayActor, isHumanActor, isMember, isOwner, isTeamMode, resolveMemberByLogin } from './lib/team.ts';
import { checkTeamToken, closeTeamTokensDb, isTeamTokenLive, issueTeamToken, listTeamTokens, revokeTeamToken, TEAM_TOKEN_RE, type TeamTokenCheck } from './lib/team-tokens.ts';
import { buildAgentConnectPrompt, resolveBoardPublicUrl } from './lib/agent-connect.ts';
import { approvalEntryId, approvalsLedgerPath, commitPreparedApproval, prepareTeamApproval, recordTeamApproval, teamMergeLedgerEntries, verifyApprovalsLedger, withLedgerLock } from './lib/team-approvals.ts';
import { approveProject, archiveProject, assertOfficialForSharedResource, listProjects, projectPromoteScope, proposeProject, readProject } from './lib/projects.ts';
import { readEvidence, writeEvidence } from './lib/evidence.ts';
import { redact } from './lib/redact.ts';
import {
  ACTIVE_DELEGATE_STATUSES, checkDelegateQuotas, closeDelegatesDb, createDelegateRun,
  dispatchDelegateRun, listDelegateProviders, listDelegateRuns, loadDelegateSecret,
  notifyDelegateCancel, readDelegateRun, sweepExpiredDelegateRuns, updateDelegateRun, verifyDelegateSignature,
} from './lib/delegate.ts';
import { acceptChannelSync, cardForThread, closeSyncDb, linkForCard, listChannelSyncs, listUndelivered, pauseChannelSync, requestChannelSync } from './lib/sync-store.ts';
import { loadSlackSecrets, parseSlackPermalink, SlackBridge, slackPermalink, verifySlackSignature } from './lib/slack.ts';
import { assertSpecSize, parseSpecPut, parseVersionParam, readSpec, SPEC_MAX_BODY, writeSpec } from './lib/specs.ts';
import { appendReviewRun, parseReviewRun, readReviewRuns, REVIEW_RUN_MAX_BODY } from './lib/review-runs.ts';
import { LiveStore } from './lib/live-window.ts';
import { cardsWithMessages, moveCursor, readCursor, startText } from './lib/start.ts';
import { commitAfterSend } from './lib/commit-after-send.ts';
import { blockSpec, committedSpecIndex, headSha, reviewSpec, type SpecIndex, unblockSpec } from './lib/spec-state.ts';
import { DS_FILE_RE, MIME, sendFile, STATIC } from './lib/server-static.ts';
import { applyAnswer, type Ask, askLive, askRequest, asksLedgerPath, checkAnswer, createAsk, openAsks, readAsks } from './lib/asks.ts';
import { unpark } from './lib/park.ts';
import { checkAsk } from './lib/ask-rule.ts';
import { askLines, askText, askTitle, conflictsSection, pickAsk, validateAsk } from '../public/user-ask.js';
import { itemsProgress, itemsView, reportItem, seedItems } from './lib/items.ts';
import { assertTouchesFree, boardCollisions, findTouchesOverlaps, repoKey } from './lib/claim-guard.ts';
import { migrateBoard, SchemaTooNew, SCHEMA_VERSION } from './lib/migrate.ts';
import { nodeProblem } from './lib/node-floor.ts';
import { buildStage, handsOffMove, handsOffNote, handsOffOn, handsOffWrite, personOnly } from './lib/hands-off.ts';
import { type Body, parseAnswer, parseCardAction, parseChat, parseLease, parseLeaseCheck, parseNodePatch, parseOutcomeOrFail, parseResetAttempts, parseTaskPatch, versionOf } from './lib/bodies.ts';
import * as boardFiles from './lib/board-files.ts';
import { dataStamps, stampOf, SWEEP_MAX_FILES, unwatched } from './lib/data-sweep.ts';
import { openBoardStore } from './lib/board-store-open.ts';

const ROOT = boardRoot();
const NODE_PROBLEM = nodeProblem(process.versions.node);
if (NODE_PROBLEM) console.error(`warning: ${NODE_PROBLEM}`);
const cfg = loadConfig(ROOT);
const TEAM_MODE = isTeamMode(cfg.team);
const TEAM_PUBLIC_ORIGIN = TEAM_MODE && cfg.team.tailscale_host ? `https://${cfg.team.tailscale_host.toLowerCase()}` : undefined;
const tailscaleProxyReq = new WeakSet<http.IncomingMessage>();
const tokenOwnerMember = new WeakMap<http.IncomingMessage, string>();
const tokenIdOf = new WeakMap<http.IncomingMessage, string>();
const tokenExpiresMs = new WeakMap<http.IncomingMessage, number | null>();
const APPROVALS_LEDGER = approvalsLedgerPath(ROOT);
const approvalsHead = () => path.join(secretsDir(), 'approvals.head');
const STORE_MODE = openBoardStore(ROOT, cfg); // git or sqlite (docs/storage.md)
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
const NETWORK = LISTEN_AS_NETWORK || !isLoopback(cfg.server.listen);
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
const TLS = (() => {
  if (!cfg.server.tls) return null;
  try { return { cert: fs.readFileSync(expandHome(cfg.server.tls.cert)), key: fs.readFileSync(expandHome(cfg.server.tls.key)) }; } // not-board: TLS files
  catch (e: any) { console.error(`refusing to start: server.tls: ${e.code === 'ENOENT' ? `no file ${e.path}` : e.message}`); process.exit(1); }
})();
const SCHEME = TLS ? 'https' : 'http';
// intake.goal_limits keys must be goals of this board (data/goals): refused at startup like any other config error.
for (const e of intakeConfigErrors(cfg.intake, goalIdsOf(loadGoals(ROOT)))) throw new Error(`config: ${e}`);
// Code (UI, client files) comes from this checkout; data comes from DASKS_ROOT (a test copy can point elsewhere).
const CODE = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(CODE, 'public');
const MAX_BODY = 64 * 1024;
let boardCache: { key: string; body: Record<string, any> } | null = null;
/** How long one built /api/board reply (JSON and gzip) is served again for the same key. */
const BOARD_REPLY_MS = 3000;
const gzipAsync = promisify(gzip);
/** The /api/board gzip. DASKS_TEST_BOARD_GZIP_DELAY_MS (tests only) holds it that long, so a write can land meanwhile. */
const BOARD_GZIP_DELAY_MS = Number(process.env.DASKS_TEST_BOARD_GZIP_DELAY_MS ?? 0) || 0;
const boardGzip = (json: string): Promise<Buffer> => BOARD_GZIP_DELAY_MS > 0
  ? new Promise((r) => setTimeout(r, BOARD_GZIP_DELAY_MS)).then(() => gzipAsync(json)) : gzipAsync(json);
/** One built JSON reply and its gzip (made on first use, off the main thread). */
interface Reply { key: string; at: number; json: string; gz: Promise<Buffer> | null }
/** The one reply cache of the whole-board reads: GET /api/board and the whole-list GET /api/tasks (one slot per query).
 *  A slot's reply is served again while its key is the same (and, with a max age, no older than that). The key names
 *  every input of the reply (readKey: the board version, the hands-off switch, the spec index state, the store mode). */
const replies = new Map<string, Reply>();
/** Slots kept (a query string is the client's choice): past this the least recently built goes. */
const REPLY_SLOTS = 16;
function cachedReply(slot: string, key: () => string, maxAgeMs: number, build: () => string): Reply {
  const k = key(), t0 = Date.now(), had = replies.get(slot);
  if (had && had.key === k && t0 - had.at < maxAgeMs) return had;
  const reply: Reply = { key: k, at: t0, json: build(), gz: null };
  // Kept only when the key read again after the build is the same: key and reply are one moment.
  if (key() === k) {
    replies.delete(slot); replies.set(slot, reply);
    while (replies.size > REPLY_SLOTS) replies.delete(replies.keys().next().value!);
  }
  return reply;
}
/** Send a cached reply. Gzip once per reply, off the main thread, for clients that accept it (the same accept rule as
 *  send()). A write that finished while the gzip ran changed the key: the reply built after it is sent instead (its own
 *  gzip, or plain after two tries), never one older than that write. Headers set before (ETag) are kept. */
async function sendReply(req: http.IncomingMessage, res: http.ServerResponse, get: () => Reply) {
  let reply = get();
  if (!acceptsGzip(req.headers['accept-encoding'])) return send(res, 200, reply.json);
  const head = { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Cache-Control': 'no-store', ...SECURITY_HEADERS };
  if (req.method === 'HEAD') { res.writeHead(200, head); return res.end(); }
  for (let tries = 0; ; tries++) {
    const r0 = reply;
    const body = await (r0.gz ??= boardGzip(r0.json).catch((e) => { r0.gz = null; throw e; }));
    reply = get();
    if (reply === r0 || reply.json === r0.json) { res.writeHead(200, head); return res.end(body); }
    // the reply built just now, sent plain: another gzip could again be overtaken by a write
    if (tries >= 2) { const { 'Content-Encoding': _gz, ...plain } = head; res.writeHead(200, plain); return res.end(reply.json); }
  }
}
let digestCache: { key: string; text: string } | null = null;
const headOf = () => { try { return git(ROOT, ['rev-parse', 'HEAD']).trim(); } catch { return ''; } };

// ---------- human login + decision ledger (docs/auth.md) ----------
// Sessions live only in this process's memory (auth.ts). The ledger key lives outside the repo, loaded on first use by a
// human route, so a board that only serves agents (and every test server) never creates key files. If it cannot be read
// the board keeps serving agents, but every human route (login, "user" writes, decisions) answers 503 instead of opening up.
let secrets: { sessions: Sessions; ledgerKey: Buffer } | null = null;
function humanSecrets(): { sessions: Sessions; ledgerKey: Buffer } | null {
  if (secrets) return secrets;
  try {
    secrets = { sessions: new Sessions(sessionTtlMs()), ledgerKey: loadKey(secretsDir(), 'ledger.key') };
  } catch (e: any) { console.error(`human login unavailable: ${e.message}`); }
  return secrets;
}
const sessionsOrNull = () => humanSecrets()?.sessions ?? null;
const authenticators: Authenticator[] = [new PassphraseAuth(passphraseFile())];
if (process.env[UNSAFE_OWN_PASSPHRASE] === '1') console.error(`WARNING: ${UNSAFE_OWN_PASSPHRASE}=1: login trusts a passphrase file this account can write (tests only)`);
// SIGUSR1 would open the Node inspector: any process of this account could then run code inside the server and act as
// the human without a passphrase. A listener turns that off.
process.on('SIGUSR1', () => console.error('SIGUSR1 ignored (the inspector stays off)'));
const loginLimiter = new LoginLimiter();
const LEDGER = ledgerPath(ROOT);

// ---------- board cache + live reload ----------
// A crash between writing a file and committing it leaves staged paths, stray temp files or a stale index.lock that would
// make every later write fail: tidy that up (and say so loudly) before serving.
if (STORE_MODE === 'git') for (const line of recoverRepo(ROOT)) console.error(`recovery: ${line}`);
/** '' = the board's files follow this kit's schema. A board newer than the kit is not served at all. */
let schemaProblem = '';
try {
  const m = migrateBoard(ROOT);
  if (m.applied.length) console.error(`migrate: board schema ${m.from} -> ${m.to} (${m.applied.join('; ')}); backup before it: ${m.backup}`);
} catch (e: any) {
  if (e instanceof SchemaTooNew) { console.error(`dasks: ${e.message}`); process.exit(1); }
  schemaProblem = String(e.message).split('\n')[0]; console.error(`migrate: the board was not migrated (${schemaProblem}); /api/health is not ready until it is`); }
/** data/ as the stat sweep last saw it (lib/data-sweep.ts; git store only), taken before the first load so an edit
 *  made during it is not missed. null: not taken (sqlite store, or more files than a sweep stats). */
let dataSeen: Map<string, string> | null = STORE_MODE === 'git' ? dataStamps(ROOT) : null;
let board: Board = loadBoard(ROOT);
/** Spec state per task for the read routes, from one pinned commit (lib/spec-state.ts committedSpecIndex). */
let specIndex: SpecIndex = { head: '', facts: new Map() };
/** Why the last rebuild failed ('' = the index is current). Read routes keep serving the last good index meanwhile;
 *  claims and spec writes answer 503 until a rebuild succeeds. */
let specIndexFailed = '';
/** Back-off while a rebuild fails: the HEAD last TRIED (with a broken
 *  HEAD `headSha` is '' every time, so the last GOOD head can't tell a change), the earliest next try, and every
 *  committedSpecIndex call (reported on /api/health, so the back-off is measured from outside). */
let lastTriedHead = '';
let nextRetryAt = 0;
let specIndexAttempts = 0;
/** Rebuild it when HEAD moved (a ref-file read, no git process): an external commit touches no data/ file. While a
 *  rebuild fails, try again only when forced (the write guard), when HEAD moved since the last try, or after 1 s. */
function refreshSpecIndex(force = false): boolean {
  const head = headSha(ROOT);
  if (!specIndexFailed) { if (head && head === specIndex.head) return false; }
  else if (!force && head === lastTriedHead && Date.now() < nextRetryAt) return false;
  lastTriedHead = head; specIndexAttempts++;
  try { specIndex = committedSpecIndex(ROOT, head); specIndexFailed = ''; nextRetryAt = 0; return true; }
  catch (e: any) {
    const why = String(e?.message ?? e).split('\n')[0];
    if (why !== specIndexFailed) console.error(`spec index rebuild failed (serving the last good index for reads): ${why}`);
    specIndexFailed = why; nextRetryAt = Date.now() + 1000; return false;
  }
}
/** Claims and spec writes wait for a spec index that matches HEAD: 503 with Retry-After, after the route's own 400/404.
 *  While failed, one forced rebuild first, so a write recovers on the first request after the repo is healthy again. */
function specIndexGuard(res: http.ServerResponse): () => void {
  return () => {
    if (!specIndexFailed) return;
    if (refreshSpecIndex(true)) { version++; announce(); return; }
    void res; // the error handler sets Retry-After from retry_after
    throw new HttpError(503, `the board can't read its committed spec state right now (${specIndexFailed}); retry in a moment`, { retry_after: 5, rule: 'spec-index' });
  };
}
refreshSpecIndex(); // the first build (a failure leaves an empty index: reads show none, writes wait)
let version = 1;
/** Changes with every start: a client that sees a new boot id after reconnecting reloads (it may have missed changes). */
const BOOT = randomBytes(4).toString('hex');
const clients = new Set<http.ServerResponse>();
/** Live windows of running cards (src/lib/live-window.ts): memory only. */
const liveWindows = new LiveStore();
const MAX_LISTENERS = 128;
const MAX_TOKEN_LISTENERS = 64;
const MAX_LISTENERS_PER_TOKEN = 8;
const MAX_TIMEOUT_MS = 20 * 24 * 3600 * 1000;

interface SseEntry {
  res: http.ServerResponse;
  tokenId: string;
  cardScope: string;
  projectScope: string;
  expiresMs: number | null;
  expireTimer: NodeJS.Timeout | null;
  markCut: () => void;
  expire: () => void;
}
interface WaitHandle {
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
interface MsgWaitEntry {
  tokenId: string;
  revoke: () => void;
  expire: () => void;
}
const waitHandles = new Set<WaitHandle>();
const sseEntryByRes = new WeakMap<http.ServerResponse, SseEntry>();
const tokenSseMap = new Map<string, Set<SseEntry>>();
const tokenWaitMap = new Map<string, Set<WaitHandle>>();
const tokenMsgWaitMap = new Map<string, Set<MsgWaitEntry>>();
const tokenLastHeard = new Map<string, number>();
const LISTENING_GRACE_MS = 15_000;

function tokenOpenCount(id: string): number {
  return (tokenSseMap.get(id)?.size ?? 0) + (tokenWaitMap.get(id)?.size ?? 0) + (tokenMsgWaitMap.get(id)?.size ?? 0);
}
function totalTokenListeners(): number {
  let n = 0;
  for (const s of tokenSseMap.values()) n += s.size;
  for (const s of tokenWaitMap.values()) n += s.size;
  for (const s of tokenMsgWaitMap.values()) n += s.size;
  return n;
}
function markTokenHeard(id: string | undefined, nowMs = Date.now()) {
  if (id) tokenLastHeard.set(id, nowMs);
}
function tokenListeningInfo(id: string, nowMs = Date.now()): { listening: boolean; open_connections: number; last_heard_at: string | null } {
  const open = tokenOpenCount(id);
  const heard = tokenLastHeard.get(id) ?? 0;
  return {
    listening: open > 0 || (heard > 0 && nowMs - heard < LISTENING_GRACE_MS),
    open_connections: open,
    last_heard_at: heard > 0 ? new Date(heard).toISOString() : null,
  };
}
function disconnectTokenListeners(id: string): number {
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
function revokeTokenAndDisconnect(id: string, callerMember: string, callerIsOwner: boolean) {
  const rec = revokeTeamToken(ROOT, id, callerMember, callerIsOwner);
  const disconnected = disconnectTokenListeners(id);
  return { rec, disconnected };
}
function waitTasksPayload(project: string, card: string) {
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
function checkActiveTeamToken(bearer: string | null, opts: Parameters<typeof checkTeamToken>[2]): TeamTokenCheck {
  const tr = checkTeamToken(ROOT, bearer, opts);
  if (tr.ok && !isMember(tr.ownerMember, cfg.team)) {
    return { ok: false, reason: 'revoked' };
  }
  return tr;
}
function teamListenerAlive(tokenId: string | null, now: number): 'ok' | 'revoked' | 'expired' {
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
const reloadStats = { full: 0, incremental: 0 };
function reload() {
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
    refreshSpecIndex(); version++; announce();
  } catch (e) { console.error('incremental reload failed; reloading the whole board', e); reload(); }
  return true;
}
/** Tell the open pages something changed (a reload, or a commit that moved HEAD: the spec facts changed). */
function announce() {
  const now = Date.now();
  const msg = `event: change\ndata: ${JSON.stringify({ version, boot: BOOT })}\n\n`;
  for (const c of [...clients]) {
    const entry = sseEntryByRes.get(c);
    if (entry?.expiresMs && now >= entry.expiresMs) { entry.expire(); continue; }
    const live = entry?.tokenId ? teamListenerAlive(entry.tokenId, now) : 'ok';
    if (live === 'revoked') { disconnectTokenListeners(entry!.tokenId!); continue; }
    if (live === 'expired') { entry!.expire(); continue; }
    try { c.write(msg); } catch { clients.delete(c); }
  }
  wakeWaiters();
}
let reloadTimer: NodeJS.Timeout | null = null;
/** Files the watcher reported since the last reload (relative to data/; null = unknown, e.g. the platform gave no name). */
let pending: Set<string> | null = new Set();
/** After a write: re-read the files this server committed. The watcher's queue is left alone there, so a hand edit it
 *  already reported still arrives; a full reload covers the queue too. */
function reloadAfterWrite() { if (!reloadFiles([...committedSinceReload])) { reload(); pending = new Set(); } }
/** Test-only (DASKS_RELOAD_GATE names a file): while that file exists the watcher holds its reload, keeping the reported
 *  files, so a test can read the board while it still holds a working-tree write. No effect when unset or absent. */
const RELOAD_GATE = process.env.DASKS_RELOAD_GATE || '';
function scheduleReload(file: string | null) {
  if (pending) { if (file) pending.add(`data/${file.split(path.sep).join('/')}`); else pending = null; }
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
setInterval(reload, 10 * 60_000).unref();
/** Every 2 s (git store) a stat sweep of data/ reports each file that changed since the last sweep or watcher event,
 *  through the same reload path: macOS drops file events on a busy machine. A file is never skipped for holding what
 *  this server last wrote (a hand rm then `git restore` brings back exactly those bytes and the card must show again);
 *  armReload already drops the echo of a write made within 2 s. Stops when the server stops. */
const SWEEP_MS = 2000;
let sweepCapSaid = false;
/** false: the sweep did not run (over the file cap, or it failed); the caller falls back to a reload. */
function sweepData(): boolean {
  try {
    const now = dataStamps(ROOT);
    if (!now) {
      if (!sweepCapSaid) console.error(`data sweep: more than ${SWEEP_MAX_FILES} files under data/; the sweep is off (the file watcher and the 10-minute reload still run)`);
      sweepCapSaid = true; dataSeen = null; return false;
    }
    if (dataSeen) {
      for (const [f, stamp] of now) if (dataSeen.get(f) !== stamp) scheduleReload(f);
      for (const f of dataSeen.keys()) if (!now.has(f)) scheduleReload(f);
    } else if (sweepCapSaid) reload(); // back under the cap after it was off: one full reload, then compare from here
    dataSeen = now;
    return true;
  } catch (e: any) { console.error(`data sweep: ${e?.message ?? e}`); return false; }
}
/** A file the watcher named: note its stamp so the next sweep does not report it again. false = it is there with the
 *  stamp already seen, so its content did not change: macOS also reports a mode or extended-attribute change and can
 *  deliver a late event for a write made before this server started. The first load, a sweep or an earlier event has
 *  that version already; for a goal file it would cost a full reload. */
function noteSeen(f: string): boolean {
  if (!dataSeen) return true;
  const stamp = stampOf(path.join(ROOT, 'data', f));
  if (stamp === null) { dataSeen.delete(f); return true; }
  if (dataSeen.get(f) === stamp) return false;
  dataSeen.set(f, stamp);
  return true;
}
/** Does the watcher's name stand for a folder (now, or one that held files the sweep saw and is gone)? */
function namesDirectory(f: string): boolean {
  try { return boardFiles.statSync(path.join(ROOT, 'data', f)).isDirectory(); } catch {
    const prefix = f + path.sep;
    for (const file of dataSeen?.keys() ?? []) if (file.startsWith(prefix)) return true;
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
    if (noteSeen(name)) scheduleReload(name);
  });
  const sweep = setInterval(() => { if (stopping) clearInterval(sweep); else sweepData(); }, SWEEP_MS);
  sweep.unref();
} catch (e) { console.error('file watcher unavailable; falling back to polling', e); setInterval(reload, 5000); }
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

// ---------- fleet and captain (docs/fleet.md, docs/captain.md) ----------
const fleet = new Fleet(ROOT);
const lease = new CaptainLease(ROOT);
const chat = new CaptainChat(ROOT);
const leaseSweepTimer = setInterval(() => {
  if (stopping) return;
  try { sweepExpiredLeases(ROOT); } catch (e: any) { console.error(`leases: sweep failed (${e?.message ?? e})`); }
  if (TEAM_MODE) {
    try {
      for (const stale of sweepExpiredDelegateRuns(ROOT)) {
        cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
      }
    } catch (e: any) { console.error(`delegates: sweep failed (${e?.message ?? e})`); }
  }
}, 60_000);
leaseSweepTimer.unref();
/** The PR to send a released doing card to review with: its plain URL when gh reads it open and not a draft, else
 *  undefined (no PR link, a draft, closed, or unreadable: the card goes to todo as before). */
async function releasePr(t: Task | undefined): Promise<string | undefined> {
  const pr = t && t.status === 'doing' && t.claimed_by ? cardPr(t.pr) : null;
  return pr && await prReady(pr, ghBin()) === 'ready' ? pr : undefined;
}

/** Cards a quiet runner holds go back to the pool, with a note, so another machine can take them. A runner that comes
 *  back finds its card on no run of its own and gives up on it (its release names the old run). */
let releasingDead = false;
async function releaseDeadRunners() {
  const quiet = new Set(fleet.list(cfg.fleet.dead_min).filter((m) => m.quiet).map((m) => m.machine));
  if (!quiet.size || releasingDead) return;
  releasingDead = true;
  let changed = false;
  // Each card's run as picked here, before any await: a later card may change hands while an earlier one's PR is read.
  const picked = deadRunnerCards(board.tasks, quiet).map((c) => ({ ...c, was: board.tasks.find((t) => t.id === c.id) }));
  try { for (const { id, machine, was } of picked) {
    try {
      const prReadyUrl = await releasePr(was);
      // Still the same holder and run as picked (the board's view after the await); else another run has it now.
      const now = board.tasks.find((t) => t.id === id);
      if (!now || now.claimed_by !== was?.claimed_by || (now.run_id ?? '') !== (was?.run_id ?? '')) continue;
      // The PR lookup awaited: the runner may have sent a heartbeat, or another run claimed the card. Release only the
      // run seen above (runId: refused under the lock once the card is on another run), and only while still quiet.
      if (!fleet.list(cfg.fleet.dead_min).some((m) => m.machine === machine && m.quiet)) continue;
      const seen = fleet.get(machine)?.last_seen ?? '';
      withRepoLock(ROOT, () => updateTask(ROOT, id, {}, 'board', { claim: { op: 'release', who: 'board', force: true, prReady: prReadyUrl, ...(was?.run_id ? { runId: was.run_id } : {}) }, action: 'release',
        appendNote: `claim: released by the board: runner@${machine} sent no heartbeat for ${cfg.fleet.dead_min} min (last seen ${seen}); the card is free for another machine`, warnings: [], staleHours: cfg.stale_hours }));
      console.error(`fleet: ${machine} is quiet; released ${id}`);
      changed = true;
    } catch (e: any) { console.error(`fleet: could not release ${id} of quiet ${machine}: ${e.message}`); }
  } } finally { releasingDead = false; }
  if (changed) reloadAfterWrite();
}
setInterval(() => { void releaseDeadRunners(); }, Math.max(1000, Math.min(60_000, cfg.fleet.dead_min * 60_000 / 3))).unref();
// Card alarms' due tick (src/lib/alarms.ts): a due alarm becomes a card message to its holder.
// The alarm messages are card messages from board-alarm (information only, like every message).
function alarmIoPost(card: string, to: string, request_id: string, text: string, now: Date) { postMessage(ROOT, card, { request_id, to, kind: 'fyi', text }, ALARM_ACTOR, now); }
startAlarmTick(ROOT, { post: alarmIoPost, secret: looksSecret }, () => reloadAfterWrite(), alarmTickMs(process.env.DASKS_ALARM_TICK_MS));

/** This board's kit commit, and whether a runner's kit commit is behind it (an ancestor of it): true, false, or null
 *  when this kit does not know that commit (the runner is ahead, or not on a git clone). Read once per commit. */
const kitGit = (args: string[]) => execFileSync('git', ['-C', CODE, ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const KIT_COMMIT = (() => { try { return kitGit(['rev-parse', 'HEAD']); } catch { return ''; } })();
const behindCache = new Map<string, boolean | null>();
function behindOf(version: string): boolean | null {
  const c = kitCommitOf(version);
  if (!c || !KIT_COMMIT) return null;
  if (KIT_COMMIT.startsWith(c)) return false;
  if (!behindCache.has(c)) {
    let v: boolean | null = null;
    try { kitGit(['cat-file', '-e', `${c}^{commit}`]); try { kitGit(['merge-base', '--is-ancestor', c, KIT_COMMIT]); v = true; } catch { v = false; } } catch { v = null; }
    if (behindCache.size > 500) behindCache.clear();
    behindCache.set(c, v);
  }
  return behindCache.get(c)!;
}

// ---------- backup, review triage, daily summary ----------
const backup = new Backup(ROOT, cfg.backup, machineName());
if (cfg.backup.remote) {
  const tick = () => { if (!stopping) backup.tick().catch((e) => console.error(`backup: ${e?.message ?? e}`)); };
  setTimeout(tick, 5000).unref();
  setInterval(tick, cfg.backup.every_min * 60_000).unref();
}
const backupNow = () => backupView(cfg.backup, backup.status());

/** PR status for the triage page: gh on this Mac (DASKS_GH names another binary), cached, refreshed every 5 minutes. */
const ghBin = () => {
  if (process.env.DASKS_GH) return process.env.DASKS_GH;
  for (const d of (process.env.PATH || '').split(':')) { const f = path.join(d || '.', 'gh'); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ } }
  return null;
};
const prStatus = new PrStatusCache(ROOT, ghBin);
const reviewPrs = () => board.tasks.flatMap((t) => { const pr = t.status === 'review' ? cardPr(t.pr) : null; return pr ? [pr] : []; });
setInterval(() => { if (!stopping) void prStatus.refresh(reviewPrs()); }, 5 * 60_000).unref();
setTimeout(() => { if (!stopping) void prStatus.refresh(reviewPrs()); }, 2000).unref();
function reviewTriage() {
  return buildTriage(board.tasks.filter((t) => t.status === 'review' && !replaced(t)).map((t) => ({ id: t.id, title: t.title, goal: t.goal, priority: t.priority, updated: t.updated, pr: t.pr ?? '' })),
    (pr) => prStatus.get(pr), (id) => { try { return readReviewRuns(ROOT, id) as any[]; } catch { return []; } }, new Date(), cfg.review.stale_days);
}

/** Only these cards' activity is read for the summary: open cards, and done cards changed since the last one. */
const canListSkips = (t: { status: string; updated: string }, since: Date) => t.status !== 'cancelled' && (t.status !== 'done' || Date.parse(t.updated) >= since.getTime());

/** Write the daily summary when it is due (checked every minute and at start). */
function summaryTick(now = new Date()) {
  if (stopping) return; // a board shutting down writes nothing more
  const last = readSummary(ROOT);
  if (!summaryDue(now, cfg.summary.at, last?.day ?? null)) return;
  const since = last ? new Date(last.until) : new Date(now.getTime() - 24 * 3600_000);
  try {
    const s = buildSummary({ now, since,
      tasks: board.tasks.map((t) => ({ id: t.id, title: t.title, goal: t.goal, status: t.status, pr: t.pr, needs_user: t.needs_user,
        done_at: t.status === 'done' && Date.parse(t.updated) >= since.getTime() ? (() => { const ms = lastDone(t.id); return ms === null ? null : new Date(ms).toISOString(); })() : null,
        live_ask: !!liveAsk(t), replaced: replaced(t), notes: canListSkips(t, since) ? readActivity(ROOT, t.id).filter((a) => a.note).map((a) => ({ at: a.at, note: a.note })) : [] })),
      machines: fleet.list(cfg.fleet.dead_min, now), stale: stuckReport(board, now, cfg.stuck, replaced).items.filter((i) => i.reason === 'doing-stale'),
      outcomes: allOutcomes(ROOT), warnings: [backupNow().warning].filter((w): w is string => !!w),
      milestones: milestonesView(board, rollup(board, now), cfg.milestones.criteria, now) });
    saveSummary(ROOT, s);
    version++; announce();
  } catch (e: any) { console.error(`summary: not written (${e.message})`); }
}
const SUMMARY_TICK_MS = Number(process.env.DASKS_SUMMARY_TICK_MS) || 60_000;
setInterval(() => summaryTick(), SUMMARY_TICK_MS).unref(); // the first check a tick after start: a board that was off writes it then

/** A ready version gets its one gate card here, not in a runner: the board is one process and works with no runner on
 *  (docs/versions.md). A failure is logged once until its text changes, and tried again next tick. */
const gateSaid = new Map<string, string>();
function versionTick() {
  if (stopping) return;
  let changed = false;
  for (const s of gatesDue(board)) {
    try {
      const t = makeGate(ROOT, s.goal);
      if (t) { console.error(`version: ${s.milestone} is ready; made ${t.id}`); changed = true; }
      gateSaid.delete(s.goal);
    } catch (e: any) {
      if (gateSaid.get(s.goal) !== e.message) { gateSaid.set(s.goal, e.message); console.error(`version: no gate card for ${s.milestone}: ${e.message}`); }
    }
  }
  if (changed) reloadAfterWrite();
}
setInterval(versionTick, Number(process.env.DASKS_VERSION_TICK_MS) || 60_000).unref();

// ---------- helpers ----------
/** When the card last moved to done (its activity log), or null. */
function lastDone(id: string): number | null {
  const acts = readActivity(ROOT, id);
  for (let i = acts.length - 1; i >= 0; i--) if (acts[i].to === 'done') { const ms = Date.parse(acts[i].at); return Number.isFinite(ms) ? ms : null; }
  return null;
}

/** The lessons a task read carries: its project's live lessons, the ones on the Handoff `files:` first.
 *  A broken lessons file must not break task reads: it reads as none (`dasks check` reports the file). */
function lessonsForTask(app: string, handoff: string) {
  try { return relevantLessons(readLessons(ROOT, app), taskFiles(handoff)); } catch { return []; }
}


const SPEC_FIELDS = ['spec_state', 'blocked_by', 'blocked_at', 'block_note', 'blocked_spec_version', 'spec_review'];
/** Keys a served card leaves out: the file name and size, the loader's markers, the stored spec fields. */
const PUBLIC_SKIP = new Set(['file', 'bytes', '__present', '__unknown', ...SPEC_FIELDS]);
function publicTask(t: Task) {
  // The card's own fields in their order (one plain copy: a rest spread plus deletes made every served card a slow
  // dictionary object), then the spec fields as committed (specIndex), never a value another process wrote and may still
  // roll back.
  const out: Record<string, any> = {};
  for (const k of Object.keys(t)) if (!PUBLIC_SKIP.has(k)) out[k] = (t as any)[k];
  const facts = specIndex.facts.get(t.id);
  Object.assign(out, facts?.fields ?? {});
  // A card that asks the human carries its question (revision + exact scope text): the board UI signs this snapshot,
  // the one it displays, never a newer one fetched at tap time (the server then refuses a scope that moved on).
  // A card waiting on a user decision (an open ask) is answered only in the decision queue (/asks): no approve/reject.
  const live = liveAsk(t);
  const asks = live ? null : askOf(t);
  // Assigned in the order a spread would put them: a key the card already has keeps its place.
  out.version = Number(t.version || 0); out.claimed_by = t.claimed_by || ''; out.claimed_at = t.claimed_at || '';
  out.spec_state = facts?.spec_state ?? 'none'; out.file = t.file;
  if (asks) out.decision_request = asks;
  if (live) out.user_ask = { id: live.id, kind: live.kind };
  // The card stage held too long (src/lib/stage.ts), computed at read, with the holder's last sign of life. Its minutes
  // are part of readKey (stallTag), so the shared build and every reply keyed on it move with the clock.
  const stall = stageStall(t, new Date(), cfg.stage.stall_min);
  if (stall !== null) { out.stage_stall_min = stall; out.holder_seen = new Date(holderSeenAt(t, readActivity(ROOT, t.id)) || Date.parse(t.claimed_at || '') || 0).toISOString(); }
  return out;
}

/** What a served card depends on beyond the board, its spec index and its asks (all of which move `version`): the
 *  hands-off switch (a quiet review card asks nothing) and a failed spec index (a replaced card asks again). */
const readInputs = () => `${handsOffOn(ROOT) ? 'h' : '-'}${specIndexFailed ? 'f' : '-'}`;
let seenInputs = '';
/** Top of every request: a read input that changed without a board write moves `version` too (and tells the pages), so
 *  the list ETag and every cache keyed on the version see it. */
function noteReadInputs() {
  const k = readInputs();
  if (k === seenInputs) return;
  if (seenInputs) { version++; announce(); }
  seenInputs = k;
}
/** The key of everything built from served cards: the version, the read inputs (checked again, not only through the
 *  version), the store mode and which cards show stage_stall_min now (that moves with the clock, not the version). */
const readKey = () => `${BOOT}-${version}|${readInputs()}|${STORE_MODE}|${stallKey()}`;
let servedCache: { key: string; cards: Map<Task, ReturnType<typeof publicTask>> } | null = null;
/** publicTask of every card, built once per readKey: /api/board and the whole-list /api/tasks share it. Callers only read
 *  the cards; one that adds a field copies first. */
function servedCards(): Map<Task, ReturnType<typeof publicTask>> {
  const key = readKey();
  if (servedCache?.key === key) return servedCache.cards;
  const cards = new Map(board.tasks.map((t) => [t, publicTask(t)]));
  if (readKey() === key) servedCache = { key, cards }; // kept only when no input moved while it was built
  return cards;
}
/** publicTask(t) from the shared build when t is a card of the current board. */
const servedCard = (t: Task, cards = servedCards()) => cards.get(t) ?? publicTask(t);
let doneAtCache: { version: number; at: Map<string, number | null> } | null = null;
/** lastDone, read once per board version (an activity row is only ever written with a board write). */
function lastDoneCached(id: string): number | null {
  if (doneAtCache?.version !== version) doneAtCache = { version, at: new Map() };
  if (!doneAtCache.at.has(id)) doneAtCache.at.set(id, lastDone(id));
  return doneAtCache.at.get(id)!;
}
/** Which cards show stage_stall_min now, and their minutes: part of the list and board cache keys, so a stall shows
 *  without a write. '' while no card is stalled. */
const stallTag = () => board.tasks.map((t) => { const m = stageStall(t, new Date(), cfg.stage.stall_min); return m === null ? '' : `${t.id}:${m}`; }).filter(Boolean).join(',');
/** stallTag as a short hash ('' while no card is stalled), worked out at most once per board version and second. */
let stallMemo = { at: '', key: '' };
function stallKey(): string {
  const at = `${version}|${Math.floor(Date.now() / 1000)}|${board.tasks.length}`;
  if (stallMemo.at !== at) { const tag = stallTag(); stallMemo = { at, key: tag ? createHash('sha1').update(tag).digest('hex').slice(0, 12) : '' }; }
  return stallMemo.key;
}
/** Card alarms post through the card messages and refuse a prompt that looks like a secret, as a message would. */
const alarmIo: AlarmIo = { post: (card, to, requestId, text, now) => alarmIoPost(card, to, requestId, text, now), secret: looksSecret };
/** Card alarm routes (src/lib/alarm-routes.ts) read the live board. */
const alarmCtx: AlarmRouteCtx = { root: ROOT, task: (id) => board.tasks.find((t) => t.id === id), reload: () => reloadAfterWrite(), io: alarmIo };

// ---------- user decisions ----------
let askCache: { key: number; map: Map<string, Ask> } | null = null;
/** The open asks as committed now (cached per board version; every ask write is a board write). */
const askMap = () => { if (askCache?.key !== version) askCache = { key: version, map: openAsks(ROOT) }; return askCache.map; };
/** The card's live ask (open, and the card still waits on the user), or null. fresh = from disk, not the cache. */
function liveAsk(t: Task, fresh = false): Ask | null {
  const a = fresh ? readAsks(ROOT, t.id)?.open ?? null : askMap().get(t.id) ?? null;
  return askLive(ROOT, t, a) ? a : null;
}
let rethinkCache: { key: number; tasks: Task[]; targets: Set<string> | null } | null = null;
/** An open rethink card replaces the card (src/lib/rethink.ts replacedByRethink), so it asks the user nothing. Spec facts
 *  as committed; a spec index that failed to rebuild, or any error, keeps the card asking. */
function replaced(t: Task): boolean {
  if (specIndexFailed) return false;
  try {
    if (rethinkCache?.key !== version || rethinkCache.tasks !== board.tasks) rethinkCache = { key: version, tasks: board.tasks, targets: openRethinkTargets(board.tasks) };
    return replacedByRethink(t, specIndex.facts.get(t.id), rethinkCache.targets);
  } catch { return false; }
}
/** The approve/reject question a card asks (decisions.ts), unless an open rethink card replaces it. */
const askOf = (t: Task) => (replaced(t) || quietReview(t) ? null : decisionRequest(t));
/** Hands-off mode: a review card asks the person nothing (no approve/reject) unless its question is person-only. */
const quietReview = (t: Task) => t.status === 'review' && handsOffOn(ROOT) && !personOnly(t.needs_user ?? '');
/** The approve/reject question a card asks on the board, unless it waits on a user decision instead. fresh (the write
 *  checks and POST /api/decisions, read from disk): the rethink card's state is only cached, so a replaced card still
 *  asks there; it is left out of the lists only. */
const boardDecision = (t: Task, fresh = false) => (liveAsk(t, fresh) || quietReview(t) ? null : fresh ? decisionRequest(t) : askOf(t));

/** GET /api/asks: the open user decisions, newest first. */
function asksDoc() {
  const tasks = new Map(board.tasks.map((t) => [t.id, t]));
  // A card whose facts cannot be read right now (an unreadable spec folder: 503) is listed under `unavailable` with the
  // reason; every other card's decision is still served.
  const unavailable: { card: string; error: string }[] = [];
  const items = [...askMap()].flatMap(([card, a]) => {
    const t = tasks.get(card);
    try {
      if (!t || !askLive(ROOT, t, a)) return [];
      return [{ card, title: askTitle(t), app: t.goal, kind: a.kind, asked_at: a.asked_at, asked_by: a.asked_by, text: askText(a), lines: askLines(a),
        options: a.options, rec: a.rec, request: askRequest(ROOT, t, a) }];
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 503)) throw e;
      unavailable.push({ card, error: e.message });
      return [];
    }
  }).sort((x, y) => (x.asked_at < y.asked_at ? 1 : x.asked_at > y.asked_at ? -1 : x.card.localeCompare(y.card)));
  return { format: 'dasks-asks/1', now: new Date().toISOString(), count: items.length, items, ...(unavailable.length ? { unavailable } : {}) };
}
function asksMarkdown(d: ReturnType<typeof asksDoc>): string {
  const out = ['# Decisions', `now: ${d.now}`, `count: ${d.count}`, ''];
  if (!d.items.length) out.push('_none_', '');
  for (const i of d.items) out.push(`## ${i.card}`, `- title: ${i.title}`, `- kind: ${i.kind}`, `- asked: ${i.asked_at} by ${i.asked_by}`, '', i.text, `choices: ${i.request.choices.join(' / ')}`, '');
  for (const u of d.unavailable ?? []) out.push(`## ${u.card}`, `- unavailable: ${u.error}`, '');
  return out.join('\n');
}

const ASKS_LEDGER = asksLedgerPath(ROOT);
const asksHead = () => path.join(secretsDir(), 'asks.head');
/** POST /api/asks/<card>/answer {ask, revision, scope, choice, comment?}: the human answers exactly what the queue shows.
 *  The signed entry goes to its own ledger (data/decisions/asks.jsonl), then the answer's effect moves the card. A replay
 *  gets 409 with the first answer; an answer recorded whose effect did not land (a crash between) is applied again. */
async function answerAsk(req: http.IncomingMessage, res: http.ServerResponse, card: string, actor: string) {
  if (!isHumanActor(actor)) return send(res, 403, { error: 'only a logged-in human answers a decision (log in on the board)' });
  requireBoardHuman(req);
  const key = humanSecrets()!.ledgerKey;
  const raw = await readJson(req);
  const human = requireBoardHuman(req);
  if (!isTaskId(card)) return send(res, 400, { error: 'card must be a task id' });
  const { ask, revision, scope, choice, comment } = parseAnswer(raw, 'ask');
  const who = TEAM_MODE ? human.member : 'user';
  const out = withRepoLock(ROOT, () => {
    const t = readTask(ROOT, card);
    const a = readAsks(ROOT, card)?.open ?? null;
    let first: Decision | null;
    try { first = findDecision(ASKS_LEDGER, key, asksHead(), card, revision, sha256(scope)); }
    catch (e: any) { console.error(`asks: ${e.message}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as answered until it is repaired (see server log)'); }
    const live = askLive(ROOT, t, a) ? a : null;
    const want = live ? askRequest(ROOT, t, live) : null;
    if (first) {
      // Recorded but its effect did not land (a crash between): only when the receipt is for exactly the question open now.
      if (live && want && live.id === ask && first.revision === want.revision && first.scope_hash === sha256(want.scope)) return applyAnswer(ROOT, card, first.choice, first.comment, entryId(first), new Date(), who);
      throw new HttpError(409, 'already answered', { decision: first });
    }
    if (!live || !want || live.id !== ask) throw new HttpError(409, `${card} is not waiting on this decision`);
    if (revision !== want.revision) throw new HttpError(409, 'the card changed since it was shown; reload it', { current: want });
    if (!sameBytes(Buffer.from(sha256(scope)), Buffer.from(sha256(want.scope)))) throw new HttpError(409, 'scope differs from what the card asks now', { current: want });
    if (!want.choices.includes(choice)) throw new HttpError(409, `choice must be ${want.choices.join(' | ')}`);
    checkAnswer(ROOT, card, choice, comment, new Date(), who); // an answer that could not be applied is refused, not signed
    const e = appendDecision(ASKS_LEDGER, key, { who, session: human.sidHash, card, revision, choice, scope, comment }, new Date(), asksHead());
    if (TEAM_MODE) {
      recordTeamApproval(APPROVALS_LEDGER, key, { who, source: 'web', session: human.sidHash, target_type: 'card_ask', target_id: card, revision, choice, scope, comment }, approvalsHead());
    }
    return applyAnswer(ROOT, card, choice, comment, entryId(e), new Date(), who);
  });
  ringAlarms(ROOT, card, `${who} answered`, alarmIo); // the holder's pending alarms ring now (src/lib/alarms.ts)
  reloadAfterWrite();
  return send(res, 200, { effect: out.effect, auto_ok: out.auto_ok, ask: out.ask, task: publicTask(out.task) });
}

/** GET /api/health: 200 and ready only when every part works; 503 with ok/ready false and the failing part otherwise
 *  (the installer and monitors wait on the status). Parts: the spec index (claims and spec writes need it), the write
 *  journal (a kept unreadable one stops every write) and the board's files (a file that does not load is a card or goal
 *  missing from the board). */
function health(res: http.ServerResponse) {
  const kept = corruptJournals(ROOT);
  const parts = {
    spec_index: { ok: !specIndexFailed, attempts: specIndexAttempts, ...(specIndexFailed ? { error: specIndexFailed } : {}) },
    journal: { ok: !kept.length, ...(kept.length ? { error: corruptJournalHelp(ROOT, kept) } : {}) },
    schema: { ok: !schemaProblem, version: SCHEMA_VERSION, ...(schemaProblem ? { error: schemaProblem } : {}) },
    files: { ok: !board.loadErrors.length, ...(board.loadErrors.length ? { errors: board.loadErrors.length, first: board.loadErrors.slice(0, 5) } : {}) },
  };
  const ready = Object.values(parts).every((x) => x.ok);
  // The backup is not a part: a failing push is a warning, never a reason to stop serving.
  const b = backupNow();
  const warnings = [b.warning, NODE_PROBLEM].filter((w): w is string => !!w);
  return send(res, ready ? 200 : 503, { ok: ready, ready, version, hands_off: handsOffOn(ROOT), ...parts, backup: { state: b.state }, warnings, reload: { ...reloadStats, task_parses: loadStats.task_parses } });
}

function setWarningHeader(warnings: string[], res: http.ServerResponse) {
  if (warnings.length) res.setHeader('X-Dasks-Warning', encodeURIComponent(warnings.join('; ')));
}

/** Split the side-by-side options off a write body; what is left is the field patch. */
function writeOpts(body: Body, req?: http.IncomingMessage): { opts: UpdateOpts; rest: Body } {
  const { expected_version, lease_id: _leaseId, what, why, do: doField, rec, after, ...rest } = body;
  const opts: UpdateOpts = { exempt: cfg.context_exempt_actors, warnings: [], staleHours: cfg.stale_hours, prMerged: (pr) => { const st = prStatus.get(cardPr(pr) ?? pr); return !!st?.ok && st.state === 'MERGED'; } };
  const run = req ? runOf(req) : '';
  if (run) opts.run = run; // checked again under the repo lock (updateTask)
  if (expected_version !== undefined && expected_version !== null && expected_version !== '') {
    const v = typeof expected_version === 'number' ? expected_version : /^\d+$/.test(String(expected_version)) ? Number(expected_version) : NaN;
    if (!Number.isInteger(v) || v < 0) throw new HttpError(400, 'expected_version must be a non-negative integer');
    opts.expectedVersion = v;
  }
  try { opts.context = pickContext({ what, why, do: doField, rec, after }); } catch (e: any) { throw new HttpError(400, e.message); }
  return { opts, rest };
}

function bool(v: unknown): boolean { return v === true || v === 'true' || v === 1 || v === '1'; }

function whoOf(v: unknown, actor: string, req?: http.IncomingMessage): string {
  if (v === undefined || v === null || v === '') return actor;
  if (typeof v !== 'string' || !ACTOR_RE.test(v.trim())) throw new HttpError(400, 'who must be an actor name like claude-code@my-mac');
  const clean = v.trim();
  if ((clean.toLowerCase() === 'user' || (TEAM_MODE && isMember(clean, cfg.team))) && !isHumanActor(actor)) {
    throw new HttpError(403, 'only a logged-in human acts under a human principal name');
  }
  if (TEAM_MODE && req && tokenOwnerMember.has(req)) {
    const base = actor.split('@')[0];
    const allowed = clean === actor || (actor === base && clean.startsWith(`${base}@`));
    if (!allowed) {
      throw new HttpError(403, `team agent token ${actor} cannot act as ${clean}`);
    }
  }
  return clean;
}

/** Active card lease fencing for non-human writes: another agent cannot mutate/claim/release/finish/record outcome on a
 *  leased card (even with force=true), and the lease holder must present matching lease_id when a cloud delegate holds it. */
function assertCardLeaseAllowsWrite(req: http.IncomingMessage, id: string, actor: string, body: Body) {
  if (isHumanActor(actor)) return;
  const activeLease = activeLeaseFor(ROOT, 'card', id);
  if (!activeLease) return;
  const sentLeaseId = String(body.lease_id || req.headers['x-dasks-lease-id'] || '').trim();
  if (
    activeLease.holder !== actor
    || sentLeaseId
    || listDelegateRuns(ROOT, { cardId: id, limit: 5 }).some((r) => ACTIVE_DELEGATE_STATUSES.has(r.status) && r.lease_id === activeLease.lease_id)
  ) {
    assertLeaseHeld(ROOT, 'card', id, actor, sentLeaseId);
  }
}

/** Verified Tailscale member ONLY when the request arrived over the dedicated tailscale proxy Unix socket. */
function verifiedProxyMember(req: http.IncomingMessage): string | null {
  if (!TEAM_MODE || !cfg.team.tailscale_host) return null;
  const login = tailscaleLoginOf(req, tailscaleProxyReq.has(req), cfg.team.tailscale_host);
  return login ? resolveMemberByLogin(login, cfg.team) : null;
}

/** Unified human check for personal and team modes (enforces pinned public Origin + verified proxy identity match when on tailscale proxy). */
function requireBoardHuman(req: http.IncomingMessage) {
  const onProxy = tailscaleProxyReq.has(req);
  if (onProxy && req.headers['tailscale-funnel-request']) {
    throw new HttpError(401, 'Tailscale Funnel requests cannot authenticate');
  }
  return requireHuman(req, sessionsOrNull, {
    publicOrigin: onProxy ? TEAM_PUBLIC_ORIGIN : undefined,
    expectedMember: onProxy ? verifiedProxyMember(req) : undefined,
    requireVerifiedProxy: onProxy,
  });
}

/** Unified project promotion used by both Web UI and Slack interactive buttons.
 *  All preconditions pass and `commitFiles` commits `data/goals/<id>.yaml` BEFORE the prepared ledger row is
 *  flushed to `approvals.jsonl` (under withRepoLock + withLedgerLock), so a failed commit never leaves an orphan row. */
function approveProjectUnified(
  projectId: string,
  ownerHandle: string,
  source: 'web' | 'slack',
  sessionTag: string,
  opts: { expectedVersion?: number; expectedScopeHash?: string; slackChannel?: string; comment?: string } = {},
) {
  if (!isOwner(ownerHandle, cfg.team)) throw new HttpError(403, 'only an Owner of Dasks may approve a proposed project');
  const key = humanSecrets()?.ledgerKey;
  if (!key) throw new HttpError(503, 'approvals ledger unavailable (secrets dir unreadable)');
  let recordedEntry: any = null;
  let recordedDup = false;
  const project = approveProject(ROOT, projectId, ownerHandle, cfg.team, {
    expectedVersion: opts.expectedVersion,
    slackChannel: opts.slackChannel,
    canResignOfficial: (cur) => {
      // Allow re-signing legacy official projects without approval_id OR recovering if a prior ledger flush was interrupted.
      if (!cur.approval_id) return true;
      const wantHash = sha256(projectPromoteScope(cur));
      const matched = verifyApprovalsLedger(APPROVALS_LEDGER, key, approvalsHead())
        .some((e) => approvalEntryId(e) === cur.approval_id && e.target_type === 'project_promote' && e.target_id === cur.id && e.scope_hash === wantHash);
      return !matched;
    },
    withPreparedApproval: (cur, commitDoc) => {
      const scope = projectPromoteScope({ id: cur.id, title: cur.title, why: cur.why, repo: cur.repo, proposed_by: cur.proposed_by });
      if (opts.expectedScopeHash && sha256(scope) !== opts.expectedScopeHash) {
        throw new HttpError(409, `project "${cur.id}" changed since it was shown (scope mismatch); reload before approving`, {
          current_version: cur.version,
          current_scope_hash: sha256(scope),
        });
      }
      withLedgerLock(APPROVALS_LEDGER, () => {
        const prepared = prepareTeamApproval(APPROVALS_LEDGER, key, {
          who: ownerHandle,
          source,
          session: sessionTag,
          target_type: 'project_promote',
          target_id: cur.id,
          revision: cur.version,
          choice: 'approve',
          scope,
          comment: opts.comment || '',
        }, approvalsHead());
        commitDoc(approvalEntryId(prepared.entry));
        commitPreparedApproval(APPROVALS_LEDGER, prepared, approvalsHead());
        recordedEntry = prepared.entry;
        recordedDup = prepared.duplicate;
      });
    },
  });
  reloadAfterWrite();
  return { project, approval: recordedEntry, duplicate: recordedDup };
}

function archiveProjectUnified(
  projectId: string,
  callerHandle: string,
  source: 'web' | 'slack',
  sessionTag: string,
  opts: { reason?: string; expectedVersion?: number } = {},
) {
  const key = humanSecrets()?.ledgerKey;
  const out = archiveProject(ROOT, projectId, callerHandle, cfg.team, {
    reason: opts.reason,
    expectedVersion: opts.expectedVersion,
    withPreparedArchive: (cur, commitDoc) => {
      if (key && TEAM_MODE) {
        withLedgerLock(APPROVALS_LEDGER, () => {
          const prepared = prepareTeamApproval(APPROVALS_LEDGER, key, {
            who: callerHandle,
            source,
            session: sessionTag,
            target_type: 'project_archive',
            target_id: cur.id,
            revision: cur.version,
            choice: 'archive',
            scope: projectPromoteScope({ id: cur.id, title: cur.title, why: cur.why, repo: cur.repo, proposed_by: cur.proposed_by }),
            comment: opts.reason || '',
          }, approvalsHead());
          commitDoc();
          commitPreparedApproval(APPROVALS_LEDGER, prepared, approvalsHead());
        });
      } else {
        commitDoc();
      }
    },
  });
  reloadAfterWrite();
  return out;
}

/** Shared cleanup for cancelled or expired cloud delegate runs: revokes token, releases only this run's lease
 *  (`force: false`), and releases the card claim ONLY if still held by this run's actor. */
function cleanupDelegateRun(run: { id: string; card_id: string; actor: string; lease_id: string; token_id: string; requested_by: string }, note: string): void {
  try { revokeTokenAndDisconnect(run.token_id, run.requested_by, true); } catch { disconnectTokenListeners(run.token_id); }
  try { releaseLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: run.lease_id, force: false }); } catch { /* expired or replaced */ }
  try {
    const cur = readTask(ROOT, run.card_id);
    if (cur.claimed_by === run.actor && !isClosedStatus(cur.status)) {
      updateTask(ROOT, run.card_id, {}, run.actor, { claim: { op: 'release', who: run.actor }, appendNote: note });
      reloadAfterWrite();
    }
  } catch { /* ignore */ }
}

const slackBridge = new SlackBridge(ROOT, cfg.team, {
  onProjectApprove: async (projectId, ownerHandle, expectedVersion, expectedScopeHash) => {
    const r = approveProjectUnified(projectId, ownerHandle, 'slack', `slack:${ownerHandle}`, { expectedVersion, expectedScopeHash });
    return { ok: true, message: `프로젝트 ${r.project.id} 승인 완료 (${ownerHandle})` };
  },
  onProjectArchive: async (projectId, callerHandle, expectedVersion) => {
    const r = archiveProjectUnified(projectId, callerHandle, 'slack', `slack:${callerHandle}`, { reason: 'archived from Slack', expectedVersion });
    return { ok: true, message: `프로젝트 ${r.project.id} 보관 완료` };
  },
  onCardApprove: async (cardId, memberHandle, revision, scopeHash) => {
    const key = humanSecrets()?.ledgerKey;
    if (!key) return { ok: false, message: 'ledger unavailable' };
    const want = boardDecision(readTask(ROOT, cardId), true);
    if (!want || want.revision !== revision || want.scope_hash !== scopeHash) return { ok: false, message: 'card changed; reload' };
    recordTeamApproval(APPROVALS_LEDGER, key, {
      who: memberHandle, source: 'slack', session: `slack:${memberHandle}`, target_type: 'card_review',
      target_id: cardId, revision, choice: 'approve', scope: want.scope,
    }, approvalsHead());
    ringAlarms(ROOT, cardId, `${memberHandle} approved via Slack`, alarmIo);
    return { ok: true, message: `${cardId} 승인 기록됨 (${memberHandle})` };
  },
  onThreadReply: async (cardId, memberHandle, text) => {
    withRepoLock(ROOT, () => updateTask(ROOT, cardId, {}, memberHandle, { appendNote: `[slack] ${text}` }));
    reloadAfterWrite();
  },
  onSlashCreateCard: async (projectId, memberHandle, title) => {
    const made = createTaskOrIdea(ROOT, { goal: projectId, title, owner: memberHandle }, memberHandle, new Date(), { intake: cfg.intake });
    reloadAfterWrite();
    if ('intake' in made) return { id: made.idea.id, title: made.idea.title };
    return { id: made.id, title: made.title };
  },
  isProjectOfficial: (projectId) => readProject(ROOT, projectId, cfg.team)?.lifecycle === 'official',
});

/** The actor header as sent ('' when missing or malformed): messages never fall back to a default name. Once a token
 *  passed (docs/auth.md), the token's identity instead, header or not. */
function rawActor(req: http.IncomingMessage): string {
  const t = tokenActor.get(req);
  if (t !== undefined) return t;
  const s = sanitizeActor(req.headers['x-dasks-actor'], '');
  return s;
}

/** May this /api/start request move `who`'s read cursor? auth off or warn: yes (warn withholds nothing). enforce: only
 *  when a token proves the name: the network gate already checked it, or the bearer token checks out for the actor
 *  header now. Anyone else still gets the text, as a peek. */
function startCursorCaller(req: http.IncomingMessage, who: string): boolean {
  if (cfg.auth.mode !== 'enforce') return true;
  const proved = tokenActor.get(req);
  if (proved !== undefined) return proved === who;
  const raw = req.headers['x-dasks-actor'];
  const r = checkToken(bearerOf(req), typeof raw === 'string' && raw.trim() ? raw.trim() : undefined, tokenStore);
  if (!r.ok || r.actor !== who) return false;
  noteTokenUse(r.id);
  return true;
}

// ---------- agent tokens (docs/auth.md) ----------
/** Requests whose token passed every check → the token's identity. Set once at the top of handle(). */
const tokenActor = new WeakMap<http.IncomingMessage, string>();
const tokenStoreCfg = tokenStoreConfig(cfg.auth.store);
const tokenStore = new TokenStore(tokenStoreCfg);
const AUTH_STATUS: Record<AuthReason, number> = { 'no-token': 401, 'bad-token': 401, revoked: 401, mismatch: 403, 'store-unavailable': 503, 'not-machine': 403 };
const AUTH_ERROR: Record<AuthReason, string> = {
  'no-token': 'this board needs an agent token for writes: send Authorization: Bearer <token> (env DASKS_TOKEN)',
  'bad-token': 'the agent token is not valid',
  revoked: 'the agent token was revoked',
  mismatch: 'the agent token may not write under this actor name',
  'store-unavailable': 'agent tokens cannot be checked right now (token store unavailable; see server log)',
  'not-machine': 'from the network the board takes only machine tokens (dasks machine add <name> on the board\'s Mac)',
};
/** Requests that came in on the network address (not this Mac's loopback): set by the listener, before handle(). */
const remoteReq = new WeakSet<http.IncomingMessage>();
/** The machine a request's token belongs to ('' for a local token, absent without a valid token). */
const tokenMachine = new WeakMap<http.IncomingMessage, string>();
/** What anyone may fetch from the network without a token or login: the UI's files, health, the login itself. */
const DELEGATE_CB_RE = /^\/api\/delegates\/(del_[0-9a-f]{12})\/callback$/;
function remotePublic(method: string, p: string): boolean {
  if (method === 'GET' || method === 'HEAD') return !!STATIC[p] || DS_FILE_RE.test(p) || /^\/p\/[a-z0-9-]{1,24}\/?$/.test(p) || p === '/fleet' || p === '/api/health' || p === '/api/session';
  return method === 'POST' && (p === '/api/session' || p === '/api/session/logout' || p === '/webhooks/slack' || DELEGATE_CB_RE.test(p));
}
const tokenProjectScope = new WeakMap<http.IncomingMessage, string>();
const tokenCardScope = new WeakMap<http.IncomingMessage, string>();

/** Extract target card/project scope from URL path (and query for scoped read/wait routes) for consistent team token enforcement. */
function extractTokenTarget(p: string, url?: URL): { cardId?: string; projectId?: string; deferProjectCheck?: boolean } {
  const taskM = /^\/api\/tasks\/([^/]+)/.exec(p);
  if (taskM) {
    const cardId = safeDecode(taskM[1]);
    return { cardId, projectId: isTaskId(cardId) ? cardId.split('.')[0] : undefined };
  }
  const askM = /^\/api\/asks\/([^/]+)/.exec(p);
  if (askM) {
    const cardId = safeDecode(askM[1]);
    return { cardId, projectId: isTaskId(cardId) ? cardId.split('.')[0] : undefined };
  }
  const appM = /^\/api\/(?:projects|lessons|ideas|views)\/([^/]+)/.exec(p);
  if (appM) return { projectId: safeDecode(appM[1]) };
  const nodeM = /^\/api\/nodes\/([^/]+)/.exec(p);
  if (nodeM) {
    const nid = safeDecode(nodeM[1]);
    const proj = nid.includes('.') ? nid.split('.')[0] : nid;
    return { projectId: proj === 'north' ? undefined : proj };
  }
  if (url && (p === '/api/wait' || p === '/api/events')) {
    const cards = url.searchParams.getAll('card');
    const projs = url.searchParams.getAll('project');
    const cardId = cards.length === 1 && isTaskId(cards[0]) ? cards[0] : undefined;
    const rawProj = projs.length === 1 && /^[a-z][a-z0-9]{0,23}$/.test(projs[0]) ? projs[0] : undefined;
    // When a card is named, its actual goal MUST govern project-scope authorization (never an attacker-supplied ?project=).
    const cardGoal = cardId ? cardId.split('.')[0] : undefined;
    const projectId = cardGoal ? (rawProj && rawProj !== cardGoal ? undefined : cardGoal) : rawProj;
    return { cardId, projectId };
  }
  if (url && (p === '/api/tasks' || p === '/api/ready')) {
    const goals = url.searchParams.getAll('goal');
    if (goals.length === 1 && /^[a-z][a-z0-9]{0,23}$/.test(goals[0])) return { projectId: goals[0] };
  }
  if (url && p === '/api/start') {
    const apps = url.searchParams.getAll('app');
    if (apps.length === 1 && /^[a-z][a-z0-9]{0,23}$/.test(apps[0])) return { projectId: apps[0] };
  }
  // Creation/lease endpoints carry target goal/card in the JSON body; enforce immediately after readJson().
  if (p === '/api/tasks' || p === '/api/nodes' || p === '/api/projects' || /^\/api\/leases\/(?:acquire|renew|release)$/.test(p)) {
    return { deferProjectCheck: true };
  }
  return {};
}

/** A request from the network or Tailscale proxy: public routes, verified Tailscale member, human session, or a valid
 *  machine/team token. Returns the refusal to send, or null. */
function remoteGate(req: http.IncomingMessage, p: string, url?: URL): { status: number; body: Record<string, unknown> } | null {
  const onProxy = tailscaleProxyReq.has(req);
  if (onProxy && req.headers['tailscale-funnel-request']) {
    return { status: 401, body: { error: 'Tailscale Funnel requests are not allowed on this board', rule: 'auth', login: true } };
  }
  if ((!remoteReq.has(req) && !onProxy) || remotePublic(req.method || '', p)) return null;
  if (onProxy) {
    const m = verifiedProxyMember(req);
    if (m) return null;
  }
  const sid = sessionCookie(req);
  if (!onProxy && sid) {
    const sessions = sessionsOrNull();
    if (sessions?.valid(sid) && sessions.sourceOf(sid) !== 'tailscale') return null;
  }
  const raw = req.headers['x-dasks-actor'];
  const header = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  const bearer = bearerOf(req);
  if (TEAM_MODE && bearer) {
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const target = extractTokenTarget(p, isRead ? url : undefined);
    const isWhoami = isRead && p === '/api/whoami';
    const reqScope = isWhoami ? undefined : (isRead ? 'read' : 'write');
    const tr = checkActiveTeamToken(bearer, { requestedActor: header, cardId: target.cardId, projectId: target.projectId, deferProjectCheck: target.deferProjectCheck, requiredScope: reqScope });
    if (tr.ok) {
      tokenActor.set(req, tr.actor); tokenOwnerMember.set(req, tr.ownerMember); tokenIdOf.set(req, tr.id); tokenExpiresMs.set(req, tr.expiresMs);
      if (tr.cardScope) tokenCardScope.set(req, tr.cardScope);
      if (tr.projectScope) tokenProjectScope.set(req, tr.projectScope);
      return null;
    }
    if (tr.reason === 'revoked' || tr.reason === 'expired') {
      return { status: 401, body: { error: AUTH_ERROR['revoked'], rule: 'auth', reason: tr.reason } };
    }
    if (tr.reason === 'mismatch' || tr.reason === 'scope-denied') {
      return { status: 403, body: { error: AUTH_ERROR['mismatch'], rule: 'auth', reason: tr.reason } };
    }
  }
  const r = checkToken(bearer, header, tokenStore);
  if (!r.ok) return { status: AUTH_STATUS[r.reason], body: { error: r.reason === 'no-token' ? 'log in on the board, or send a token (Authorization: Bearer <token>)' : AUTH_ERROR[r.reason], rule: 'auth', reason: r.reason, login: true } };
  if (!r.machine && !onProxy) return { status: 403, body: { error: AUTH_ERROR['not-machine'], rule: 'auth', reason: 'not-machine' } };
  tokenActor.set(req, r.actor); tokenMachine.set(req, r.machine); noteTokenUse(r.id);
  return null;
}
/** Routes that authenticate with their own credential in the same Authorization header, so the token check must not
 *  read it. Exact method + path; add here only with that
 *  route's own check in place. */
const OWN_AUTH_ROUTES: ReadonlyArray<readonly [string, string, string]> = [
  ['POST', '/api/session', 'human login (passphrase, then session cookie)'],
  ['POST', '/api/session/logout', 'human session (cookie + CSRF)'],
  ['POST', '/webhooks/slack', 'Slack Events API / Interactivity (HMAC signature)'],
];
/** Written requests the token check covers: not GET/HEAD/OPTIONS, not OWN_AUTH_ROUTES. ("user" is left out by the caller.) */
function authChecked(method: string, p: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  if (method === 'POST' && DELEGATE_CB_RE.test(p)) return false;
  return !OWN_AUTH_ROUTES.some(([m, r]) => m === method && r === p);
}
/** Last used per token id: in memory, written to run/agent-token-usage.json at most once per id per 10 minutes. */
const tokenUsed = new Map<string, string>();
const tokenUsageWritten = new Map<string, number>();
function noteTokenUse(id: string) {
  const now = Date.now();
  tokenUsed.set(id, new Date(now).toISOString());
  if (now - (tokenUsageWritten.get(id) ?? 0) < 10 * 60_000) return;
  tokenUsageWritten.set(id, now);
  const f = path.join(ROOT, 'run', 'agent-token-usage.json');
  try {
    let old: Record<string, string> = {};
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) old = j; } catch { /* none yet */ } // not-board: run/ state
    fs.mkdirSync(path.dirname(f), { recursive: true }); // not-board: run/ state
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...old, ...Object.fromEntries(tokenUsed) }, null, 1) + '\n'); // not-board: run/ state
    fs.renameSync(tmp, f); // not-board: run/ state
  } catch { console.error('auth: token usage log failed'); }
}
/** The path as logged: decoded, token-shaped text and the sent bearer value (or its secret part) masked, capped. A token
 *  pasted into a URL by mistake never reaches the warning file or the log. */
function logPath(p: string, token: string): string {
  // Decode %XX one escape at a time (a bad escape like %zz never stops the rest), again until nothing changes (%2564…).
  // A path still changing after 8 rounds is no real request path: it is masked whole, so no layer of encoding hides a token.
  let s = p;
  for (let i = 0; ; i++) {
    const next = s.replace(/%([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
    if (next === s) break;
    if (i === 8) return '<redacted: path encoded too many times>';
    s = next;
  }
  for (const t of [token, token.split('_').slice(2).join('_')]) if (t.length >= 8) s = s.split(t).join('<redacted>');
  // Anything token-shaped, and any long run of token characters (a 43-char secret without its prefix included).
  s = s.replace(/dsk_[0-9a-f]{0,8}_?[A-Za-z0-9_-]*/gi, 'dsk_<redacted>').replace(/[A-Za-z0-9_-]{40,}/g, '<redacted>').replace(/[^\x21-\x7e]/g, '_');
  return s.length > 200 ? s.slice(0, 199) + '…' : s;
}
/** run/auth-warnings.jsonl keeps only its newest rows. */
const AUTH_WARNINGS_MAX_BYTES = 16 * 1048576, AUTH_WARNINGS_KEEP_BYTES = 8 * 1048576;
function authWarn(line: Record<string, string>) {
  console.error(`auth: ${line.reason} ${line.actor} ${line.method} ${line.path}`);
  try {
    const f = path.join(ROOT, 'run', 'auth-warnings.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true }); // not-board: run/ state
    fs.appendFileSync(f, JSON.stringify(line) + '\n'); // not-board: run/ state
    capFile(f, AUTH_WARNINGS_MAX_BYTES, AUTH_WARNINGS_KEEP_BYTES);
  } catch { console.error('auth: warning log failed'); }
}
/** Resolve the request's identity from its token (warn and enforce). Returns the refusal to send in enforce, or null.
 *  A failing token never changes the actor: it stays the header (or dasks). */
function resolveToken(req: http.IncomingMessage, p: string, actor: string): { status: number; reason: AuthReason } | null {
  const mode = cfg.auth.mode;
  const method = req.method || '';
  if (mode === 'off' || !authChecked(method, p)) return null;
  const raw = req.headers['x-dasks-actor'];
  const header = typeof raw === 'string' && raw.trim() ? raw.trim() : Array.isArray(raw) ? raw.join(', ') : undefined;
  const bearer = bearerOf(req);
  if (TEAM_MODE && bearer) {
    const target = extractTokenTarget(p);
    const tr = checkActiveTeamToken(bearer, { requestedActor: header, cardId: target.cardId, projectId: target.projectId, deferProjectCheck: target.deferProjectCheck, requiredScope: 'write' });
    if (tr.ok) {
      tokenActor.set(req, tr.actor);
      tokenOwnerMember.set(req, tr.ownerMember);
      tokenIdOf.set(req, tr.id);
      tokenExpiresMs.set(req, tr.expiresMs);
      if (tr.cardScope) tokenCardScope.set(req, tr.cardScope);
      if (tr.projectScope) tokenProjectScope.set(req, tr.projectScope);
      return null;
    }
    if (tr.reason === 'revoked' || tr.reason === 'expired') return { status: 401, reason: 'revoked' };
    if (tr.reason === 'mismatch' || tr.reason === 'scope-denied') return { status: 403, reason: 'mismatch' };
  }
  const r = checkToken(bearer, header, tokenStore);
  if (r.ok && remoteReq.has(req) && !r.machine) return { status: AUTH_STATUS['not-machine'], reason: 'not-machine' };
  if (r.ok) { tokenActor.set(req, r.actor); tokenMachine.set(req, r.machine); noteTokenUse(r.id); return null; }
  if (mode === 'enforce') {
    console.error(`auth: refused ${r.reason} ${actor} ${method} ${logPath(p, bearer)}`);
    return { status: AUTH_STATUS[r.reason], reason: r.reason };
  }
  authWarn({ at: new Date().toISOString(), method, path: logPath(p, bearer), actor, reason: r.reason, ...(r.id ? { token_id: r.id } : {}) });
  return null;
}

function taskOrThrow(id: string): void {
  if (!isTaskId(id)) throw new HttpError(400, 'bad task id');
}

// ---------- verified ledger (merge OK reads, decisions) ----------
/** The ledger's entries when it verifies (chain, HMACs, head, git witness), else null. No ledger file = no decisions yet,
 *  without touching the key (a board that only serves agents never creates key files). Recomputed when the ledger, its
 *  head or the witness file changes, and at least once a minute. */
let verifiedCache: { key: string; entries: Decision[] | null } | null = null;
function verifiedLedger(fresh = false): Decision[] | null {
  if (!fs.existsSync(LEDGER)) return []; // not-board: the gitignored ledger
  const k = [statKey(LEDGER), statKey(ledgerHead()), statKey(path.join(ROOT, WITNESS_REL)), Math.floor(Date.now() / 60_000)].join('|');
  if (fresh || verifiedCache?.key !== k) {
    const key = humanSecrets()?.ledgerKey;
    verifiedCache = { key: k, entries: key ? verifiedEntries(ROOT, LEDGER, key, ledgerHead()) : null };
  }
  return verifiedCache.entries;
}

const statKey = (f: string) => { try { const s = boardFiles.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return 'none'; } };
/** src/lib/park.ts: a machine's blocked-on-user write without a real decision goes back to the card's owner. Called under the repo
 *  lock; changes `fields` and returns the note to append (or the note unchanged). */
function unparkWrite(id: string, fields: Record<string, unknown>, actor: string, note: string | undefined, text: string, opts: { context?: unknown; warnings?: string[] }, sweep = false, statusKept = false): string | undefined {
  // Hands-off mode (src/lib/hands-off.ts): a build-stage card is not put on the person for anything but a person-only matter.
  const was = handsOffOn(ROOT) && !isHumanActor(actor) ? readTask(ROOT, id) : null;
  const ctx = opts.context && typeof opts.context === 'object' ? Object.values(opts.context as Record<string, unknown>).filter((v) => typeof v === 'string').join(' ') : '';
  const h = was ? handsOffWrite(was, fields, `${text} ${ctx}`, { actor, hasAsk: false, owner: cardOwner(was), statusKept }) : null;
  if (h) {
    for (const [k, v] of Object.entries(h.fields)) if (v === undefined) delete fields[k]; else fields[k] = v;
    if (fields.status !== 'review') opts.context = undefined;
    opts.warnings?.push(h.note);
    return note ? `${note} · ${h.note}` : h.note;
  }
  if (fields.status !== 'blocked-on-user') return note;
  const cur = readTask(ROOT, id);
  const hasAsk = cur.status === 'blocked-on-user' && askLive(ROOT, cur, readAsks(ROOT, id)?.open);
  // The card's standing question counts too: a sweep that re-sends the status without needs_user must not drop it.
  const u = unpark(`${text} ${cur.needs_user ?? ''}`, { actor, hasAsk, sweep, owner: cardOwner(cur) });
  if (!u) return note;
  Object.assign(fields, u.fields);
  opts.context = undefined;
  opts.warnings?.push(`not parked on the user: ${u.note}`);
  return note ? `${note} · ${u.note}` : u.note;
}
/** The needs_user wording rule (src/lib/ask-rule.ts) on a task write, after unparkWrite (it may have cleared the ask), on
 *  what updateTask would store: the needs_user field, else the card's, else context.do when the card ends up
 *  blocked-on-user with no question (src/lib/write.ts). The user's own writes, an empty ask and the card's standing ask
 *  (sweeps re-send it) are never checked. enforce: 400 with the reason codes, nothing written; warn: a warning. */
function askRuleWrite(id: string, fields: Record<string, unknown>, actor: string, opts: { context?: { do?: string }; warnings?: string[] }): void {
  if (isHumanActor(actor)) return;
  const cur = readTask(ROOT, id);
  const standing = (cur.needs_user ?? '').trim();
  // An explicit null clears the field like '' (updateTask's strPatch), so context.do may then be what is stored.
  const field = fields.needs_user === null ? '' : fields.needs_user;
  let text = typeof field === 'string' ? field : cur.needs_user ?? '';
  if ((fields.status ?? cur.status) === 'blocked-on-user' && !text.trim() && opts.context?.do) text = opts.context.do;
  text = text.trim();
  if (!text || text === standing) return;
  const reasons = checkAsk(text);
  if (!reasons.length) return;
  if (cfg.ask_rule === 'enforce') throw new HttpError(400, `needs_user is not a yes/no ask the user can approve: ${reasons.join(', ')}`, { reasons });
  opts.warnings?.push(`ask rule: ${reasons.join(', ')}`);
}
/** Responses whose request accepts gzip (set at the top of handle(); send() has no req). */
const wantsGzip = new WeakMap<http.ServerResponse, boolean>();
/** JSON replies of 1 KB or more are gzipped for clients that accept it; every JSON reply carries Vary: Accept-Encoding.
 *  Other types (text, HTML) are sent as they are. */
const GZIP_MIN = 1024;
function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  const isJson = /^application\/json/i.test(type);
  const gz = isJson && wantsGzip.get(res) === true && Buffer.byteLength(data) >= GZIP_MIN;
  const head: Record<string, string> = { 'Content-Type': type, ...(gz ? { 'Content-Encoding': 'gzip' } : {}), ...(isJson ? { Vary: 'Accept-Encoding' } : {}), 'Cache-Control': 'no-store', ...SECURITY_HEADERS };
  if (gz && data.length >= GZIP_ASYNC_MIN) {
    // A large reply is gzipped off the main thread. The response counts as answered meanwhile (onRequest leaves it
    // alone); a gzip that fails sends the reply plain.
    sentLater.add(res);
    gzipAsync(data).then((b: Buffer) => b, () => null).then((b) => {
      if (res.headersSent || res.destroyed) return;
      if (b) { res.writeHead(status, head); res.end(b); return; }
      delete head['Content-Encoding'];
      res.writeHead(status, head); res.end(data);
    });
    return;
  }
  res.writeHead(status, head);
  res.end(gz ? gzipSync(data) : data);
}
/** JSON replies of at least this many characters are gzipped asynchronously; smaller ones are quicker in place. */
const GZIP_ASYNC_MIN = 64 * 1024;
/** Responses whose gzip is still running: answered, as far as the request handler is concerned. */
const sentLater = new WeakSet<http.ServerResponse>();

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

/** Hard stop for a drained body: past this the socket is dropped (a client that never stops sending). */
const DRAIN_CAP = 256 * 1024 * 1024;
/** `drain` (PUT /spec, POST /review-runs): over `limit`, read and drop the rest and answer 413 once the body has ended, so
 *  the client gets the 413 as a response; answering (or closing) mid-upload resets the connection.
 *  Without it: drop the socket at once. */
function readJson(req: http.IncomingMessage, limit = MAX_BODY, drain = false): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '');
    if (!/^application\/json\b/i.test(ct)) return reject(new HttpError(415, 'Content-Type must be application/json'));
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= limit) { chunks.push(c); return; }
      chunks.length = 0;
      if (!drain || size > DRAIN_CAP) { reject(new HttpError(413, 'body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (size > limit) return reject(new HttpError(413, `body too large (max ${limit} bytes)`));
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(new HttpError(400, 'invalid JSON object')); }
    });
    req.on('error', reject);
  });
}

function readRawBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { req.destroy(); reject(new HttpError(413, `body too large (max ${limit} bytes)`)); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

let allowedHosts = new Set<string>();
function setAllowedHosts(port: number) {
  allowedHosts = new Set([...cfg.server.hosts, 'localhost', ...cfg.server.extra_allowed_hosts].map((h) => `${h}:${port}`.toLowerCase()));
  // Tailscale HTTPS proxy forwards portless FQDN Host header.
  if (TEAM_MODE && cfg.team.tailscale_host) {
    allowedHosts.add(cfg.team.tailscale_host.toLowerCase());
  }
}
function hostOk(req: http.IncomingMessage): boolean {
  // Blocks DNS-rebinding: the Host header must be one of our own addresses.
  return allowedHosts.has(String(req.headers.host || '').toLowerCase());
}
function originOk(req: http.IncomingMessage): boolean {
  const o = req.headers.origin;
  if (!o) return true; // non-browser clients (curl, workers)
  try { return allowedHosts.has(new URL(o).host.toLowerCase()); } catch { return false; }
}

/** GET /api/tasks (docs/api.md). No query = every task in full; ?status=open|all, fields=, limit/cursor are opt-in. The tag names the data exactly: publicTask reads only the board, the spec index and the open
 *  asks, and every change to those bumps `version` (BOOT: version restarts at 1 with the process). */
function getTasks(req: http.IncomingMessage, res: http.ServerResponse, q: URLSearchParams) {
  const opts = parseTaskQuery(q);
  if ('error' in opts) return send(res, 400, { error: opts.error });
  const goals = goalIdsOf(board);
  const bad = unknownGoals(q, goals);
  if (bad.length) return send(res, 400, { error: `unknown goal ${bad.join(', ')}`, goals });
  const stalls = stallKey();
  const etag = `W/"${BOOT}-${version}${stalls ? `-${stalls}` : ''}"`;
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { ETag: etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    return res.end();
  }
  res.setHeader('ETag', etag);
  // A whole list (no limit) is built and gzipped once per read key and query, in the reply cache /api/board uses. Only
  // the unfiltered list builds every served card; a filtered one uses that build when it is current, else only its own.
  if (opts.limit === null) {
    const all = !['lane', 'goal', 'milestone', 'kind', 'owner'].some((k) => q.get(k)) && (!q.get('status') || q.get('status')!.split(',').map((x) => x.trim()).includes('all'));
    return sendReply(req, res, () => cachedReply(`tasks?${q.toString()}`, () => `${readKey()}|${q.toString()}`, Infinity, () => {
      const cards = all ? servedCards() : servedCache?.key === readKey() ? servedCache.cards : null;
      return JSON.stringify(filterTaskList(board.tasks, q).map((t) => projectTask(cards?.get(t) ?? publicTask(t), opts.fields)));
    }));
  }
  const { page, next } = pageTasks(filterTaskList(board.tasks, q), opts.limit, opts.cursor);
  if (next) res.setHeader('X-Next-Cursor', next);
  // A page reads the shared build only when it is current: a page alone never pays for every card.
  const warm = servedCache?.key === readKey() ? servedCache.cards : null;
  return send(res, 200, page.map((t) => projectTask(warm?.get(t) ?? publicTask(t), opts.fields)));
}

/** GET /api/claims/dead?hours=<h>: claimed doing/review cards whose holder shows no sign of life (holderSeenAt, the
 *  lease's rule) for more than h hours, by id. Read-only. */
function deadClaims(res: http.ServerResponse, q: URLSearchParams) {
  const all = q.getAll('hours'), h = all[0] ?? '';
  if (all.length !== 1 || !/^\d+(\.\d+)?$/.test(h) || /\s/.test(h) || !(Number.isFinite(Number(h)) && Number(h) > 0)) return send(res, 400, { error: 'hours must be a number > 0' });
  const now = Date.now(), limit = Number(h) * 3600_000;
  const out = [];
  for (const t of board.tasks) {
    if ((t.status !== 'doing' && t.status !== 'review') || !t.claimed_by) continue;
    if (claimHeldByAlarm(ROOT, t, now)) continue; // waiting on its own card alarm, on purpose
    const seen = holderSeenAt(t, readActivity(ROOT, t.id));
    if (!(now - seen > limit)) continue;
    out.push({ id: t.id, status: t.status, claimed_by: t.claimed_by, claimed_at: t.claimed_at ?? '', last_seen: seen ? new Date(seen).toISOString() : '',
      idle_hours: seen ? Math.floor((now - seen) / 3600_000) : null, version: Number(t.version || 0) });
  }
  return send(res, 200, out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'bad URL encoding'); }
}

// ---------- login + decisions ----------
/** POST /api/session {method: "passphrase", passphrase}: only from a page of this board; a new session id every time. */
async function login(req: http.IncomingMessage, res: http.ServerResponse) {
  const onProxy = tailscaleProxyReq.has(req);
  if (onProxy && req.headers['tailscale-funnel-request']) return send(res, 401, { error: 'Tailscale Funnel requests cannot log in' });
  if (!sameOrigin(req, onProxy ? TEAM_PUBLIC_ORIGIN : undefined)) return send(res, 403, { error: 'log in from the board page' });
  const sessions = sessionsOrNull();
  if (!sessions) return send(res, 503, { error: 'login is unavailable (secrets dir unreadable; see server log)' });
  const body = await readJson(req);
  let member = 'user';
  let source: 'session' | 'tailscale' = 'session';
  if (TEAM_MODE && onProxy) {
    // Behind Tailscale serve, member identity ALWAYS comes strictly from the verified Tailscale header, never body.member.
    const proxyMember = verifiedProxyMember(req);
    if (!proxyMember) return send(res, 401, { error: 'verified Tailscale teammate identity required' });
    member = proxyMember;
    source = 'tailscale';
  } else {
    if (TEAM_MODE && cfg.team.tailscale_host) {
      return send(res, 403, { error: 'this team board authenticates humans via Tailscale proxy; direct passphrase login is disabled' });
    }
    if (TEAM_MODE && remoteReq.has(req)) {
      return send(res, 403, { error: 'shared passphrase login is restricted to loopback when Tailscale proxy is not configured' });
    }
    const auth = authenticators.find((a) => a.method === (body.method ?? 'passphrase'));
    if (!auth) return send(res, 400, { error: `method must be ${authenticators.map((a) => a.method).join(' | ')}` });
    if (!auth.available()) return send(res, 503, { error: 'no passphrase set: run bin/dasks-passphrase (or ./install.sh) on this Mac' });
    const client = req.socket.remoteAddress ?? '';
    if (loginLimiter.locked(client)) return send(res, 429, { error: 'too many failed logins from this device; try again in 15 minutes' });
    let ok = false;
    try { ok = auth.verify(body); } catch (e: any) { console.error(`login: ${e.message}`); return send(res, 503, { error: 'login is misconfigured (see server log)' }); }
    if (!ok) { loginLimiter.miss(client); return send(res, 401, { error: 'wrong passphrase' }); }
    if (TEAM_MODE) {
      const reqMember = typeof body.member === 'string' && body.member.trim() ? body.member.trim().toLowerCase() : cfg.team.owners[0];
      if (!isMember(reqMember, cfg.team)) return send(res, 403, { error: `unknown team member "${reqMember}"` });
      member = reqMember;
    }
  }
  const old = sessionCookie(req);
  if (old) sessions.revoke(old); // rotate: the cookie a browser had before this login is dead from now on
  const s = sessions.create(member, source);
  res.setHeader('Set-Cookie', [cookieHeader(req, s.sid, sessions.ttlSeconds, onProxy), logoutCookieHeader(req, false, onProxy)]);
  return send(res, 200, { ok: true, member, role: isOwner(member, cfg.team) ? 'owner' : 'member', team_mode: TEAM_MODE, csrf: s.csrf, expires_at: new Date(s.exp).toISOString() });
}

/** POST /api/decisions {card, revision, scope, choice, comment?}: the human answers exactly what the card shows.
 *  One entry per (card, revision, scope hash) in personal mode; team mode signs with the logged-in member in approvals.jsonl. */
async function decide(req: http.IncomingMessage, res: http.ServerResponse) {
  requireBoardHuman(req);
  const ledgerKey = humanSecrets()!.ledgerKey; // requireHuman passed, so the secrets loaded
  const raw = await readJson(req);
  // Again once the body is in: a session logged out (or expired) while the body was still arriving is dead now.
  const human = requireBoardHuman(req);
  // Anything beyond what the inbox shows (scope_hash instead of the text, actor, session…) is not that decision (409).
  const { card: id, revision, scope, choice, comment } = parseAnswer(raw, 'decision');
  const card = id!;
  const want = boardDecision(readTask(ROOT, card), true); // from disk, not the board cache: a change a moment ago counts
  if (TEAM_MODE) {
    if (!want) return send(res, 409, { error: `${card} is not asking for a decision` });
    if (revision !== want.revision) return send(res, 409, { error: 'the card changed since it was shown; reload it', current: want });
    if (!sameBytes(Buffer.from(sha256(scope)), Buffer.from(want.scope_hash))) return send(res, 409, { error: 'scope differs from what the card asks now', current: want });
    if (!(CHOICES as readonly string[]).includes(choice)) return send(res, 409, { error: `choice must be ${CHOICES.join(' | ')}` });
    const { entry, duplicate } = recordTeamApproval(APPROVALS_LEDGER, ledgerKey, {
      who: human.member,
      source: 'web',
      session: human.sidHash,
      target_type: 'card_merge',
      target_id: card,
      revision,
      choice,
      scope,
      comment,
    }, approvalsHead());
    if (!duplicate) ringAlarms(ROOT, card, `${human.member} decided: ${choice}`, alarmIo);
    return send(res, duplicate ? 200 : 201, { ...entry, card, duplicate });
  }
  // Everything from here to the append is synchronous: two requests cannot both pass the check.
  const first = receipt(card, revision, sha256(scope)); // also: never append onto a ledger that fails
  if (first) return send(res, 409, { error: 'already decided', decision: first });
  if (!want) return send(res, 409, { error: `${card} is not asking for a decision` });
  if (revision !== want.revision) return send(res, 409, { error: 'the card changed since it was shown; reload it', current: want });
  if (!sameBytes(Buffer.from(sha256(scope)), Buffer.from(want.scope_hash))) return send(res, 409, { error: 'scope differs from what the card asks now', current: want });
  if (!(CHOICES as readonly string[]).includes(choice)) return send(res, 409, { error: `choice must be ${CHOICES.join(' | ')}` });
  // The baseline is fixed from a fresh verification (a repair committed without touching the witness file leaves a cached
  // failure): it never swallows this decision. No baseline = the ledger does not verify now: refuse, append nothing.
  const e = appendDecision(LEDGER, ledgerKey, { who: 'user', session: human.sidHash, card, revision, choice, scope, comment }, new Date(), ledgerHead());
  // The git witness: a later deletion of ledger + head together is still noticed. Best effort: a busy repo
  // leaves the witness one behind, which never raises a false alarm (it only ever vouches for fewer lines).
  try { withRepoLock(ROOT, () => commitFiles(ROOT, [{ rel: WITNESS_REL, content: witnessContent(e.seq, JSON.stringify(e), ROOT) }], `user: decision #${e.seq} ${card} ${choice}`)); }
  catch (err: any) { console.error(`decisions: witness not committed (${String(err.message).split('\n')[0]})`); }
  ringAlarms(ROOT, card, `the user decided: ${choice}`, alarmIo); // the holder's pending alarms ring now (src/lib/alarms.ts)
  return send(res, 201, e);
}

/** GET /api/merge-ok?card=&sha=: is there a merge OK for this card at exactly this head (mergeOkAt)?
 *  Read fresh from a verified ledger: one that does not verify answers 503, and nobody merges on it. */
function mergeOkRead(res: http.ServerResponse, url: URL) {
  if (handsOffOn(ROOT)) return send(res, 410, { error: 'hands-off mode is on: no merge OK is read; a card lands on green CI and a clean review (dask captain-merge)', hands_off: true });
  const card = url.searchParams.get('card'), sha = url.searchParams.get('sha');
  if (!card || !isTaskId(card)) return send(res, 400, { error: 'card must be a task id' });
  if (!sha || !SHA40_RE.test(sha)) return send(res, 400, { error: 'sha must be 40 lowercase hex' });
  if (TEAM_MODE) {
    const key = humanSecrets()?.ledgerKey;
    if (!key) return send(res, 503, { error: 'approvals ledger unavailable (secrets dir unreadable)' });
    let teamEntries: Array<{ seq: number; card: string; who: string; choice: string; scope: string }>;
    try { teamEntries = teamMergeLedgerEntries(APPROVALS_LEDGER, key, approvalsHead()); }
    catch (e: any) { console.error(`approvals: ${e.message}`); return send(res, 503, { error: 'team approvals ledger fails verification' }); }
    const t = board.tasks.find((x) => x.id === card);
    const allowed = [...new Set([t?.owner ?? '', ...cfg.team.owners, ...Object.keys(cfg.team.members)].filter(Boolean))];
    const decision = mergeOkAt(teamEntries, card, sha, allowed);
    return send(res, 200, decision ? { ok: true, decision } : { ok: false });
  }
  const entries = verifiedLedger(true);
  if (!entries) return send(res, 503, { error: 'the decision ledger fails verification: nothing counts as decided until it is repaired (see server log)' });
  const decision = mergeOkAt(entries, card, sha);
  return send(res, 200, decision ? { ok: true, decision } : { ok: false });
}

const ledgerHead = () => path.join(secretsDir(), 'ledger.head');
/** The signed receipt for one exact question, read from a ledger that verifies. A ledger that does not (a line written
 *  without the key, a cut, a reorder) answers 503: nothing counts as decided, and nothing is appended, until it is fixed. */
function receipt(card: string, revision: unknown, scopeHash: string) {
  const key = humanSecrets()?.ledgerKey;
  if (!key) throw new HttpError(503, 'the decision ledger is unavailable (secrets dir unreadable; see server log)');
  const gone = witnessProblem(ROOT, LEDGER);
  if (gone) { console.error(`decisions: ${gone}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as decided until it is repaired (see server log)'); }
  try { return findDecision(LEDGER, key, ledgerHead(), card, Number(revision), scopeHash); }
  catch (e: any) { console.error(`decisions: ${e.message}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as decided until it is repaired (see server log)'); }
}

/** The human answers a card that asks (review, blocked-on-user) only through POST /api/decisions. A "user" write that
 *  moves such a card on (Approve, Done, the status menu, a claim) needs the signed receipt for the exact question on
 *  disk right now: approve to reach done, either choice for any other status. The same write cannot also change what
 *  was asked (PR, summary, title, approvals, the context block): the receipt covers the card as it was answered, not as
 *  it would end up. Only needs_user may change, when the card goes (back) to blocked-on-user: that is the next question.
 *  Runs under the repo lock (updateTask), after every field and body change of the write is applied to `next`. */
/** reset-attempts by the human on a card that asks: the answer must be on record first (either choice). Reset itself
 *  clears the question (needs_user) by design, so only the receipt is checked, not the scope. */
function receiptFirst(cur: Task) {
  const want = boardDecision(cur, true);
  if (want && !receipt(want.card, want.revision, want.scope_hash))
    throw new HttpError(409, `${want.card} is asking for a decision: record it with POST /api/decisions first`, { decision_request: want });
}
function needsReceipt(cur: Task, next: Task) {
  const want = boardDecision(cur, true);
  if (!want) return;
  const d = receipt(want.card, want.revision, want.scope_hash);
  if (!d || (next.status === 'done' && d.choice !== 'approve'))
    throw new HttpError(409, `${want.card} is asking for a decision: record it with POST /api/decisions first${d ? ' (it was rejected, so it cannot become done)' : ''}`, { decision_request: want, ...(d ? { decision: d } : {}) });
  const asked = decisionRequest({ ...next, status: cur.status, version: cur.version, ...(next.status === 'blocked-on-user' ? { needs_user: cur.needs_user } : {}) } as Task);
  if (asked?.scope_hash !== want.scope_hash)
    throw new HttpError(409, `${want.card}: this write also changes what was answered (PR, summary, title, approvals or the context block); move the card on first, then change it`, { decision_request: want, decision: d });
}

// ---------- routes ----------
async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  wantsGzip.set(res, acceptsGzip(req.headers['accept-encoding']));
  if (!hostOk(req)) return send(res, 421, { error: 'unknown Host' });
  const url = new URL(req.url || '/', 'http://local');
  const p = url.pathname;
  const gate = remoteGate(req, p, url);
  if (gate) return send(res, gate.status, gate.body);
  if (refreshSpecIndex()) { version++; announce(); } // every route answers from the current HEAD's spec facts
  noteReadInputs();
  let actor = sanitizeActor(req.headers['x-dasks-actor']);
  const sid0 = sessionCookie(req);
  const sess0 = sid0 ? sessionsOrNull() : null;
  const sessionHumanMember = sess0 && sess0.valid(sid0) ? (sess0.memberOf(sid0) ?? 'user') : null;
  const claimingHuman = actor.toLowerCase() === 'user' || (TEAM_MODE && isMember(actor, cfg.team));
  // Agent identity tokens (docs/auth.md), once, before any route: a valid token sets the actor; in
  // enforce a write without one is refused here. Human principals keep the session+CSRF path below.
  if (!claimingHuman && !(TEAM_MODE && sessionHumanMember && !bearerOf(req) && !req.headers['x-dasks-actor'])) {
    const refused = resolveToken(req, p, actor);
    if (refused) return send(res, refused.status, { error: AUTH_ERROR[refused.reason], rule: 'auth', reason: refused.reason });
    const t = tokenActor.get(req);
    if (t !== undefined) actor = t;
  }
  // A human write (actor "user" in personal mode, or a registered member handle / logged-in human session in team mode)
  // must carry a valid session + CSRF + same-origin Origin (requireBoardHuman: 401/403 otherwise).
  if ((claimingHuman || (TEAM_MODE && sessionHumanMember && !tokenActor.has(req))) && req.method !== 'GET' && req.method !== 'HEAD' && p !== '/api/session' && p !== '/api/session/logout' && p !== '/webhooks/slack' && !DELEGATE_CB_RE.test(p)) {
    const h = requireBoardHuman(req);
    actor = TEAM_MODE ? h.member : 'user';
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (STATIC[p]) {
      const file = path.join(PUBLIC, STATIC[p]);
      return sendFile(req, res, file, MIME[file.split('.').pop()!] || 'application/octet-stream', 'no-cache', SECURITY_HEADERS, () => send(res, 404, { error: 'not found' }));
    }
    const ds = DS_FILE_RE.exec(p);
    if (ds && !ds[1].includes('..')) {
      const file = path.join(PUBLIC, 'ds', ds[1]);
      // Fonts never change under the same name (a font file changes only with a new kit version): a day.
      const cache = file.endsWith('.woff2') ? 'public, max-age=86400' : 'no-cache';
      return sendFile(req, res, file, MIME[file.split('.').pop()!] || 'application/octet-stream', cache, SECURITY_HEADERS, () => send(res, 404, { error: 'not found' }));
    }
    const pp = /^\/p\/([a-z0-9-]{1,24})\/?$/.exec(p);
    if (pp) {
      const projects = projectIds(board);
      if (!projects.includes(pp[1])) return send(res, 404, `no project "${pp[1]}" — try ${projects.map((a) => `/p/${a}`).join(' ')}\n`, 'text/plain; charset=utf-8');
      return sendFile(req, res, path.join(PUBLIC, 'index.html'), MIME.html, 'no-cache', SECURITY_HEADERS, () => send(res, 404, { error: 'not found' }));
    }
    // Enforce card/project scope on ALL GET /api/* (except /api/health, /api/session, /api/whoami) before any read handler runs.
    if (TEAM_MODE && p.startsWith('/api/') && p !== '/api/health' && p !== '/api/session' && p !== '/api/whoami') {
      const bearer = bearerOf(req);
      if (bearer) {
        const raw = req.headers['x-dasks-actor'];
        const header = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
        const target = extractTokenTarget(p, url);
        const tr = checkActiveTeamToken(bearer, { requestedActor: header, cardId: target.cardId, projectId: target.projectId, requiredScope: 'read' });
        if (tr.ok) {
          tokenActor.set(req, tr.actor); tokenOwnerMember.set(req, tr.ownerMember); tokenIdOf.set(req, tr.id); tokenExpiresMs.set(req, tr.expiresMs);
          if (tr.cardScope) tokenCardScope.set(req, tr.cardScope);
          if (tr.projectScope) tokenProjectScope.set(req, tr.projectScope);
        } else if (tr.reason === 'scope-denied' || tr.reason === 'mismatch') {
          return send(res, 403, { error: AUTH_ERROR['mismatch'], rule: 'auth', reason: tr.reason });
        } else if (TEAM_TOKEN_RE.test(bearer) && (tr.reason === 'revoked' || tr.reason === 'expired' || tr.reason === 'bad-token')) {
          return send(res, 401, { error: AUTH_ERROR[tr.reason === 'bad-token' ? 'bad-token' : 'revoked'], rule: 'auth', reason: tr.reason, revoked: tr.reason === 'revoked' });
        }
      }
    }
    if (p === '/api/fleet') return send(res, 200, { now: new Date().toISOString(), dead_min: cfg.fleet.dead_min, kit: KIT_COMMIT, machines: fleet.list(cfg.fleet.dead_min).map((m) => ({ ...m, behind: behindOf(m.version) })) });
    if (p === '/api/backup') return send(res, 200, { remote: remoteShown(cfg.backup.remote), every_min: cfg.backup.every_min, ...backup.status(), ...backupNow() });
    if (p === '/api/review-triage') { void prStatus.refresh(reviewPrs()); return send(res, 200, reviewTriage()); }
    if (p === '/api/summary') return send(res, 200, { at: cfg.summary.at, summary: readSummary(ROOT) });
    // Who the sent token says you are (install.sh --join checks its token with it).
    if (p === '/api/whoami') {
      if (!tokenActor.has(req) && bearerOf(req)) {
        const raw = req.headers['x-dasks-actor'];
        const header = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
        const bearer = bearerOf(req);
        // /api/whoami only returns the caller's own identity, so scoped tokens may inspect themselves.
        const tr = TEAM_MODE ? checkActiveTeamToken(bearer, { requestedActor: header }) : null;
        if (tr?.ok) {
          tokenActor.set(req, tr.actor); tokenOwnerMember.set(req, tr.ownerMember); tokenIdOf.set(req, tr.id); tokenExpiresMs.set(req, tr.expiresMs);
          if (tr.cardScope) tokenCardScope.set(req, tr.cardScope);
          if (tr.projectScope) tokenProjectScope.set(req, tr.projectScope);
        } else if (tr && TEAM_TOKEN_RE.test(bearer)) {
          const st = tr.reason === 'mismatch' || tr.reason === 'scope-denied' ? 403 : 401;
          return send(res, st, { error: AUTH_ERROR[tr.reason === 'revoked' || tr.reason === 'expired' ? 'revoked' : tr.reason === 'mismatch' || tr.reason === 'scope-denied' ? 'mismatch' : 'bad-token'], rule: 'auth', reason: tr.reason });
        } else {
          const r = checkToken(bearer, header, tokenStore);
          if (!r.ok) return send(res, AUTH_STATUS[r.reason], { error: AUTH_ERROR[r.reason], rule: 'auth', reason: r.reason });
          tokenActor.set(req, r.actor); tokenMachine.set(req, r.machine);
        }
      }
      const resolved = tokenActor.get(req) ?? sessionHumanMember ?? verifiedProxyMember(req) ?? rawActor(req);
      return send(res, 200, {
        actor: resolved,
        display_actor: displayActor(resolved),
        via: tokenOwnerMember.get(req) ?? '',
        token_id: tokenIdOf.get(req) ?? '',
        project_scope: tokenProjectScope.get(req) ?? '',
        card_scope: tokenCardScope.get(req) ?? '',
        machine: tokenMachine.get(req) ?? '',
        network: remoteReq.has(req) || tailscaleProxyReq.has(req),
        team_mode: TEAM_MODE,
      });
    }
    if (p === '/api/captain') {
      const l = lease.current();
      return send(res, 200, { lease: l ? { holder: l.holder, since: l.since, expires_at: l.expires_at } : null, harness: cfg.captain.harness, lease_sec: cfg.captain.lease_sec,
        auto_merge: cfg.captain.auto_merge, same_machine_review: cfg.captain.same_machine_review, watch_gap_sec: cfg.captain.watch_gap_sec, chat_seq: chat.lastSeq, hands_off: handsOffOn(ROOT) });
    }
    if (p === '/api/captain/chat') {
      const q = url.searchParams.get('since') ?? '0';
      if (!/^\d{1,9}$/.test(q)) return send(res, 400, { error: 'since must be a message number' });
      return send(res, 200, { last_seq: chat.lastSeq, messages: chat.since(Number(q)) });
    }
    if (p === '/api/health') return health(res);
    if (p === '/api/runner-config') return send(res, 200, resolveRunnerConfig(ROOT, url.searchParams.get('host')));
    if (p === '/api/leases') return send(res, 200, { leases: listLeases(ROOT, url.searchParams.get('kind') ?? undefined) });
    if (p === '/api/session') {
      const onProxy = tailscaleProxyReq.has(req);
      const sid = sessionCookie(req);
      const sessions = sessionsOrNull();
      const proxyMember = verifiedProxyMember(req);
      if (onProxy) {
        if (!proxyMember || hasLogoutCookie(req)) return send(res, 401, { logged_in: false, login: true, team_mode: TEAM_MODE });
        if (sessions) {
          if (sid && sessions.valid(sid) && sessions.memberOf(sid) === proxyMember) {
            return send(res, 200, { logged_in: true, member: proxyMember, role: isOwner(proxyMember, cfg.team) ? 'owner' : 'member', team_mode: TEAM_MODE, csrf: sessions.csrf(sid), expires_at: new Date(sessions.expiry(sid)).toISOString() });
          }
          const s = sessions.create(proxyMember, 'tailscale');
          res.setHeader('Set-Cookie', cookieHeader(req, s.sid, sessions.ttlSeconds, true));
          return send(res, 200, { logged_in: true, member: proxyMember, role: isOwner(proxyMember, cfg.team) ? 'owner' : 'member', team_mode: TEAM_MODE, csrf: s.csrf, expires_at: new Date(s.exp).toISOString() });
        }
      }
      if (!sid || !sessions || !sessions.valid(sid) || sessions.sourceOf(sid) === 'tailscale') return send(res, 401, { logged_in: false, login: true, team_mode: TEAM_MODE });
      const member = sessions.memberOf(sid) ?? 'user';
      return send(res, 200, { logged_in: true, member, role: isOwner(member, cfg.team) ? 'owner' : 'member', team_mode: TEAM_MODE, csrf: sessions.csrf(sid), expires_at: new Date(sessions.expiry(sid)).toISOString() });
    }
    if (p === '/api/projects') {
      return send(res, 200, { team_mode: TEAM_MODE, owners: cfg.team.owners, projects: listProjects(ROOT, cfg.team) });
    }
    if (p === '/api/collisions') {
      return send(res, 200, { collisions: boardCollisions(ROOT, board.tasks, cfg.projects, board.goals) });
    }
    if (p === '/api/team/tokens') {
      if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
      const onProxy = tailscaleProxyReq.has(req);
      const sid = sessionCookie(req);
      const sessions = sid ? sessionsOrNull() : null;
      let member: string | null = null;
      if (onProxy) {
        const proxyMember = verifiedProxyMember(req);
        if (!proxyMember || hasLogoutCookie(req)) return send(res, 401, { error: 'login required', login: true });
        if (sid && sessions?.valid(sid) && sessions.memberOf(sid) !== proxyMember) {
          return send(res, 403, { error: 'session member does not match verified proxy identity' });
        }
        member = proxyMember;
      } else if (sid && sessions?.valid(sid) && sessions.sourceOf(sid) !== 'tailscale') {
        member = sessions.memberOf(sid);
      }
      if (!member) return send(res, 401, { error: 'login required', login: true });
      const rawTokens = isOwner(member, cfg.team) ? listTeamTokens(ROOT) : listTeamTokens(ROOT, member);
      const nowMs = Date.now();
      const tokens = rawTokens.map((tok) => {
        const isExpired = Boolean(tok.expires_at && Date.parse(tok.expires_at) <= nowMs);
        const live = tok.revoked_at || isExpired
          ? { listening: false, open_connections: 0, last_heard_at: null }
          : tokenListeningInfo(tok.id, nowMs);
        const last_seen_at = live.last_heard_at && (!tok.last_used_at || live.last_heard_at > tok.last_used_at)
          ? live.last_heard_at : tok.last_used_at;
        return { ...tok, listening: live.listening, open_connections: live.open_connections, last_seen_at };
      });
      return send(res, 200, { member, role: isOwner(member, cfg.team) ? 'owner' : 'member', tokens });
    }
    if (p === '/api/approvals') {
      if (!TEAM_MODE) return send(res, 200, { entries: [] });
      const key = humanSecrets()?.ledgerKey;
      if (!key) return send(res, 503, { error: 'approvals ledger unavailable' });
      const targetId = url.searchParams.get('target_id');
      const all = verifyApprovalsLedger(APPROVALS_LEDGER, key, approvalsHead());
      return send(res, 200, { entries: targetId ? all.filter((e) => e.target_id === targetId) : all });
    }
    if (p === '/api/slack/syncs') {
      return send(res, 200, { enabled: cfg.team.slack.enabled, mode: cfg.team.slack.mode, syncs: listChannelSyncs(ROOT, url.searchParams.get('project') ?? undefined), undelivered: listUndelivered(ROOT) });
    }
    if (p === '/api/slack/link') {
      const card = url.searchParams.get('card');
      const linkUrl = url.searchParams.get('url');
      if (card) {
        const l = linkForCard(ROOT, card);
        return l ? send(res, 200, { ...l, permalink: slackPermalink(l.slack_channel, l.thread_ts) }) : send(res, 404, { error: 'no slack thread linked to this card' });
      }
      if (linkUrl) {
        const parsed = parseSlackPermalink(linkUrl);
        if (!parsed) return send(res, 400, { error: 'invalid Slack permalink' });
        const l = cardForThread(ROOT, parsed.channel, parsed.ts);
        return l ? send(res, 200, l) : send(res, 404, { error: 'no card linked to this Slack permalink' });
      }
      return send(res, 400, { error: 'pass ?card=<id> or ?url=<slack-permalink>' });
    }
    const evg = /^\/api\/tasks\/([^/]+)\/evidence$/.exec(p);
    if (evg) {
      const id = safeDecode(evg[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 200, { card: id, evidence: readEvidence(ROOT, id) });
    }
    if (p === '/api/delegates') {
      if (TEAM_MODE) {
        for (const stale of sweepExpiredDelegateRuns(ROOT)) {
          cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
        }
      }
      const card = url.searchParams.get('card') ?? undefined;
      const member = url.searchParams.get('member') ?? undefined;
      return send(res, 200, {
        enabled: TEAM_MODE && cfg.team.delegates.enabled,
        providers: TEAM_MODE ? listDelegateProviders(cfg.team) : [],
        runs: TEAM_MODE ? listDelegateRuns(ROOT, { cardId: card, member }) : [],
      });
    }
    const delGet = /^\/api\/delegates\/(del_[0-9a-f]{12})$/.exec(p);
    if (delGet) {
      const run = readDelegateRun(ROOT, delGet[1]);
      return run ? send(res, 200, { run }) : send(res, 404, { error: 'delegate run not found' });
    }
    const dr = /^\/api\/decisions\/request\/([^/]+)$/.exec(p);
    if (dr) {
      const id = safeDecode(dr[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const want = boardDecision(readTask(ROOT, id), true);
      return want ? send(res, 200, want) : send(res, 409, { error: `${id} is not asking for a decision` });
    }
    if (p === '/api/decisions') {
      const card = url.searchParams.get('card');
      return send(res, 200, readLedger(LEDGER).filter((e) => !card || e.card === card));
    }
    if (p === '/api/merge-ok') return mergeOkRead(res, url);
    if (p === '/api' || p === '/api/') return send(res, 200, apiIndex());
    if (p === '/api/milestones') {
      const goals = goalIdsOf(board);
      const bad = unknownGoals(url.searchParams, goals);
      if (bad.length) return send(res, 400, { error: `unknown goal ${bad.join(', ')}`, goals });
      const g = url.searchParams.get('goal');
      const want = g ? g.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      return send(res, 200, milestonesView(board, rollup(board), cfg.milestones.criteria, new Date(), want?.length ? want : undefined));
    }
    if (p === '/api/board') {
      // check() and the roll-up only change with the data (or the date, for "late"): computed once per version and day,
      // and with the config that decides which lanes are valid (and the hands-off switch, which hides review decisions).
      // Every open page refetches the board on each change event:
      // the whole reply (and its gzip) is built once per key and reused for BOARD_REPLY_MS, so a burst of reloads does not
      // stringify and compress it again per tab on the main thread. `now` and `stuck` may be that old.
      const key = () => `${readKey()}|${localDate(new Date())}|${lanesKey()}`;
      return sendReply(req, res, () => cachedReply('board', key, BOARD_REPLY_MS, () => {
        const k = key(), handsOff = handsOffOn(ROOT);
        if (boardCache?.key !== k) {
          const r = check(board), cards = servedCards(), recent = Date.now() - 7 * 86_400_000, roll = rollup(board);
          boardCache = { key: k, body: {
            version, northstar: board.northstar, goals: board.goals,
            // done_at: the move to done (activity), for "done in 24h"; `updated` moves with any note. Only recent cards are read.
            tasks: board.tasks.map((t) => { const o = servedCard(t, cards); if (t.status !== 'done' || !(Date.parse(t.updated) > recent)) return o; const ms = lastDoneCached(t.id); return ms === null ? o : { ...o, done_at: new Date(ms).toISOString() }; }),
            links: board.links, rollup: roll, milestones: milestonesView(board, roll, cfg.milestones.criteria).goals,
            check: { errors: r.errors.length, warnings: r.warnings.length, issues: [...r.errors, ...r.warnings].slice(0, 20) },
            lanes: laneList(),
          } };
        }
        const { version: v0, ...rest } = boardCache.body;
        const now = new Date();
        const projectsPayload = TEAM_MODE ? listProjects(ROOT, cfg.team) : cfg.projects;
        const teamExtra = TEAM_MODE ? {
          team_mode: true,
          owners: cfg.team.owners,
          collisions: boardCollisions(ROOT, board.tasks, cfg.projects, board.goals),
        } : {};
        return JSON.stringify({ version: v0, now: now.toISOString(), ...rest, projects: projectsPayload, ...teamExtra, hands_off: handsOff, stuck: stuckReport(board, now, cfg.stuck, replaced) });
      }));
    }
    if (p === '/api/decisions/today') return send(res, 200, decisionsToday(ROOT));
    if (p === '/api/tasks') return getTasks(req, res, url.searchParams);
    if (p === '/api/claims/dead') return deadClaims(res, url.searchParams);
    if (p === '/api/stuck') return send(res, 200, stuckReport(board, new Date(), cfg.stuck, replaced));
    if (p === '/api/versions') return send(res, 200, versionRows(board));
    if (p === '/api/status' || p.startsWith('/api/status/')) {
      const now = new Date();
      // Only cards updated in the window can have closed in it, so the activity log is read for few cards.
      const r = statusRoute(p, url.searchParams, { board, stuck: stuckReport(board, now, cfg.stuck, replaced), now, doneAt: (t) => { const ms = lastDoneCached(t.id); return ms === null ? null : new Date(ms).toISOString(); } });
      if (r.status === 200 && !r.type && r.body && typeof r.body === 'object') Object.assign(r.body, { hands_off: handsOffOn(ROOT) });
      return send(res, r.status, r.body, r.type);
    }
    if (p === '/api/ready') {
      const g = url.searchParams.get('goal'); const lim = Number(url.searchParams.get('limit') || 0);
      // Every item carries spec_state and spec_by. Only ready specs by default; ?all=1 (or ?require_spec_ready=0) is the
      // full queue. all=1 wins over require_spec_ready.
      const flag = (k: string) => { const v = url.searchParams.get(k); if (v !== null && !['0', '1', 'true', 'false'].includes(v)) throw new HttpError(400, `${k} must be 1 or 0`); return v === null ? null : v === '1' || v === 'true'; };
      const all = flag('all'), strict = flag('require_spec_ready');
      const scopedProj = tokenProjectScope.get(req);
      const goalFilter = scopedProj ? [scopedProj] : (g ? g.split(',').map((s) => s.trim()).filter(Boolean) : null);
      const out = readyQueue(board, { missing_hours: cfg.stuck.missing_hours, goal: goalFilter, limit: lim > 0 ? lim : undefined,
        spec: (t) => ({ spec_state: specIndex.facts.get(t.id)?.spec_state ?? 'none', spec_by: specIndex.facts.get(t.id)?.spec_by ?? null }), requireSpecReady: !(all === true || strict === false), versionTargets: versionTargets(board.goals) });
      if (scopedProj) {
        const pref = `${scopedProj}.`;
        const mask = (ids: string[]) => ids.map((id) => (id.startsWith(pref) ? id : '(external)'));
        out.cycles = out.cycles.filter((cyc) => cyc.split(' -> ').every((id) => id.startsWith(pref)));
        out.blocked = out.blocked.map((b) => ({ ...b, waiting_on: mask(b.waiting_on), missing: mask(b.missing), cancelled: mask(b.cancelled) }));
        out.ready = out.ready.map((r) => ({ ...r, depends_on: mask(r.depends_on), ...(r.missing_ignored ? { missing_ignored: mask(r.missing_ignored) } : {}) }));
      }
      return send(res, 200, out);
    }
    if (p === '/api/intake') {
      // Todo intake report: counts by goal, creator, id family, spec state; ?goal=a,b.
      const g = url.searchParams.get('goal'); const goals = g ? g.split(',').map((s) => s.trim()).filter(Boolean) : null;
      return send(res, 200, intakeReport(goals ? { tasks: board.tasks.filter((t) => goals.includes(t.goal)) } : board, specIndex.facts, new Date()));
    }
    // One-call agent start: rules, unread messages, mine, ready, review, as text lines.
    // Moves the caller's message read cursor (run/start-cursors/, not git data) unless ?peek=1.
    if (p === '/api/start') {
      const who = tokenActor.get(req) ?? rawActor(req);
      if (!who) return send(res, 400, { error: 'start needs the caller (X-Dasks-Actor)' });
      const q = url.searchParams;
      const flag = (k: string) => { const v = q.get(k); if (v !== null && !['0', '1', 'true', 'false'].includes(v)) throw new HttpError(400, `${k} must be 1 or 0`); return v === null ? null : v === '1' || v === 'true'; };
      const readyQ = q.get('ready');
      if (readyQ !== null && !(/^\d{1,2}$/.test(readyQ) && Number(readyQ) >= 1 && Number(readyQ) <= 20)) return send(res, 400, { error: 'ready must be 1..20' });
      const list = (k: string) => { const v = q.get(k); return v === null ? null : v.split(',').map((s) => s.trim()).filter(Boolean); };
      const roles = list('roles');
      if (roles && !roles.every((r) => (MSG_ROLES as readonly string[]).includes(r))) return send(res, 400, { error: `roles must be from ${MSG_ROLES.join('|')}` });
      const rules = flag('rules'), peek = flag('peek'), strict = flag('spec_ready');
      const scopedProj = tokenProjectScope.get(req);
      const known = new Set(board.tasks.filter((t) => !scopedProj || t.goal === scopedProj).map((t) => t.id));
      const messages = new Map(cardsWithMessages(ROOT).filter((c) => known.has(c)).map((c) => [c, readMessages(ROOT, c)]));
      const reqApps = scopedProj ? [scopedProj] : (list('app')?.length ? list('app') : null);
      const out = startText({ board, actor: who, version, app: reqApps, strictApp: Boolean(scopedProj), repo: q.get('repo') ?? '', rules: rules !== false, ready: readyQ === null ? undefined : Number(readyQ),
        roles: roles ?? undefined, requireSpecReady: !!strict, missingHours: cfg.stuck.missing_hours, messages, cursor: readCursor(ROOT, who), lessons: lessonSummaries(ROOT, board), families: cfg.families,
        spec: (t) => ({ spec_state: specIndex.facts.get(t.id)?.spec_state ?? 'none', spec_by: specIndex.facts.get(t.id)?.spec_by ?? null }) });
      // The cursor moves only after the reply was sent in full (a failed send leaves the lines unread), never for ?peek=1
      // or HEAD, and under auth enforce only for a caller whose token proves the name.
      commitAfterSend(res,
        () => { send(res, 200, out.text + '\n', 'text/plain; charset=utf-8'); },
        () => { if (!peek && req.method !== 'HEAD' && startCursorCaller(req, who)) moveCursor(ROOT, who, out.read); });
      return;
    }
    // Check items: the card's items, ?history=1 adds the append-only events.
    const ig = /^\/api\/tasks\/([^/]+)\/items$/.exec(p);
    if (ig) {
      const id = safeDecode(ig[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const hq = url.searchParams.get('history');
      if (hq !== null && !['0', '1', 'true', 'false'].includes(hq)) return send(res, 400, { error: 'history must be 1 or 0' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 200, itemsView(ROOT, id, { history: hq === '1' || hq === 'true' }));
    }
    const ar = alarmRead(p, url.searchParams, alarmCtx);
    if (ar) return send(res, ar.status, ar.body);
    // Card messages: list, long-poll wait, participants. Information only.
    const mr = /^\/api\/tasks\/([^/]+)\/(messages|messages\/wait|participants)$/.exec(p);
    if (mr) {
      const id = safeDecode(mr[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const t = board.tasks.find((t) => t.id === id);
      if (!t) return send(res, 404, { error: 'not found' });
      const who = rawActor(req);
      if (mr[2] === 'participants') {
        return send(res, 200, { card: id, note: 'names are labels, not identities', participants: participants(id, t as any, readMessages(ROOT, id)) });
      }
      const f = parseFilter(url.searchParams);
      if (mr[2] === 'messages') {
        if (who) touch(id, who);
        const all = readMessages(ROOT, id);
        return send(res, 200, { card: id, last_seq: all.length ? all[all.length - 1].seq : 0, messages: filterMessages(all, f) });
      }
      const timeout = parseTimeout(url.searchParams.get('timeout'));
      const tokId = tokenIdOf.get(req) ?? null;
      const tokExp = tokenExpiresMs.get(req) ?? null;
      if (tokExp && Date.now() >= tokExp) {
        return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
      }
      if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
        return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
      }
      let cutReason: 'revoked' | 'expired' | null = null;
      let abortWait: (() => void) | null = null;
      let msgEntry: MsgWaitEntry | null = null;
      let expireTimer: NodeJS.Timeout | null = null;
      const cleanupMsgWait = () => {
        if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; }
        if (tokId && msgEntry) {
          const s = tokenMsgWaitMap.get(tokId);
          if (s) { s.delete(msgEntry); if (!s.size) tokenMsgWaitMap.delete(tokId); }
          msgEntry = null;
        }
      };
      if (tokId) {
        markTokenHeard(tokId);
        msgEntry = {
          tokenId: tokId,
          revoke: () => {
            if (cutReason) return;
            cutReason = 'revoked';
            cleanupMsgWait();
            abortWait?.();
          },
          expire: () => {
            if (cutReason) return;
            cutReason = 'expired';
            cleanupMsgWait();
            abortWait?.();
          },
        };
        let s = tokenMsgWaitMap.get(tokId);
        if (!s) { s = new Set(); tokenMsgWaitMap.set(tokId, s); }
        s.add(msgEntry);
        if (tokExp) {
          const armExpire = () => {
            if (!msgEntry || cutReason) return;
            const rem = tokExp - Date.now();
            if (rem <= 0) { msgEntry.expire(); return; }
            expireTimer = setTimeout(() => {
              if (Date.now() >= tokExp) msgEntry?.expire();
              else armExpire();
            }, Math.min(rem, MAX_TIMEOUT_MS));
            expireTimer.unref?.();
          };
          armExpire();
        }
      }
      const got = await waitMessages(ROOT, id, f, timeout, who, (fn) => {
        abortWait = fn;
        res.on('close', fn);
      });
      cleanupMsgWait();
      if (res.destroyed) return;
      if (!cutReason && tokId) {
        const live = teamListenerAlive(tokId, Date.now());
        if (live !== 'ok') cutReason = live;
      }
      if (cutReason) {
        return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: cutReason, ...(cutReason === 'revoked' ? { revoked: true } : { expired: true }) });
      }
      if (tokId) markTokenHeard(tokId);
      const all = readMessages(ROOT, id);
      return send(res, 200, { card: id, last_seq: all.length ? all[all.length - 1].seq : 0, timed_out: got.length === 0, task_correlated: false, messages: got });
    }
    // Card spec store: the current spec or ?version=N.
    const sg = /^\/api\/tasks\/([^/]+)\/spec$/.exec(p);
    if (sg) {
      const id = safeDecode(sg[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const version = parseVersionParam(url.searchParams.get('version'));
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 200, readSpec(ROOT, id, version));
    }
    // A card's live window (memory only, src/lib/live-window.ts): the running agent's latest steps and worktree diff.
    const lg = /^\/api\/tasks\/([^/]+)\/live$/.exec(p);
    if (lg) {
      const id = safeDecode(lg[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 200, liveWindows.get(id));
    }
    // Review run records: every stored pass in append order, answers included.
    const rg = /^\/api\/tasks\/([^/]+)\/review-runs$/.exec(p);
    if (rg) {
      const id = safeDecode(rg[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 200, { card: id, passes: readReviewRuns(ROOT, id) });
    }
    const m = /^\/api\/tasks\/([^/]+)$/.exec(p);
    if (m) {
      const id = safeDecode(m[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id', expected: '<goal>.t-<slug>, e.g. demo.t-hello', hint: 'list ids with GET /api/tasks?fields=id' });
      const t = board.tasks.find((t) => t.id === id);
      if (!t) return send(res, 404, { error: 'not found', close: closeIds(id, board.tasks.map((x) => x.id)), hint: 'list ids with GET /api/tasks?fields=id' });
      const handoff = handoffOf(t.body);
      // ?log=N: only the newest N activity entries (agents read the summary plus these; MCP get_task asks for 8).
      const logQ = url.searchParams.get('log');
      if (logQ !== null && !/^\d{1,2}$/.test(logQ)) return send(res, 400, { error: 'log must be 0..50' });
      const all = readActivity(ROOT, id);
      const n = logQ === null ? 50 : Math.min(Number(logQ), 50);
      const activity = n ? all.slice(-n) : [];
      const items_progress = itemsProgress(ROOT, id); // only when the card has items
      return send(res, 200, { ...publicTask(t), activity, activity_total: all.length, activity_omitted: all.length - activity.length, outcomes: taskOutcomes(ROOT, id), routes: taskOutcomes(ROOT, id).flatMap((o) => o.route ? [o.route] : []), handoff, lessons: lessonsForTask(t.goal, handoff), ...(items_progress ? { items_progress } : {}), alarms: (() => { try { return cardAlarms(ROOT, id); } catch { return []; } })() });
    }
    const jo = /^\/api\/jobs\/([^/]+)\/outcomes$/.exec(p);
    if (jo) return send(res, 200, jobOutcomes(ROOT, safeDecode(jo[1])));
    if (p === '/api/asks') return send(res, 200, asksDoc());
    if (p === '/asks.md') return send(res, 200, asksMarkdown(asksDoc()), 'text/markdown; charset=utf-8');
    if (p === '/api/views') return send(res, 200, viewSummaries(ROOT, board));
    const v = /^\/api\/views\/([^/]+)$/.exec(p);
    if (v) {
      const app = safeDecode(v[1]);
      assertProject(board, app);
      return send(res, 200, { ...readView(ROOT, app), url: `/p/${app}`, activity: readViewActivity(ROOT, app, 10) });
    }
    if (p === '/api/ideas') return send(res, 200, ideaSummaries(ROOT, board));
    const iv = /^\/api\/ideas\/([^/]+)$/.exec(p);
    if (iv) {
      const app = safeDecode(iv[1]);
      assertProject(board, app);
      const st = url.searchParams.get('status');
      const want = st ? st.split(',').map((s) => s.trim()).filter(Boolean) : null;
      if (want && !want.every((s) => (IDEA_STATUSES as readonly string[]).includes(s))) return send(res, 400, { error: `status must be ${IDEA_STATUSES.join('|')}` });
      const f = readIdeas(ROOT, app);
      return send(res, 200, { ...f, ideas: want ? f.ideas.filter((i) => want.includes(i.status)) : f.ideas, url: `/p/${app}`, activity: readIdeaActivity(ROOT, app, 10) });
    }
    if (p === '/api/lessons') return send(res, 200, lessonSummaries(ROOT, board));
    const lv = /^\/api\/lessons\/([^/]+)$/.exec(p);
    if (lv) {
      const app = safeDecode(lv[1]);
      assertProject(board, app);
      const st = url.searchParams.get('status');
      const want = st ? st.split(',').map((s) => s.trim()).filter(Boolean) : null;
      if (want && !want.every((s) => (LESSON_STATUSES as readonly string[]).includes(s))) return send(res, 400, { error: `status must be ${LESSON_STATUSES.join('|')}` });
      const f = readLessons(ROOT, app);
      // ?files=a,b and/or ?limit=N: the relevant live lessons (closest files first), as a task read gets them.
      const files = url.searchParams.get('files');
      const lim = url.searchParams.get('limit');
      if (files !== null || lim !== null) {
        const n = lim === null ? DEFAULT_RELEVANT : Number(lim);
        if (!Number.isInteger(n) || n < 1 || n > 50) return send(res, 400, { error: 'limit must be 1..50' });
        // status filters before ranking, so `limit` counts only lessons of the asked status
        return send(res, 200, { ...f, lessons: relevantLessons(want ? { ...f, lessons: f.lessons.filter((l) => want.includes(l.status)) } : f, lessonFiles(files ?? '', MAX_TASK_FILES), n) });
      }
      return send(res, 200, { ...f, lessons: want ? f.lessons.filter((l) => want.includes(l.status)) : f.lessons });
    }
    if (p === '/api/links') return send(res, 200, board.links);
    if (p === '/api/digest') {
      let since = url.searchParams.get('since') || new Date(Date.now() - 24 * 3600_000).toISOString();
      if (Number.isNaN(Date.parse(since))) return send(res, 400, { error: 'since must be an ISO date/time' });
      // Walking git history runs on the request thread: at most the last 7 days.
      const floor = Date.now() - 7 * 24 * 3600_000;
      if (Date.parse(since) < floor) { since = new Date(floor).toISOString(); res.setHeader('X-Dasks-Warning', encodeURIComponent('since clamped to the last 7 days')); }
      // Same HEAD and window (to the minute) = same text: cache it, so repeated calls do not walk history again.
      const dkey = `${headOf()}|${Date.parse(since)}|${Math.floor(Date.now() / 60_000)}`;
      if (digestCache?.key !== dkey) digestCache = { key: dkey, text: digestText(ROOT, since) };
      return send(res, 200, digestCache.text, 'text/plain; charset=utf-8');
    }
    if (p === '/api/wait') {
      if (req.method === 'HEAD') return send(res, 200, {});
      const tokId = tokenIdOf.get(req) ?? null;
      const tokExp = tokenExpiresMs.get(req) ?? null;
      if (tokExp && Date.now() >= tokExp) {
        return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
      }
      const rawCard = (url.searchParams.get('card') ?? '').trim();
      const rawProj = (url.searchParams.get('project') ?? '').trim();
      if (rawCard && !isTaskId(rawCard)) return send(res, 400, { error: 'bad card id' });
      if (rawProj && !/^[a-z][a-z0-9]{0,23}$/.test(rawProj)) return send(res, 400, { error: 'bad project id' });
      if (rawCard && rawProj && rawCard.split('.')[0] !== rawProj) return send(res, 400, { error: 'card does not belong to project' });
      const scopedCard = tokenCardScope.get(req) || '';
      const scopedProj = tokenProjectScope.get(req) || '';
      if (scopedProj && rawCard && rawCard.split('.')[0] !== scopedProj) {
        return send(res, 403, { error: AUTH_ERROR['mismatch'], rule: 'auth', reason: 'scope-denied' });
      }
      const effCard = scopedCard || rawCard;
      const effProject = scopedProj || rawProj;
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw !== null && !/^\d{1,9}$/.test(sinceRaw)) return send(res, 400, { error: 'since must be a non-negative integer' });
      const since = sinceRaw !== null ? Number(sinceRaw) : version;
      const toRaw = url.searchParams.get('timeout');
      if (toRaw !== null && !/^\d{1,3}$/.test(toRaw)) return send(res, 400, { error: 'timeout must be an integer in seconds (1..120)' });
      const timeoutSec = Math.min(120, Math.max(1, toRaw !== null ? Number(toRaw) : 60));
      if (tokId) markTokenHeard(tokId);
      if (since < version) {
        return send(res, 200, { ok: true, version, boot: BOOT, changed: true, tasks: waitTasksPayload(effProject, effCard) });
      }
      if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
        return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
      }
      if (tokId && totalTokenListeners() >= MAX_TOKEN_LISTENERS) {
        return send(res, 503, { error: 'too many agent listeners' });
      }
      if (clients.size + waitHandles.size >= MAX_LISTENERS) return send(res, 503, { error: 'too many listeners' });
      const cleanup = (h: WaitHandle, keepHeard: boolean) => {
        if (h.done) return false;
        h.done = true;
        clearTimeout(h.timer);
        if (h.expireTimer) clearTimeout(h.expireTimer);
        waitHandles.delete(h);
        if (h.tokenId) {
          const s = tokenWaitMap.get(h.tokenId);
          if (s) { s.delete(h); if (!s.size) tokenWaitMap.delete(h.tokenId); }
          if (keepHeard) markTokenHeard(h.tokenId);
        }
        return true;
      };
      const handleObj: WaitHandle = {
        res,
        tokenId: tokId,
        expiresMs: tokExp,
        project: effProject,
        card: effCard,
        done: false,
        expireTimer: null,
        timer: setTimeout(() => {
          const now = Date.now();
          if (handleObj.expiresMs && now >= handleObj.expiresMs) { handleObj.expire(); return; }
          const live = teamListenerAlive(handleObj.tokenId, now);
          if (live === 'revoked') { handleObj.revoke(); return; }
          if (live === 'expired') { handleObj.expire(); return; }
          if (!cleanup(handleObj, true)) return;
          send(res, 200, { ok: true, version, boot: BOOT, changed: false, timeout: true });
        }, timeoutSec * 1000),
        wake: () => {
          if (handleObj.expiresMs && Date.now() >= handleObj.expiresMs) { handleObj.expire(); return; }
          if (!cleanup(handleObj, true)) return;
          send(res, 200, { ok: true, version, boot: BOOT, changed: true, tasks: waitTasksPayload(effProject, effCard) });
        },
        revoke: () => {
          if (!cleanup(handleObj, false)) return;
          send(res, 401, { error: 'token revoked', rule: 'auth', reason: 'revoked', revoked: true });
        },
        expire: () => {
          if (!cleanup(handleObj, false)) return;
          if (handleObj.tokenId) tokenLastHeard.delete(handleObj.tokenId);
          send(res, 401, { error: 'token expired', rule: 'auth', reason: 'expired', expired: true });
        },
      };
      handleObj.timer.unref?.();
      if (tokExp) {
        const rem = tokExp - Date.now();
        if (rem <= timeoutSec * 1000) {
          handleObj.expireTimer = setTimeout(() => handleObj.expire(), Math.max(0, rem));
          handleObj.expireTimer.unref?.();
        }
      }
      waitHandles.add(handleObj);
      if (tokId) {
        let s = tokenWaitMap.get(tokId);
        if (!s) { s = new Set(); tokenWaitMap.set(tokId, s); }
        s.add(handleObj);
      }
      req.on('close', () => { cleanup(handleObj, false); });
      return;
    }
    if (p === '/api/events') {
      const tokId = tokenIdOf.get(req) ?? null;
      const tokExp = tokenExpiresMs.get(req) ?? null;
      if (tokExp && Date.now() >= tokExp) {
        return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
      }
      if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
        return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
      }
      if (tokId && totalTokenListeners() >= MAX_TOKEN_LISTENERS) {
        return send(res, 503, { error: 'too many agent listeners' });
      }
      if (clients.size + waitHandles.size >= MAX_LISTENERS) return send(res, 503, { error: 'too many listeners' });
      let wasCut = false;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY_HEADERS });
      res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ version, boot: BOOT })}\n\n`);
      clients.add(res);
      let sseEntry: SseEntry | null = null;
      if (tokId) {
        markTokenHeard(tokId);
        const removeSse = () => {
          clients.delete(res);
          if (sseEntry?.expireTimer) { clearTimeout(sseEntry.expireTimer); sseEntry.expireTimer = null; }
          const s = tokenSseMap.get(tokId);
          if (s && sseEntry) { s.delete(sseEntry); if (!s.size) tokenSseMap.delete(tokId); }
        };
        sseEntry = {
          res,
          tokenId: tokId,
          cardScope: tokenCardScope.get(req) ?? '',
          projectScope: tokenProjectScope.get(req) ?? '',
          expiresMs: tokExp,
          expireTimer: null,
          markCut: () => { wasCut = true; },
          expire: () => {
            if (wasCut) return;
            wasCut = true;
            removeSse();
            tokenLastHeard.delete(tokId);
            try { res.write(`event: expired\ndata: ${JSON.stringify({ expired: true })}\n\n`); } catch { /* ignore */ }
            try { res.end(); } catch { /* ignore */ }
          },
        };
        if (tokExp) {
          const armExpire = () => {
            if (!sseEntry || wasCut) return;
            const rem = tokExp - Date.now();
            if (rem <= 0) { sseEntry.expire(); return; }
            sseEntry.expireTimer = setTimeout(() => {
              if (Date.now() >= tokExp) sseEntry?.expire();
              else armExpire();
            }, Math.min(rem, MAX_TIMEOUT_MS));
            sseEntry.expireTimer.unref?.();
          };
          armExpire();
        }
        sseEntryByRes.set(res, sseEntry);
        let s = tokenSseMap.get(tokId);
        if (!s) { s = new Set(); tokenSseMap.set(tokId, s); }
        s.add(sseEntry);
      }
      req.on('close', () => {
        clients.delete(res);
        if (tokId && sseEntry) {
          if (sseEntry.expireTimer) { clearTimeout(sseEntry.expireTimer); sseEntry.expireTimer = null; }
          const s = tokenSseMap.get(tokId);
          if (s) { s.delete(sseEntry); if (!s.size) tokenSseMap.delete(tokId); }
          if (!wasCut) markTokenHeard(tokId);
        }
      });
      return;
    }
    return send(res, 404, { error: 'not found' });
  }

  // Slack HTTP Events API / Interactivity webhook: verified by Slack HMAC signature over raw bytes.
  if (req.method === 'POST' && p === '/webhooks/slack') {
    if (!TEAM_MODE || !cfg.team.slack.enabled) return send(res, 404, { error: 'slack webhook disabled' });
    const secrets = loadSlackSecrets();
    const raw = await readRawBody(req, 256 * 1024);
    const ts = String(req.headers['x-slack-request-timestamp'] || '');
    const sig = String(req.headers['x-slack-signature'] || '');
    if (!verifySlackSignature(raw, ts, sig, secrets.signing_secret)) {
      return send(res, 401, { error: 'invalid Slack signature' });
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let payload: any;
    let type = 'events_api';
    if (ct.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(raw);
      if (form.has('payload')) { payload = JSON.parse(form.get('payload')!); type = 'interactive'; }
      else { payload = Object.fromEntries(form.entries()); type = 'slash_commands'; }
    } else {
      payload = JSON.parse(raw || '{}');
    }
    if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') {
      return send(res, 200, { challenge: payload.challenge });
    }
    const out = await slackBridge.handleInboundEnvelope({ type, payload });
    return send(res, 200, out);
  }

  // Phase 2 Cloud Delegate callback: POST /api/delegates/:runId/callback (HMAC signature OR single-use run token + lease_id fencing).
  const delCb = req.method === 'POST' ? DELEGATE_CB_RE.exec(p) : null;
  if (delCb) {
    if (!TEAM_MODE) return send(res, 404, { error: 'cloud delegates require team mode' });
    const run = readDelegateRun(ROOT, delCb[1]);
    if (!run) return send(res, 404, { error: 'delegate run not found' });
    if (!ACTIVE_DELEGATE_STATUSES.has(run.status)) {
      return send(res, 409, { error: `delegate run ${run.id} is already ${run.status}`, status: run.status });
    }
    const raw = await readRawBody(req, 256 * 1024);
    const provider = cfg.team.delegates.providers[run.provider];
    const secret = provider ? loadDelegateSecret(run.provider, provider) : '';
    const sig = String(req.headers['x-dasks-signature'] || '');
    const sigOk = secret ? verifyDelegateSignature(raw, sig, secret) : false;
    let tokOk = false;
    if (!sigOk) {
      const bearer = bearerOf(req);
      const tr = checkTeamToken(ROOT, bearer, { requiredScope: 'delegate', cardId: run.card_id });
      tokOk = tr.ok && tr.id === run.token_id;
    }
    if (!sigOk && !tokOk) {
      return send(res, 401, { error: 'delegate callback requires a valid X-Dasks-Signature or the run single-use Bearer token' });
    }
    let cb: Record<string, any>;
    try { cb = JSON.parse(raw || '{}'); if (!cb || typeof cb !== 'object' || Array.isArray(cb)) throw new Error(); }
    catch { return send(res, 400, { error: 'invalid JSON object' }); }

    const leaseId = String(cb.lease_id || req.headers['x-dasks-lease-id'] || '').trim();
    try {
      assertLeaseHeld(ROOT, 'card', run.card_id, run.actor, leaseId);
    } catch (e: any) {
      return send(res, 409, { error: `delegate callback fenced: ${e?.message || 'lease not held'}`, rule: 'lease_fenced' });
    }

    const ev = String(cb.event || 'progress').trim().toLowerCase();
    if (!['progress', 'evidence', 'completed', 'failed'].includes(ev)) {
      return send(res, 400, { error: 'event must be progress | evidence | completed | failed' });
    }
    if (ev === 'progress') {
      const ttlS = provider?.ttl_s ?? 1800;
      renewLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: leaseId, ttl_s: ttlS });
      const note = cb.note ? redact(String(cb.note)).trim() : '';
      if (note) {
        updateTask(ROOT, run.card_id, {}, run.actor, { appendNote: `[delegate:${run.provider}] ${note}` });
        reloadAfterWrite();
      }
      const updated = updateDelegateRun(ROOT, run.id, { status: 'running', external_ref: cb.external_ref ? String(cb.external_ref) : undefined }, Date.now(), ['queued', 'running']) ?? run;
      return send(res, 200, { run: updated });
    }
    if (ev === 'evidence') {
      const bundle = writeEvidence(ROOT, run.card_id, {
        ci_sha: cb.ci_sha !== undefined ? String(cb.ci_sha) : undefined,
        checks: cb.checks,
        artifacts: cb.artifacts,
        summary: cb.summary !== undefined ? String(cb.summary) : undefined,
        lease_id: leaseId,
      }, run.actor);
      reloadAfterWrite();
      const updated = updateDelegateRun(ROOT, run.id, { status: 'running', summary: bundle.summary || undefined }, Date.now(), ['queued', 'running']) ?? run;
      return send(res, 200, { run: updated, evidence: bundle });
    }
    if (ev === 'completed') {
      let bundle = null;
      if (cb.evidence && typeof cb.evidence === 'object') {
        bundle = writeEvidence(ROOT, run.card_id, {
          ci_sha: cb.evidence.ci_sha !== undefined ? String(cb.evidence.ci_sha) : undefined,
          checks: cb.evidence.checks,
          artifacts: cb.evidence.artifacts,
          summary: cb.evidence.summary !== undefined ? String(cb.evidence.summary) : undefined,
          lease_id: leaseId,
        }, run.actor);
      }
      const prUrl = typeof cb.pr_url === 'string' && /^https:\/\/github\.com\/.+\/pull\/\d+/.test(cb.pr_url.trim()) ? cb.pr_url.trim() : '';
      const summaryText = redact(String(cb.summary || bundle?.summary || 'Cloud delegate completed')).trim();
      const patchFields: Record<string, unknown> = {};
      if (prUrl) {
        patchFields.pr = prUrl;
        patchFields.pr_summary = redact(String(cb.pr_summary || summaryText)).slice(0, 300);
      }
      const ctx = cb.context && typeof cb.context === 'object' ? cb.context : null;
      if (ctx && ctx.what && ctx.why && ctx.do && ctx.rec && ctx.after) {
        patchFields.status = 'review';
      }
      updateTask(ROOT, run.card_id, patchFields, run.actor, {
        ...(ctx && ctx.what && ctx.why && ctx.do && ctx.rec && ctx.after ? { context: { what: String(ctx.what), why: String(ctx.why), do: String(ctx.do), rec: String(ctx.rec), after: String(ctx.after) } } : {}),
        appendNote: `[delegate:${run.provider}] completed: ${summaryText}${prUrl ? ` (${prUrl})` : ''}`,
      });
      reloadAfterWrite();
      try { releaseLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
      try { revokeTokenAndDisconnect(run.token_id, run.requested_by, true); } catch { disconnectTokenListeners(run.token_id); }
      const updated = updateDelegateRun(ROOT, run.id, { status: 'completed', summary: summaryText, pr_url: prUrl }, Date.now(), ['queued', 'running']) ?? run;
      const cardNow = readTask(ROOT, run.card_id);
      if (cardNow.status === 'review' || cardNow.status === 'blocked-on-user') {
        slackBridge.enqueueCardAttention(cardNow, bundle ?? readEvidence(ROOT, run.card_id));
      }
      return send(res, 200, { run: updated, ...(bundle ? { evidence: bundle } : {}) });
    }
    // ev === 'failed'
    const errText = redact(String(cb.error || 'cloud delegate failed')).trim();
    try {
      updateTask(ROOT, run.card_id, {}, run.actor, {
        claim: { op: 'release', who: run.actor },
        appendNote: `[delegate:${run.provider}] failed: ${errText}`,
      });
      reloadAfterWrite();
    } catch { /* ignore */ }
    try { releaseLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
    try { revokeTokenAndDisconnect(run.token_id, run.requested_by, true); } catch { disconnectTokenListeners(run.token_id); }
    const updated = updateDelegateRun(ROOT, run.id, { status: 'failed', error: errText }, Date.now(), ['queued', 'running']) ?? run;
    return send(res, 200, { run: updated });
  }

  // Human routes: checked before any body is read. Nothing else under /api/session or /api/decisions writes.
  if (req.method === 'POST' && p === '/api/session') return login(req, res);
  if (req.method === 'POST' && p === '/api/session/logout') {
    const h = requireBoardHuman(req);
    sessionsOrNull()!.revoke(h.sid);
    const onProxy = tailscaleProxyReq.has(req);
    res.setHeader('Set-Cookie', [cookieHeader(req, '', 0, onProxy), logoutCookieHeader(req, onProxy, onProxy)]);
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/decisions') return decide(req, res);
  const aa = req.method === 'POST' ? /^\/api\/asks\/([^/]+)\/answer$/.exec(p) : null;
  if (aa) return answerAsk(req, res, safeDecode(aa[1]), actor);
  if (/^\/api\/(session|decisions)(\/|$)/.test(p)) return send(res, 405, { error: 'method not allowed' });

  if (req.method === 'PUT' || req.method === 'POST') {
    if (!originOk(req)) return send(res, 403, { error: 'cross-origin write refused' });
    // PUT /spec takes a spec up to 256 KB, which JSON escapes can blow up to ~1.5 MiB: its own raw limit, checked first.
    const sp = req.method === 'PUT' ? /^\/api\/tasks\/([^/]+)\/spec$/.exec(p) : null;
    // POST /review-runs takes an answer up to 256 KB: the same 2 MiB raw limit, for this route only.
    const rr = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/review-runs$/.exec(p) : null;
    const body = await readJson(req, sp ? SPEC_MAX_BODY : rr ? REVIEW_RUN_MAX_BODY : MAX_BODY, !!(sp || rr));
    if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have been logged out mid-body
    // Enforce card/project scope strictly per route (matching the exact field each route writes to).
    const scopedCard = tokenCardScope.get(req);
    const scopedProject = tokenProjectScope.get(req);
    if (scopedCard || scopedProject) {
      const pathTarget = extractTokenTarget(p);
      let targetCard = pathTarget.cardId || '';
      let targetProj = pathTarget.projectId || '';
      if (p === '/api/projects') {
        targetCard = '';
        targetProj = typeof body.id === 'string' ? body.id.trim() : '';
      } else if (p === '/api/tasks') {
        targetCard = '';
        targetProj = typeof body.goal === 'string' ? body.goal.trim() : '';
      } else if (p === '/api/nodes') {
        targetCard = '';
        // addGoal uses `id`, addMilestone uses `goal` (or `id` prefix `<goal>.m1`).
        targetProj = typeof body.goal === 'string' && body.goal.trim()
          ? body.goal.trim()
          : (typeof body.id === 'string' ? body.id.trim().split('.')[0] : '');
      } else if (/^\/api\/leases\/(?:acquire|renew|release)$/.test(p)) {
        targetCard = body.kind === 'card' && typeof body.key === 'string' ? body.key.trim() : '';
        targetProj = targetCard && isTaskId(targetCard) ? targetCard.split('.')[0] : '';
      }
      if (scopedCard && targetCard !== scopedCard) {
        return send(res, 403, { error: `token is scoped strictly to card ${scopedCard}`, rule: 'auth', reason: 'scope-denied' });
      }
      if (scopedProject && (!targetProj || targetProj !== scopedProject)) {
        return send(res, 403, { error: `token is scoped strictly to project ${scopedProject}`, rule: 'auth', reason: 'scope-denied' });
      }
    }
    // Run fencing (lib/run-fence.ts): a card write naming a run other than the card's is refused before any route runs.
    const fenced = runFence(req, p, (id) => board.tasks.find((t) => t.id === id));
    if (fenced) return send(res, 409, fenced);

    // Team self-service tokens: POST /api/team/tokens and POST /api/team/tokens/:id/revoke (human session only).
    if (req.method === 'POST' && p === '/api/team/tokens') {
      if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
      const human = requireBoardHuman(req);
      const rawTtl = body.ttl_sec;
      const ttlSec = rawTtl !== undefined && rawTtl !== null && rawTtl !== '' ? Number(rawTtl) : undefined;
      const issued = issueTeamToken(ROOT, {
        ownerMember: human.member,
        agentName: String(body.agent ?? body.agent_name ?? ''),
        scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
        cardScope: body.card_scope ? String(body.card_scope) : undefined,
        projectScope: body.project_scope ? String(body.project_scope) : undefined,
        ttlSec,
        note: body.note ? String(body.note) : undefined,
      });
      const boardUrl = resolveBoardPublicUrl(
        cfg.team.slack.board_url,
        typeof req.headers.host === 'string' ? req.headers.host : undefined,
        Boolean(TLS || (tailscaleProxyReq.has(req) && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https')),
        Number(process.env.DASKS_PORT) || cfg.server.port,
      );
      const connectPrompt = buildAgentConnectPrompt({
        boardUrl,
        token: issued.token,
        actor: issued.record.actor,
        displayActor: issued.record.display_actor,
        projectScope: issued.record.project_scope || undefined,
        cardScope: issued.record.card_scope || undefined,
        expiresAt: issued.record.expires_at,
      });
      return send(res, 201, { ...issued, board_url: boardUrl, connect_prompt: connectPrompt });
    }
    const trv = req.method === 'POST' ? /^\/api\/team\/tokens\/([0-9a-f]{8})\/revoke$/.exec(p) : null;
    if (trv) {
      if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
      const human = requireBoardHuman(req);
      const { rec, disconnected } = revokeTokenAndDisconnect(trv[1], human.member, isOwner(human.member, cfg.team));
      return send(res, 200, { ...rec, disconnected });
    }

    // Team project proposal & Owner approval (data/goals/<id>.yaml SSOT).
    if (req.method === 'POST' && p === '/api/projects') {
      const proj = proposeProject(ROOT, body as any, actor, cfg.team, new Date(), tokenOwnerMember.get(req));
      reloadAfterWrite();
      if (TEAM_MODE && proj.lifecycle === 'proposed') slackBridge.enqueueProjectProposed(proj);
      return send(res, 201, { ok: true, project: proj });
    }
    const pa = req.method === 'POST' ? /^\/api\/projects\/([^/]+)\/(approve|archive)$/.exec(p) : null;
    if (pa) {
      const projId = safeDecode(pa[1]);
      const human = requireBoardHuman(req);
      const who = TEAM_MODE ? human.member : 'user';
      if (pa[2] === 'approve') {
        const out = approveProjectUnified(projId, who, 'web', human.sidHash, {
          expectedVersion: versionOf(body.expected_version),
          expectedScopeHash: body.expected_scope_hash ? String(body.expected_scope_hash) : undefined,
          slackChannel: body.slack_channel !== undefined ? String(body.slack_channel) : undefined,
          comment: body.comment ? String(body.comment) : undefined,
        });
        return send(res, 200, { ok: true, ...out });
      }
      const out = archiveProjectUnified(projId, who, 'web', human.sidHash, {
        reason: body.reason ? String(body.reason) : undefined,
        expectedVersion: versionOf(body.expected_version),
      });
      return send(res, 200, { ok: true, ...out });
    }

    // Structured verification evidence: POST /api/tasks/:id/evidence.
    const evp = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/evidence$/.exec(p) : null;
    if (evp) {
      const id = safeDecode(evp[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      const bundle = writeEvidence(ROOT, id, {
        ci_sha: body.ci_sha !== undefined ? String(body.ci_sha) : undefined,
        checks: body.checks,
        artifacts: body.artifacts,
        summary: body.summary !== undefined ? String(body.summary) : undefined,
        expected_version: versionOf(body.expected_version),
        lease_id: body.lease_id !== undefined ? String(body.lease_id) : undefined,
      }, actor);
      reloadAfterWrite();
      const card = readTask(ROOT, id);
      if (TEAM_MODE && (card.status === 'review' || card.status === 'blocked-on-user')) {
        slackBridge.enqueueCardAttention(card, bundle);
      }
      return send(res, 200, { card: id, evidence: bundle });
    }

    // Slack channel sync consent routes (official projects only).
    if (req.method === 'POST' && p === '/api/slack/syncs') {
      const human = requireBoardHuman(req);
      const who = TEAM_MODE ? human.member : 'user';
      const projectId = String(body.project_id ?? '').trim();
      const slackChannel = String(body.slack_channel ?? '').trim();
      assertOfficialForSharedResource(ROOT, projectId, 'Slack channel sync', cfg.team);
      const row = requestChannelSync(ROOT, projectId, slackChannel, who);
      return send(res, 201, { sync: row, accept_command: `/dask sync accept ${row.id}` });
    }
    const ssyn = req.method === 'POST' ? /^\/api\/slack\/syncs\/(syn_[0-9a-f]{8})\/(accept|stop)$/.exec(p) : null;
    if (ssyn) {
      const human = requireBoardHuman(req);
      const who = TEAM_MODE ? human.member : 'user';
      if (ssyn[2] === 'accept') {
        // Channel consent MUST originate from inside the target Slack channel via `/dask sync accept <syn_id>`, never Web.
        return send(res, 403, { error: 'channel consent must be granted inside the target Slack channel via `/dask sync accept <syn_id>`', rule: 'slack_channel_consent_required' });
      }
      const row = pauseChannelSync(ROOT, ssyn[1], body.reason ? String(body.reason) : `stopped by ${who}`);
      return send(res, 200, { sync: row });
    }

    // Phase 2 Cloud Delegate: POST /api/tasks/:id/delegate (human-only, official projects only, single-use card-scoped token + lease fencing).
    const delStart = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/delegate$/.exec(p) : null;
    if (delStart) {
      if (!TEAM_MODE || !cfg.team.delegates.enabled) {
        return send(res, 403, { error: 'cloud delegates are disabled on this board (enable team.delegates.enabled)', rule: 'delegates_disabled' });
      }
      const human = requireBoardHuman(req);
      const id = safeDecode(delStart[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const card = readTask(ROOT, id);
      if (isClosedStatus(card.status)) return send(res, 409, { error: `cannot delegate closed card ${id} (${card.status})` });
      const proj = assertOfficialForSharedResource(ROOT, card.goal, 'cloud delegate', cfg.team);
      // Unconditionally verify a signed Owner approval record in approvals.jsonl matching the project's live scope (including repo).
      const ledgerKey = humanSecrets()?.ledgerKey;
      if (!ledgerKey) return send(res, 503, { error: 'approvals ledger unavailable; cannot verify project approval for cloud delegate' });
      if (!proj.approval_id) {
        return send(res, 409, { error: `project "${proj.id}" lacks a signed approval_id; an Owner of Dasks must approve it before cloud delegation`, rule: 'approval_required' });
      }
      const wantHash = sha256(projectPromoteScope(proj));
      const approved = verifyApprovalsLedger(APPROVALS_LEDGER, ledgerKey, approvalsHead())
        .find((e) => approvalEntryId(e) === proj.approval_id && e.target_type === 'project_promote' && e.target_id === proj.id);
      if (!approved || approved.scope_hash !== wantHash) {
        return send(res, 409, { error: `project "${proj.id}" approval scope no longer matches current project metadata; Owner re-approval required`, rule: 'approval_scope_mismatch' });
      }
      const providerId = String(body.provider ?? '').trim();
      const provider = cfg.team.delegates.providers[providerId];
      if (!provider) {
        return send(res, 400, { error: `unknown delegate provider "${providerId}"`, providers: listDelegateProviders(cfg.team).map((x) => x.id) });
      }
      for (const stale of sweepExpiredDelegateRuns(ROOT)) {
        cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
      }
      checkDelegateQuotas(ROOT, human.member, cfg.team);
      const ttlS = provider.ttl_s ?? 1800;
      const runHex = randomBytes(6).toString('hex');
      const runId = `del_${runHex}`;
      const label = runHex.slice(0, 8);
      const issued = issueTeamToken(ROOT, {
        ownerMember: human.member,
        agentName: providerId,
        scopes: ['read', 'write', 'delegate'],
        cardScope: id,
        projectScope: card.goal,
        ttlSec: ttlS,
        note: `cloud delegate ${runId} for ${id}`,
      });
      const delActor = `${issued.record.actor}@${label}`;
      let leaseId = '';
      try {
        const leaseRes = acquireLease(ROOT, { kind: 'card', key: id, holder: delActor, ttl_s: ttlS });
        leaseId = leaseRes.lease.lease_id;
      } catch (e: any) {
        try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
        throw e;
      }
      const promptText = String(body.prompt ?? '').trim();
      const run = createDelegateRun(ROOT, {
        id: runId,
        cardId: id,
        goal: card.goal,
        provider: providerId,
        providerLabel: provider.label || providerId,
        requestedBy: human.member,
        actor: delActor,
        leaseId,
        tokenId: issued.record.id,
        prompt: promptText,
        expiresMs: Date.now() + ttlS * 1000,
      });
      try {
        updateTask(ROOT, id, { status: 'doing' }, delActor, {
          claim: { op: 'claim', who: delActor, force: body.force === true },
          appendNote: `cloud delegate ${runId} (${provider.label || providerId}) requested by ${human.member}`,
        });
        reloadAfterWrite();
      } catch (e) {
        try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
        try { releaseLease(ROOT, { kind: 'card', key: id, holder: delActor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
        updateDelegateRun(ROOT, runId, { status: 'failed', error: (e as Error).message }, Date.now(), ['queued']);
        throw e;
      }
      const baseUrl = (cfg.team.delegates.callback_base_url || cfg.team.slack.board_url || `${SCHEME}://127.0.0.1:${Number(process.env.DASKS_PORT) || cfg.server.port}`).replace(/\/+$/, '');
      try {
        const ack = await dispatchDelegateRun(providerId, provider, {
          event: 'delegate.start',
          run_id: runId,
          card_id: id,
          goal: card.goal,
          title: card.title,
          repo: proj.repo || '',
          prompt: promptText,
          requested_by: human.member,
          actor: delActor,
          display_actor: displayActor(delActor),
          lease_id: leaseId,
          token: issued.token,
          callback_url: `${baseUrl}/api/delegates/${runId}/callback`,
          board_url: baseUrl,
          expires_at: issued.record.expires_at || new Date(Date.now() + ttlS * 1000).toISOString(),
        });
        // Conditional transition: never overwrite a terminal status if the runner completed/cancelled before dispatch returned.
        const updated = updateDelegateRun(ROOT, runId, { status: 'running', external_ref: ack.external_ref }, Date.now(), ['queued']) ?? run;
        return send(res, 201, { run: updated });
      } catch (e: any) {
        try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
        try { releaseLease(ROOT, { kind: 'card', key: id, holder: delActor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
        try { updateTask(ROOT, id, {}, delActor, { claim: { op: 'release', who: delActor }, appendNote: `cloud delegate ${runId} dispatch failed` }); reloadAfterWrite(); } catch { /* ignore */ }
        updateDelegateRun(ROOT, runId, { status: 'failed', error: e?.message || 'dispatch failed' }, Date.now(), ['queued', 'running']);
        throw e;
      }
    }

    // Cancel an active cloud delegate run: POST /api/delegates/:runId/cancel (requester or Owner).
    const delCancel = req.method === 'POST' ? /^\/api\/delegates\/(del_[0-9a-f]{12})\/cancel$/.exec(p) : null;
    if (delCancel) {
      const human = requireBoardHuman(req);
      const run = readDelegateRun(ROOT, delCancel[1]);
      if (!run) return send(res, 404, { error: 'delegate run not found' });
      if (run.requested_by !== human.member && !isOwner(human.member, cfg.team)) {
        return send(res, 403, { error: 'only the requester or an Owner of Dasks may cancel a delegate run' });
      }
      if (!ACTIVE_DELEGATE_STATUSES.has(run.status)) {
        return send(res, 200, { run, already_finished: true });
      }
      cleanupDelegateRun(run, `cancelled cloud delegate ${run.id} by ${human.member}`);
      const updated = updateDelegateRun(ROOT, run.id, { status: 'cancelled', error: `cancelled by ${human.member}` }, Date.now(), ['queued', 'running']) ?? run;
      const provider = cfg.team.delegates.providers[run.provider];
      if (provider) void notifyDelegateCancel(run.provider, provider, updated, human.member);
      return send(res, 200, { run: updated });
    }
    // PUT /api/tasks/:id/spec {text, expected_spec_version, note?}: shape 400 → task 404 → size 413 → version 409 →
    // contract 422 → a new version.
    if (sp) {
      const id = safeDecode(sp[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!rawActor(req)) return send(res, 400, { error: 'a spec write must name its writer (X-Dasks-Actor)' });
      const put = parseSpecPut(body);
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      assertSpecSize(put.text);
      specIndexGuard(res)();
      const out = writeSpec(ROOT, id, put, actor);
      reloadAfterWrite(); // the task's spec fields may have changed in the same commit
      return send(res, 200, out);
    }
    const leaseOp = req.method === 'POST' ? /^\/api\/leases\/(acquire|renew|release)$/.exec(p) : null;
    if (leaseOp) {
      let leaseActor = '';
      let isHuman = false;
      let isOwnerHuman = false;
      if (isHumanActor(actor)) {
        leaseActor = actor;
        isHuman = true;
        isOwnerHuman = isOwner(actor, cfg.team);
      } else {
        const proved = tokenActor.get(req);
        if (proved !== undefined) {
          leaseActor = proved;
        } else {
          const raw = req.headers['x-dasks-actor'];
          const header = typeof raw === 'string' && raw.trim() ? raw.trim() : Array.isArray(raw) ? raw.join(', ') : undefined;
          const bearer = bearerOf(req);
          const tr = TEAM_MODE ? checkTeamToken(ROOT, bearer, { requestedActor: header, requiredScope: 'write' }) : null;
          if (tr?.ok) {
            leaseActor = tr.actor;
          } else {
            const r = checkToken(bearer, header, tokenStore);
            if (!r.ok) return send(res, AUTH_STATUS[r.reason], { error: AUTH_ERROR[r.reason], rule: 'auth', reason: r.reason });
            if (remoteReq.has(req) && !r.machine) return send(res, 403, { error: AUTH_ERROR['not-machine'], rule: 'auth', reason: 'not-machine' });
            noteTokenUse(r.id);
            leaseActor = r.actor;
          }
        }
      }
      const holder = body.holder !== undefined && body.holder !== null && body.holder !== '' ? body.holder : leaseActor;
      if ((!isHuman || (TEAM_MODE && !isOwnerHuman)) && holder !== leaseActor) return send(res, 403, { error: 'holder must match authenticated actor' });
      const op = leaseOp[1];
      if (op === 'acquire') return send(res, 200, acquireLease(ROOT, { kind: body.kind, key: body.key, holder, ttl_s: body.ttl_s, meta: body.meta }));
      if (op === 'renew') return send(res, 200, renewLease(ROOT, { kind: body.kind, key: body.key, holder, lease_id: body.lease_id, ttl_s: body.ttl_s }));
      const force = body.force === true;
      if (force && (!isHuman || (TEAM_MODE && !isOwnerHuman))) return send(res, 403, { error: TEAM_MODE ? 'force release requires an Owner of Dasks' : 'force release requires human session' });
      return send(res, 200, releaseLease(ROOT, { kind: body.kind, key: body.key, holder, lease_id: body.lease_id, force }));
    }
    // POST /api/tasks/:id/review-runs: id/actor 400 → shape 400/413 → task 404 → pass rules 409 (under the lock) → one
    // commit appending the row. No claim check: the reviewing session may not be the claimant.
    if (rr) {
      const id = safeDecode(rr[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!rawActor(req)) return send(res, 400, { error: 'a review run must name its writer (X-Dasks-Actor)' });
      const provenMode = resolveRunnerConfig(ROOT).proven_review_mode;
      const row = parseReviewRun(body, { provenMode });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      return send(res, 201, { card: id, row: appendReviewRun(ROOT, id, row, actor, new Date(), { families: cfg.families, claimedBy: board.tasks.find((t) => t.id === id)?.claimed_by, machine: tokenMachine.get(req) ?? '' }) });
    }
    // POST /api/tasks/:id/live: the runner's live window update (agent token, like every agent write); SSE `live` tells
    // open pages to read it. Nothing is written to data/.
    const lw = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/live$/.exec(p) : null;
    if (lw) {
      const id = safeDecode(lw[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!rawActor(req)) return send(res, 400, { error: 'a live update must name its writer (X-Dasks-Actor)' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      const w = liveWindows.update(id, body, actor);
      if (!w.stale) {
        const now = Date.now();
        const cardGoal = id.split('.')[0];
        const msg = `event: live\ndata: ${JSON.stringify({ card: id })}\n\n`;
        for (const c of [...clients]) {
          const entry = sseEntryByRes.get(c);
          if (entry?.expiresMs && now >= entry.expiresMs) { entry.expire(); continue; }
          if (entry?.tokenId) {
            const live = teamListenerAlive(entry.tokenId, now);
            if (live === 'revoked') { disconnectTokenListeners(entry.tokenId); continue; }
            if (live === 'expired') { entry.expire(); continue; }
            if (entry.cardScope && entry.cardScope !== id) continue;
            if (entry.projectScope && entry.projectScope !== cardGoal) continue;
          }
          try { c.write(msg); } catch { clients.delete(c); }
        }
      }
      return send(res, 200, w);
    }
    // Check items: POST …/items/seed {expected_version?} and POST …/items/<n> {state, result?,
    // evidence?, host?, expected_version?}. Shape 400 → task 404 → store 500 → item 404 → version 409. Never touches the task.
    const iw = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/items\/([^/]+)$/.exec(p) : null;
    if (iw) {
      const id = safeDecode(iw[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      const which = safeDecode(iw[2]);
      return send(res, 200, which === 'seed' ? seedItems(ROOT, id, body, actor) : reportItem(ROOT, id, which, body, actor));
    }
    // PUT (or POST, for clients that only POST) /api/views/<app>: the whole view {title?, tagline?, structure?, widgets},
    // optional expected_version. POST /api/views/<app>/structure {structure, expected_version?} changes only the structure.
    const v = /^\/api\/views\/([^/]+?)(\/structure)?$/.exec(p);
    if (v) {
      const app = safeDecode(v[1]);
      const { expected_version, ...view } = body;
      const ev = versionOf(expected_version);
      if (v[2] && Object.keys(view).some((k) => k !== 'structure')) return send(res, 400, { error: 'structure takes {structure, expected_version?}' });
      const out = writeView(ROOT, app, view, actor, { expectedVersion: ev, structureOnly: !!v[2] });
      reloadAfterWrite();
      return send(res, 200, { ...out, url: `/p/${app}` });
    }
    if (req.method === 'PUT') return send(res, 405, { error: 'PUT is only for /api/views/<app> and /api/tasks/<id>/spec' });
    // Ideas: POST /api/ideas/<app> adds one; POST /api/ideas/<app>/<id> edits it; POST …/<id>/promote makes it a task.
    const ia = /^\/api\/ideas\/([^/]+)(?:\/([^/]+)(\/promote)?)?$/.exec(p);
    if (ia) {
      const app = safeDecode(ia[1]);
      const { expected_version, ...fields } = body;
      const ev = versionOf(expected_version);
      if (!ia[2]) {
        if (ev !== undefined) return send(res, 400, { error: 'adding an idea takes no expected_version' });
        const idea = addIdea(ROOT, app, fields, actor);
        reloadAfterWrite();
        return send(res, 201, idea);
      }
      const id = safeDecode(ia[2]);
      const out = ia[3] ? promoteIdea(ROOT, app, id, fields, actor, { expectedVersion: ev }) : updateIdea(ROOT, app, id, fields, actor, { expectedVersion: ev });
      reloadAfterWrite();
      return send(res, ia[3] ? 201 : 200, ia[3] ? { ...out, task: publicTask((out as any).task) } : out);
    }
    // Lessons: POST /api/lessons/<app> adds one; POST /api/lessons/<app>/<id> edits it;
    // POST /api/lessons/<app>/<id>/promote-guardrail creates a deterministic lint/CI guardrail card.
    const la = /^\/api\/lessons\/([^/]+)(?:\/([^/]+)(\/promote-guardrail)?)?$/.exec(p);
    if (la) {
      const app = safeDecode(la[1]);
      const { expected_version, ...fields } = body;
      const ev = versionOf(expected_version);
      if (!la[2]) {
        if (ev !== undefined) return send(res, 400, { error: 'adding a lesson takes no expected_version' });
        const lesson = addLesson(ROOT, app, fields, actor);
        reloadAfterWrite();
        return send(res, 201, lesson);
      }
      if (la[3]) {
        const task = promoteLessonToGuardrail(ROOT, app, safeDecode(la[2]), actor, { owner: body.owner ? String(body.owner) : undefined });
        reloadAfterWrite();
        return send(res, 201, { task: publicTask(task) });
      }
      const out = updateLesson(ROOT, app, safeDecode(la[2]), fields, actor, { expectedVersion: ev });
      reloadAfterWrite();
      return send(res, 200, out);
    }
    if (p === '/api/backup/now') {
      if (!cfg.backup.remote) return send(res, 409, { error: 'backup.remote is not set in config.json (docs/upgrade.md)' });
      const st = await backup.tick(true);
      return send(res, st.failures ? 502 : 200, { remote: remoteShown(cfg.backup.remote), every_min: cfg.backup.every_min, ...st, ...backupNow() });
    }
    if (p === '/api/fleet/heartbeat') {
      const h = parseHeartbeat(body);
      const m = tokenMachine.get(req);
      if (m && m !== h.machine) return send(res, 403, { error: `this token belongs to machine ${m}, not ${h.machine}` });
      if (!/^runner@/.test(actor) || actor !== `runner@${h.machine}`) return send(res, 400, { error: `a heartbeat comes from runner@${h.machine}` });
      return send(res, 200, fleet.beat(h, actor));
    }
    // Does the caller hold the live lease under this id? `dask captain-merge` asks before it checks and again right
    // before it merges.
    if (p === '/api/captain/lease/check') {
      const { lease_id } = parseLeaseCheck(body);
      const l = lease.current();
      if (!lease.holds(actor, lease_id)) return send(res, 409, { error: `${actor} does not hold the live captain lease under that id${l ? ` (held by ${l.holder})` : ' (none now)'}`, rule: 'captain-lease', holder: l?.holder ?? '' });
      return send(res, 200, { ok: true, holder: l!.holder, expires_at: l!.expires_at });
    }
    if (p === '/api/captain/lease' || p === '/api/captain/lease/release') {
      if (isHumanActor(actor) || !rawActor(req)) return send(res, 400, { error: 'the captain lease is taken by an agent (X-Dasks-Actor)' });
      const { holder, ttl_sec, lease_id } = parseLease(body);
      if (p.endsWith('/release')) { lease.release(String(lease_id ?? '')); return send(res, 200, { ok: true }); }
      if (holder !== undefined && holder !== actor) return send(res, 403, { error: `holder must be the caller (${actor})` });
      const ttl = ttl_sec === undefined ? cfg.captain.lease_sec : Number(ttl_sec);
      if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) return send(res, 400, { error: 'ttl_sec must be 10-3600' });
      return send(res, 200, { ...lease.take(actor, ttl, lease_id), now: new Date().toISOString() }); // now: the board's clock, for the time left
    }
    if (p === '/api/captain/chat') {
      const msg = parseChat(body, isHumanActor(actor));
      // An agent writes only as the lease holder and with the live lease id: the holder's name alone is not enough,
      // since every session on that machine may use it.
      if (!isHumanActor(actor) && !lease.holds(actor, msg.lease_id)) {
        const l = lease.current();
        return send(res, 403, { error: `only the captain (the lease holder${l ? `: ${l.holder}` : ', none now'}, with its lease_id) and the logged-in human write here`, rule: 'captain-lease' });
      }
      return send(res, 201, chat.post(actor, msg.text));
    }
    if (p === '/api/tasks') {
      const { opts, rest } = writeOpts(body);
      // force: true skips the near-duplicate check (never the limit); it is not stored on the task.
      const { force, ...fields } = rest;
      if (force !== undefined && typeof force !== 'boolean') return send(res, 400, { error: 'force must be true or false' });
      const copts: CreateOpts = { context: opts.context, exempt: opts.exempt, warnings: opts.warnings, intake: cfg.intake, force: force === true };
      const made = createTaskOrIdea(ROOT, fields, actor, new Date(), copts);
      // Over the goal's todo limit: no task, the create is an idea of the goal (202).
      if ('intake' in made) {
        res.setHeader('X-Dasks-Intake', `idea:${made.idea.id}`);
        reloadAfterWrite();
        return send(res, 202, made);
      }
      const t = made;
      const cw = copts.replayed ? null : cardCriterionWarning(t, board.goals);
      if (cw) opts.warnings!.push(cw);
      // A retry of a recent identical create: 200 with the first task.
      if (copts.replayed) res.setHeader('X-Dasks-Replayed', t.id);
      else reloadAfterWrite();
      setWarningHeader(opts.warnings!, res);
      return send(res, copts.replayed ? 200 : 201, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
    }
    // User decisions: POST /api/asks/preview {ask} renders the shape (and the spec's ## Conflicts section), writes nothing;
    // POST /api/asks/<card> {ask} flags one decision (agents only; the card goes to blocked-on-user).
    if (req.method === 'POST' && p === '/api/asks/preview') {
      const errs = validateAsk(body);
      if (errs.length) return send(res, 400, { error: `not the decision shape: ${errs.join('; ')}`, reasons: errs });
      return send(res, 200, { text: askText(pickAsk(body)), section: conflictsSection([pickAsk(body)]) });
    }
    const ak = req.method === 'POST' ? /^\/api\/asks\/([^/]+)$/.exec(p) : null;
    if (ak) {
      const id = safeDecode(ak[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (isHumanActor(actor)) return send(res, 403, { error: 'agents ask the user; the human answers in the queue (/asks)' });
      const who = rawActor(req);
      if (!who) return send(res, 400, { error: 'a decision request must name its writer (X-Dasks-Actor)' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      // Hands-off mode: a build-stage card's ask is kept as a card note unless it is a taste pick or a person-only matter.
      const asked = validateAsk(body).length ? null : pickAsk(body);
      if (asked && handsOffOn(ROOT) && asked.kind !== 'taste' && !personOnly(JSON.stringify(asked)) && buildStage(readTask(ROOT, id))) {
        let note = '';
        const task = withRepoLock(ROOT, () => {
          const cur = readTask(ROOT, id);
          note = handsOffNote(cur, asked.wants);
          // A routed ask never clears a question the card already carries (it may be a person-only one).
          const move: Record<string, string> = handsOffMove(cur, cardOwner(cur));
          if ((cur.needs_user ?? '').trim()) delete move.needs_user;
          return updateTask(ROOT, id, move, who, { appendNote: note, warnings: [] });
        });
        reloadAfterWrite();
        return send(res, 200, { routed: 'note', note, task: publicTask(task) });
      }
      const out = createAsk(ROOT, id, body, who);
      reloadAfterWrite();
      return send(res, 201, { ask: out.ask, text: out.text, section: conflictsSection([out.ask]), task: publicTask(out.task) });
    }
    const aw = alarmWrite(req.method, p, body, actor, alarmCtx, runOf(req));
    if (aw) return send(res, aw.status, aw.body);
    const mp = /^\/api\/tasks\/([^/]+)\/messages$/.exec(p);
    if (mp) {
      const id = safeDecode(mp[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
      const who = isHumanActor(actor) ? actor : rawActor(req);
      const out = postMessage(ROOT, id, body, who);
      if (TEAM_MODE && !out.duplicate) {
        const card = board.tasks.find((x) => x.id === id);
        if (card) slackBridge.enqueueCardReply(id, card.goal, who, String(body.text || ''));
      }
      return send(res, out.duplicate ? 200 : 201, { ...out.message, duplicate: out.duplicate });
    }
    const resetRoute = /^\/api\/tasks\/([^/]+)\/reset-attempts$/.exec(p);
    if (resetRoute) {
      const { opts, rest } = writeOpts(body, req);
      const { reason } = parseResetAttempts(rest);
      const rid = safeDecode(resetRoute[1]);
      const t = withRepoLock(ROOT, () => resetAttempts(ROOT, rid, reason, actor, { ...opts, ...(isHumanActor(actor) && !TEAM_MODE ? { statusGate: (cur: Task) => receiptFirst(cur) } : {}) }));
      reloadAfterWrite();
      return send(res, 200, publicTask(t));
    }
    const jobRoute = /^\/api\/jobs\/([^/]+)\/outcome$/.exec(p);
    if (jobRoute) {
      const out = recordJobOutcome(ROOT, safeDecode(jobRoute[1]), body, actor);
      reloadAfterWrite();
      return send(res, 200, out);
    }
    const outcomeRoute = /^\/api\/tasks\/([^/]+)\/(outcome|outcome-or-fail)$/.exec(p);
    if (outcomeRoute) {
      const id = safeDecode(outcomeRoute[1]);
      assertCardLeaseAllowsWrite(req, id, actor, body);
      const missing = outcomeRoute[2] === 'outcome-or-fail';
      const input = missing ? parseOutcomeOrFail(body) : body;
      const { opts } = writeOpts(body, req);
      const t = recordOutcome(ROOT, id, input, actor, opts, missing);
      reloadAfterWrite();
      setWarningHeader(opts.warnings!, res);
      return send(res, 200, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
    }
    // Spec review, block and unblock: a named writer, exact bodies, the updated task back.
    const ss = /^\/api\/tasks\/([^/]+)\/spec\/(review|block|unblock)$/.exec(p);
    if (ss) {
      const id = safeDecode(ss[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      if (!rawActor(req)) return send(res, 400, { error: `a spec ${ss[2]} must name its writer (X-Dasks-Actor)` });
      const gate = specIndexGuard(res);
      const t = ss[2] === 'review' ? reviewSpec(ROOT, id, body, actor, cfg.families, new Date(), gate) : ss[2] === 'block' ? blockSpec(ROOT, id, body, actor, new Date(), gate) : unblockSpec(ROOT, id, body, actor, new Date(), gate);
      reloadAfterWrite();
      return send(res, 200, publicTask(t));
    }
    const c = /^\/api\/tasks\/([^/]+)\/(claim|release|finish)$/.exec(p);
    if (c) {
      const id = safeDecode(c[1]); taskOrThrow(id);
      const { opts, rest } = writeOpts(body, req);
      const op = c[2] as 'claim' | 'release' | 'finish';
      const { who, force, note, result, pr, pr_summary, status, summary, run_id, exclusive_touches } = parseCardAction(op, rest);
      const leaseId = typeof body.lease_id === 'string' && body.lease_id.trim() ? body.lease_id.trim() : '';
      let fields: Record<string, unknown> = {};
      if (op === 'finish') {
        // No status given: a PR goes to review; a result with a log or RESULT.md path is done; anything else needs a reviewer.
        // (gates: warn keeps done as the default, so a finish without a PR is not pushed into review and its context rule.)
        const st = status ?? (pr ? 'review' : taskEvidence({ pr: '', result: result! }) || loadConfig(ROOT).gates !== 'enforce' ? 'done' : 'review');
        fields = { result, status: st };
        if (pr !== undefined) fields.pr = pr;
        if (pr_summary !== undefined) fields.pr_summary = pr_summary;
        opts.action = 'finish';
        opts.holderOnly = { force: bool(force) };
      } else {
        opts.claim = { op, who: whoOf(who, actor, req), force: bool(force), ...(run_id ? { runId: run_id.trim() } : {}) };
        opts.action = c[2];
        // A doing card with a PR link: read whether the PR is open and ready (not a draft) before the lock; updateTask
        // sends it to review only while the card still links that PR. Any doubt leaves it going to todo.
        if (op === 'release') {
          opts.claim.prReady = await releasePr(board.tasks.find((t) => t.id === id));
          if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have ended during the PR read
        }
      }
      // The handoff summary (≤5 lines) rides along with a finish or a release: the next agent reads it first.
      if (summary !== undefined) fields.summary = summary;
      opts.appendNote = note;
      if (isHumanActor(actor) && !TEAM_MODE) opts.statusGate = needsReceipt;
      opts.specGate = specIndexGuard(res); // updateTask calls it under the lock, after the task is read (claims only)
      let beside: { id: string; touches: string[] }[] | undefined;   // claimed doing cards in the same repo (code map warnings)
      let overlaps: { id: string; claimed_by: string; display_actor: string; touches: string[] }[] = [];
      const t = withRepoLock(ROOT, () => {
        // Active card lease fencing applies to claim, release, and finish (even with force=true for non-human agents).
        assertCardLeaseAllowsWrite(req, id, actor, body);
        if (c[2] === 'finish') {
          if (leaseId) assertLeaseHeld(ROOT, 'card', id, actor, leaseId);
          opts.appendNote = unparkWrite(id, fields, actor, note, `${result ?? ''} ${note ?? ''}`, opts);
        }
        if (exclusive_touches === true) {
          const key = repoKey(readTask(ROOT, id).goal, cfg.projects, board.goals);
          const peers = board.tasks.filter((t) => t.id !== id && repoKey(t.goal, cfg.projects, board.goals) === key).map((t) => readTask(ROOT, t.id));
          beside = assertTouchesFree(ROOT, readTask(ROOT, id), peers, cfg.projects);
        } else if (TEAM_MODE && op === 'claim') {
          const curCard = readTask(ROOT, id);
          const key = repoKey(curCard.goal, cfg.projects, board.goals);
          const peers = board.tasks.filter((t) => t.id !== id && repoKey(t.goal, cfg.projects, board.goals) === key).map((t) => readTask(ROOT, t.id));
          overlaps = findTouchesOverlaps(ROOT, curCard, peers, cfg.projects, board.goals);
          for (const hit of overlaps) {
            opts.warnings!.push(`touches overlap with ${hit.id} (${hit.display_actor})`);
          }
        }
        return updateTask(ROOT, id, fields, actor, opts);
      });
      reloadAfterWrite();
      if (TEAM_MODE && overlaps.length) {
        const cols = boardCollisions(ROOT, board.tasks, cfg.projects, board.goals).filter((x) => x.a.id === id || x.b.id === id);
        for (const col of cols) slackBridge.enqueueCollisionAlert(col);
      }
      if (TEAM_MODE && op === 'finish' && (t.status === 'review' || t.status === 'blocked-on-user')) {
        slackBridge.enqueueCardAttention(t, readEvidence(ROOT, t.id));
      }
      setWarningHeader(opts.warnings!, res);
      return send(res, 200, { ...publicTask(t), warnings: opts.warnings, ...(beside ? { beside } : {}), ...(overlaps.length ? { overlaps } : {}) });
    }
    if (/^\/api\/tasks\/[^/]+\/spec$/.test(p)) return send(res, 405, { error: `${req.method} is not allowed on a spec: GET reads it, PUT stores a new version` });
    const m = /^\/api\/tasks\/([^/]+)$/.exec(p);
    if (m) {
      const id = safeDecode(m[1]);
      if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
      assertCardLeaseAllowsWrite(req, id, actor, body);
      const { opts, rest } = writeOpts(body, req);
      const { if_status, body: newBody, note, append_block, housekeeping, reopen, job_end, push, sweep, fields } = parseTaskPatch(rest);
      // status → doing takes the card like a claim: updateTask runs the same spec-index guard under the lock.
      opts.specGate = specIndexGuard(res);
      // job_end (a runner's finish): the run's outcome is the one status change of a job end. If it is already
      // recorded the close keeps the status; otherwise this write moves the card and leaves a marker so a late outcome
      // for the same run does not move it again.
      let statusKept = false; // a job_end close whose status is kept: hands-off must not move the card either
      let prevDonePr = '';
      const t = withRepoLock(ROOT, () => {
        if (TEAM_MODE && bool(reopen)) {
          try {
            const before = readTask(ROOT, id);
            if (before.status === 'done' && before.pr) prevDonePr = before.pr;
          } catch { /* handled by updateTask */ }
        }
        if (job_end !== undefined) {
          const cur = readTask(ROOT, id);
          if (cur.run_id === job_end.trim()) {
            const marker = jobEndRel(id, cur.run_id!, Number(cur.attempt));
            if (runOutcome(ROOT, cur) || boardFiles.existsSync(path.join(ROOT, marker))) {
              // The run's job end already moved the card (its outcome, or an earlier close): a replayed close keeps the status.
              delete fields.status; opts.context = undefined; statusKept = true;
              opts.warnings!.push('status kept: this run\'s outcome or an earlier close already moved the card');
            } else if (fields.status !== undefined && fields.status !== cur.status) {
              opts.extraFiles = [{ rel: marker, content: JSON.stringify({ id, run_id: cur.run_id, attempt: Number(cur.attempt), from: cur.status, to: fields.status, actor }) + '\n' }];
            }
          } else {
            // An older run's close (or one for a card with no run): it must not move the current run's card. The note,
            // result and PR still land; the status and its context block do not.
            delete fields.status; opts.context = undefined; statusKept = true;
            opts.warnings!.push('status kept: job_end is for an older run');
          }
        }
        const appendNote = unparkWrite(id, fields, actor, note, `${String(fields.needs_user ?? '')} ${note ?? ''}`, opts, sweep, statusKept);
        askRuleWrite(id, fields, actor, opts);
        return updateTask(ROOT, id, fields, actor, { ...opts, ifStatus: if_status, body: newBody, appendNote, appendBlock: append_block, housekeeping: bool(housekeeping), reopen: bool(reopen), push, ...(isHumanActor(actor) && !TEAM_MODE ? { statusGate: needsReceipt } : {}) });
      });
      reloadAfterWrite();
      if (TEAM_MODE && prevDonePr && /\brevert(ed|ing|s)?\b/i.test(String(note || ''))) {
        slackBridge.enqueueRevertGuardrail(t.goal, prevDonePr, `${t.id}: ${String(note).slice(0, 160)}`);
      }
      setWarningHeader(opts.warnings!, res);
      return send(res, 200, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
    }
    // A new project (goal) with its first milestone, and a new milestone of a goal (docs/api.md).
    if (p === '/api/nodes') {
      const r = addGoal(ROOT, body, actor, cfg.milestones.criteria, tokenOwnerMember.get(req));
      reloadAfterWrite();
      return send(res, 201, { ok: true, ...r });
    }
    const nm = /^\/api\/nodes\/([^/]+)\/milestones$/.exec(p);
    if (nm) {
      const r = addMilestone(ROOT, safeDecode(nm[1]), body, actor, cfg.milestones.criteria);
      reloadAfterWrite();
      return send(res, 201, { ok: true, ...r });
    }
    const n = /^\/api\/nodes\/([^/]+)$/.exec(p);
    if (n) {
      const id = safeDecode(n[1]);
      const { expected_title, if_missing, expected, patch } = parseNodePatch(body);
      let criteria_warnings: string[] = [];
      updateNode(ROOT, id, patch, actor, { expectedTitle: expected_title, ifMissing: bool(if_missing), expected,
        onMilestone: (before, after, sent) => { criteria_warnings = milestoneCriteriaCheck(cfg.milestones.criteria, id, before, after, sent); } });
      reloadAfterWrite();
      return send(res, 200, criteria_warnings.length ? { ok: true, criteria_warnings } : { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }
  if (req.method === 'DELETE') {
    if (!originOk(req)) return send(res, 403, { error: 'cross-origin write refused' });
    const fenced = runFence(req, p, (id) => board.tasks.find((t) => t.id === id)); // run fencing, as for every card write
    if (fenced) return send(res, 409, fenced);
    const r = alarmWrite('DELETE', p, {}, actor, alarmCtx, runOf(req));
    if (r) return send(res, r.status, r.body);
  }
  return send(res, 405, { error: 'method not allowed' });
}

/** API requests slower than this (ms, arrival to the last byte sent) are logged. DASKS_SLOW_REQUEST_MS sets another line. */
const SLOW_REQUEST_MS = (() => { const v = Number(process.env.DASKS_SLOW_REQUEST_MS); return process.env.DASKS_SLOW_REQUEST_MS && Number.isFinite(v) && v >= 0 ? v : 3000; })();
/** Requests that wait on purpose (the live event stream, a message long poll) are never slow. */
const LONG_POLL = /^\/api\/(?:events$|tasks\/[^/]+\/messages\/wait$)/;
/** One stderr line per slow API request: arrival (UTC), method, path (no query: its values can be anything; masked as
 *  the auth log masks it), status and duration. No body is read or logged. */
function watchSlow(req: http.IncomingMessage, res: http.ServerResponse) {
  const p = (req.url || '/').split('?')[0];
  if (!p.startsWith('/api/') || LONG_POLL.test(p)) return;
  const at = new Date(), t0 = performance.now();
  res.once('close', () => {
    const ms = Math.round(performance.now() - t0);
    if (ms >= SLOW_REQUEST_MS) console.error(`slow request: ${at.toISOString()} ${String(req.method).slice(0, 10)} ${logPath(p, '')} ${res.statusCode} ${ms} ms`);
  });
}

function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  watchSlow(req, res);
  handle(req, res).catch((e) => {
    if (sentLater.has(res)) return; // its reply is on the way (send: a large reply's gzip)
    if (res.headersSent) { res.end(); return; }
    if (e instanceof HttpError) {
      // 503 = nothing was written (repo busy, git failing): tell clients when to try again.
      if (e.status === 503) res.setHeader('Retry-After', String((e.data as any)?.retry_after ?? 1));
      return send(res, e.status, { error: e.message, ...(e.data ?? {}) });
    }
    console.error(e);
    send(res, 500, { error: 'internal error' });
  });
}

// ---------- listen ----------
const servers: http.Server[] = [];
let stopping = false;
/** SIGTERM/SIGINT (launchctl kickstart -k, kill): stop accepting, let in-flight requests finish (max 5 s), then exit.
 *  Clients (MCP, dasks CLI) retry refused connections, so a restart costs them a short wait, not an error. */
function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  clearInterval(leaseSweepTimer);
  console.log(`${sig}: draining`);
  for (const c of clients) c.end();
  const finish = () => {
    try { slackBridge.stop(); } catch { /* ignore */ }
    try { closeLeasesDb(ROOT); } catch { /* ignore */ }
    try { closeTeamTokensDb(ROOT); } catch { /* ignore */ }
    try { closeDelegatesDb(ROOT); } catch { /* ignore */ }
    try { closeSyncDb(ROOT); } catch { /* ignore */ }
    if (tailscaleSocketPath) { try { fs.unlinkSync(tailscaleSocketPath); } catch { /* ignore */ } } // not-board: unix socket
    process.exit(0);
  };
  let open = servers.length;
  const done = () => { if (--open <= 0) finish(); };
  for (const s of servers) { s.close(done); s.closeIdleConnections(); }
  if (!servers.length) finish();
  setTimeout(finish, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function listenOn(host: string, port: number, network = false): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    if (!network && !isAllowedBindHost(host)) return reject(new Error(`refusing to bind ${host}`));
    // On the network address every request is remote, except (on a wildcard) one from this Mac's own loopback.
    const handler: http.RequestListener = network ? (req, res) => { if (!(isWildcard(host) && isLoopback(req.socket.remoteAddress ?? ''))) remoteReq.add(req); onRequest(req, res); } : onRequest;
    const s: http.Server = TLS ? https.createServer({ ...TLS, minVersion: 'TLSv1.2' }, handler) : http.createServer(handler);
    s.requestTimeout = 30_000;
    s.headersTimeout = 15_000;
    s.once('error', reject);
    s.listen(port, host, () => { s.off('error', reject); servers.push(s); resolve(s); });
  });
}

let tailscaleSocketPath = '';
function listenUnixProxy(sockPath: string): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 }); // not-board: run/ unix socket
    try { fs.unlinkSync(sockPath); } catch { /* none yet */ } // not-board: run/ unix socket
    const s = http.createServer((req, res) => { tailscaleProxyReq.add(req); onRequest(req, res); });
    s.requestTimeout = 30_000;
    s.headersTimeout = 15_000;
    s.once('error', reject);
    s.listen(sockPath, () => {
      s.off('error', reject);
      try { fs.chmodSync(sockPath, 0o600); } catch { /* best effort */ } // not-board: run/ unix socket
      tailscaleSocketPath = sockPath;
      servers.push(s);
      resolve(s);
    });
  });
}

async function main() {
  const loopback = cfg.server.hosts.find((h) => h === '127.0.0.1') ?? cfg.server.hosts[0];
  // No silent port fallback: workers and the LaunchAgent are configured for server.port. If it is taken, fail loudly;
  // pick another port by setting server.port in config.json (the worker URL follows it).
  const port = Number(process.env.DASKS_PORT) || cfg.server.port;
  const listen = cfg.server.listen;
  if (NETWORK && !isWildcard(listen)) cfg.server.extra_allowed_hosts = [...cfg.server.extra_allowed_hosts, listen.includes(':') ? `[${listen}]` : listen];
  const wire = TLS ? '; TLS' : isLoopback(listen) ? '' : '; PLAIN HTTP: server.allow_plain_http is set, tokens and the passphrase travel in clear';
  if (NETWORK && isWildcard(listen)) await listenOn(listen, port, true);
  else await listenOn(loopback, port);
  setAllowedHosts(port);
  if (!(NETWORK && isWildcard(listen))) console.log(`dasks listening on ${SCHEME}://${loopback}:${port}`);
  if (TEAM_MODE && cfg.team.tailscale_host) {
    const sock = cfg.team.tailscale_socket ? expandHome(cfg.team.tailscale_socket) : path.join(ROOT, 'run', 'tailscale-proxy.sock');
    await listenUnixProxy(sock);
    console.log(`dasks tailscale proxy socket at ${sock} (host ${cfg.team.tailscale_host})`);
  }
  if (TEAM_MODE && cfg.team.slack.enabled) {
    slackBridge.start();
    console.log(`dasks slack bridge started (mode: ${cfg.team.slack.mode})`);
  }
  if (cfg.auth.mode !== 'off') console.error(tokenStoreReport(tokenStoreCfg));
  for (const host of cfg.server.hosts.filter((h) => h !== loopback)) {
    const attempt = () => listenOn(host, port)
      .then(() => console.log(`dasks listening on ${SCHEME}://${host}:${port}`))
      .catch((e) => { console.error(`bind ${host}:${port} failed (${e.code || e.message}); retrying in 15s`); setTimeout(attempt, 15_000); });
    attempt();
  }
  if (NETWORK && !isWildcard(listen)) {
    await listenOn(listen, port, true);
    console.log(`dasks listening on ${SCHEME}://${listen.includes(':') ? `[${listen}]` : listen}:${port} (network: machine tokens or the board login${wire})`);
  } else if (NETWORK) console.log(`dasks listening on every address, port ${port}, ${SCHEME} (network: machine tokens or the board login${wire})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
