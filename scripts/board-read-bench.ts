// Board read bench: builds a throwaway board (scripts/bench-board.ts), starts a server on it, and times the read routes.
// One JSON line per route (bytes: the reply as decoded JSON), over --n samples each: warm (the same board again) and right after a write (a note on one card
// before each sample), as min, median and max ms. Then the write itself.
// Usage: node scripts/board-read-bench.ts [--cards 2000] [--n 7] [--store git|sqlite] [--code <checkout>] [paths...]
//   --code  run another checkout's server (an older release, for a before/after) on the same board; default this one.
// The server listens on 127.0.0.1 with auth off and a short env; the board and its store are removed at the end.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { writeBenchBoard } from './bench-board.ts';
import { stopChild } from './stop-child.ts';

const USAGE = 'usage: node scripts/board-read-bench.ts [--cards 2000] [--n 7] [--store git|sqlite] [--code <checkout>] [paths...]\n';
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { cards: { type: 'string', default: '2000' }, n: { type: 'string', default: '7' }, store: { type: 'string', default: 'git' }, code: { type: 'string' } } });
const cards = Number(o.cards), n = Number(o.n), store = o.store;
if (!(cards > 0) || !(n > 0) || (store !== 'git' && store !== 'sqlite')) { process.stderr.write(USAGE); process.exit(2); }
const paths = positionals.length ? positionals : ['/api/board', '/api/tasks', '/api/status', '/api/status/alpha', '/api/stuck', '/api/ready'];
const code = path.resolve(o.code ?? path.join(import.meta.dirname, '..'));

// min: the best case, the steadiest number on a busy machine; median and max for the spread.
const stats = (ms: number[]) => { const s = [...ms].sort((a, b) => a - b), r = (x: number) => Math.round(x * 10) / 10; return { min_ms: r(s[0]), median_ms: r(s[Math.floor(s.length / 2)]), max_ms: r(s[s.length - 1]) }; };
const port = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const url = `http://127.0.0.1:${port}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-read-bench-'));
let srv: ChildProcess | null = null;
try {
  const root = writeBenchBoard(cards, new Date(), path.join(dir, 'board'));
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, ...(store === 'sqlite' ? { store: { mode: 'sqlite', sqlite_path: path.join(dir, 'board.db') } } : {}) }));
  const env: Record<string, string> = { DASKS_ROOT: root, DASKS_CONFIG: cfg, DASKS_PORT: '', DASKS_AUTH_MODE: 'off', DASKS_HOME: path.join(dir, 'home') };
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ']) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  if (store === 'sqlite') {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(code, 'bin/board-store.ts'), 'import', '--root', root], { env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`store import failed: ${r.stderr}`);
  }
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(code, 'src/server.ts')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  srv = server;
  let err = ''; server.stderr!.on('data', (d) => { err = (err + d).slice(-4000); });
  server.once('error', (e) => { err = e.message; }); // it never started: the health loop reports it
  const get = async (p: string) => { const r = await fetch(url + p, { headers: { 'Accept-Encoding': 'gzip' } }); const b = await r.arrayBuffer(); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return b.byteLength; };
  const write = async (i: number) => {
    const w = await fetch(`${url}/api/tasks/alpha.t-c00000`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'bench@local' }, body: JSON.stringify({ note: `bench note ${i}` }) });
    const wb = await w.text(); if (!w.ok) throw new Error(`write: HTTP ${w.status} ${wb}`);
  };
  for (const until = Date.now() + 120_000; ;) {
    if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}: ${err}`);
    if (Date.now() > until) throw new Error(`server not healthy within 120 s: ${err}`);
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  let w = 0;
  for (const p of paths) {
    const warm: number[] = [], after: number[] = []; let bytes = 0;
    await get(p);
    for (let i = 0; i < n; i++) { const a = performance.now(); bytes = await get(p); warm.push(performance.now() - a); }
    for (let i = 0; i < n; i++) { await write(w++); const a = performance.now(); await get(p); after.push(performance.now() - a); }
    console.log(JSON.stringify({ store, cards, path: p, warm: stats(warm), after_write: stats(after), bytes }));
  }
  const wt: number[] = [];
  for (let i = 0; i < n; i++) { const a = performance.now(); await write(w++); wt.push(performance.now() - a); }
  console.log(JSON.stringify({ store, cards, path: 'POST note', ...stats(wt) }));
} finally {
  await stopChild(srv);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
