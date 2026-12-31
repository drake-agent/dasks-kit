import http from 'node:http';
import path from 'node:path';
import { sameBytes } from '../lib/same-bytes.ts';
import { HttpError, readTask, commitFiles, withRepoLock } from '../lib/write.ts';
import { ringAlarms } from '../lib/alarms.ts'; // card alarms (docs/cards.md "Alarms")
import { isTaskId } from '../lib/schema.ts';
import { cookieHeader, logoutCookieHeader, sameOrigin, secretsDir, sessionCookie } from '../lib/auth.ts';
import { appendDecision, CHOICES, type Decision, entryId, findDecision, sha256, WITNESS_REL, witnessContent } from '../lib/decisions.ts';
import { mergeOkAt, SHA40_RE } from '../lib/merge-ok.ts';
import { isHumanActor, isMember, isOwner } from '../lib/team.ts';
import { recordTeamApproval, teamMergeLedgerEntries } from '../lib/team-approvals.ts';
import { applyAnswer, askLive, askRequest, asksLedgerPath, checkAnswer, readAsks } from '../lib/asks.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import { parseAnswer } from '../lib/bodies.ts';
import {
  ROOT, cfg, TEAM_MODE, TEAM_PUBLIC_ORIGIN, tailscaleProxyReq, APPROVALS_LEDGER, approvalsHead, humanSecrets,
  sessionsOrNull, authenticators, loginLimiter, LEDGER, board, reloadAfterWrite, verifiedLedger, ledgerHead,
} from './runtime.ts';
import { publicTask } from './card-view.ts';
import { boardDecision } from './open-asks.ts';
import { send, readJson } from './http.ts';
import { pageReply } from './page-reply.ts';
import { alarmIo } from './services.ts';
import { verifiedProxyMember, requireBoardHuman, remoteReq, receipt } from './access.ts';
import { messageOf } from '../lib/unknown.ts';

const ASKS_LEDGER = asksLedgerPath(ROOT);
const asksHead = () => path.join(secretsDir(), 'asks.head');
/** POST /api/asks/<card>/answer {ask, revision, scope, choice, comment?}: the human answers exactly what the queue shows.
 *  The signed entry goes to its own ledger (data/decisions/asks.jsonl), then the answer's effect moves the card. A replay
 *  gets 409 with the first answer; an answer recorded whose effect did not land (a crash between) is applied again. */
export async function answerAsk(req: http.IncomingMessage, res: http.ServerResponse, card: string, actor: string) {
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
    catch (e) { console.error(`asks: ${messageOf(e)}`); throw new HttpError(503, 'the decision ledger fails verification: nothing counts as answered until it is repaired (see server log)'); }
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
  return send(res, 200, pageReply('POST /api/asks/:card/answer', { effect: out.effect, auto_ok: out.auto_ok, ask: out.ask, task: publicTask(out.task) }));
}

/** GET /api/health: 200 and ready only when every part works; 503 with ok/ready false and the failing part otherwise
 *  (the installer and monitors wait on the status). Parts: the spec index (claims and spec writes need it), the write
 *  journal (a kept unreadable one stops every write) and the board's files (a file that does not load is a card or goal
 *  missing from the board). */
// ---------- login + decisions ----------
/** POST /api/session {method: "passphrase", passphrase}: only from a page of this board; a new session id every time. */
export async function login(req: http.IncomingMessage, res: http.ServerResponse) {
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
    try { ok = auth.verify(body); } catch (e) { console.error(`login: ${messageOf(e)}`); return send(res, 503, { error: 'login is misconfigured (see server log)' }); }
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
  return send(res, 200, pageReply('POST /api/session', { ok: true, member, role: isOwner(member, cfg.team) ? 'owner' : 'member', team_mode: TEAM_MODE, csrf: s.csrf, expires_at: new Date(s.exp).toISOString() }));
}

/** POST /api/session/logout: the session and its cookies are dead from here on. */
export function logout(req: http.IncomingMessage, res: http.ServerResponse) {
  const human = requireBoardHuman(req);
  sessionsOrNull()!.revoke(human.sid);
  const onProxy = tailscaleProxyReq.has(req);
  res.setHeader('Set-Cookie', [cookieHeader(req, '', 0, onProxy), logoutCookieHeader(req, onProxy, onProxy)]);
  return send(res, 200, pageReply('POST /api/session/logout', { ok: true }));
}

/** POST /api/decisions {card, revision, scope, choice, comment?}: the human answers exactly what the card shows.
 *  One entry per (card, revision, scope hash) in personal mode; team mode signs with the logged-in member in approvals.jsonl. */
export async function decide(req: http.IncomingMessage, res: http.ServerResponse) {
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
    return send(res, duplicate ? 200 : 201, pageReply('POST /api/decisions', { ...entry, card, duplicate }));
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
  catch (err) { console.error(`decisions: witness not committed (${messageOf(err).split('\n')[0]})`); }
  ringAlarms(ROOT, card, `the user decided: ${choice}`, alarmIo); // the holder's pending alarms ring now (src/lib/alarms.ts)
  return send(res, 201, pageReply('POST /api/decisions', e));
}

/** GET /api/merge-ok?card=&sha=: is there a merge OK for this card at exactly this head (mergeOkAt)?
 *  Read fresh from a verified ledger: one that does not verify answers 503, and nobody merges on it. */
export function mergeOkRead(res: http.ServerResponse, url: URL) {
  if (handsOffOn(ROOT)) return send(res, 410, { error: 'hands-off mode is on: no merge OK is read; a card lands on green CI and a clean review (dask captain-merge)', hands_off: true });
  const card = url.searchParams.get('card'), sha = url.searchParams.get('sha');
  if (!card || !isTaskId(card)) return send(res, 400, { error: 'card must be a task id' });
  if (!sha || !SHA40_RE.test(sha)) return send(res, 400, { error: 'sha must be 40 lowercase hex' });
  if (TEAM_MODE) {
    const key = humanSecrets()?.ledgerKey;
    if (!key) return send(res, 503, { error: 'approvals ledger unavailable (secrets dir unreadable)' });
    let teamEntries: Array<{ seq: number; card: string; who: string; choice: string; scope: string }>;
    try { teamEntries = teamMergeLedgerEntries(APPROVALS_LEDGER, key, approvalsHead()); }
    catch (e) { console.error(`approvals: ${messageOf(e)}`); return send(res, 503, { error: 'team approvals ledger fails verification' }); }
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
