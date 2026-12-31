// Writes to the board's services: resource leases, job outcomes, the backup, runner heartbeats, the captain.
import http from 'node:http';
import { type AuthReason, bearerOf, checkToken } from '../lib/auth.ts';
import { remoteShown } from '../lib/backup.ts';
import { parseChat, parseLease, parseLeaseCheck } from '../lib/bodies.ts';
import { parseHeartbeat } from '../lib/fleet.ts';
import { recordJobOutcome } from '../lib/job-outcome.ts';
import { acquireLease, releaseLease, renewLease } from '../lib/leases-store.ts';
import { checkTeamToken } from '../lib/team-tokens.ts';
import { isHumanActor, isOwner } from '../lib/team.ts';
import { AUTH_ERROR, AUTH_STATUS, noteTokenUse, rawActor, remoteReq, tokenActor, tokenMachine, tokenStore } from './access.ts';
import { safeDecode, send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { cfg, reloadAfterWrite, ROOT, TEAM_MODE } from './runtime.ts';
import { backup, backupNow, chat, fleet, lease } from './services.ts';
import { type WriteRequest } from './write-request.ts';

// ---------- resource leases ----------
/** Who a lease write acts as: the logged-in human, else the name a token proves, whatever the board's auth mode is. */
function leaseCaller(req: http.IncomingMessage, actor: string): { name: string } | { refused: AuthReason } {
  if (isHumanActor(actor)) return { name: actor };
  const proved = tokenActor.get(req);
  if (proved !== undefined) return { name: proved };
  const raw = req.headers['x-dasks-actor'];
  const header = typeof raw === 'string' && raw.trim() ? raw.trim() : Array.isArray(raw) ? raw.join(', ') : undefined;
  const bearer = bearerOf(req);
  if (TEAM_MODE) {
    const team = checkTeamToken(ROOT, bearer, { requestedActor: header, requiredScope: 'write' });
    if (team.ok) return { name: team.actor };
  }
  const token = checkToken(bearer, header, tokenStore);
  if (!token.ok) return { refused: token.reason };
  if (remoteReq.has(req) && !token.machine) return { refused: 'not-machine' };
  noteTokenUse(token.id);
  return { name: token.actor };
}
/** POST /api/leases/acquire | renew | release. Only the human (on a team board: an Owner) acts for another holder or
 *  forces a release. */
export function writeLease({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const caller = leaseCaller(req, actor);
  // Sent, not thrown: server.ts adds Retry-After to a thrown 503.
  if ('refused' in caller) return send(res, AUTH_STATUS[caller.refused], { error: AUTH_ERROR[caller.refused], rule: 'auth', reason: caller.refused });
  const inCharge = isHumanActor(actor) && (!TEAM_MODE || isOwner(actor, cfg.team));
  const { kind, key, ttl_s, lease_id, meta } = body;
  const holder = body.holder === undefined || body.holder === null || body.holder === '' ? caller.name : body.holder;
  if (!inCharge && holder !== caller.name) return send(res, 403, { error: 'holder must match authenticated actor' });
  if (m[1] === 'acquire') return send(res, 200, acquireLease(ROOT, { kind, key, holder, ttl_s, meta }));
  if (m[1] === 'renew') return send(res, 200, renewLease(ROOT, { kind, key, holder, lease_id, ttl_s }));
  const force = body.force === true;
  if (force && !inCharge) return send(res, 403, { error: TEAM_MODE ? 'force release requires an Owner of Dasks' : 'force release requires human session' });
  return send(res, 200, releaseLease(ROOT, { kind, key, holder, lease_id, force }));
}

// ---------- jobs, backup, fleet ----------
/** POST /api/jobs/:id/outcome: the outcome of a job with no card of its own. */
export function addJobOutcome({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const out = recordJobOutcome(ROOT, safeDecode(m[1]), body, actor);
  reloadAfterWrite();
  return send(res, 200, out);
}
export async function runBackup({ res }: WriteRequest) {
  if (!cfg.backup.remote) return send(res, 409, { error: 'backup.remote is not set in config.json (docs/upgrade.md)' });
  const st = await backup.tick(true);
  return send(res, st.failures ? 502 : 200, { remote: remoteShown(cfg.backup.remote), every_min: cfg.backup.every_min, ...st, ...backupNow() });
}
export function beatFleet({ req, res, actor, body }: WriteRequest) {
  const beat = parseHeartbeat(body);
  const machine = tokenMachine.get(req);
  if (machine && machine !== beat.machine) return send(res, 403, { error: `this token belongs to machine ${machine}, not ${beat.machine}` });
  if (actor !== `runner@${beat.machine}`) return send(res, 400, { error: `a heartbeat comes from runner@${beat.machine}` });
  return send(res, 200, fleet.beat(beat, actor));
}

// ---------- captain ----------
/** POST /api/captain/lease/check: does the caller hold the live lease under this id? `dask captain-merge` asks before it
 *  checks and again right before it merges. */
export function checkCaptainLease({ res, actor, body }: WriteRequest) {
  const { lease_id } = parseLeaseCheck(body);
  const live = lease.current();
  if (!live || !lease.holds(actor, lease_id)) return send(res, 409, { error: `${actor} does not hold the live captain lease under that id${live ? ` (held by ${live.holder})` : ' (none now)'}`, rule: 'captain-lease', holder: live?.holder ?? '' });
  return send(res, 200, { ok: true, holder: live.holder, expires_at: live.expires_at });
}
/** POST /api/captain/lease takes or renews the lease; …/release gives it back. */
export function writeCaptainLease({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  if (isHumanActor(actor) || !rawActor(req)) return send(res, 400, { error: 'the captain lease is taken by an agent (X-Dasks-Actor)' });
  const { holder, ttl_sec, lease_id } = parseLease(body);
  if (m[1]) { lease.release(lease_id ?? ''); return send(res, 200, { ok: true }); }
  if (holder !== undefined && holder !== actor) return send(res, 403, { error: `holder must be the caller (${actor})` });
  const ttl = ttl_sec === undefined ? cfg.captain.lease_sec : Number(ttl_sec);
  if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) return send(res, 400, { error: 'ttl_sec must be 10-3600' });
  return send(res, 200, { ...lease.take(actor, ttl, lease_id), now: new Date().toISOString() }); // now: the board's clock, for the time left
}
export function postChat({ res, actor, body }: WriteRequest) {
  const human = isHumanActor(actor);
  const msg = parseChat(body, human);
  // An agent writes only as the lease holder and with the live lease id: the holder's name alone is not enough,
  // since every session on that machine may use it.
  if (!human && !lease.holds(actor, msg.lease_id)) {
    const live = lease.current();
    return send(res, 403, { error: `only the captain (the lease holder${live ? `: ${live.holder}` : ', none now'}, with its lease_id) and the logged-in human write here`, rule: 'captain-lease' });
  }
  return send(res, 201, pageReply('POST /api/captain/chat', chat.post(actor, msg.text)));
}
