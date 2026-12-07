// Team mode integration tests: server+client isolation, Tailscale Unix proxy anti-spoofing,
// <agent> via <human> self-service tokens, Project approval SSOT + team approvals ledger,
// touches collision radar, structured evidence + lease fencing, and lesson->guardrail promotion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { hashPassphrase } from '../src/lib/auth.ts';
import { dasksHome, findBoardMarker } from '../src/lib/connection.mjs';
import { DEFAULT_TEAM, displayActor, formatAgentActor, parseAgentActor, teamConfigErrors } from '../src/lib/team.ts';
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

function unixRequest(
  socketPath: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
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
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function startBoard(opts: {
  root: string;
  homeDir: string;
  config: Record<string, unknown>;
  passphrase?: string;
}): Promise<{ url: string; port: number; proc: ChildProcess; stop: () => void }> {
  const port = await freePort();
  fs.mkdirSync(opts.homeDir, { recursive: true, mode: 0o700 });
  const passFile = path.join(opts.homeDir, 'passphrase');
  fs.writeFileSync(passFile, hashPassphrase(opts.passphrase ?? 'correct-horse-battery', 1024, 8, 1) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(opts.homeDir, 'agent-tokens.json'), JSON.stringify({ tokens: [] }) + '\n', { mode: 0o600 });
  const cfgFile = path.join(opts.root, 'config.json');
  const fullCfg = {
    server: { hosts: ['127.0.0.1'], port },
    auth: { mode: 'enforce', store: 'user' },
    ...opts.config,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(fullCfg, null, 2));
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
  if ((opts.config.store as any)?.mode === 'sqlite') {
    execFileSync(process.execPath, [BOARD_STORE_BIN, 'import', '--root', opts.root], { env, stdio: 'pipe' });
  }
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
      if (r.ok) return { url, port, proc, stop: () => { try { proc.kill('SIGTERM'); } catch { /* ignore */ } } };
    } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  proc.kill();
  throw new Error(`server failed to start:\n${stderr}`);
}

test('actor formatting: internal ACTOR_RE safe ID <-> "agent via human" display', () => {
  const id = formatAgentActor('claude', 'alex');
  assert.equal(id, 'claude--alex');
  assert.deepEqual(parseAgentActor(id), { agent: 'claude', via: 'alex' });
  assert.equal(displayActor(id), 'claude via alex');
  assert.deepEqual(parseAgentActor('codex--mina@ab12'), { agent: 'codex', via: 'mina', label: 'ab12' });
  assert.equal(displayActor('alex'), 'alex');
});

test('dual-board client isolation: .dasks-board marker resolves team profile without touching personal ~/.dasks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-marker-'));
  const sub = path.join(tmp, 'packages', 'auth');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(tmp, '.dasks-board'), '# team repo\nprofile=team\n');
  const prevHome = process.env.DASKS_HOME;
  const prevProf = process.env.DASKS_PROFILE;
  delete process.env.DASKS_HOME;
  delete process.env.DASKS_PROFILE;
  try {
    const m = findBoardMarker(sub);
    assert.equal(m?.profile, 'team');
    assert.equal(dasksHome(sub), path.join(os.homedir(), '.dasks-team'));
  } finally {
    if (prevHome !== undefined) process.env.DASKS_HOME = prevHome;
    if (prevProf !== undefined) process.env.DASKS_PROFILE = prevProf;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('end-to-end team mode: isolation, Tailscale proxy anti-spoofing, tokens, project approval, collision radar, evidence, guardrails', async () => {
  const personal = tempRepo();
  const team = tempRepo();
  const personalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-personal-'));
  const teamHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-team-'));
  const tsSock = path.join(teamHome, 'ts.sock');
  const tsHost = 'dasks-team.tailnet.ts.net';

  const pSrv = await startBoard({
    root: personal.root,
    homeDir: personalHome,
    config: { store: { mode: 'sqlite', sqlite_path: '' }, team: { mode: 'personal' } },
  });
  const tSrv = await startBoard({
    root: team.root,
    homeDir: teamHome,
    config: {
      store: { mode: 'sqlite', sqlite_path: '' },
      team: {
        mode: 'team',
        owners: ['alex'],
        members: {
          alex: { login: 'alex@acme.com', name: 'Alex', slack_id: 'U_ALEX' },
          mina: { login: 'mina@acme.com', name: 'Mina', slack_id: 'U_MINA' },
        },
        tailscale_host: tsHost,
        tailscale_socket: tsSock,
        max_proposed_per_member: 2,
      },
    },
  });

  try {
    // 1. Loopback spoofing defense: regular 127.0.0.1 TCP MUST ignore Tailscale-User-Login even with matching Host!
    const spoofed = await fetch(`${tSrv.url}/api/session`, {
      headers: { Host: tsHost, 'Tailscale-User-Login': 'alex@acme.com' },
    });
    assert.equal(spoofed.status, 401, 'regular loopback TCP must never trust Tailscale-User-Login');

    // 2. Tailscale Unix socket proxy authenticates verified members & blocks Funnel / cross-origin!
    const funnel = await unixRequest(tsSock, 'GET', '/api/session', {
      Host: tsHost,
      'Tailscale-User-Login': 'alex@acme.com',
      'Tailscale-Funnel-Request': '?1',
    });
    assert.equal(funnel.status, 401, 'Tailscale Funnel requests must never authenticate');

    const alexSess = await unixRequest(tsSock, 'GET', '/api/session', {
      Host: tsHost,
      'Tailscale-User-Login': 'alex@acme.com',
    });
    assert.equal(alexSess.status, 200);
    assert.equal(alexSess.json.member, 'alex');
    assert.equal(alexSess.json.role, 'owner');
    const alexCookie = String(alexSess.headers['set-cookie']?.[0] || '').split(';')[0];
    const alexCsrf = String(alexSess.json.csrf);

    const minaSess = await unixRequest(tsSock, 'GET', '/api/session', {
      Host: tsHost,
      'Tailscale-User-Login': 'mina@acme.com',
    });
    assert.equal(minaSess.status, 200);
    assert.equal(minaSess.json.member, 'mina');
    assert.equal(minaSess.json.role, 'member');
    const minaCookie = String(minaSess.headers['set-cookie']?.[0] || '').split(';')[0];
    const minaCsrf = String(minaSess.json.csrf);

    const alexHeaders = {
      Host: tsHost,
      'Tailscale-User-Login': 'alex@acme.com',
      Origin: `https://${tsHost}`,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: alexCookie,
      'X-Dasks-CSRF': alexCsrf,
      'X-Dasks-Actor': 'alex',
    };
    const minaHeaders = {
      Host: tsHost,
      'Tailscale-User-Login': 'mina@acme.com',
      Origin: `https://${tsHost}`,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: minaCookie,
      'X-Dasks-CSRF': minaCsrf,
      'X-Dasks-Actor': 'mina',
    };

    // Funnel request carrying an existing cookie MUST still be refused (401), and direct loopback passphrase login
    // is disabled when Tailscale SSO is configured (403)!
    const funnelWithCookie = await unixRequest(tsSock, 'POST', '/api/team/tokens', {
      ...minaHeaders,
      'Tailscale-Funnel-Request': '?1',
    }, { agent: 'claude' });
    assert.equal(funnelWithCookie.status, 401);

    const loopbackPass = await fetch(`${tSrv.url}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: tSrv.url, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ method: 'passphrase', passphrase: 'correct-horse-battery', member: 'alex' }),
    });
    assert.equal(loopbackPass.status, 403, 'passphrase login must be disabled when Tailscale proxy is configured');

    // Cross-origin write over Tailscale proxy MUST be refused (403)
    const badOrigin = await unixRequest(tsSock, 'POST', '/api/team/tokens', {
      ...minaHeaders,
      Origin: 'https://evil.example',
    }, { agent: 'claude' });
    assert.equal(badOrigin.status, 403);

    // 3. Self-service team tokens (`claude--mina` / `codex--alex`) + personal/team server isolation
    const minaTokRes = await unixRequest(tsSock, 'POST', '/api/team/tokens', minaHeaders, { agent: 'claude', note: 'Mina laptop' });
    assert.equal(minaTokRes.status, 201);
    assert.equal(minaTokRes.json.record.actor, 'claude--mina');
    assert.equal(minaTokRes.json.record.display_actor, 'claude via mina');
    const minaToken = String(minaTokRes.json.token);

    const alexTokRes = await unixRequest(tsSock, 'POST', '/api/team/tokens', alexHeaders, { agent: 'codex', note: 'Alex laptop' });
    assert.equal(alexTokRes.status, 201);
    const alexToken = String(alexTokRes.json.token);

    // Team token MUST be rejected by personal board (true server isolation)
    const crossBoard = await fetch(`${pSrv.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ goal: 'beta', title: 'Should not cross boards' }),
    });
    assert.equal(crossBoard.status, 401, 'team token must be rejected by personal board');

    // Whoami returns display_actor "claude via mina"
    const whoRes = await fetch(`${tSrv.url}/api/whoami`, {
      headers: { Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
    });
    assert.equal(whoRes.status, 200);
    const whoJson = await whoRes.json();
    assert.equal(whoJson.actor, 'claude--mina');
    assert.equal(whoJson.display_actor, 'claude via mina');
    assert.equal(whoJson.via, 'mina');

    // 4. Project Proposal & Owner Approval SSOT
    // Mina proposes "atlas" -> lifecycle = proposed
    const propRes = await unixRequest(tsSock, 'POST', '/api/projects', minaHeaders, {
      id: 'atlas',
      title: 'Atlas Auth Engine',
      why: 'Unified auth layer',
      repo: 'https://github.com/acme/atlas',
    });
    assert.equal(propRes.status, 201);
    assert.equal(propRes.json.project.lifecycle, 'proposed');
    assert.equal(propRes.json.project.proposed_by, 'mina');

    // Prototype locally on `proposed` project with BYO-Agent token -> ALLOWED!
    const protoCard = await fetch(`${tSrv.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ goal: 'atlas', title: 'Prototype token verifier', owner: 'mina', body: 'touches: src/auth/token.ts\n' }),
    });
    assert.equal(protoCard.status, 201);
    const cardA = await protoCard.json();

    // Shared team resource (Slack channel sync) on `proposed` project -> 403 project_not_official!
    const blockedSync = await unixRequest(tsSock, 'POST', '/api/slack/syncs', minaHeaders, {
      project_id: 'atlas',
      slack_channel: 'C0123ATLAS',
    });
    assert.equal(blockedSync.status, 403);
    assert.equal(blockedSync.json.rule, 'project_not_official');

    // Non-owner Mina CANNOT approve project -> 403!
    const minaApprove = await unixRequest(tsSock, 'POST', '/api/projects/atlas/approve', minaHeaders, {});
    assert.equal(minaApprove.status, 403);

    // Agent token issued by Owner Alex ALSO CANNOT approve project -> 401/403!
    const botApprove = await fetch(`${tSrv.url}/api/projects/atlas/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: '{}',
    });
    assert.ok(botApprove.status === 401 || botApprove.status === 403, `agent token must not approve projects (got ${botApprove.status})`);

    // Stale expected_version on approve returns 409 and MUST NOT write an orphan row to approvals.jsonl!
    const staleApprove = await unixRequest(tsSock, 'POST', '/api/projects/atlas/approve', alexHeaders, { expected_version: 99 });
    assert.equal(staleApprove.status, 409);
    const ledgerBefore = await unixRequest(tsSock, 'GET', '/api/approvals?target_id=atlas', alexHeaders);
    assert.equal(ledgerBefore.json.entries.length, 0, 'failed approval must never append to approvals.jsonl');

    // Owner Alex approves project -> lifecycle = official + signed in approvals.jsonl!
    const alexApprove = await unixRequest(tsSock, 'POST', '/api/projects/atlas/approve', alexHeaders, { expected_version: 1 });
    assert.equal(alexApprove.status, 200);
    assert.equal(alexApprove.json.project.lifecycle, 'official');
    assert.equal(alexApprove.json.project.approved_by, 'alex');
    assert.equal(alexApprove.json.approval.target_type, 'project_promote');
    assert.equal(alexApprove.json.approval.who, 'alex');

    // Editing `repo` on an official project via /api/nodes bumps version and demotes back to proposed!
    const repoEdit = await unixRequest(tsSock, 'POST', '/api/nodes/atlas', minaHeaders, { repo: 'https://github.com/acme/atlas-v2' });
    assert.equal(repoEdit.status, 200);
    const afterRepoEdit = (await unixRequest(tsSock, 'GET', '/api/projects', alexHeaders)).json.projects.find((p: any) => p.id === 'atlas');
    assert.equal(afterRepoEdit.lifecycle, 'proposed', 'changing repo must require Owner re-approval');
    assert.equal(afterRepoEdit.version, 3);
    const reApprove = await unixRequest(tsSock, 'POST', '/api/projects/atlas/approve', alexHeaders, { expected_version: 3 });
    assert.equal(reApprove.status, 200);
    assert.equal(reApprove.json.project.lifecycle, 'official');

    // Project-scoped token can write to `atlas` and is refused (403) on other projects!
    const projScopedRes = await unixRequest(tsSock, 'POST', '/api/team/tokens', minaHeaders, { agent: 'claude', project_scope: 'atlas' });
    assert.equal(projScopedRes.status, 201);
    const projScopedTok = String(projScopedRes.json.token);
    const wrongProjTask = await fetch(`${tSrv.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${projScopedTok}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ goal: 'beta', title: 'Should fail outside project scope' }),
    });
    assert.equal(wrongProjTask.status, 403);

    // Now Slack channel sync on official `atlas` succeeds with pending consent!
    const okSync = await unixRequest(tsSock, 'POST', '/api/slack/syncs', minaHeaders, {
      project_id: 'atlas',
      slack_channel: 'C0123ATLAS',
    });
    assert.equal(okSync.status, 201);
    assert.equal(okSync.json.sync.state, 'pending');
    assert.match(okSync.json.accept_command, /^\/dask sync accept syn_/);

    // 5. P3 Collision Radar + Structured Evidence + Lease Fencing + Guardrail Promotion
    const cardBRes = await fetch(`${tSrv.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: JSON.stringify({ goal: 'atlas', title: 'Refresh token rotation', owner: 'alex', body: 'touches: src/auth/*\n' }),
    });
    assert.equal(cardBRes.status, 201);
    const cardB = await cardBRes.json();

    // Claim both cards with two different agents -> collision radar fires!
    const claimA = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: '{}',
    });
    assert.equal(claimA.status, 200);

    const claimB = await fetch(`${tSrv.url}/api/tasks/${cardB.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: '{}',
    });
    assert.equal(claimB.status, 200);
    const claimBJson = await claimB.json();
    assert.ok(Array.isArray(claimBJson.overlaps) && claimBJson.overlaps.length === 1, 'team claim must surface touches overlap warning');
    assert.equal(claimBJson.overlaps[0].display_actor, 'claude via mina');

    const colRes = await fetch(`${tSrv.url}/api/collisions`);
    const colJson = await colRes.json();
    assert.equal(colJson.collisions.length, 1);

    // Acquire SQLite lease + record structured evidence with lease_id fencing
    const leaseRes = await fetch(`${tSrv.url}/api/leases/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ kind: 'card', key: cardA.id, ttl_s: 120 }),
    });
    assert.equal(leaseRes.status, 200);
    const lease = (await leaseRes.json()).lease;
    assert.ok(typeof lease?.lease_id === 'string' && lease.lease_id.length > 0);

    // Omitting lease_id while card has an active lease is ALSO fenced with 409!
    const missingLeaseEv = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ ci_sha: 'a91f3c2', summary: 'missing lease' }),
    });
    assert.equal(missingLeaseEv.status, 409);

    // Evidence with embedded password / URL credentials is refused with 400!
    const secretEv = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ ci_sha: 'a91f3c2', lease_id: lease.lease_id, summary: 'DB_PASSWORD=super-secret-value-123' }),
    });
    assert.equal(secretEv.status, 400);

    // Wrong lease_id rejected with 409
    const badEv = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ ci_sha: 'a91f3c2', lease_id: '00000000-0000-0000-0000-000000000000', summary: 'bad lease' }),
    });
    assert.equal(badEv.status, 409);

    // Valid lease_id succeeds
    const okEv = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/evidence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({
        ci_sha: 'a91f3c2',
        lease_id: lease.lease_id,
        checks: [{ name: 'typecheck', status: 'pass' }, { name: 'unit', status: 'pass', detail: '14/14' }],
        summary: 'All auth token tests pass',
      }),
    });
    assert.equal(okEv.status, 200);
    const evRead = await (await fetch(`${tSrv.url}/api/tasks/${cardA.id}/evidence`)).json();
    assert.equal(evRead.evidence.ci_sha, 'a91f3c2');
    assert.equal(evRead.evidence.checks.length, 2);

    // Non-owner Mina cannot force-release Alex's lease (403); Owner Alex can!
    const alexLease = (await (await fetch(`${tSrv.url}/api/leases/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: JSON.stringify({ kind: 'card', key: cardB.id, ttl_s: 120 }),
    })).json()).lease;
    // Active card lease blocks another agent's finish even with force:true!
    const finishLeased = await fetch(`${tSrv.url}/api/tasks/${cardB.id}/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ result: 'trying to bypass lease', force: true }),
    });
    assert.equal(finishLeased.status, 409, 'active card lease blocks force finish by another agent');

    const minaForce = await unixRequest(tsSock, 'POST', '/api/leases/release', minaHeaders, {
      kind: 'card', key: cardB.id, holder: 'codex--alex', force: true,
    });
    assert.equal(minaForce.status, 403);
    const alexForce = await unixRequest(tsSock, 'POST', '/api/leases/release', alexHeaders, {
      kind: 'card', key: cardB.id, holder: 'codex--alex', lease_id: alexLease.lease_id, force: true,
    });
    assert.equal(alexForce.status, 200);

    // Team agent token cannot impersonate another agent via body.who on claim (403)
    const spoofWho = await fetch(`${tSrv.url}/api/tasks/${cardB.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ who: 'codex--alex', force: true }),
    });
    assert.equal(spoofWho.status, 403, 'team agent token cannot claim under another agent name');

    // Team approval -> rejection supersedes prior approval and flips /api/merge-ok back to false
    const testSha = 'a'.repeat(40);
    const askPatch = await fetch(`${tSrv.url}/api/tasks/${cardA.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({
        lease_id: lease.lease_id,
        status: 'blocked-on-user',
        needs_user: `head ${testSha} merge PR #1? If approved, it merges.`,
        what: 'Merge PR #1', why: 'Ready', do: 'Merge', rec: 'Approve', after: 'Done',
      }),
    });
    assert.equal(askPatch.status, 200, await askPatch.text());
    const decReq = await (await fetch(`${tSrv.url}/api/decisions/request/${cardA.id}`)).json();
    const appr1 = await unixRequest(tsSock, 'POST', '/api/decisions', alexHeaders, {
      card: cardA.id, revision: decReq.revision, scope: decReq.scope, choice: 'approve', comment: 'LGTM',
    });
    assert.equal(appr1.status, 201);
    const okBefore = await (await fetch(`${tSrv.url}/api/merge-ok?card=${cardA.id}&sha=${testSha}`)).json();
    assert.equal(okBefore.ok, true);
    const apprDup = await unixRequest(tsSock, 'POST', '/api/decisions', alexHeaders, {
      card: cardA.id, revision: decReq.revision, scope: decReq.scope, choice: 'approve', comment: 'LGTM',
    });
    assert.equal(apprDup.status, 200);
    assert.equal(apprDup.json.duplicate, true);
    const rej = await unixRequest(tsSock, 'POST', '/api/decisions', alexHeaders, {
      card: cardA.id, revision: decReq.revision, scope: decReq.scope, choice: 'reject', comment: 'Wait, found bug',
    });
    assert.equal(rej.status, 201);
    assert.equal(rej.json.duplicate, false);
    const okAfter = await (await fetch(`${tSrv.url}/api/merge-ok?card=${cardA.id}&sha=${testSha}`)).json();
    assert.equal(okAfter.ok, false, 'rejection after approval revokes /api/merge-ok');

    // Card-scoped SSE token receives live events only for its scoped card, never other cards
    const scopedTokRes = await unixRequest(tsSock, 'POST', '/api/team/tokens', alexHeaders, {
      agent: 'claude', scopes: ['read'], card_scope: cardA.id, note: 'sse-scope-test',
    });
    assert.equal(scopedTokRes.status, 201);
    const scopedTok = scopedTokRes.json.token;
    const sseChunks: string[] = [];
    const sseAc = new AbortController();
    const ssePromise = (async () => {
      const r = await fetch(`${tSrv.url}/api/events?card=${encodeURIComponent(cardA.id)}`, {
        headers: { Authorization: `Bearer ${scopedTok}` },
        signal: sseAc.signal,
      });
      assert.equal(r.status, 200, 'card-scoped token connects to /api/events?card=...');
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(dec.decode(value, { stream: true }));
      }
    })().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const liveB = await fetch(`${tSrv.url}/api/tasks/${cardB.id}/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: JSON.stringify({ run_id: 'r-b', seq: 1, phase: 'building', steps: [{ at: new Date().toISOString(), kind: 'note', text: 'working on cardB' }] }),
    });
    assert.equal(liveB.status, 200, await liveB.text());
    const liveA = await fetch(`${tSrv.url}/api/tasks/${cardA.id}/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${alexToken}`, 'X-Dasks-Actor': 'codex--alex' },
      body: JSON.stringify({ run_id: 'r-a', seq: 1, phase: 'building', steps: [{ at: new Date().toISOString(), kind: 'note', text: 'working on cardA' }] }),
    });
    assert.equal(liveA.status, 200, await liveA.text());
    await new Promise((r) => setTimeout(r, 150));
    sseAc.abort();
    await ssePromise;
    const sseText = sseChunks.join('');
    assert.ok(sseText.includes(cardA.id), 'card-scoped SSE receives live update for its own card');
    assert.ok(!sseText.includes(cardB.id), 'card-scoped SSE does not leak other card IDs on live events');

    // Lesson -> 1-click guardrail card promotion
    const addL = await unixRequest(tsSock, 'POST', '/api/lessons/atlas', alexHeaders, {
      text: 'Server modules must never import browser DOM helpers',
      files: ['src/auth/token.ts'],
    });
    assert.equal(addL.status, 201);
    const promo = await unixRequest(tsSock, 'POST', `/api/lessons/atlas/${addL.json.id}/promote-guardrail`, alexHeaders, {});
    assert.equal(promo.status, 201);
    assert.match(promo.json.task.title, /^Guardrail:/);
    assert.match(promo.json.task.body, /lint rule/i);

    // Token revocation: active messages/wait is cut off immediately with 401 AND later writes get 401
    const msgWaitPromise = fetch(`${tSrv.url}/api/tasks/${cardA.id}/messages/wait?timeout=10`, {
      headers: { Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
    });
    await new Promise((r) => setTimeout(r, 150));
    const rev = await unixRequest(tsSock, 'POST', `/api/team/tokens/${minaTokRes.json.record.id}/revoke`, minaHeaders, {});
    assert.equal(rev.status, 200);
    const msgWaitRes = await msgWaitPromise;
    assert.equal(msgWaitRes.status, 401, 'revoking a team token cuts active messages/wait immediately with 401');
    const afterRev = await fetch(`${tSrv.url}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${minaToken}`, 'X-Dasks-Actor': 'claude--mina' },
      body: JSON.stringify({ goal: 'atlas', title: 'Should fail after revoke' }),
    });
    assert.equal(afterRev.status, 401);
    // Tailnet logout sets dasks_logged_out=1 so immediate GET /api/session stays 401 instead of auto-logging back in!
    const logoutRes = await unixRequest(tsSock, 'POST', '/api/session/logout', minaHeaders, {});
    assert.equal(logoutRes.status, 200);
    const outCookies = (logoutRes.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    const afterLogout = await unixRequest(tsSock, 'GET', '/api/session', {
      Host: tsHost,
      'Tailscale-User-Login': 'mina@acme.com',
      Cookie: outCookies,
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    pSrv.stop();
    tSrv.stop();
    personal.cleanup();
    team.cleanup();
    fs.rmSync(personalHome, { recursive: true, force: true });
    fs.rmSync(teamHome, { recursive: true, force: true });
  }
});

test('teamConfigErrors aligns cloud delegate ttl_s cap with card lease max (1800s)', () => {
  const mk = (ttl_s: number) => ({
    ...DEFAULT_TEAM,
    mode: 'team' as const,
    owners: ['alex'],
    members: { alex: { login: 'alex@acme.com', name: 'Alex' } },
    delegates: {
      ...DEFAULT_TEAM.delegates,
      enabled: true,
      providers: {
        cloud_codex: { type: 'webhook' as const, url: 'https://runner.acme.ts.net/start', ttl_s },
      },
    },
  });
  assert.deepEqual(teamConfigErrors(mk(1800)), []);
  const errs = teamConfigErrors(mk(7200));
  assert.ok(errs.some((e) => /60-1800/.test(e)), `expected 60-1800 ttl_s error, got: ${errs.join('; ')}`);
});
