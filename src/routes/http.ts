import http from 'node:http';
import { gzip, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { acceptsGzip } from '../lib/task-reads.ts';
import { HttpError } from '../lib/write-commit.ts';
import { cfg, TEAM_MODE } from './runtime.ts';

export const MAX_BODY = 64 * 1024;
/** Shared by the readers, writers and request body limits for the two larger payloads. */
export const SPEC_PATH = /^\/api\/tasks\/([^/]+)\/spec$/;
export const REVIEW_RUNS_PATH = /^\/api\/tasks\/([^/]+)\/review-runs$/;
/** How long one built /api/board reply (JSON and gzip) is served again for the same key. */
export const BOARD_REPLY_MS = 3000;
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
export function cachedReply(slot: string, key: () => string, maxAgeMs: number, build: () => string): Reply {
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
export async function sendReply(req: http.IncomingMessage, res: http.ServerResponse, get: () => Reply) {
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
/** Responses whose request accepts gzip (set at the top of handle(); send() has no req). */
export const wantsGzip = new WeakMap<http.ServerResponse, boolean>();
/** JSON replies of 1 KB or more are gzipped for clients that accept it; every JSON reply carries Vary: Accept-Encoding.
 *  Other types (text, HTML) are sent as they are. */
const GZIP_MIN = 1024;
export function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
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
export const sentLater = new WeakSet<http.ServerResponse>();

export const SECURITY_HEADERS = {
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
export function readJson(req: http.IncomingMessage, limit = MAX_BODY, drain = false): Promise<Record<string, unknown>> {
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

export function readRawBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<string> {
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
export function setAllowedHosts(port: number) {
  allowedHosts = new Set([...cfg.server.hosts, 'localhost', ...cfg.server.extra_allowed_hosts].map((h) => `${h}:${port}`.toLowerCase()));
  // Tailscale HTTPS proxy forwards portless FQDN Host header.
  if (TEAM_MODE && cfg.team.tailscale_host) {
    allowedHosts.add(cfg.team.tailscale_host.toLowerCase());
  }
}
export function hostOk(req: http.IncomingMessage): boolean {
  // Blocks DNS-rebinding: the Host header must be one of our own addresses.
  return allowedHosts.has(String(req.headers.host || '').toLowerCase());
}
export function originOk(req: http.IncomingMessage): boolean {
  const o = req.headers.origin;
  if (!o) return true; // non-browser clients (curl, workers)
  try { return allowedHosts.has(new URL(o).host.toLowerCase()); } catch { return false; }
}

export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'bad URL encoding'); }
}
