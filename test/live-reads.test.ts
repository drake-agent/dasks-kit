// Connections that stay open on a team token: each gives its place back however it ends, and a refusal says why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { MAX_WAITERS } from '../src/lib/messages.ts';
import { issueTeamToken } from '../src/lib/team-tokens.ts';
import { stopChild } from '../scripts/stop-child.ts';
import { task, tempRepo } from './helpers.ts';

const KIT = path.resolve(import.meta.dirname, '..');
const CARD = 'beta.t-smpl', PER_TOKEN = 8;

async function teamBoard() {
  const { root, cleanup } = tempRepo([task(), task({ id: 'alpha.t-other' })]);
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close(); await once(probe, 'close');
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, store: { mode: 'sqlite' }, team: { mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@example.com', name: 'Alex' } } } }));
  const env = { ...process.env, DASKS_ROOT: root, DASKS_CONFIG: config, DASKS_PORT: '', DASKS_HOME: path.join(root, 'run', 'home') };
  execFileSync(process.execPath, [path.join(KIT, 'bin/board-store.ts'), 'import', '--root', root], { env, stdio: 'pipe' });
  const srv: ChildProcess = spawn(process.execPath, [path.join(KIT, 'src/server.ts')], { env, stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  const stop = async () => { await stopChild(srv); cleanup(); };
  const up = async () => { try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } };
  for (const until = Date.now() + 60_000; !(await up());) {
    if (srv.exitCode !== null || Date.now() > until) { await stop(); throw new Error('the board did not start'); }
    await new Promise((r) => setTimeout(r, 50));
  }
  const token = (projectScope = '') => issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', projectScope }).token;
  const get = (route: string, bearer = '', signal?: AbortSignal) => fetch(url + route, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {}, signal });
  return { get, token, stop };
}
/** Tries until `ok`: a closed connection reaches the server a moment after the client closed it. */
async function eventually(ok: () => Promise<boolean>, what: string) {
  for (const until = Date.now() + 10_000; !(await ok());) {
    assert.ok(Date.now() < until, what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('a token gets its places back when its event pages and its waits are closed', async () => {
  const b = await teamBoard();
  try {
    const bearer = b.token();
    const isFull = async () => { const c = new AbortController(), r = await b.get('/api/events', bearer, c.signal); c.abort(); return r.status === 429; };

    const pages = new AbortController();
    for (let i = 0; i < PER_TOKEN; i++) assert.equal((await b.get('/api/events', bearer, pages.signal)).status, 200);
    const ninth = await b.get('/api/wait?timeout=1', bearer);
    assert.equal(ninth.status, 429);
    assert.deepEqual(await ninth.json(), { error: 'too many live connections for this token', max_per_token: PER_TOKEN });
    pages.abort();
    await eventually(async () => !(await isFull()), 'closed pages still count');

    for (const route of ['/api/wait?timeout=60', `/api/tasks/${CARD}/messages/wait?since=0&timeout=60`]) {
      const c = new AbortController();
      // The probe itself takes a place for a moment: a wait refused meanwhile asks again.
      const hold = async () => { try { while ((await b.get(route, bearer, c.signal)).status === 429); } catch { /* closed below */ } };
      const open = Array.from({ length: PER_TOKEN }, hold);
      await eventually(isFull, `${route} does not count`);
      c.abort(); await Promise.all(open);
      await eventually(async () => !(await isFull()), `a closed ${route} still counts`);
    }
  } finally { await b.stop(); }
});

test('a message wait the board has no room for does not stay on the token', async () => {
  const b = await teamBoard();
  try {
    const bearer = b.token(), route = `/api/tasks/${CARD}/messages/wait?since=0&timeout=60`, others = new AbortController();
    const open = Array.from({ length: MAX_WAITERS }, () => b.get(route, '', others.signal).catch(() => null));
    const full = async () => { const c = new AbortController(), t = setTimeout(() => c.abort(), 500); try { return (await b.get(route, '', c.signal)).status === 503; } catch { return false; } finally { clearTimeout(t); } };
    await eventually(full, 'the board never filled up');
    for (let i = 0; i <= PER_TOKEN; i++) {
      const r = await b.get(route, bearer);
      assert.equal(r.status, 503, `try ${i + 1}: ${await r.text()}`);
      assert.equal(r.headers.get('retry-after'), '5');
    }
    others.abort(); await Promise.all(open);
  } finally { await b.stop(); }
});

test('a scoped token waits on its own project only, and a bad query is a 400 that names it', async () => {
  const b = await teamBoard();
  try {
    const bearer = b.token('beta');
    const own = await (await b.get('/api/wait?project=beta&since=0', bearer)).json() as { changed: boolean; tasks: { id: string }[] };
    assert.deepEqual([own.changed, own.tasks.map((t) => t.id)], [true, [CARD]]);
    assert.equal((await b.get('/api/wait?project=alpha&since=0', bearer)).status, 403);
    const cases: [string, string][] = [
      ['/api/wait?card=nope', 'bad card id'], ['/api/wait?project=A!', 'bad project id'], [`/api/wait?card=${CARD}&project=alpha`, 'card does not belong to project'],
      ['/api/wait?since=-1', 'since must be a non-negative integer'], ['/api/wait?timeout=soon', 'timeout must be an integer in seconds (1..120)'],
    ];
    for (const [route, error] of cases) {
      const r = await b.get(route);
      assert.deepEqual([r.status, await r.json()], [400, { error }], route);
    }
    const quiet = await (await b.get('/api/wait?timeout=1')).json() as { changed: boolean; timeout: boolean };
    assert.deepEqual([quiet.changed, quiet.timeout], [false, true]);
  } finally { await b.stop(); }
});
