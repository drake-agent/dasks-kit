// Run fencing: a card write naming a run other than the card's run_id (X-Dasks-Run) is refused with nothing written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createTask, readTask, updateTask } from '../src/lib/write.ts';
import { resetAttempts } from '../src/lib/outcome.ts';
import { tempRepo } from './helpers.ts';

const SERVER = path.resolve(import.meta.dirname, '../src/server.ts');

function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); s.on('error', rej); });
}
async function startServer(root: string): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const cfgFile = path.join(root, 'test-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ server: { hosts: ['127.0.0.1'], port } }));
  const proc = spawn(process.execPath, [SERVER], { env: { ...process.env, DASKS_ROOT: root, DASKS_CONFIG: cfgFile, DASKS_PORT: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return { url, proc }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill(); throw new Error('server did not start');
}
const post = async (url: string, actor: string, body: unknown, run?: string) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor, ...(run !== undefined ? { 'X-Dasks-Run': run } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};

test('updateTask: a write naming another run is refused under the lock; no lease renewed', () => {
  const { root, cleanup } = tempRepo();
  try {
    const t = createTask(root, { goal: 'beta', title: 'Fenced card' }, 'helper');
    const a = updateTask(root, t.id, {}, 'a@x', { claim: { op: 'claim', who: 'a@x' } });
    const b = updateTask(root, t.id, {}, 'b@x', { claim: { op: 'claim', who: 'b@x', force: true } });
    assert.notEqual(a.run_id, b.run_id);
    const before = readTask(root, t.id);
    assert.throws(() => updateTask(root, t.id, { now: 'still building' }, 'a@x', { run: a.run_id, appendNote: 'late note' }),
      (e: any) => e.status === 409 && e.data?.rule === 'stale-run');
    const after = readTask(root, t.id);
    assert.equal(after.version, before.version);
    assert.equal(after.claim_seen ?? '', before.claim_seen ?? '');
    assert.ok(!after.body.includes('late note'));
    // the current run, no run and an empty run all pass
    updateTask(root, t.id, {}, 'b@x', { run: b.run_id, appendNote: 'current run' });
    updateTask(root, t.id, {}, 'b@x', { appendNote: 'no run' });
    updateTask(root, t.id, {}, 'b@x', { run: '', appendNote: 'empty run' });
  } finally { cleanup(); }
});

test('updateTask: after an attempt reset the run it ended is refused (409 stale-run, nothing written); no run still passes', () => {
  const { root, cleanup } = tempRepo();
  try {
    const t = createTask(root, { goal: 'beta', title: 'Reset card' }, 'helper');
    const a = updateTask(root, t.id, {}, 'a@x', { claim: { op: 'claim', who: 'a@x' } });
    const reset = resetAttempts(root, t.id, 'start over', 'user');
    assert.equal(reset.run_id ?? '', '');
    assert.throws(() => updateTask(root, t.id, {}, 'a@x', { run: a.run_id, appendNote: 'late note' }),
      (e: any) => e.status === 409 && e.data?.rule === 'stale-run');
    assert.ok(!readTask(root, t.id).body.includes('late note'));
    updateTask(root, t.id, {}, 'a@x', { appendNote: 'no run' });
  } finally { cleanup(); }
});

test('updateTask: a claim naming the current run continues it (same run_id and attempt)', () => {
  const { root, cleanup } = tempRepo();
  try {
    const t = createTask(root, { goal: 'beta', title: 'Continued card' }, 'helper');
    const a = updateTask(root, t.id, {}, 'r@x', { claim: { op: 'claim', who: 'r@x' } });
    const rel = updateTask(root, t.id, {}, 'r@x', { claim: { op: 'release', who: 'r@x' } });
    assert.equal(rel.status, 'todo');
    const again = updateTask(root, t.id, {}, 'r@x', { claim: { op: 'claim', who: 'r@x' }, run: a.run_id });
    assert.equal(again.run_id, a.run_id);
    assert.equal(again.attempt, a.attempt);
    assert.equal(again.status, 'doing');
    // without the header the same claim starts a new run
    updateTask(root, t.id, {}, 'r@x', { claim: { op: 'release', who: 'r@x' } });
    const fresh = updateTask(root, t.id, {}, 'r@x', { claim: { op: 'claim', who: 'r@x' } });
    assert.notEqual(fresh.run_id, a.run_id);
  } finally { cleanup(); }
});

test('server: every card write route refuses a stale X-Dasks-Run with 409 stale-run; no header or empty passes', async () => {
  const { root, cleanup } = tempRepo();
  const t = createTask(root, { goal: 'beta', title: 'Route fence' }, 'helper');
  const s = await startServer(root);
  try {
    const base = `${s.url}/api/tasks/${t.id}`;
    const a = await post(`${base}/claim`, 'a@x', {});
    assert.equal(a.status, 200, JSON.stringify(a.json));
    const b = await post(`${base}/claim`, 'b@x', { force: true });
    assert.equal(b.status, 200);
    const old = a.json.run_id as string;
    assert.ok(old && old !== b.json.run_id);
    const v = b.json.version;
    for (const [route, body] of [
      ['', { note: 'old run note' }],
      ['/release', {}],
      ['/finish', { result: 'x.log' }],
      ['/claim', {}],
      ['/messages', { text: 'hello', to: 'user', kind: 'fyi' }],
      ['/live', { run_id: 'r1', seq: 1 }],
      ['/outcome', { state: 'failed', note: 'n', evidence: ['x.log'] }],
    ] as const) {
      const r = await post(base + route, 'a@x', body, old);
      assert.equal(r.status, 409, `${route}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.rule, 'stale-run', route);
    }
    const cur = await (await fetch(base)).json() as any;
    assert.equal(cur.version, v, 'nothing was written');
    assert.equal(cur.claimed_by, 'b@x');
    assert.equal((await post(base, 'b@x', { note: 'current' }, b.json.run_id)).status, 200);
    assert.equal((await post(base, 'b@x', { note: 'none' })).status, 200);
    assert.equal((await post(base, 'b@x', { note: 'empty' }, '')).status, 200);
  } finally { s.proc.kill(); cleanup(); }
});

test('client headers: X-Dasks-Run only on writes to the run card', async () => {
  const { runHeader } = await import('../src/lib/connection.mjs');
  const env = { DASKS_RUN_ID: 'run-1', DASKS_RUN_CARD: 'beta.t-one' };
  assert.deepEqual(runHeader('POST', '/api/tasks/beta.t-one', env), { 'X-Dasks-Run': 'run-1' });
  assert.deepEqual(runHeader('POST', '/api/tasks/beta.t-one/finish', env), { 'X-Dasks-Run': 'run-1' });
  assert.deepEqual(runHeader('GET', '/api/tasks/beta.t-one', env), {});
  assert.deepEqual(runHeader('POST', '/api/tasks/beta.t-other', env), {});
  assert.deepEqual(runHeader('POST', '/api/tasks/beta.t-one-more', env), {});
  assert.deepEqual(runHeader('POST', '/api/tasks', env), {});
  assert.deepEqual(runHeader('POST', '/api/tasks/beta.t-one', {}), {});
  const { routeCard, runEnv } = await import('../src/lib/run-claim.ts');
  assert.equal(routeCard('/api/tasks/beta.t-one/live'), 'beta.t-one');
  assert.equal(routeCard('/api/tasks/beta.t-one?log=0'), 'beta.t-one');
  assert.equal(routeCard('/api/ready'), '');
  assert.deepEqual(runEnv('beta.t-one', 'run-1'), { DASKS_RUN_ID: 'run-1', DASKS_RUN_CARD: 'beta.t-one' });
  assert.deepEqual(runEnv('beta.t-one', ''), {});
});

test('dask CLI sends X-Dasks-Run only for its run card', () => {
  const dask = fs.readFileSync(path.resolve(import.meta.dirname, '../bin/dask'), 'utf8');
  const fn = /def run_header\(method, path\):[\s\S]*?\n\n/.exec(dask)?.[0];
  assert.ok(fn, 'run_header exists');
  const py = `import os, re, urllib.parse\n${fn}\nprint(run_header("POST", "/api/tasks/beta.t-one/finish"), run_header("POST", "/api/tasks/beta.t-two"), run_header("GET", "/api/tasks/beta.t-one"))`;
  const out = execFileSync('python3', ['-c', py], { env: { ...process.env, DASKS_RUN_ID: 'run-1', DASKS_RUN_CARD: 'beta.t-one' }, encoding: 'utf8' }).trim();
  assert.equal(out, "{'X-Dasks-Run': 'run-1'} {} {}");
});
