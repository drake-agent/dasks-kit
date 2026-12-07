// Tests for One-Paste Agent Connect: prompt builder, live /api/wait & SSE listening status,
// project-scoped /api/start & /api/wait isolation, and instant disconnect on token revoke.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { buildAgentConnectPrompt, resolveBoardPublicUrl, shellQuote } from '../src/lib/agent-connect.ts';
import { hashPassphrase } from '../src/lib/auth.ts';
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

function unixReq(
  socketPath: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: {
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(data)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try { json = JSON.parse(text); } catch { /* plain text */ }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
        });
      },
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function httpReq(
  baseUrl: string,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { status: res.status, json, text };
}

async function startTeamServer(opts: {
  root: string;
  homeDir: string;
  tsSock: string;
  tsHost: string;
}): Promise<{ url: string; proc: ChildProcess; stop: () => void }> {
  const port = await freePort();
  fs.mkdirSync(opts.homeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(opts.homeDir, 'passphrase'), hashPassphrase('connect-pass-2026', 1024, 8, 1) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(opts.homeDir, 'agent-tokens.json'), JSON.stringify({ tokens: [] }) + '\n', { mode: 0o600 });
  const cfgFile = path.join(opts.root, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    server: { hosts: ['127.0.0.1'], port },
    auth: { mode: 'enforce', store: 'user' },
    store: { mode: 'sqlite', sqlite_path: '' },
    team: {
      mode: 'team',
      owners: ['alex'],
      members: { alex: { login: 'alex@acme.com', name: 'Alex' } },
      tailscale_host: opts.tsHost,
      tailscale_socket: opts.tsSock,
      slack: { board_url: `https://${opts.tsHost}` },
    },
  }, null, 2));
  const env = {
    ...process.env,
    DASKS_HOME: opts.homeDir,
    DASKS_ROOT: opts.root,
    DASKS_CONFIG: cfgFile,
    DASKS_AUTH_MODE: 'enforce',
    DASKS_SECRETS_DIR: '',
    DASKS_PASSPHRASE_FILE: '',
    DASKS_PORT: '',
  };
  execFileSync(process.execPath, [BOARD_STORE_BIN, 'import', '--root', opts.root], { env, stdio: 'pipe' });
  const proc = spawn(process.execPath, [SERVER], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr?.on('data', (d) => { stderr += d.toString(); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return { url, proc, stop: () => { try { proc.kill('SIGTERM'); } catch { /* ignore */ } } };
    } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  proc.kill();
  throw new Error(`server failed to start:\n${stderr}`);
}

test('buildAgentConnectPrompt formats unscoped, project-scoped, and card-scoped prompts safely', () => {
  assert.equal(shellQuote('simple-val_1.0'), 'simple-val_1.0');
  assert.equal(shellQuote("it's a test"), "'it'\\''s a test'");

  assert.equal(
    resolveBoardPublicUrl('https://board.tailnet.ts.net/', 'localhost:4747', false, 4747),
    'https://board.tailnet.ts.net',
  );
  assert.equal(
    resolveBoardPublicUrl('', 'team.local:4748', true, 4748),
    'https://team.local:4748',
  );
  assert.equal(
    resolveBoardPublicUrl('', 'bad host/inject', false, 4748),
    'http://127.0.0.1:4748',
  );

  const fakeTok = ['dsk', 'a1b2c3d4', 'x'.repeat(43)].join('_');
  const pProj = buildAgentConnectPrompt({
    boardUrl: 'https://board.tailnet.ts.net',
    token: fakeTok,
    actor: 'claude--alex',
    displayActor: 'claude via alex',
    projectScope: 'alpha',
    expiresAt: '2026-12-13T00:00:00.000Z',
  });
  assert.match(pProj, /claude via alex \(claude--alex\)/);
  assert.match(pProj, /project "alpha" only and expires 2026-12-13/);
  assert.match(pProj, /\/api\/start\?app=alpha/);
  assert.match(pProj, /\/api\/wait\?project=alpha&timeout=60/);
  assert.match(pProj, /%\{http_code\}/);
  assert.doesNotMatch(pProj, /curl -sf/);
  assert.match(pProj, /information only/i);

  const pCard = buildAgentConnectPrompt({
    boardUrl: 'http://127.0.0.1:4748',
    token: fakeTok,
    actor: 'codex--alex',
    displayActor: 'codex via alex',
    cardScope: 'alpha.t-1',
  });
  assert.match(pCard, /card alpha\.t-1 only/);
  assert.match(pCard, /\/api\/tasks\/alpha\.t-1/);
  assert.match(pCard, /\/api\/wait\?card=alpha\.t-1&timeout=60/);
});

test('end-to-end one-paste connect: mint prompt, scoped /api/start, live Listening on /api/wait, wake on write, instant disconnect on revoke', async () => {
  const { root, cleanup } = tempRepo();
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-connect-home-'));
  const tsSock = path.join(homeDir, 'ts.sock');
  const tsHost = 'team.acme.ts.net';

  const srv = await startTeamServer({ root, homeDir, tsSock, tsHost });
  try {
    const proxyBaseH = { Host: tsHost, 'Tailscale-User-Login': 'alex@acme.com', Origin: `https://${tsHost}` };
    const sess = await unixReq(tsSock, 'GET', '/api/session', proxyBaseH);
    assert.equal(sess.status, 200);
    const cookie = String(sess.headers['set-cookie']?.[0] || '').split(';')[0];
    const csrf = sess.json.csrf;
    const humanH = { ...proxyBaseH, Cookie: cookie, 'X-Dasks-Csrf': csrf };

    // Seed one card in beta so we can confirm alpha-scoped tokens never see beta cards.
    const betaCard = await unixReq(tsSock, 'POST', '/api/tasks', humanH, {
      goal: 'beta', title: 'Beta private task', priority: 'p1',
    });
    assert.equal(betaCard.status, 201);

    // 1. Mint a project-scoped agent token (alpha, 7 days) and verify connect_prompt
    const minted = await unixReq(tsSock, 'POST', '/api/team/tokens', humanH, {
      agent: 'claude',
      project_scope: 'alpha',
      ttl_sec: 604800,
      note: 'Work laptop',
    });
    assert.equal(minted.status, 201);
    const token: string = minted.json.token;
    const tokenId: string = minted.json.record.id;
    assert.ok(token.startsWith('dsk_'));
    assert.equal(minted.json.board_url, `https://${tsHost}`);
    assert.match(minted.json.connect_prompt, /https:\/\/team\.acme\.ts\.net/);
    assert.match(minted.json.connect_prompt, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(minted.json.connect_prompt, /\/api\/wait\?project=alpha&timeout=60/);

    const tokH = { Authorization: `Bearer ${token}` };

    // 2. /api/whoami works and exposes project_scope & token_id
    const who = await httpReq(srv.url, 'GET', '/api/whoami', tokH);
    assert.equal(who.status, 200);
    assert.equal(who.json.actor, 'claude--alex');
    assert.equal(who.json.project_scope, 'alpha');
    assert.equal(who.json.token_id, tokenId);

    // 3. Scoped /api/start allows ?app=alpha without leaking beta, refuses ?app=beta and unscoped /api/start
    const startOk = await httpReq(srv.url, 'GET', '/api/start?app=alpha&peek=1', tokH);
    assert.equal(startOk.status, 200);
    assert.ok(!startOk.text.includes('Beta private task'), 'alpha-scoped /api/start must never include beta tasks');

    const startBeta = await httpReq(srv.url, 'GET', '/api/start?app=beta&peek=1', tokH);
    assert.equal(startBeta.status, 403);
    const startAll = await httpReq(srv.url, 'GET', '/api/start?peek=1', tokH);
    assert.equal(startAll.status, 403);

    // 4. Scoped /api/wait refuses wrong project, unscoped wait, AND project+cross-project card bypass!
    const waitBad = await httpReq(srv.url, 'GET', '/api/wait?project=beta&timeout=5', tokH);
    assert.equal(waitBad.status, 403);
    const waitUnscoped = await httpReq(srv.url, 'GET', '/api/wait?timeout=5', tokH);
    assert.equal(waitUnscoped.status, 403);
    const betaId: string = betaCard.json.id;
    const waitBypass = await httpReq(srv.url, 'GET', `/api/wait?project=alpha&card=${encodeURIComponent(betaId)}&timeout=5`, tokH);
    assert.ok(waitBypass.status === 400 || waitBypass.status === 403, `cross-project card bypass must be refused (got ${waitBypass.status})`);

    // /api/ready with alpha-scoped token succeeds and never leaks beta cards in ready/waiting/cycles
    const readyOk = await httpReq(srv.url, 'GET', '/api/ready?goal=alpha', tokH);
    assert.equal(readyOk.status, 200);
    assert.ok(!readyOk.text.includes(betaId), '/api/ready must never leak out-of-scope beta card IDs');

    // 5. Open a live /api/wait long-poll -> verify token shows listening=true, then write an alpha card to wake it!
    const waitPromise = httpReq(srv.url, 'GET', '/api/wait?project=alpha&timeout=20', tokH);
    let listeningRow: any = null;
    for (let i = 0; i < 25; i++) {
      const list = await unixReq(tsSock, 'GET', '/api/team/tokens', humanH);
      listeningRow = (list.json.tokens || []).find((x: any) => x.id === tokenId);
      if (listeningRow?.listening && listeningRow?.open_connections === 1) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(listeningRow?.listening, true, 'active /api/wait should mark token as Listening');
    assert.equal(listeningRow?.open_connections, 1);

    // Create a card in alpha -> wakes /api/wait immediately with alpha task only
    const alphaCard = await unixReq(tsSock, 'POST', '/api/tasks', humanH, {
      goal: 'alpha', title: 'Alpha wake test', priority: 'p1',
    });
    assert.equal(alphaCard.status, 201);

    const woken = await waitPromise;
    assert.equal(woken.status, 200);
    assert.equal(woken.json.changed, true);
    assert.ok(woken.json.tasks.some((t: any) => t.title === 'Alpha wake test'));
    assert.ok(!woken.json.tasks.some((t: any) => t.goal !== 'alpha'), '/api/wait must never leak tasks outside project scope');

    // 6. Per-token listener cap (8 max -> 9th gets 429) AND revoke immediately disconnects ALL 8 open waits with 401!
    const openWaits = Array.from({ length: 8 }, () =>
      httpReq(srv.url, 'GET', `/api/wait?project=alpha&since=${woken.json.version}&timeout=30`, tokH),
    );
    for (let i = 0; i < 30; i++) {
      const list = await unixReq(tsSock, 'GET', '/api/team/tokens', humanH);
      const row = (list.json.tokens || []).find((x: any) => x.id === tokenId);
      if (row?.open_connections === 8) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const ninth = await httpReq(srv.url, 'GET', `/api/wait?project=alpha&since=${woken.json.version}&timeout=30`, tokH);
    assert.equal(ninth.status, 429, 'per-token listener cap must reject the 9th concurrent wait');

    const rev = await unixReq(tsSock, 'POST', `/api/team/tokens/${tokenId}/revoke`, humanH, {});
    assert.equal(rev.status, 200);
    assert.equal(rev.json.disconnected, 8);

    const cutAll = await Promise.all(openWaits);
    for (const cut of cutAll) {
      assert.equal(cut.status, 401);
      assert.equal(cut.json.revoked, true);
    }

    // Listening flips to false immediately
    const listAfter = await unixReq(tsSock, 'GET', '/api/team/tokens', humanH);
    const afterRow = (listAfter.json.tokens || []).find((x: any) => x.id === tokenId);
    assert.equal(afterRow?.listening, false);
    assert.equal(afterRow?.open_connections, 0);

    // Subsequent reconnect with revoked token is refused with 401
    const retry = await httpReq(srv.url, 'GET', '/api/wait?project=alpha&timeout=5', tokH);
    assert.equal(retry.status, 401);
  } finally {
    srv.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    cleanup();
  }
});
