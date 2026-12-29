import { decisionsToday } from '../lib/outcome.ts';
import { readyQueue } from '../lib/ready.ts';
import { stuckReport } from '../lib/stuck.ts';
import { statusRoute } from '../lib/project-status.ts';
import { laneList, lanesKey } from '../lib/lanes.ts';
import http from 'node:http';
import path from 'node:path';
import { loadStats } from '../lib/load.ts';
import { check } from '../lib/check.ts';
import { rollup } from '../lib/rollup.ts';
import { versionRows, versionTargets } from '../lib/version-mode.ts';
import { remoteShown } from '../lib/backup.ts';
import { readSummary } from '../lib/summary.ts';
import { intakeReport } from '../lib/task-fields.ts';
import { etagMatches, filterTaskList, pageTasks, parseTaskQuery, projectTask, unknownGoals } from '../lib/task-reads.ts';
import { milestonesView } from '../lib/milestones.ts';
import { apiIndex } from '../lib/api-index.ts';
import { corruptJournalHelp, corruptJournals, HttpError, readTask } from '../lib/write.ts';
import { localDate } from '../lib/rollup.ts';
import { readActivity } from '../lib/collab.ts';
import { holderSeenAt } from '../lib/lease.ts';
import { claimHeldByAlarm } from '../lib/alarm-store.ts';
import { alarmRead } from '../lib/alarm-routes.ts';
import { goalIdsOf, isTaskId } from '../lib/schema.ts';
import { projectIds } from '../lib/views.ts';
import { readMessages, ROLES as MSG_ROLES } from '../lib/messages.ts'; // card messages (informational; no gate reads them)
import { lessonSummaries } from '../lib/lessons.ts';
import { cookieHeader, hasLogoutCookie, sessionCookie } from '../lib/auth.ts';
import { bearerOf, checkToken } from '../lib/auth.ts';
import { listLeases } from '../lib/leases-store.ts';
import { resolveRunnerConfig } from '../lib/runner-config.ts';
import { readLedger } from '../lib/decisions.ts';
import { displayActor, isOwner } from '../lib/team.ts';
import { listTeamTokens, TEAM_TOKEN_RE } from '../lib/team-tokens.ts';
import { verifyApprovalsLedger } from '../lib/team-approvals.ts';
import { listProjects } from '../lib/projects.ts';
import { readEvidence } from '../lib/evidence.ts';
import { listDelegateProviders, listDelegateRuns, readDelegateRun, sweepExpiredDelegateRuns } from '../lib/delegate.ts';
import { cardForThread, linkForCard, listChannelSyncs, listUndelivered } from '../lib/sync-store.ts';
import { parseSlackPermalink, slackPermalink } from '../lib/slack.ts';
import { cardsWithMessages, moveCursor, readCursor, startText } from '../lib/start.ts';
import { commitAfterSend } from '../lib/commit-after-send.ts';
import { DS_FILE_RE, MIME, sendFile, STATIC } from '../lib/server-static.ts';
import { itemsView } from '../lib/items.ts';
import { boardCollisions } from '../lib/claim-guard.ts';
import { SCHEMA_VERSION } from '../lib/migrate.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import {
  ROOT, NODE_PROBLEM, cfg, TEAM_MODE, tailscaleProxyReq, tokenOwnerMember, tokenIdOf, tokenExpiresMs, APPROVALS_LEDGER,
  approvalsHead, PUBLIC, humanSecrets, sessionsOrNull, LEDGER, schemaProblem, board, specIndex, specIndexFailed,
  specIndexAttempts, version, BOOT, tokenListeningInfo, checkActiveTeamToken, reloadStats, publicTask, readKey,
  servedCache, servedCards, servedCard, lastDoneCached, stallKey, replaced, boardDecision,
} from './runtime.ts';
import { BOARD_REPLY_MS, cachedReply, sendReply, send, SECURITY_HEADERS, safeDecode } from './http.ts';
import { fleet, lease, chat, KIT_COMMIT, behindOf, backup, backupNow, prStatus, reviewPrs, reviewTriage, alarmCtx, cleanupDelegateRun } from './services.ts';
import {
  verifiedProxyMember, rawActor, startCursorCaller, tokenActor, tokenStore, AUTH_STATUS, AUTH_ERROR, remoteReq,
  tokenMachine, tokenProjectScope, tokenCardScope, extractTokenTarget,
} from './access.ts';
import { mergeOkRead } from './decisions.ts';
import { taskReads } from './task-reads.ts';

let boardCache: { key: string; body: Record<string, any> } | null = null;
export function health(res: http.ServerResponse) {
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

export async function readRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, sessionHumanMember: string | null) {
  const p = url.pathname;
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
        members: Object.keys(cfg.team.members), // handles only: never a login, name or chat id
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
  return taskReads(req, res, url);
}
