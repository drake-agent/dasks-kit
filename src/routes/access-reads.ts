// Who is reading: the scope a team token holds a read to, and the reads that say who the caller is (whoami, the login
// session, the team's tokens).
import http from 'node:http';
import { bearerOf, checkToken, cookieHeader, hasLogoutCookie, sessionCookie, type Sessions } from '../lib/auth.ts';
import { displayActor, isOwner } from '../lib/team.ts';
import { listTeamTokens, TEAM_TOKEN_RE } from '../lib/team-tokens.ts';
import {
  acceptTeamToken, actorHeader, AUTH_ERROR, AUTH_STATUS, extractTokenTarget, rawActor, remoteReq, tokenActor, tokenCardScope,
  tokenMachine, tokenProjectScope, tokenStore, verifiedProxyMember,
} from './access.ts';
import { send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { type ReadRequest } from './read-request.ts';
import {
  cfg, checkActiveTeamToken, ROOT, sessionsOrNull, tailscaleProxyReq, TEAM_MODE, tokenIdOf, tokenListeningInfo, tokenOwnerMember,
} from './runtime.ts';

interface Refusal { status: number; body: Record<string, unknown> }
const refuse = (status: number, error: string, reason: string, more: Record<string, unknown> = {}): Refusal => ({ status, body: { error, rule: 'auth', reason, ...more } });

/** Reads that answer without a scope check: they tell no card or project. */
const UNSCOPED = ['/api/health', '/api/session', '/api/whoami'];
/** Holds a team token to its card or project on every other API read, before the read's handler runs. A bearer that is no
 *  team token passes: a read needs none on this Mac. */
export function scopeRefusal(req: http.IncomingMessage, url: URL): Refusal | null {
  const p = url.pathname, bearer = bearerOf(req);
  if (!TEAM_MODE || !p.startsWith('/api/') || UNSCOPED.includes(p) || !bearer) return null;
  const { cardId, projectId } = extractTokenTarget(p, url);
  const tr = checkActiveTeamToken(bearer, { requestedActor: actorHeader(req), cardId, projectId, requiredScope: 'read' });
  if (tr.ok) { acceptTeamToken(req, tr); return null; }
  if (tr.reason === 'scope-denied' || tr.reason === 'mismatch') return refuse(403, AUTH_ERROR.mismatch, tr.reason);
  if (!TEAM_TOKEN_RE.test(bearer) || tr.reason === 'no-token') return null;
  return refuse(401, AUTH_ERROR[tr.reason === 'bad-token' ? 'bad-token' : 'revoked'], tr.reason, { revoked: tr.reason === 'revoked' });
}

// ---------- GET /api/whoami ----------
/** Checks the bearer of a whoami and remembers its identity. A scoped token may ask about itself, so no scope is checked. */
function identifyBearer(req: http.IncomingMessage, bearer: string): Refusal | null {
  const header = actorHeader(req), tr = TEAM_MODE ? checkActiveTeamToken(bearer, { requestedActor: header }) : null;
  if (tr?.ok) { acceptTeamToken(req, tr); return null; }
  if (tr && TEAM_TOKEN_RE.test(bearer)) {
    if (tr.reason === 'mismatch' || tr.reason === 'scope-denied') return refuse(403, AUTH_ERROR.mismatch, tr.reason);
    return refuse(401, AUTH_ERROR[tr.reason === 'revoked' || tr.reason === 'expired' ? 'revoked' : 'bad-token'], tr.reason);
  }
  const r = checkToken(bearer, header, tokenStore);
  if (!r.ok) return refuse(AUTH_STATUS[r.reason], AUTH_ERROR[r.reason], r.reason);
  tokenActor.set(req, r.actor); tokenMachine.set(req, r.machine);
  return null;
}
/** Who the sent token says you are (install.sh --join checks its token with it). */
export function getWhoami({ req, res, member }: ReadRequest) {
  const bearer = bearerOf(req);
  const refused = bearer && !tokenActor.has(req) ? identifyBearer(req, bearer) : null;
  if (refused) return send(res, refused.status, refused.body);
  const actor = tokenActor.get(req) ?? member ?? verifiedProxyMember(req) ?? rawActor(req);
  return send(res, 200, {
    actor,
    display_actor: displayActor(actor),
    via: tokenOwnerMember.get(req) ?? '',
    token_id: tokenIdOf.get(req) ?? '',
    project_scope: tokenProjectScope.get(req) ?? '',
    card_scope: tokenCardScope.get(req) ?? '',
    machine: tokenMachine.get(req) ?? '',
    network: remoteReq.has(req) || tailscaleProxyReq.has(req),
    team_mode: TEAM_MODE,
  });
}

// ---------- GET /api/session ----------
const roleOf = (member: string) => (isOwner(member, cfg.team) ? 'owner' : 'member');
export function getSession({ req, res }: ReadRequest) {
  const loggedOut = () => send(res, 401, { logged_in: false, login: true, team_mode: TEAM_MODE });
  const loggedIn = (member: string, csrf: string, expires: number) => send(res, 200, pageReply('GET /api/session', { logged_in: true, member, role: roleOf(member), team_mode: TEAM_MODE, csrf, expires_at: new Date(expires).toISOString() }));
  const sid = sessionCookie(req), sessions = sessionsOrNull();
  if (tailscaleProxyReq.has(req)) {
    const member = verifiedProxyMember(req);
    if (!member || hasLogoutCookie(req)) return loggedOut();
    if (sessions) {
      if (sid && sessions.memberOf(sid) === member) return loggedIn(member, sessions.csrf(sid), sessions.expiry(sid));
      const s = sessions.create(member, 'tailscale');
      res.setHeader('Set-Cookie', cookieHeader(req, s.sid, sessions.ttlSeconds, true));
      return loggedIn(member, s.csrf, s.exp);
    }
  }
  if (!sid || !sessions?.valid(sid) || sessions.sourceOf(sid) === 'tailscale') return loggedOut();
  return loggedIn(sessions.memberOf(sid) ?? 'user', sessions.csrf(sid), sessions.expiry(sid));
}

// ---------- GET /api/team/tokens ----------
/** The logged-in member asking: on the proxy the verified one, whose session (when there is one) must be theirs. */
function sessionMember(req: http.IncomingMessage, sid: string, sessions: Sessions | null): string | null | Refusal {
  if (!tailscaleProxyReq.has(req)) return sid && sessions?.valid(sid) && sessions.sourceOf(sid) !== 'tailscale' ? sessions.memberOf(sid) : null;
  const member = verifiedProxyMember(req);
  if (!member || hasLogoutCookie(req)) return null;
  if (sid && sessions?.valid(sid) && sessions.memberOf(sid) !== member) return { status: 403, body: { error: 'session member does not match verified proxy identity' } };
  return member;
}
export function getTeamTokens({ req, res }: ReadRequest) {
  if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
  const sid = sessionCookie(req), member = sessionMember(req, sid, sid ? sessionsOrNull() : null);
  if (!member) return send(res, 401, { error: 'login required', login: true });
  if (typeof member !== 'string') return send(res, member.status, member.body);
  const nowMs = Date.now();
  const tokens = (isOwner(member, cfg.team) ? listTeamTokens(ROOT) : listTeamTokens(ROOT, member)).map((tok) => {
    const ended = Boolean(tok.revoked_at) || Boolean(tok.expires_at && Date.parse(tok.expires_at) <= nowMs);
    const live = ended ? { listening: false, open_connections: 0, last_heard_at: null } : tokenListeningInfo(tok.id, nowMs);
    const heardLast = live.last_heard_at && (!tok.last_used_at || live.last_heard_at > tok.last_used_at);
    return { ...tok, listening: live.listening, open_connections: live.open_connections, last_seen_at: heardLast ? live.last_heard_at : tok.last_used_at };
  });
  return send(res, 200, pageReply('GET /api/team/tokens', { member, role: roleOf(member), tokens }));
}
