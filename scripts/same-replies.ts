// Same replies before and after a change: starts a server (this checkout, or --code <another checkout>) on a fixed
// synthetic board (scripts/bench-board.ts), sends a fixed list of reads, then a few writes and the reads again, and
// prints one sha256 per reply. Replies are normalized first: every timestamp becomes "T" and the clock fields (now,
// as_of, age_hours, the board's top-level version counter) are left out, so the same code gives the same hashes on any
// day. test/same-replies.test.ts compares them with test/fixtures/same-replies.json, made by the release before.
// Usage: node scripts/same-replies.ts [--code <checkout>] [--store git|sqlite] [--dump <dir>]
//   --dump  also write each normalized reply to <dir>/<n>.txt, to diff two runs.
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { writeBenchBoard } from './bench-board.ts';
import { stopChild } from './stop-child.ts';

/** Cards on the fixed board: every status, chains, missing and cancelled dependencies, asks, specs, a version gate. */
export const SAME_REPLY_CARDS = 150;
const READS = [
  '/api/board', '/api/tasks', '/api/tasks?status=open&fields=slim', '/api/tasks?goal=beta,gamma&status=review',
  '/api/tasks?limit=40', '/api/tasks?limit=40&cursor=beta.t-c00041', '/api/tasks?status=all&fields=id,body,pr',
  '/api/tasks/alpha.t-c00000', '/api/tasks/gamma.t-c00012',
  '/api/status', '/api/status?format=text', '/api/status/alpha', '/api/status/beta?format=text', '/api/status/omega',
  '/api/stuck', '/api/ready', '/api/ready?all=1', '/api/ready?goal=delta', '/api/versions',
];
/** Writes between the two read rounds: a note, a field change, a new dependency (moves the stuck and ready lists). */
const WRITES: [string, Record<string, unknown>][] = [
  ['/api/tasks/alpha.t-c00000', { note: 'same-replies note' }],
  ['/api/tasks/beta.t-c00001', { priority: 'p1' }],
  ['/api/tasks/gamma.t-c00002', { depends_on: 'gamma.t-c00007' }],
];
const TIME = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?/g;
const CLOCK_KEYS = new Set(['now', 'as_of', 'age_hours']);

/** A reply as compared: JSON without the clock fields (and /api/board's version counter), timestamps as "T". */
export function normalize(route: string, text: string, json: boolean): string {
  if (!json) return text.replace(TIME, 'T');
  const v = JSON.parse(text, (k, x) => (CLOCK_KEYS.has(k) ? undefined : x));
  if (route === '/api/board' && v && typeof v === 'object') delete v.version;
  return JSON.stringify(v).replace(TIME, 'T');
}

/** A GET as sent (fetch would unzip on its own): status, headers, the body bytes. */
const rawGet = (u: string, gz: boolean) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((ok, no) => {
  http.get(u, { headers: gz ? { 'Accept-Encoding': 'gzip' } : {} }, (res) => {
    const c: Buffer[] = []; res.on('data', (d) => c.push(d)); res.on('end', () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(c) }));
  }).on('error', no);
});
const freePort = () => new Promise<number>((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });

/** Every normalized reply, in order, named `<round> <status> <route>`. */
export async function collectReplies(opts: { code?: string; store?: 'git' | 'sqlite' } = {}): Promise<{ name: string; text: string }[]> {
  const code = path.resolve(opts.code ?? path.join(import.meta.dirname, '..'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-same-replies-'));
  let srv: ChildProcess | null = null;
  try {
    const root = writeBenchBoard(SAME_REPLY_CARDS, new Date(), path.join(dir, 'board'));
    const port = await freePort();
    const cfg = path.join(dir, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, ...(opts.store === 'sqlite' ? { store: { mode: 'sqlite', sqlite_path: path.join(dir, 'board.db') } } : {}) }));
    const env: Record<string, string> = { DASKS_ROOT: root, DASKS_CONFIG: cfg, DASKS_PORT: '', DASKS_AUTH_MODE: 'off', DASKS_GATES: 'enforce', DASKS_HOME: path.join(dir, 'home') };
    for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ']) if (process.env[k] !== undefined) env[k] = process.env[k]!;
    if (opts.store === 'sqlite') {
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(code, 'bin/board-store.ts'), 'import', '--root', root], { env, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`store import failed: ${r.stderr}`);
    }
    const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(code, 'src/server.ts')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    srv = server;
    let err = ''; server.stderr!.on('data', (d) => { err = (err + d).slice(-4000); });
    server.once('error', (e) => { err = e.message; }); // it never started: the health loop reports it
    const url = `http://127.0.0.1:${port}`;
    for (const until = Date.now() + 120_000; ;) {
      if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}: ${err}`);
      if (Date.now() > until) throw new Error(`server not healthy within 120 s: ${err}`);
      try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 50));
    }
    const out: { name: string; text: string }[] = [];
    const round = async (n: number) => {
      for (const route of READS) for (const gz of [false, true]) {
        // the same read plain and gzipped: both must carry the same reply
        const r = await rawGet(url + route, gz);
        const body = (r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.body) : r.body).toString('utf8');
        out.push({ name: `${n} ${r.status} ${route}${gz ? ' (gzip)' : ''}`, text: normalize(route, body, /json/.test(String(r.headers['content-type'] ?? ''))) });
      }
    };
    await round(1);
    for (const [route, body] of WRITES) {
      const w = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'same-replies@local' }, body: JSON.stringify(body) });
      const text = await w.text();
      out.push({ name: `write ${w.status} ${route}`, text: normalize(route, text, true) });
    }
    await round(2);
    return out;
  } finally {
    await stopChild(srv);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

if (import.meta.main) {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const replies = await collectReplies({ code: arg('--code'), store: arg('--store') === 'sqlite' ? 'sqlite' : 'git' });
  const dump = arg('--dump');
  if (dump) { fs.mkdirSync(dump, { recursive: true }); replies.forEach((r, i) => fs.writeFileSync(path.join(dump, `${String(i).padStart(3, '0')}.txt`), `${r.name}\n${r.text}\n`)); }
  console.log(JSON.stringify(Object.fromEntries(replies.map((r) => [r.name, sha(r.text)])), null, 1));
}
