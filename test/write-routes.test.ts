// The write route table (src/routes/task-writes.ts): what answers a method or path no handler takes, and who may hold or
// force a resource lease.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { task, tempRepo } from './helpers.ts';
import { freePort, snapshotFiles, stopServer } from './spec-support.ts';
import { issueTeamToken } from '../src/lib/team-tokens.ts';

const KIT = path.resolve(import.meta.dirname, '..');
type Call = (method: string, route: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;

async function withBoard(config: Record<string, unknown>, fn: (root: string, call: Call) => Promise<void>) {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one' })]);
  const port = await freePort(), cfgFile = path.join(root, 'test-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, ...config }));
  const env = { ...process.env, DASKS_ROOT: root, DASKS_HOME: path.join(root, 'home'), DASKS_CONFIG: cfgFile, DASKS_PORT: '' };
  // A team board serves only from the SQLite store.
  if (config.team) execFileSync(process.execPath, [path.join(KIT, 'bin/board-store.ts'), 'import', '--root', root], { env, stdio: 'pipe' });
  const proc = spawn(process.execPath, [path.join(KIT, 'src/server.ts')], { env, stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { await fetch(`${url}/api/health`); break; } catch (e) { if (i > 100) throw e; }
      await new Promise((r) => setTimeout(r, 100));
    }
    await fn(root, async (method, route, body, headers = { 'X-Dasks-Actor': 'claude-code@test' }) => {
      const r = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    });
  } finally { await stopServer(proc); cleanup(); }
}

test('a method or path no write route takes is a 405 or 404 and writes nothing', () => withBoard({}, async (root, call) => {
  const before = snapshotFiles(root, ['data']);
  for (const route of ['/api/tasks', '/api/tasks/beta.t-one', '/api/tasks/beta.t-one/claim', '/api/tasks/beta.t-one/review-runs', '/api/nodes/beta', '/api/leases/acquire', '/api/none']) {
    const r = await call('PUT', route, { title: 'Moved by PUT' });
    assert.equal(r.status, 405, `PUT ${route}`);
    assert.equal(r.json.error, 'PUT is only for /api/views/<app> and /api/tasks/<id>/spec');
  }
  const spec = await call('POST', '/api/tasks/beta.t-one/spec', { text: 'x' });
  assert.equal(spec.status, 405);
  assert.equal(spec.json.error, 'POST is not allowed on a spec: GET reads it, PUT stores a new version');
  for (const route of ['/api/none', '/api/tasks/beta.t-one/none', '/api/tasks/beta.t-one/spec/none', '/api/leases/none', '/api/ideas/beta/x/none']) {
    assert.deepEqual(await call('POST', route, {}), { status: 404, json: { error: 'not found' } }, `POST ${route}`);
  }
  assert.deepEqual(snapshotFiles(root, ['data']), before);
}));

test('resource leases: a name alone proves nothing, and an agent holds and releases only its own', () => withBoard(
  { store: { mode: 'sqlite', sqlite_path: '' }, team: { mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@acme.com' } } } }, async (root, call) => {
    const { token, record } = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read', 'write'] });
    const as = { Authorization: `Bearer ${token}` };
    const card = { kind: 'card', key: 'beta.t-one' };
    // DASKS_AUTH_MODE is off here (helpers.ts): the lease routes ask for a token all the same.
    const unproved = await call('POST', '/api/leases/acquire', { ...card, ttl_s: 60 });
    assert.equal(unproved.status, 401); assert.equal(unproved.json.reason, 'no-token');
    const other = await call('POST', '/api/leases/acquire', { ...card, ttl_s: 60, holder: 'codex--alex' }, as);
    assert.deepEqual(other, { status: 403, json: { error: 'holder must match authenticated actor' } });
    const got = await call('POST', '/api/leases/acquire', { ...card, ttl_s: 60 }, as);
    assert.equal(got.status, 200); assert.equal(got.json.lease.holder, record.actor);
    // The token's owner is an Owner of the board; its agent still is not.
    const forced = await call('POST', '/api/leases/release', { ...card, force: true }, as);
    assert.deepEqual(forced, { status: 403, json: { error: 'force release requires an Owner of Dasks' } });
    const own = await call('POST', '/api/leases/release', { ...card, lease_id: got.json.lease.lease_id }, as);
    assert.equal(own.status, 200); assert.equal(own.json.released, true);
  }));
