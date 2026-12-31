import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, isAllowedBindHost, isLoopback, isWildcard } from './lib/config.ts';
import { runFence, runOf } from './lib/run-fence.ts';
import { acceptsGzip } from './lib/task-reads.ts';
import { HttpError, readTask, sanitizeActor, updateTask } from './lib/write.ts';
import { alarmWrite } from './lib/alarm-routes.ts';
import { cookieHeader, logoutCookieHeader, sessionCookie } from './lib/auth.ts';
import { bearerOf, tokenStoreReport } from './lib/auth.ts';
import { assertLeaseHeld, closeLeasesDb, releaseLease, renewLease } from './lib/leases-store.ts';
import { isMember } from './lib/team.ts';
import { checkTeamToken, closeTeamTokensDb } from './lib/team-tokens.ts';
import { readEvidence, writeEvidence } from './lib/evidence.ts';
import { redact } from './lib/redact.ts';
import {
  ACTIVE_DELEGATE_STATUSES, closeDelegatesDb, loadDelegateSecret, readDelegateRun, updateDelegateRun,
  verifyDelegateSignature,
} from './lib/delegate.ts';
import { closeSyncDb } from './lib/sync-store.ts';
import { loadSlackSecrets, verifySlackSignature } from './lib/slack.ts';
import {
  ROOT, cfg, TEAM_MODE, tailscaleProxyReq, NETWORK, TLS, SCHEME, sessionsOrNull, board, refreshSpecIndex, clients,
  disconnectTokenListeners, revokeTokenAndDisconnect, reloadAfterWrite, stopping, beginShutdown,
  publishChange,
} from './routes/runtime.ts';
import { noteReadInputs } from './routes/card-view.ts';
import { wantsGzip, send, sentLater, readRawBody, setAllowedHosts, hostOk, originOk, safeDecode } from './routes/http.ts';
import { leaseSweepTimer, alarmCtx, slackBridge } from './routes/services.ts';
import { requireBoardHuman, tokenActor, tokenStoreCfg, AUTH_ERROR, remoteReq, DELEGATE_CB_RE, remoteGate, logPath, resolveToken } from './routes/access.ts';
import { answerAsk, login, decide } from './routes/decisions.ts';
import { readRoutes } from './routes/reads.ts';
import { writeRoutes } from './routes/writes.ts';
import { fieldsOf, isFields, messageOf } from './lib/unknown.ts';
import { outcomesReady, outcomesServed } from './lib/outcome-history.ts';

// Dasks server: thin HTTP API + static UI over data/, SSE live reload.
// Per-project pages at /p/<project> (one per goal), laid out by data/views/<project>.json (agents write it via
// /api/views/<project>), with the project's "Ideas for later" from data/ideas/<project>.json (/api/ideas/<project>) and its
// lessons from data/lessons/<project>.json (/api/lessons/<project>; a task read carries the relevant ones).
// Binds 127.0.0.1, plus one network address only when server.listen (or --listen) names one (docs/fleet.md): then agent
// tokens must be enforced and every request on that address needs a machine token or the human's login.
// ---------- routes ----------
const CARD_RE = /^\/api\/tasks\/[^/]+$/, CARD_WRITE_RE = /^\/api\/tasks\/[^/]+(?:\/|$)/;
export async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  wantsGzip.set(res, acceptsGzip(req.headers['accept-encoding']));
  if (!hostOk(req)) return send(res, 421, { error: 'unknown Host' });
  const url = new URL(req.url || '/', 'http://local');
  const p = url.pathname;
  const gate = remoteGate(req, p, url);
  if (gate) return send(res, gate.status, gate.body);
  if (refreshSpecIndex()) { publishChange(); } // every route answers from the current HEAD's spec facts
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
  // A card's page and the writes to a card ask for its outcomes. After a start the server is still going through them: only these wait.
  if (req.method === 'GET' || req.method === 'HEAD' ? CARD_RE.test(p) : CARD_WRITE_RE.test(p)) await outcomesReady(ROOT);
  if (req.method === 'GET' || req.method === 'HEAD') {
    return readRoutes(req, res, url, sessionHumanMember);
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
    let payload: unknown;
    let type = 'events_api';
    const form = ct.includes('application/x-www-form-urlencoded') ? new URLSearchParams(raw) : null;
    try {
      if (!form) payload = JSON.parse(raw || '{}');
      else if (form.has('payload')) { payload = JSON.parse(form.get('payload')!); type = 'interactive'; }
      else { payload = Object.fromEntries(form.entries()); type = 'slash_commands'; }
    } catch { return send(res, 400, { error: 'invalid JSON' }); }
    const handshake = fieldsOf(payload);
    if (handshake.type === 'url_verification' && typeof handshake.challenge === 'string') {
      return send(res, 200, { challenge: handshake.challenge });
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
    let cb: unknown;
    try { cb = JSON.parse(raw || '{}'); } catch { cb = null; }
    if (!isFields(cb)) return send(res, 400, { error: 'invalid JSON object' });

    const leaseId = String(cb.lease_id || req.headers['x-dasks-lease-id'] || '').trim();
    try {
      assertLeaseHeld(ROOT, 'card', run.card_id, run.actor, leaseId);
    } catch (e) {
      return send(res, 409, { error: `delegate callback fenced: ${messageOf(e) || 'lease not held'}`, rule: 'lease_fenced' });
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
        const evidence = fieldsOf(cb.evidence);
        bundle = writeEvidence(ROOT, run.card_id, {
          ci_sha: evidence.ci_sha !== undefined ? String(evidence.ci_sha) : undefined,
          checks: evidence.checks,
          artifacts: evidence.artifacts,
          summary: evidence.summary !== undefined ? String(evidence.summary) : undefined,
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
      // The card goes to review only with the whole context block.
      const ctx = fieldsOf(cb.context), toReview = !!(ctx.what && ctx.why && ctx.do && ctx.rec && ctx.after);
      if (toReview) {
        patchFields.status = 'review';
      }
      updateTask(ROOT, run.card_id, patchFields, run.actor, {
        ...(toReview ? { context: { what: String(ctx.what), why: String(ctx.why), do: String(ctx.do), rec: String(ctx.rec), after: String(ctx.after) } } : {}),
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
    return writeRoutes(req, res, url, actor);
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

export function onRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  watchSlow(req, res);
  handle(req, res).catch((e) => {
    if (sentLater.has(res)) return; // its reply is on the way (send: a large reply's gzip)
    if (res.headersSent) { res.end(); return; }
    if (e instanceof HttpError) {
      // 503 = nothing was written (repo busy, git failing): tell clients when to try again.
      if (e.status === 503) res.setHeader('Retry-After', String(e.data?.retry_after ?? 1));
      return send(res, e.status, { error: e.message, ...(e.data ?? {}) });
    }
    console.error(e);
    send(res, 500, { error: 'internal error' });
  });
}

// ---------- listen ----------
const servers: http.Server[] = [];
/** SIGTERM/SIGINT (launchctl kickstart -k, kill): stop accepting, let in-flight requests finish (max 5 s), then exit.
 *  Clients (MCP, dasks CLI) retry refused connections, so a restart costs them a short wait, not an error. */
function shutdown(sig: string) {
  if (stopping) return;
  beginShutdown();
  clearInterval(leaseSweepTimer);
  console.log(`${sig}: draining`);
  for (const c of clients) c.end();
  const finish = () => {
    try { slackBridge.stop(); } catch { /* ignore */ }
    try { closeLeasesDb(ROOT); } catch { /* ignore */ }
    try { closeTeamTokensDb(ROOT); } catch { /* ignore */ }
    try { closeDelegatesDb(ROOT); } catch { /* ignore */ }
    try { closeSyncDb(ROOT); } catch { /* ignore */ }
    outcomesServed(ROOT);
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

export async function main() {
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
  void outcomesReady(ROOT);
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
