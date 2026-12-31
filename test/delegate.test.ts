// Phase 2 Cloud Delegate integration tests:
// SSRF URL guard, official-project gate (403 project_not_official), human-only launch,
// HMAC-signed webhook dispatch, single-use card-scoped token enforcement, lease_id fencing,
// progress/evidence/completed callbacks + auto-revocation, concurrency cap (429), and cancellation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { hashPassphrase } from '../src/lib/auth.ts';
import {
  closeDelegatesDb, createDelegateRun, dispatchDelegateRun, signDelegatePayload,
  sweepExpiredDelegateRuns, updateDelegateRun, verifyDelegateSignature,
} from '../src/lib/delegate.ts';
import { isSafeDelegateUrl } from '../src/lib/team.ts';
import { tempRepo } from './helpers.ts';

const SERVER = path.resolve(import.meta.dirname, '..', 'src', 'server.ts');
const BOARD_STORE_BIN = path.resolve(import.meta.dirname, '..', 'bin', 'board-store.ts');

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

test('isSafeDelegateUrl blocks metadata IPs, wildcards, credentials, and non-Tailnet plain HTTP', () => {
  assert.equal(isSafeDelegateUrl('https://runner.example.com/delegate'), true);
  assert.equal(isSafeDelegateUrl('http://127.0.0.1:9090/hook'), true);
  assert.equal(isSafeDelegateUrl('http://100.88.12.34:8080/hook'), true);
  assert.equal(isSafeDelegateUrl('http://worker.tailnet.ts.net/hook'), true);

  assert.equal(isSafeDelegateUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafeDelegateUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafeDelegateUrl('http://metadata.google.internal/computeMetadata'), false);
  assert.equal(isSafeDelegateUrl('http://0.0.0.0:8080/hook'), false);
  const withCreds = new URL('https://runner.example.com/hook');
  withCreds.username = 'alice';
  withCreds.password = 'demo';
  assert.equal(isSafeDelegateUrl(withCreds.toString()), false);
  assert.equal(isSafeDelegateUrl('http://public-runner.example.com/hook'), false);
  assert.equal(isSafeDelegateUrl('file:///etc/passwd'), false);
});

test('signDelegatePayload and verifyDelegateSignature round-trip HMAC-SHA256', () => {
  const secret = 'delegate-hmac-secret-123';
  const raw = JSON.stringify({ event: 'delegate.start', run_id: 'del_0123456789ab' });
  const sig = signDelegatePayload(raw, secret);
  assert.equal(verifyDelegateSignature(raw, sig, secret), true);
  assert.equal(verifyDelegateSignature(raw + ' ', sig, secret), false);
  assert.equal(verifyDelegateSignature(raw, sig, 'wrong-secret'), false);
});

test('delegate hardening: redirect refused, missing command rejects cleanly without crash, conditional state & expiry sweep', async () => {
  const { root, cleanup } = tempRepo();
  const redirPort = await freePort();
  const redirSrv = http.createServer((_req, res) => {
    res.writeHead(307, { Location: 'https://evil.example/steal' });
    res.end();
  });
  await new Promise<void>((r) => redirSrv.listen(redirPort, '127.0.0.1', () => r()));
  try {
    const basePayload = {
      event: 'delegate.start' as const,
      run_id: 'del_0123456789ab',
      card_id: 'atlas.t-1',
      goal: 'atlas',
      title: 'Test',
      repo: '',
      prompt: '',
      requested_by: 'mina',
      actor: 'cloud_codex--mina@01234567',
      display_actor: 'cloud_codex via mina',
      lease_id: '11111111-1111-4111-8111-111111111111',
      token: 'dsk_01234567_fake',
      callback_url: 'http://127.0.0.1:4748/api/delegates/del_0123456789ab/callback',
      board_url: 'http://127.0.0.1:4748',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    // 1. 307 redirect MUST be refused (never forward single-use token!)
    await assert.rejects(
      () => dispatchDelegateRun('redir', { type: 'webhook', url: `http://127.0.0.1:${redirPort}/start` }, basePayload),
      /unreachable|redirect/i,
    );
    // 2. Missing command executable rejects cleanly (502) without crashing the process!
    await assert.rejects(
      () => dispatchDelegateRun('missing', { type: 'command', command: ['/nonexistent-dasks-delegate-bin'] }, basePayload),
      /failed to spawn/i,
    );
    // 3. Conditional state transition never resurrects a completed run back to running
    const r = createDelegateRun(root, {
      id: 'del_aaaaaaaaaaaa',
      cardId: 'atlas.t-1',
      goal: 'atlas',
      provider: 'cloud_codex',
      providerLabel: 'Codex Cloud',
      requestedBy: 'mina',
      actor: 'cloud_codex--mina@aaaaaaaa',
      leaseId: basePayload.lease_id,
      tokenId: '01234567',
      prompt: 'test',
      expiresMs: Date.now() - 1000,
    });
    updateDelegateRun(root, r.id, { status: 'completed', summary: 'done' }, Date.now(), ['queued', 'running']);
    const afterLate = updateDelegateRun(root, r.id, { status: 'running', external_ref: 'late' }, Date.now(), ['queued']);
    assert.equal(afterLate?.status, 'completed');
    // 4. sweepExpiredDelegateRuns marks expired active runs failed so quotas recover
    const r2 = createDelegateRun(root, {
      id: 'del_bbbbbbbbbbbb',
      cardId: 'atlas.t-2',
      goal: 'atlas',
      provider: 'cloud_codex',
      providerLabel: 'Codex Cloud',
      requestedBy: 'mina',
      actor: 'cloud_codex--mina@bbbbbbbb',
      leaseId: basePayload.lease_id,
      tokenId: '89abcdef',
      prompt: 'test',
      expiresMs: Date.now() - 1000,
    });
    const swept = sweepExpiredDelegateRuns(root);
    assert.equal(swept.length, 1);
    assert.equal(swept[0].id, r2.id);
  } finally {
    closeDelegatesDb(root);
    redirSrv.close();
    cleanup();
  }
});

test('end-to-end cloud delegate: official gate, HMAC dispatch, card-scoped token, lease fencing, completion & cancel', async () => {
  const { root, cleanup } = tempRepo();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-del-home-'));
  const port = await freePort();
  const mockPort = await freePort();
  const webhookSecret = 'test-cloud-runner-secret';

  const received: Array<{ path: string; sig: string; body: any }> = [];
  const mockRunner = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sig = String(req.headers['x-dasks-signature'] || '');
      const valid = verifyDelegateSignature(raw, sig, webhookSecret);
      const body = JSON.parse(raw || '{}');
      received.push({ path: req.url || '/', sig, body });
      if (!valid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad signature' }));
        return;
      }
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, external_ref: `job_${received.length}` }));
    });
  });
  await new Promise<void>((r) => mockRunner.listen(mockPort, '127.0.0.1', () => r()));

  fs.mkdirSync(path.join(homeDir, 'secrets'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(homeDir, 'passphrase'), hashPassphrase('delegate-test-pass', 1024, 8, 1) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(homeDir, 'agent-tokens.json'), JSON.stringify({ tokens: [] }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(homeDir, 'secrets', 'delegates.json'), JSON.stringify({ cloud_codex: webhookSecret }) + '\n', { mode: 0o600 });
  const cfgFile = path.join(root, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    server: { hosts: ['127.0.0.1'], port },
    store: { mode: 'sqlite', sqlite_path: '' },
    auth: { mode: 'enforce', store: 'user' },
    team: {
      mode: 'team',
      owners: ['alex'],
      members: {
        alex: { login: 'alex@acme.com', name: 'Alex' },
        mina: { login: 'mina@acme.com', name: 'Mina' },
      },
      delegates: {
        enabled: true,
        callback_base_url: `http://127.0.0.1:${port}`,
        max_concurrent_per_member: 1,
        daily_limit_per_member: 5,
        providers: {
          cloud_codex: {
            type: 'webhook',
            label: 'Codex Cloud',
            url: `http://127.0.0.1:${mockPort}/start`,
            cancel_url: `http://127.0.0.1:${mockPort}/cancel`,
            ttl_s: 600,
          },
        },
      },
    },
  }, null, 2));

  const env = {
    ...process.env,
    DASKS_HOME: homeDir,
    DASKS_ROOT: root,
    DASKS_CONFIG: cfgFile,
    DASKS_AUTH_MODE: 'enforce',
    DASKS_SECRETS_DIR: '',
    DASKS_PASSPHRASE_FILE: '',
    DASKS_PORT: '',
  };
  execFileSync(process.execPath, [BOARD_STORE_BIN, 'import', '--root', root], { env, stdio: 'pipe' });

  const proc: ChildProcess = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr?.on('data', (d) => { stderr += d.toString(); });
  const BASE = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(ready, `server failed to start:\n${stderr}`);

  async function login(member: string) {
    const r = await fetch(`${BASE}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ method: 'passphrase', passphrase: 'delegate-test-pass', member }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    return {
      'Content-Type': 'application/json',
      Origin: BASE,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: cookie,
      'X-Dasks-CSRF': j.csrf,
      'X-Dasks-Actor': member,
    };
  }

  try {
    const alexH = await login('alex');
    const minaH = await login('mina');

    // 1. Proposed project: Mina creates project & card, but Cloud Delegate is blocked with 403 project_not_official!
    const prop = await fetch(`${BASE}/api/projects`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ id: 'atlas', title: 'Atlas Engine', why: 'Auth service', repo: 'https://github.com/acme/atlas' }),
    });
    assert.equal(prop.status, 201);

    const card1 = await (await fetch(`${BASE}/api/tasks`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ goal: 'atlas', title: 'Implement OAuth PKCE', owner: 'mina' }),
    })).json();
    const card2 = await (await fetch(`${BASE}/api/tasks`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ goal: 'atlas', title: 'Add session timeout test', owner: 'mina' }),
    })).json();

    const blocked = await fetch(`${BASE}/api/tasks/${card1.id}/delegate`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ provider: 'cloud_codex', prompt: 'Implement PKCE flow' }),
    });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).rule, 'project_not_official');

    // 2. Owner Alex approves atlas -> now official!
    const app = await fetch(`${BASE}/api/projects/atlas/approve`, { method: 'POST', headers: alexH, body: '{}' });
    assert.equal(app.status, 200);

    // 3. Agent token CANNOT launch a cloud delegate (human-only)
    const minaTok = await (await fetch(`${BASE}/api/team/tokens`, {
      method: 'POST', headers: minaH, body: JSON.stringify({ agent: 'claude' }),
    })).json();
    const botDel = await fetch(`${BASE}/api/tasks/${card1.id}/delegate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaTok.token}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ provider: 'cloud_codex' }),
    });
    assert.ok(botDel.status === 401 || botDel.status === 403);

    // A client's name for its request is checked before anything starts.
    const requestId = '0123456789abcdef'.repeat(2);
    for (const bad of ['', 'abc', requestId.toUpperCase(), `${requestId}0`, `${requestId}\n`, 7, null, [requestId]]) {
      const refused = await fetch(`${BASE}/api/tasks/${card1.id}/delegate`, { method: 'POST', headers: minaH, body: JSON.stringify({ provider: 'cloud_codex', client_request_id: bad }) });
      assert.equal(refused.status, 400, JSON.stringify(bad));
      assert.deepEqual(await refused.json(), { error: 'client_request_id must be 32 lower-case hex digits' });
    }
    assert.equal(received.length, 0, 'no runner was asked');
    assert.equal((await (await fetch(`${BASE}/api/tasks/${card1.id}`)).json()).status, 'todo');

    // 4. Human Mina delegates card1 -> 201 + signed webhook received with single-use card-scoped token + lease_id
    const del1Res = await fetch(`${BASE}/api/tasks/${card1.id}/delegate`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ provider: 'cloud_codex', prompt: 'Implement PKCE flow with unit tests' }),
    });
    assert.equal(del1Res.status, 201);
    const del1 = await del1Res.json(), { run } = del1;
    assert.deepEqual(Object.keys(del1), ['run'], 'a request without a name gets the answer it always got');
    assert.equal(run.status, 'running');
    assert.equal(run.external_ref, 'job_1');
    assert.equal(run.display_actor, 'cloud_codex via mina');
    assert.equal(received.length, 1);
    assert.equal(received[0].path, '/start');
    const dispatched = received[0].body;
    assert.equal(dispatched.card_id, card1.id);
    assert.equal(dispatched.lease_id, run.lease_id);
    assert.ok(dispatched.token.startsWith('dsk_'));

    // 5. Concurrency cap (max_concurrent_per_member: 1) blocks a 2nd concurrent run for Mina with 429!
    const capRes = await fetch(`${BASE}/api/tasks/${card2.id}/delegate`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ provider: 'cloud_codex', client_request_id: requestId }),
    });
    assert.equal(capRes.status, 429);
    const capped = await capRes.json();
    assert.equal(capped.rule, 'delegate_concurrency_cap');
    assert.ok(!('client_request_id' in capped), 'only a started run is answered with it');

    // 6. Single-use delegate token CANNOT touch or read other cards or whole-board GETs (403 scope-denied),
    //    but CAN read its own card (200)!
    const crossCard = await fetch(`${BASE}/api/tasks/${card2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dispatched.token}`, 'X-Dasks-Actor': dispatched.actor },
      body: JSON.stringify({ note: 'should be blocked' }),
    });
    assert.equal(crossCard.status, 403);
    const boardLeak = await fetch(`${BASE}/api/board`, {
      headers: { Authorization: `Bearer ${dispatched.token}`, 'X-Dasks-Actor': dispatched.actor },
    });
    assert.equal(boardLeak.status, 403);
    const ownCardRead = await fetch(`${BASE}/api/tasks/${card1.id}`, {
      headers: { Authorization: `Bearer ${dispatched.token}`, 'X-Dasks-Actor': dispatched.actor },
    });
    assert.equal(ownCardRead.status, 200);

    // 7. Callback with wrong lease_id is fenced with 409!
    const fenced = await fetch(dispatched.callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dispatched.token}` },
      body: JSON.stringify({ event: 'progress', lease_id: '00000000-0000-0000-0000-000000000000', note: 'stale' }),
    });
    assert.equal(fenced.status, 409);
    assert.equal((await fenced.json()).rule, 'lease_fenced');

    // 8. Valid progress + completed callbacks update card to review, attach evidence, release lease & revoke token!
    const prog = await fetch(dispatched.callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dispatched.token}` },
      body: JSON.stringify({ event: 'progress', lease_id: run.lease_id, note: 'Running PKCE test suite' }),
    });
    assert.equal(prog.status, 200);

    const compBody = JSON.stringify({
      event: 'completed',
      lease_id: run.lease_id,
      pr_url: 'https://github.com/acme/atlas/pull/42',
      summary: 'Implemented PKCE with 12 passing tests',
      evidence: { ci_sha: 'abc1234', checks: [{ name: 'pkce-tests', status: 'pass', detail: '12/12' }], summary: 'All green' },
      context: {
        what: 'Added OAuth PKCE S256 challenge verification.',
        why: 'Required for public client auth security.',
        do: 'Review and merge PR #42.',
        rec: 'Approve — all 12 tests pass.',
        after: 'Unblocks mobile OAuth client rollout.',
      },
    });
    const comp = await fetch(dispatched.callback_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dasks-Signature': signDelegatePayload(compBody, webhookSecret) },
      body: compBody,
    });
    const compText = await comp.text();
    assert.equal(comp.status, 200, `completed callback failed: ${compText}`);
    const compJson = JSON.parse(compText);
    assert.equal(compJson.run.status, 'completed');
    assert.equal(compJson.evidence.ci_sha, 'abc1234');

    const cardAfter = await (await fetch(`${BASE}/api/tasks/${card1.id}`)).json();
    assert.equal(cardAfter.status, 'review');
    assert.equal(cardAfter.pr, 'https://github.com/acme/atlas/pull/42');

    // Single-use token is immediately revoked after completion!
    const afterRevoke = await fetch(`${BASE}/api/tasks/${card1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dispatched.token}`, 'X-Dasks-Actor': dispatched.actor },
      body: JSON.stringify({ note: 'after complete' }),
    });
    assert.equal(afterRevoke.status, 401);

    // 9. Launch on card2, then cancel -> revokes token, releases lease, notifies /cancel, rejects late callback!
    const del2Res = await fetch(`${BASE}/api/tasks/${card2.id}/delegate`, {
      method: 'POST', headers: minaH,
      body: JSON.stringify({ provider: 'cloud_codex', prompt: 'Add timeout test', client_request_id: requestId }),
    });
    assert.equal(del2Res.status, 201);
    const del2 = await del2Res.json(), { run: run2 } = del2;
    assert.deepEqual([Object.keys(del2), del2.client_request_id, run2.card_id, run2.provider], [['run', 'client_request_id'], requestId, card2.id, 'cloud_codex']);
    const told = [received[1].body, run2, await (await fetch(`${BASE}/api/delegates?card=${card2.id}`, { headers: minaH })).json(), await (await fetch(`${BASE}/api/tasks/${card2.id}`)).json()];
    assert.ok(told[2].runs.length === 1 && !JSON.stringify(told).includes(requestId), 'neither the runner nor the board keeps it');
    assert.ok(!fs.readdirSync(path.join(root, 'run')).some((f) => fs.readFileSync(path.join(root, 'run', f)).includes(requestId)), 'nor any store');
    const cancelRes = await fetch(`${BASE}/api/delegates/${run2.id}/cancel`, { method: 'POST', headers: alexH, body: '{}' });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).run.status, 'cancelled');
    // Card claim MUST be cleanly released after cancel!
    const card2After = await (await fetch(`${BASE}/api/tasks/${card2.id}`)).json();
    assert.ok(!card2After.claimed_by, `expected card2 claim released after cancel, got ${card2After.claimed_by}`);

    const lateCb = await fetch(`${BASE}/api/delegates/${run2.id}/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${received[1].body.token}` },
      body: JSON.stringify({ event: 'progress', lease_id: run2.lease_id, note: 'too late' }),
    });
    assert.equal(lateCb.status, 409);
  } finally {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    mockRunner.close();
    cleanup();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
