// Reads that stay open: the page's event stream, the board long poll and the message long poll. Each counts against the
// listener caps, ends when its team token does, and gives back every timer and entry however it ends.
import http from 'node:http';
import { parseFilter, parseTimeout, readMessages, waitMessages } from '../lib/messages.ts';
import { isTaskId } from '../lib/schema.ts';
import { HttpError } from '../lib/write-commit.ts';
import { AUTH_ERROR, rawActor, tokenCardScope, tokenProjectScope } from './access.ts';
import { SECURITY_HEADERS, send } from './http.ts';
import { cardOf, type ReadRequest } from './read-request.ts';
import {
  BOOT, clients, markTokenHeard, MAX_LISTENERS, MAX_LISTENERS_PER_TOKEN, MAX_TIMEOUT_MS, MAX_TOKEN_LISTENERS,
  type MsgWaitEntry, ROOT, type SseEntry, sseEntryByRes, teamListenerAlive, tokenExpiresMs, tokenIdOf, tokenLastHeard,
  tokenMsgWaitMap, tokenOpenCount, tokenSseMap, tokenWaitMap, totalTokenListeners, version, type WaitHandle, waitHandles,
  waitTasksPayload,
} from './runtime.ts';

/** Why a token's connection was ended. */
type Cut = 'revoked' | 'expired';
/** The team token of a request (id null: none) and when it ends. */
interface Caller { id: string | null; expiresMs: number | null }
const callerOf = (req: http.IncomingMessage): Caller => ({ id: tokenIdOf.get(req) ?? null, expiresMs: tokenExpiresMs.get(req) ?? null });

/** The reply to a connection that may not open. */
interface Refusal { status: number; body: Record<string, unknown> }
const refuseExpired = ({ expiresMs }: Caller): Refusal | null => (expiresMs && Date.now() >= expiresMs
  ? { status: 401, body: { error: AUTH_ERROR.revoked, rule: 'auth', reason: 'expired' } } : null);
const refuseTokenFull = ({ id }: Caller): Refusal | null => (id && tokenOpenCount(id) >= MAX_LISTENERS_PER_TOKEN
  ? { status: 429, body: { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN } } : null);
function refuseFull(caller: Caller): Refusal | null {
  const full = refuseTokenFull(caller);
  if (full) return full;
  if (caller.id && totalTokenListeners() >= MAX_TOKEN_LISTENERS) return { status: 503, body: { error: 'too many agent listeners' } };
  return clients.size + waitHandles.size >= MAX_LISTENERS ? { status: 503, body: { error: 'too many listeners' } } : null;
}

function addTo<T>(map: Map<string, Set<T>>, id: string, entry: T): void {
  const set = map.get(id);
  if (set) set.add(entry); else map.set(id, new Set([entry]));
}
function removeFrom<T>(map: Map<string, Set<T>>, id: string, entry: T): void {
  const set = map.get(id);
  if (set) { set.delete(entry); if (!set.size) map.delete(id); }
}

interface ExpiryTimer { expireTimer: NodeJS.Timeout | null }
/** Calls `expire` when the token ends, at once when it has. One timer holds at most MAX_TIMEOUT_MS, so a later end takes
 *  several in turn; the running one is on `holder`, and none starts once the connection is `over`. */
function armExpiry(holder: ExpiryTimer, expiresMs: number, expire: () => void, over: () => boolean): void {
  if (over()) return;
  const left = expiresMs - Date.now();
  if (left <= 0) { expire(); return; }
  holder.expireTimer = setTimeout(() => {
    if (Date.now() >= expiresMs) expire(); else armExpiry(holder, expiresMs, expire, over);
  }, Math.min(left, MAX_TIMEOUT_MS));
  holder.expireTimer.unref();
}
function disarm(holder: ExpiryTimer): void {
  if (holder.expireTimer) { clearTimeout(holder.expireTimer); holder.expireTimer = null; }
}

// ---------- GET /api/tasks/:id/messages/wait ----------
/** Counts a message wait against its token until `end`; `stop` is called when the token is cut meanwhile. */
function trackMessageWait(tokenId: string, expiresMs: number | null, stop: () => void): { cut: () => Cut | null; end: () => void } {
  let cut: Cut | null = null, open = true;
  const timer: ExpiryTimer = { expireTimer: null };
  const end = () => { open = false; disarm(timer); removeFrom(tokenMsgWaitMap, tokenId, entry); };
  const cutWith = (why: Cut) => () => { if (cut) return; cut = why; end(); stop(); };
  const entry: MsgWaitEntry = { tokenId, revoke: cutWith('revoked'), expire: cutWith('expired') };
  markTokenHeard(tokenId);
  addTo(tokenMsgWaitMap, tokenId, entry);
  if (expiresMs) armExpiry(timer, expiresMs, entry.expire, () => !open);
  return { cut: () => cut, end };
}

export async function waitForMessages({ req, res, url }: ReadRequest, m: RegExpExecArray) {
  const { id } = cardOf(m[1]);
  const filter = parseFilter(url.searchParams), timeout = parseTimeout(url.searchParams.get('timeout'));
  const caller = callerOf(req), refused = refuseExpired(caller) ?? refuseTokenFull(caller);
  if (refused) return send(res, refused.status, refused.body);
  let stop: (() => void) | undefined;
  const tracked = caller.id ? trackMessageWait(caller.id, caller.expiresMs, () => stop?.()) : null;
  let messages;
  // Also when the wait is refused (too many waiters): it no longer counts against the token.
  try { messages = await waitMessages(ROOT, id, filter, timeout, rawActor(req), (fn) => { stop = fn; res.on('close', fn); }); } finally { tracked?.end(); }
  if (res.destroyed) return;
  if (caller.id) {
    const live = tracked?.cut() ?? teamListenerAlive(caller.id, Date.now());
    if (live !== 'ok') return send(res, 401, { error: AUTH_ERROR.revoked, rule: 'auth', reason: live, ...(live === 'revoked' ? { revoked: true } : { expired: true }) });
    markTokenHeard(caller.id);
  }
  return send(res, 200, { card: id, last_seq: readMessages(ROOT, id).at(-1)?.seq ?? 0, timed_out: messages.length === 0, task_correlated: false, messages });
}

// ---------- GET /api/wait ----------
interface BoardWait { project: string; card: string; since: number; timeoutSec: number }
/** What /api/wait asks for; a token's own scope wins over the query. */
function boardWaitOf(req: http.IncomingMessage, q: URLSearchParams): BoardWait {
  const card = (q.get('card') ?? '').trim(), project = (q.get('project') ?? '').trim();
  if (card && !isTaskId(card)) throw new HttpError(400, 'bad card id');
  if (project && !/^[a-z][a-z0-9]{0,23}$/.test(project)) throw new HttpError(400, 'bad project id');
  if (card && project && card.split('.')[0] !== project) throw new HttpError(400, 'card does not belong to project');
  const scopedCard = tokenCardScope.get(req) || '', scopedProject = tokenProjectScope.get(req) || '';
  if (scopedProject && card && card.split('.')[0] !== scopedProject) throw new HttpError(403, AUTH_ERROR.mismatch, { rule: 'auth', reason: 'scope-denied' });
  const since = q.get('since'), timeout = q.get('timeout');
  if (since !== null && !/^\d{1,9}$/.test(since)) throw new HttpError(400, 'since must be a non-negative integer');
  if (timeout !== null && !/^\d{1,3}$/.test(timeout)) throw new HttpError(400, 'timeout must be an integer in seconds (1..120)');
  return {
    project: scopedProject || project, card: scopedCard || card, since: since === null ? version : Number(since),
    timeoutSec: Math.min(120, Math.max(1, timeout === null ? 60 : Number(timeout))),
  };
}

const sendChanged = (res: http.ServerResponse, project: string, card: string) => send(res, 200, { ok: true, version, boot: BOOT, changed: true, tasks: waitTasksPayload(project, card) });

export function waitForBoard({ req, res, url }: ReadRequest) {
  if (req.method === 'HEAD') return send(res, 200, {});
  const caller = callerOf(req), ended = refuseExpired(caller);
  if (ended) return send(res, ended.status, ended.body);
  const wait = boardWaitOf(req, url.searchParams);
  if (caller.id) markTokenHeard(caller.id);
  if (wait.since < version) return sendChanged(res, wait.project, wait.card);
  const refused = refuseFull(caller);
  if (refused) return send(res, refused.status, refused.body);
  holdBoardWait(req, res, caller, wait);
}

/** Holds the reply until the board changes, the time is up, or the token or the connection ends: exactly one of them. */
function holdBoardWait(req: http.IncomingMessage, res: http.ServerResponse, { id: tokenId, expiresMs }: Caller, { project, card, timeoutSec }: BoardWait): void {
  /** False when the wait is already over. `heard`: the token was still good at its end. */
  const finish = (heard: boolean): boolean => {
    if (h.done) return false;
    h.done = true;
    clearTimeout(h.timer); disarm(h);
    waitHandles.delete(h);
    if (tokenId) {
      removeFrom(tokenWaitMap, tokenId, h);
      if (heard) markTokenHeard(tokenId);
    }
    return true;
  };
  const isExpired = () => !!expiresMs && Date.now() >= expiresMs;
  const h: WaitHandle = {
    res, tokenId, expiresMs, project, card, done: false, expireTimer: null,
    timer: setTimeout(() => {
      const live = isExpired() ? 'expired' : teamListenerAlive(tokenId, Date.now());
      if (live === 'expired') { h.expire(); return; }
      if (live === 'revoked') { h.revoke(); return; }
      if (finish(true)) send(res, 200, { ok: true, version, boot: BOOT, changed: false, timeout: true });
    }, timeoutSec * 1000),
    wake: () => {
      if (isExpired()) { h.expire(); return; }
      if (finish(true)) sendChanged(res, project, card);
    },
    revoke: () => { if (finish(false)) send(res, 401, { error: 'token revoked', rule: 'auth', reason: 'revoked', revoked: true }); },
    expire: () => {
      if (!finish(false)) return;
      if (tokenId) tokenLastHeard.delete(tokenId);
      send(res, 401, { error: 'token expired', rule: 'auth', reason: 'expired', expired: true });
    },
  };
  h.timer.unref();
  // A token that outlives the wait needs no timer of its own.
  if (expiresMs && expiresMs - Date.now() <= timeoutSec * 1000) {
    h.expireTimer = setTimeout(h.expire, Math.max(0, expiresMs - Date.now()));
    h.expireTimer.unref();
  }
  waitHandles.add(h);
  if (tokenId) addTo(tokenWaitMap, tokenId, h);
  req.on('close', () => { finish(false); });
}

// ---------- GET /api/events ----------
export function openEvents({ req, res }: ReadRequest) {
  const caller = callerOf(req), refused = refuseExpired(caller) ?? refuseFull(caller);
  if (refused) return send(res, refused.status, refused.body);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY_HEADERS });
  res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ version, boot: BOOT })}\n\n`);
  clients.add(res);
  const closeToken = caller.id ? trackEvents(req, res, caller.id, caller.expiresMs) : null;
  req.on('close', () => { clients.delete(res); closeToken?.(); });
}

/** Ties an open event stream to its token; the returned function unties it when the page goes away. */
function trackEvents(req: http.IncomingMessage, res: http.ServerResponse, tokenId: string, expiresMs: number | null): () => void {
  let cut = false;
  const drop = () => { disarm(entry); removeFrom(tokenSseMap, tokenId, entry); };
  const entry: SseEntry = {
    res, tokenId, expiresMs, cardScope: tokenCardScope.get(req) ?? '', projectScope: tokenProjectScope.get(req) ?? '', expireTimer: null,
    markCut: () => { cut = true; },
    expire: () => {
      if (cut) return;
      cut = true;
      clients.delete(res); drop();
      tokenLastHeard.delete(tokenId);
      try { res.write(`event: expired\ndata: ${JSON.stringify({ expired: true })}\n\n`); } catch { /* ignore */ }
      try { res.end(); } catch { /* ignore */ }
    },
  };
  markTokenHeard(tokenId);
  sseEntryByRes.set(res, entry);
  addTo(tokenSseMap, tokenId, entry);
  if (expiresMs) armExpiry(entry, expiresMs, entry.expire, () => cut);
  return () => { drop(); if (!cut) markTokenHeard(tokenId); };
}
