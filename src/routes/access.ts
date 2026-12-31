import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { cardPr } from '../lib/pr-status.ts';
import { runOf } from '../lib/run-fence.ts';
import { capFile } from '../lib/file-cap.ts';
import { readTask, type UpdateOpts } from '../lib/task-fields.ts';
import { HttpError, sanitizeActor } from '../lib/write-commit.ts';
import { pickContext } from '../lib/collab.ts';
import { type Task, ACTOR_RE, isTaskId, cardOwner } from '../lib/schema.ts';
import { requireHuman, sessionCookie, tailscaleLoginOf } from '../lib/auth.ts';
import { type AuthReason, bearerOf, checkToken, TokenStore, tokenStoreConfig } from '../lib/auth.ts';
import { activeLeaseFor, assertLeaseHeld } from '../lib/leases-store.ts';
import { decisionRequest, findDecision, witnessProblem } from '../lib/decisions.ts';
import { isHumanActor, isMember, resolveMemberByLogin } from '../lib/team.ts';
import {
  ACTIVE_DELEGATE_STATUSES, listDelegateRuns,
} from '../lib/delegate.ts';
import { type TeamTokenCheck } from '../lib/team-tokens.ts';
import { DS_FILE_RE, STATIC } from '../lib/server-static.ts';
import { askLive, readAsks } from '../lib/asks.ts';
import { unpark } from '../lib/park.ts';
import { checkAsk } from '../lib/ask-rule.ts';
import { handsOffOn, handsOffWrite } from '../lib/hands-off.ts';
import { type Body } from '../lib/bodies.ts';
import {
  ROOT, cfg, TEAM_MODE, TEAM_PUBLIC_ORIGIN, tailscaleProxyReq, tokenOwnerMember, tokenIdOf, tokenExpiresMs, humanSecrets,
  sessionsOrNull, LEDGER, checkActiveTeamToken, board, ledgerHead,
} from './runtime.ts';
import { boardDecision } from './open-asks.ts';
import { safeDecode } from './http.ts';
import { prStatus } from './services.ts';
import { messageOf } from '../lib/unknown.ts';

export function setWarningHeader(warnings: string[], res: http.ServerResponse) {
  if (warnings.length) res.setHeader('X-Dasks-Warning', encodeURIComponent(warnings.join('; ')));
}

/** The options writeOpts makes: the warnings list is always there to add to. */
export type WriteOpts = UpdateOpts & { warnings: string[] };
/** Split the side-by-side options off a write body; what is left is the field patch. */
export function writeOpts(body: Body, req?: http.IncomingMessage): { opts: WriteOpts; rest: Body } {
  const { expected_version, lease_id: _leaseId, what, why, do: doField, rec, after, ...rest } = body;
  const opts: WriteOpts = { exempt: cfg.context_exempt_actors, warnings: [], staleHours: cfg.stale_hours, prMerged: (pr) => { const st = prStatus.get(cardPr(pr) ?? pr); return !!st?.ok && st.state === 'MERGED'; } };
  const run = req ? runOf(req) : '';
  if (run) opts.run = run; // checked again under the repo lock (updateTask)
  if (expected_version !== undefined && expected_version !== null && expected_version !== '') {
    const v = typeof expected_version === 'number' ? expected_version : /^\d+$/.test(String(expected_version)) ? Number(expected_version) : NaN;
    if (!Number.isInteger(v) || v < 0) throw new HttpError(400, 'expected_version must be a non-negative integer');
    opts.expectedVersion = v;
  }
  try { opts.context = pickContext({ what, why, do: doField, rec, after }); } catch (e) { throw new HttpError(400, messageOf(e)); }
  return { opts, rest };
}

export function bool(v: unknown): boolean { return v === true || v === 'true' || v === 1 || v === '1'; }

export function whoOf(v: unknown, actor: string, req?: http.IncomingMessage): string {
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
export function assertCardLeaseAllowsWrite(req: http.IncomingMessage, id: string, actor: string, body: Body) {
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
export function verifiedProxyMember(req: http.IncomingMessage): string | null {
  if (!TEAM_MODE || !cfg.team.tailscale_host) return null;
  const login = tailscaleLoginOf(req, tailscaleProxyReq.has(req), cfg.team.tailscale_host);
  return login ? resolveMemberByLogin(login, cfg.team) : null;
}

/** Unified human check for personal and team modes (enforces pinned public Origin + verified proxy identity match when on tailscale proxy). */
export function requireBoardHuman(req: http.IncomingMessage) {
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

/** The actor header as sent ('' when missing or malformed): messages never fall back to a default name. Once a token
 *  passed (docs/auth.md), the token's identity instead, header or not. */
export function rawActor(req: http.IncomingMessage): string {
  const t = tokenActor.get(req);
  if (t !== undefined) return t;
  const s = sanitizeActor(req.headers['x-dasks-actor'], '');
  return s;
}

/** May this /api/start request move `who`'s read cursor? auth off or warn: yes (warn withholds nothing). enforce: only
 *  when a token proves the name: the network gate already checked it, or the bearer token checks out for the actor
 *  header now. Anyone else still gets the text, as a peek. */
export function startCursorCaller(req: http.IncomingMessage, who: string): boolean {
  if (cfg.auth.mode !== 'enforce') return true;
  const proved = tokenActor.get(req);
  if (proved !== undefined) return proved === who;
  const r = checkToken(bearerOf(req), actorHeader(req), tokenStore);
  if (!r.ok || r.actor !== who) return false;
  noteTokenUse(r.id);
  return true;
}

// ---------- agent tokens (docs/auth.md) ----------
/** Requests whose token passed every check → the token's identity. Set once at the top of handle(). */
export const tokenActor = new WeakMap<http.IncomingMessage, string>();
export const tokenStoreCfg = tokenStoreConfig(cfg.auth.store);
export const tokenStore = new TokenStore(tokenStoreCfg);
export const AUTH_STATUS: Record<AuthReason, number> = { 'no-token': 401, 'bad-token': 401, revoked: 401, mismatch: 403, 'store-unavailable': 503, 'not-machine': 403 };
export const AUTH_ERROR: Record<AuthReason, string> = {
  'no-token': 'this board needs an agent token for writes: send Authorization: Bearer <token> (env DASKS_TOKEN)',
  'bad-token': 'the agent token is not valid',
  revoked: 'the agent token was revoked',
  mismatch: 'the agent token may not write under this actor name',
  'store-unavailable': 'agent tokens cannot be checked right now (token store unavailable; see server log)',
  'not-machine': 'from the network the board takes only machine tokens (dasks machine add <name> on the board\'s Mac)',
};
/** Requests that came in on the network address (not this Mac's loopback): set by the listener, before handle(). */
export const remoteReq = new WeakSet<http.IncomingMessage>();
/** The machine a request's token belongs to ('' for a local token, absent without a valid token). */
export const tokenMachine = new WeakMap<http.IncomingMessage, string>();
/** What anyone may fetch from the network without a token or login: the UI's files, health, the login itself. */
export const DELEGATE_CB_RE = /^\/api\/delegates\/(del_[0-9a-f]{12})\/callback$/;
function remotePublic(method: string, p: string): boolean {
  if (method === 'GET' || method === 'HEAD') return !!STATIC[p] || DS_FILE_RE.test(p) || /^\/p\/[a-z0-9-]{1,24}\/?$/.test(p) || p === '/fleet' || p === '/api/health' || p === '/api/session';
  return method === 'POST' && (p === '/api/session' || p === '/api/session/logout' || p === '/webhooks/slack' || DELEGATE_CB_RE.test(p));
}
export const tokenProjectScope = new WeakMap<http.IncomingMessage, string>();
export const tokenCardScope = new WeakMap<http.IncomingMessage, string>();
/** Remembers a checked team token as the request's identity and scope. */
export function acceptTeamToken(req: http.IncomingMessage, t: Extract<TeamTokenCheck, { ok: true }>): void {
  tokenActor.set(req, t.actor); tokenOwnerMember.set(req, t.ownerMember); tokenIdOf.set(req, t.id); tokenExpiresMs.set(req, t.expiresMs);
  if (t.cardScope) tokenCardScope.set(req, t.cardScope);
  if (t.projectScope) tokenProjectScope.set(req, t.projectScope);
}
/** The one actor header a token is checked against; undefined when it was not sent. */
export function actorHeader(req: http.IncomingMessage): string | undefined {
  const raw = req.headers['x-dasks-actor'];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Extract target card/project scope from URL path (and query for scoped read/wait routes) for consistent team token enforcement. */
export function extractTokenTarget(p: string, url?: URL): { cardId?: string; projectId?: string; deferProjectCheck?: boolean } {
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
export function remoteGate(req: http.IncomingMessage, p: string, url?: URL): { status: number; body: Record<string, unknown> } | null {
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
  const header = actorHeader(req), bearer = bearerOf(req);
  if (TEAM_MODE && bearer) {
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const target = extractTokenTarget(p, isRead ? url : undefined);
    const isWhoami = isRead && p === '/api/whoami';
    const reqScope = isWhoami ? undefined : (isRead ? 'read' : 'write');
    const tr = checkActiveTeamToken(bearer, { requestedActor: header, cardId: target.cardId, projectId: target.projectId, deferProjectCheck: target.deferProjectCheck, requiredScope: reqScope });
    if (tr.ok) {
      acceptTeamToken(req, tr);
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
export function noteTokenUse(id: string) {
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
export function logPath(p: string, token: string): string {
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
export function resolveToken(req: http.IncomingMessage, p: string, actor: string): { status: number; reason: AuthReason } | null {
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
      acceptTeamToken(req, tr);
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

export function taskOrThrow(id: string): void {
  if (!isTaskId(id)) throw new HttpError(400, 'bad task id');
}

/** The card id of a path segment; 400 when it is not one. */
export function cardIdOf(segment: string): string {
  const id = safeDecode(segment);
  taskOrThrow(id);
  return id;
}
/** The board's card of that id; 404 when there is none. */
export function boardCard(id: string): Task {
  const card = board.tasks.find((t) => t.id === id);
  if (!card) throw new HttpError(404, 'not found');
  return card;
}

/** src/lib/park.ts: a machine's blocked-on-user write without a real decision goes back to the card's owner. Called under the repo
 *  lock; changes `fields` and returns the note to append (or the note unchanged). */
export function unparkWrite(id: string, fields: Record<string, unknown>, actor: string, note: string | undefined, text: string, opts: { context?: unknown; warnings?: string[] }, sweep = false, statusKept = false): string | undefined {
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
export function askRuleWrite(id: string, fields: Record<string, unknown>, actor: string, opts: { context?: { do?: string }; warnings?: string[] }): void {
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
/** The signed receipt for one exact question, read from a ledger that verifies. A ledger that does not (a line written
 *  without the key, a cut, a reorder) answers 503: nothing counts as decided, and nothing is appended, until it is fixed. */
export function receipt(card: string, revision: unknown, scopeHash: string) {
  const key = humanSecrets()?.ledgerKey;
  if (!key) throw new HttpError(503, 'the decision ledger is unavailable (secrets dir unreadable; see server log)');
  const gone = witnessProblem(ROOT, LEDGER);
  if (gone) { console.error(`decisions: ${gone}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as decided until it is repaired (see server log)'); }
  try { return findDecision(LEDGER, key, ledgerHead(), card, Number(revision), scopeHash); }
  catch (e) { console.error(`decisions: ${messageOf(e)}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as decided until it is repaired (see server log)'); }
}

/** The human answers a card that asks (review, blocked-on-user) only through POST /api/decisions. A "user" write that
 *  moves such a card on (Approve, Done, the status menu, a claim) needs the signed receipt for the exact question on
 *  disk right now: approve to reach done, either choice for any other status. The same write cannot also change what
 *  was asked (PR, summary, title, approvals, the context block): the receipt covers the card as it was answered, not as
 *  it would end up. Only needs_user may change, when the card goes (back) to blocked-on-user: that is the next question.
 *  Runs under the repo lock (updateTask), after every field and body change of the write is applied to `next`. */
/** reset-attempts by the human on a card that asks: the answer must be on record first (either choice). Reset itself
 *  clears the question (needs_user) by design, so only the receipt is checked, not the scope. */
export function receiptFirst(cur: Task) {
  const want = boardDecision(cur, true);
  if (want && !receipt(want.card, want.revision, want.scope_hash))
    throw new HttpError(409, `${want.card} is asking for a decision: record it with POST /api/decisions first`, { decision_request: want });
}
export function needsReceipt(cur: Task, next: Task) {
  const want = boardDecision(cur, true);
  if (!want) return;
  const d = receipt(want.card, want.revision, want.scope_hash);
  if (!d || (next.status === 'done' && d.choice !== 'approve'))
    throw new HttpError(409, `${want.card} is asking for a decision: record it with POST /api/decisions first${d ? ' (it was rejected, so it cannot become done)' : ''}`, { decision_request: want, ...(d ? { decision: d } : {}) });
  const asked = decisionRequest({ ...next, status: cur.status, version: cur.version, ...(next.status === 'blocked-on-user' ? { needs_user: cur.needs_user } : {}) } as Task);
  if (asked?.scope_hash !== want.scope_hash)
    throw new HttpError(409, `${want.card}: this write also changes what was answered (PR, summary, title, approvals or the context block); move the card on first, then change it`, { decision_request: want, decision: d });
}
