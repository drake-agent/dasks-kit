import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, isAllowedBindHost, isLoopback, isWildcard } from './lib/config.ts';
import { runFence, runOf } from './lib/run-fence.ts';
import { acceptsGzip } from './lib/task-reads.ts';
import { HttpError, sanitizeActor } from './lib/write.ts';
import { alarmWrite } from './lib/alarm-routes.ts';
import { bearerOf, sessionCookie, tokenStoreReport } from './lib/auth.ts';
import { closeLeasesDb } from './lib/leases-store.ts';
import { isMember } from './lib/team.ts';
import { closeTeamTokensDb } from './lib/team-tokens.ts';
import { closeDelegatesDb } from './lib/delegate.ts';
import { closeSyncDb } from './lib/sync-store.ts';
import {
  ROOT, cfg, TEAM_MODE, tailscaleProxyReq, NETWORK, TLS, SCHEME, sessionsOrNull, board, refreshSpecIndex, clients,
  stopping, beginShutdown, publishChange,
} from './routes/runtime.ts';
import { noteReadInputs } from './routes/card-view.ts';
import { wantsGzip, send, sentLater, setAllowedHosts, hostOk, originOk, safeDecode } from './routes/http.ts';
import { leaseSweepTimer, alarmCtx, slackBridge } from './routes/services.ts';
import { requireBoardHuman, tokenActor, tokenStoreCfg, AUTH_ERROR, remoteReq, DELEGATE_CB_RE, remoteGate, logPath, resolveToken } from './routes/access.ts';
import { answerAsk, login, logout, decide } from './routes/decisions.ts';
import { delegateCallback } from './routes/delegate-callback.ts';
import { slackWebhook } from './routes/slack-webhook.ts';
import { readRoutes } from './routes/reads.ts';
import { writeRoutes } from './routes/writes.ts';
import { outcomesReady, outcomesServed } from './lib/outcome-history.ts';

// Dasks server: thin HTTP API + static UI over data/, SSE live reload.
// Per-project pages at /p/<project> (one per goal), laid out by data/views/<project>.json (agents write it via
// /api/views/<project>), with the project's "Ideas for later" from data/ideas/<project>.json (/api/ideas/<project>) and its
// lessons from data/lessons/<project>.json (/api/lessons/<project>; a task read carries the relevant ones).
// Binds 127.0.0.1, plus one network address only when server.listen (or --listen) names one (docs/fleet.md): then agent
// tokens must be enforced and every request on that address needs a machine token or the human's login.
// ---------- routes ----------
const CARD_RE = /^\/api\/tasks\/[^/]+$/, CARD_WRITE_RE = /^\/api\/tasks\/[^/]+(?:\/|$)/;
/** Who a request acts as, and the member whose login it carries; or why its token is refused. Throws (requireBoardHuman) when a
 *  human's write lacks a valid session, CSRF token or same-origin Origin. */
function requester(req: http.IncomingMessage, p: string): { actor: string; sessionHumanMember: string | null } | { refused: NonNullable<ReturnType<typeof resolveToken>> } {
  let actor = sanitizeActor(req.headers['x-dasks-actor']);
  const sid = sessionCookie(req), sessions = sid ? sessionsOrNull() : null;
  const sessionHumanMember = sessions && sessions.valid(sid) ? (sessions.memberOf(sid) ?? 'user') : null;
  const claimingHuman = actor.toLowerCase() === 'user' || (TEAM_MODE && isMember(actor, cfg.team));
  // Agent identity tokens (docs/auth.md), once, before any route: a valid token sets the actor; in
  // enforce a write without one is refused here. Human principals keep the session+CSRF path below.
  if (!claimingHuman && !(TEAM_MODE && sessionHumanMember && !bearerOf(req) && !req.headers['x-dasks-actor'])) {
    const refused = resolveToken(req, p, actor);
    if (refused) return { refused };
    actor = tokenActor.get(req) ?? actor;
  }
  // A human write (actor "user" in personal mode, or a registered member handle / logged-in human session in team mode)
  // must carry a valid session + CSRF + same-origin Origin (requireBoardHuman: 401/403 otherwise).
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  const provesItself = p === '/api/session' || p === '/api/session/logout' || p === '/webhooks/slack' || DELEGATE_CB_RE.test(p); // checked by its own route
  if ((claimingHuman || (TEAM_MODE && sessionHumanMember && !tokenActor.has(req))) && !isRead && !provesItself) {
    const human = requireBoardHuman(req);
    actor = TEAM_MODE ? human.member : 'user';
  }
  return { actor, sessionHumanMember };
}

export async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  wantsGzip.set(res, acceptsGzip(req.headers['accept-encoding']));
  if (!hostOk(req)) return send(res, 421, { error: 'unknown Host' });
  const url = new URL(req.url || '/', 'http://local'); // pin-ok: dummy base for parsing relative request URLs, never contacted
  const p = url.pathname;
  const gate = remoteGate(req, p, url);
  if (gate) return send(res, gate.status, gate.body);
  if (refreshSpecIndex()) { publishChange(); } // every route answers from the current HEAD's spec facts
  noteReadInputs();
  const who = requester(req, p);
  if ('refused' in who) return send(res, who.refused.status, { error: AUTH_ERROR[who.refused.reason], rule: 'auth', reason: who.refused.reason });
  const { actor, sessionHumanMember } = who;
  // A card's page and the writes to a card ask for its outcomes. After a start the server is still going through them: only these wait.
  if (req.method === 'GET' || req.method === 'HEAD' ? CARD_RE.test(p) : CARD_WRITE_RE.test(p)) await outcomesReady(ROOT);
  if (req.method === 'GET' || req.method === 'HEAD') {
    return readRoutes(req, res, url, sessionHumanMember);
  }

  // Callers with a proof of their own (a signature or a run token), checked where they are handled.
  if (req.method === 'POST' && p === '/webhooks/slack') return slackWebhook(req, res);
  const callback = req.method === 'POST' ? DELEGATE_CB_RE.exec(p) : null;
  if (callback) return delegateCallback(req, res, callback[1]);

  // Human routes: checked before any body is read. Nothing else under /api/session or /api/decisions writes.
  if (req.method === 'POST' && p === '/api/session') return login(req, res);
  if (req.method === 'POST' && p === '/api/session/logout') return logout(req, res);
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
