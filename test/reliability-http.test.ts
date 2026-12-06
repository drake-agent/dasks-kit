import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createTask } from '../src/lib/write.ts';
import { leasesDbPath } from '../src/lib/leases-store.ts';
import { tempRepo } from './helpers.ts';
import { freePort, stopServer } from './spec-support.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src/server.ts');
const sha256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

async function startBoard(opts: { authMode: 'off' | 'warn' | 'enforce'; extraConfig?: Record<string, unknown> }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-rel-home-'));
  const { root, cleanup } = tempRepo();
  const card = createTask(root, { goal: 'shared', title: 'Reliability integration card' }, 'helper');
  const port = await freePort();
  const cfgFile = path.join(root, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    server: { hosts: ['127.0.0.1'], port },
    auth: { mode: opts.authMode, store: 'user' },
    ...(opts.extraConfig ?? {}),
  }));

  const tokRun = spawnSync(process.execPath, [path.join(ROOT, 'bin/dasks-tokens.ts'), 'issue', 'runner@worker-a', '--note', 'test'], {
    env: { ...process.env, HOME: home, DASKS_ROOT: root },
    encoding: 'utf8',
  });
  assert.equal(tokRun.status, 0, tokRun.stderr);
  const token = tokRun.stdout.trim();

  const proc: ChildProcess = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOME: home, DASKS_ROOT: root, DASKS_CONFIG: cfgFile, DASKS_PORT: '', DASKS_AUTH_MODE: opts.authMode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url, root, card: card.id, token,
    stop: async () => { await stopServer(proc); cleanup(); fs.rmSync(home, { recursive: true, force: true }); },
  };
}

for (const authMode of ['off', 'warn', 'enforce'] as const) {
  test(`leases HTTP: auth.mode=${authMode} enforces verified Bearer token on /api/leases/* writes`, async () => {
    const b = await startBoard({ authMode });
    try {
      const list0 = await fetch(`${b.url}/api/leases`);
      assert.equal(list0.status, 200);
      assert.deepEqual((await list0.json() as any).leases, []);
      assert.equal(fs.existsSync(leasesDbPath(b.root)), false);

      const unauth = await fetch(`${b.url}/api/leases/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'runner@worker-a' },
        body: JSON.stringify({ kind: 'card', key: b.card, ttl_s: 60 }),
      });
      assert.equal(unauth.status, 401);

      const headers = { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'runner@worker-a', Authorization: `Bearer ${b.token}` };
      const acq = await fetch(`${b.url}/api/leases/acquire`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: b.card, ttl_s: 60 }),
      });
      assert.equal(acq.status, 200);
      const acqBody = await acq.json() as any;
      assert.equal(acqBody.acquired, true);
      assert.equal(acqBody.lease.holder, 'runner@worker-a');
      const leaseId = acqBody.lease.lease_id;

      const spoof = await fetch(`${b.url}/api/leases/acquire`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: 'other.t-1', holder: 'runner@worker-b', ttl_s: 60 }),
      });
      assert.equal(spoof.status, 403);

      const forceAttempt = await fetch(`${b.url}/api/leases/release`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: b.card, force: true }),
      });
      assert.equal(forceAttempt.status, 403);

      const badRenew = await fetch(`${b.url}/api/leases/renew`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: b.card, lease_id: '00000000-0000-0000-0000-000000000000', ttl_s: 90 }),
      });
      assert.equal(badRenew.status, 409);

      const okRenew = await fetch(`${b.url}/api/leases/renew`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: b.card, lease_id: leaseId, ttl_s: 90 }),
      });
      assert.equal(okRenew.status, 200);

      const rel = await fetch(`${b.url}/api/leases/release`, {
        method: 'POST', headers,
        body: JSON.stringify({ kind: 'card', key: b.card, lease_id: leaseId }),
      });
      assert.equal(rel.status, 200);
      assert.equal((await rel.json() as any).released, true);
    } finally { await b.stop(); }
  });
}

test('HTTP: /api/runner-config resolves host policy and /api/tasks/:id/review-runs enforces proven_review_mode', async () => {
  const b = await startBoard({
    authMode: 'enforce',
    extraConfig: {
      runners: {
        default: { split_heavy_queue: true, proven_review_mode: 'enforce', breaker: { enabled: true, threshold: 2 } },
        hosts: { 'worker-a': { max_parallel: 4 } },
      },
    },
  });
  try {
    const rCfg = await fetch(`${b.url}/api/runner-config?host=worker-a`);
    assert.equal(rCfg.status, 200);
    const cfgJson = await rCfg.json() as any;
    assert.equal(cfgJson.host, 'worker-a');
    assert.equal(cfgJson.source, 'host');
    assert.equal(cfgJson.max_parallel, 4);
    assert.equal(cfgJson.split_heavy_queue, true);
    assert.equal(cfgJson.proven_review_mode, 'enforce');

    const answer = 'One speculative concern.\n';
    const rr = await fetch(`${b.url}/api/tasks/${b.card}/review-runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'runner@worker-a', Authorization: `Bearer ${b.token}` },
      body: JSON.stringify({
        pass: 1,
        head: 'a'.repeat(40),
        base: 'main',
        merge_base: 'b'.repeat(40),
        tier: 'normal',
        mode: 'simple',
        reviewer: 'reviewer-a',
        impl: 'claude',
        verdict: 'open',
        open: 1,
        noted: 0,
        at: '2026-12-06T00:00:00Z',
        log_sha256: sha256(answer),
        answer,
        findings: [{ id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'No repro', proof_kind: 'unproven' }],
      }),
    });
    assert.equal(rr.status, 201, await rr.clone().text());
    const rrJson = await rr.json() as any;
    assert.equal(rrJson.row.verdict, 'clean');
    assert.equal(rrJson.row.open, 0);
    assert.deepEqual(rrJson.row.proof_summary.downgraded, ['R1']);
  } finally { await b.stop(); }
});
