// The write routes (src/routes/writes.ts, task-writes.ts): what answers a method or path no handler takes, which card or
// project a scoped token's write counts as, who may hold a resource lease, and what a failed delegate start gives back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { task, tempRepo } from './helpers.ts';
import { freePort, snapshotFiles, stopServer } from './spec-support.ts';
import { hashPassphrase } from '../src/lib/auth.ts';
import { signDelegatePayload } from '../src/lib/delegate.ts';
import { issueTeamToken } from '../src/lib/team-tokens.ts';

const KIT = path.resolve(import.meta.dirname, '..');
const PASS = 'write routes test passphrase';
const TEAM = { store: { mode: 'sqlite', sqlite_path: '' }, team: { mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@acme.com' } } } };
type Call = (method: string, route: string, body: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;

async function withBoard(config: Record<string, unknown>, fn: (root: string, call: Call, url: string, log: () => string) => Promise<void>, authMode = 'off') {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one' })]);
  const port = await freePort(), cfgFile = path.join(root, 'test-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, ...config }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'passphrase'), hashPassphrase(PASS, 1024, 8, 1) + '\n', { mode: 0o600 });
  const env = { ...process.env, DASKS_ROOT: root, DASKS_HOME: home, DASKS_CONFIG: cfgFile, DASKS_AUTH_MODE: authMode, DASKS_PORT: '', DASKS_SECRETS_DIR: '', DASKS_PASSPHRASE_FILE: '' };
  // A team board serves only from the SQLite store.
  if (config.team) execFileSync(process.execPath, [path.join(KIT, 'bin/board-store.ts'), 'import', '--root', root], { env, stdio: 'pipe' });
  const proc = spawn(process.execPath, [path.join(KIT, 'src/server.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const out of [proc.stdout, proc.stderr]) out.on('data', (d) => { log += String(d); });
  const url = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { await fetch(`${url}/api/health`); break; } catch (e) { if (i > 100) throw e; }
      await new Promise((r) => setTimeout(r, 100));
    }
    await fn(root, async (method, route, body, headers = { 'X-Dasks-Actor': 'claude-code@test' }) => {
      const r = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    }, url, () => log);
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
  TEAM, async (root, call) => {
    const { token, record } = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read', 'write'] });
    const as = { Authorization: `Bearer ${token}` };
    const card = { kind: 'card', key: 'beta.t-one' };
    // DASKS_AUTH_MODE is off here: the lease routes ask for a token all the same.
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

test('scoped tokens: a write counts as the card or project its own route writes to, not any other id in the body', () => withBoard(TEAM, async (root, call) => {
  const token = (scope: { cardScope?: string; projectScope?: string }) => ({ Authorization: `Bearer ${issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read', 'write'], ...scope }).token}` });
  const project = token({ projectScope: 'beta' }), card = token({ cardScope: 'beta.t-one' });
  const denied = (what: string) => ({ status: 403, json: { error: `token is scoped strictly to ${what}`, rule: 'auth', reason: 'scope-denied' } });
  const outside: [string, unknown][] = [
    ['/api/projects', { id: 'gamma', goal: 'beta' }], ['/api/tasks', { goal: 'gamma', id: 'beta.t-one' }], ['/api/tasks', {}],
    ['/api/nodes', { goal: 'gamma', id: 'beta.m9' }], ['/api/nodes', { id: 'gamma.m9' }], ['/api/leases/acquire', { kind: 'card', key: 'gamma.t-x' }],
    ['/api/leases/acquire', { kind: 'spec', key: 'beta.t-one' }],
  ];
  for (const [route, body] of outside) {
    assert.deepEqual(await call('POST', route, body, project), denied('project beta'), `project token ${route} ${JSON.stringify(body)}`);
    assert.deepEqual(await call('POST', route, body, card), denied('card beta.t-one'), `card token ${route} ${JSON.stringify(body)}`);
  }
  // A card token makes nothing new, not even on its own project; the same bodies pass the project token's scope check.
  for (const [route, body] of [['/api/tasks', { goal: 'beta' }], ['/api/nodes', { id: 'beta.m9' }]] as const) {
    assert.deepEqual(await call('POST', route, body, card), denied('card beta.t-one'), route);
    assert.equal((await call('POST', route, body, project)).status, 400, `${route}: past the scope, refused for its shape`);
  }
  assert.equal((await call('POST', '/api/leases/acquire', { kind: 'card', key: 'beta.t-one', ttl_s: 60 }, card)).status, 200);
}, 'enforce'));

/** A team board with an approved project, two of its cards and one delegate provider; `human` is its logged-in Owner. */
interface DelegateBoard { root: string; call: Call; human: Record<string, string>; cards: string[]; get: (route: string) => Promise<any>; log: () => string }
function withDelegates(providerUrl: string, fn: (b: DelegateBoard) => Promise<void>) {
  const team = { ...TEAM.team, delegates: { enabled: true, max_concurrent_per_member: 1, providers: { cloud: { type: 'webhook', url: providerUrl } } } };
  return withBoard({ ...TEAM, team }, async (root, call, url, log) => {
    const login = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ method: 'passphrase', passphrase: PASS, member: 'alex' }) });
    assert.equal(login.status, 200);
    const human = { Origin: url, Cookie: login.headers.get('set-cookie')!.split(';')[0], 'X-Dasks-CSRF': (await login.json()).csrf, 'X-Dasks-Actor': 'alex' };
    // A milestone that is not an object counts as none sent: the default first milestone.
    const made = await call('POST', '/api/projects', { id: 'atlas', title: 'Atlas', milestone: 'soon' }, human);
    assert.equal(made.status, 201); assert.equal(made.json.project.lifecycle, 'proposed');
    assert.equal((await call('POST', '/api/projects/atlas/approve', {}, human)).status, 200);
    const cards: string[] = [];
    for (const title of ['Build it', 'Other work']) {
      const card = await call('POST', '/api/tasks', { goal: 'atlas', title }, human);
      assert.equal(card.status, 201); assert.equal(card.json.milestone, 'atlas.m1');
      cards.push(card.json.id);
    }
    await fn({ root, call, human, cards, get: async (route) => (await fetch(url + route, { headers: human })).json(), log });
  }, 'enforce');
}

test('delegate: a start whose provider cannot be reached gives back the claim, the lease and the token', async () => {
  const dead = `http://127.0.0.1:${await freePort()}/start`; // nothing listens there
  await withDelegates(dead, async ({ call, human, cards: [card], get }) => {
    const start = () => call('POST', `/api/tasks/${card}/delegate`, { provider: 'cloud' }, human);
    const failed = await start();
    assert.equal(failed.status, 502); assert.match(failed.json.error, /unreachable/);
    const after = await get(`/api/tasks/${card}`);
    assert.equal(after.status, 'todo'); assert.equal(after.claimed_by, '');
    assert.deepEqual((await get('/api/leases')).leases, []);
    const [run] = (await get('/api/delegates')).runs;
    assert.equal(run.status, 'failed'); assert.match(run.error, /unreachable/);
    const issued = (await get('/api/team/tokens')).tokens.find((t: { id: string }) => t.id === run.token_id);
    assert.ok(issued.revoked_at, 'the single-use token is revoked');
    assert.equal((await start()).status, 502, 'the failed run holds no slot of the concurrency cap');
  });
});

test('delegate: a run that cannot be stored gives back its lease and its token, each on its own, and calls no provider', async () => {
  const dispatched: string[] = []; // the run ids of start calls (a cancel is told to the same address)
  const provider = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => { const sent = JSON.parse(raw); if (sent.event === 'delegate.start') dispatched.push(sent.run_id); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{}'); });
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  try {
    await withDelegates(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/start`, async ({ root, call, human, cards: [card, other], get, log }) => {
      const start = () => call('POST', `/api/tasks/${card}/delegate`, { provider: 'cloud' }, human);
      const leases = async (): Promise<any[]> => (await get('/api/leases')).leases;
      const liveTokens = async () => (await get('/api/team/tokens')).tokens.filter((t: any) => t.id !== agent.record.id && !t.revoked_at).length;
      const sql = (db: string, text: string) => { const d = new DatabaseSync(path.join(root, 'run', db)); try { d.exec(`PRAGMA busy_timeout = 5000; ${text}`); } finally { d.close(); } };
      /** The store refuses one kind of write, as a full disk or a broken table would. */
      const refuse = (db: string, write: string) => {
        sql(db, `CREATE TRIGGER refuse BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END;`);
        return () => sql(db, 'DROP TRIGGER refuse;');
      };
      const agent = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read', 'write'] });
      const as = { Authorization: `Bearer ${agent.token}` };

      // A start that works: dispatched once, with a live token and lease until it is cancelled.
      const first = await start();
      assert.equal(first.status, 201); assert.equal(dispatched.length, 1); assert.equal(await liveTokens(), 1);
      assert.deepEqual((await leases()).map((l) => l.lease_id), [first.json.run.lease_id]);
      assert.equal((await call('POST', `/api/delegates/${first.json.run.id}/cancel`, {}, human)).status, 200);
      assert.deepEqual(await leases(), []); assert.equal(await liveTokens(), 0);

      // Someone else's lease on the card refuses the start and stays; so does the one on another card, all through.
      const mine = await call('POST', '/api/leases/acquire', { kind: 'card', key: card, ttl_s: 600 }, as);
      const theirs = await call('POST', '/api/leases/acquire', { kind: 'card', key: other, ttl_s: 600 }, as);
      assert.equal(mine.status, 200); assert.equal(theirs.status, 200);
      const held = [mine.json.lease.lease_id, theirs.json.lease.lease_id].sort();
      assert.equal((await start()).status, 409);
      assert.deepEqual((await leases()).map((l) => l.lease_id).sort(), held); assert.equal(await liveTokens(), 0);
      assert.equal((await call('POST', '/api/leases/release', { kind: 'card', key: card, lease_id: mine.json.lease.lease_id }, as)).status, 200);

      const failedStart = async () => {
        assert.deepEqual(await start(), { status: 500, json: { error: 'internal error' } });
        const now = await get(`/api/tasks/${card}`);
        assert.equal(now.status, 'todo'); assert.equal(now.claimed_by, '');
        assert.equal((await get('/api/delegates')).runs.length, 1, 'no run is stored');
      };
      const onlyTheirs = async () => assert.deepEqual((await leases()).map((l) => l.lease_id), [theirs.json.lease.lease_id]);
      const storeRuns = refuse('delegates.db', 'INSERT ON delegate_runs');
      await failedStart();
      await onlyTheirs(); assert.equal(await liveTokens(), 0);

      // The token cannot be revoked: the lease still goes back.
      const revokeTokens = refuse('team-tokens.db', 'UPDATE OF revoked_ms ON team_tokens');
      await failedStart();
      await onlyTheirs(); assert.equal(await liveTokens(), 1);
      revokeTokens();

      // The lease cannot be released: the token is still revoked (the one left above stays the only live one).
      const releaseLeases = refuse('leases.db', 'DELETE ON leases');
      await failedStart();
      assert.equal((await leases()).length, 2); assert.equal(await liveTokens(), 1);
      releaseLeases();
      sql('leases.db', `DELETE FROM leases WHERE key = '${card}';`);

      assert.equal(dispatched.length, 1, 'no failed start reached the provider');
      assert.match(log(), /refused by the test/);
      assert.doesNotMatch(log(), /dsk_[0-9a-f]{8}_/, 'no token value in the server log');
      storeRuns();
      assert.equal((await start()).status, 201, 'the card can be delegated again'); assert.equal(dispatched.length, 2);
    });
  } finally { provider.closeAllConnections(); provider.close(); }
});

/** A secrets file as the server wants it: only its owner may read it. */
function putSecret(root: string, name: string, value: unknown) {
  const dir = path.join(root, 'home', 'secrets');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
}
/** Every delegate start is taken by a provider that only says so; `tokens`: the single-use token of each start, in order. */
async function withProvider(fn: (b: DelegateBoard, tokens: string[]) => Promise<void>) {
  const tokens: string[] = [];
  const provider = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => { const sent = JSON.parse(raw); if (sent.token) tokens.push(sent.token); res.writeHead(202, { 'Content-Type': 'application/json' }); res.end('{}'); });
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  try { await withDelegates(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/start`, (b) => fn(b, tokens)); }
  finally { provider.closeAllConnections(); provider.close(); }
}

test('delegate callback: what it checks, in order, and that a refused report changes nothing', () => withProvider(async ({ root, call, human, cards: [card], get }, tokens) => {
  assert.deepEqual(await call('POST', '/api/delegates/del_000000000000/callback', {}, {}), { status: 404, json: { error: 'delegate run not found' } });
  const { run } = (await call('POST', `/api/tasks/${card}/delegate`, { provider: 'cloud' }, human)).json;
  const route = `/api/delegates/${run.id}/callback`, as = { Authorization: `Bearer ${tokens[0]}` };
  const before = await get(`/api/tasks/${card}`);
  const unproven = { status: 401, json: { error: 'delegate callback requires a valid X-Dasks-Signature or the run single-use Bearer token' } };
  const report = { event: 'evidence', lease_id: run.lease_id };
  putSecret(root, 'delegates.json', { cloud: 'provider-signing-key' });
  // A login proves nothing here, nor does another token, or a signature over other bytes or with another key. That comes before the body.
  const agent = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read', 'write'] });
  for (const headers of [{}, human, { Authorization: `Bearer ${agent.token}` }, { 'X-Dasks-Signature': signDelegatePayload('{}', 'provider-signing-key') }, { 'X-Dasks-Signature': signDelegatePayload(JSON.stringify(report), 'another key') }])
    assert.deepEqual(await call('POST', route, report, headers), unproven, JSON.stringify(Object.keys(headers)));
  assert.deepEqual(await call('POST', route, [report], as), { status: 400, json: { error: 'invalid JSON object' } });
  // The lease comes before the event's name.
  const fenced = await call('POST', route, { event: 'no-such-event', lease_id: 'stale' }, as);
  assert.deepEqual([fenced.status, fenced.json.rule], [409, 'lease_fenced']);
  assert.deepEqual(await call('POST', route, { ...report, event: 'constructor' }, as), { status: 400, json: { error: 'event must be progress | evidence | completed | failed' } });
  assert.equal((await get(`/api/tasks/${card}`)).version, before.version);
  assert.equal((await get('/api/delegates')).runs[0].status, 'running');
  // The provider's signature alone is enough; the lease may come as a header.
  const said = { event: ' Progress ', note: 'half way' };
  const ok = await call('POST', route, said, { 'X-Dasks-Signature': signDelegatePayload(JSON.stringify(said), 'provider-signing-key'), 'X-Dasks-Lease-Id': run.lease_id });
  assert.deepEqual([ok.status, Object.keys(ok.json), ok.json.run.status], [200, ['run'], 'running']);
  assert.match(JSON.stringify(await get(`/api/tasks/${card}?log=1`)), /\[delegate:cloud\] half way/);
}));

test('delegate callback: evidence keeps the run going; completed without the whole context leaves the card in work; failed gives it back', () => withProvider(async ({ call, human, cards: [card, other], get }, tokens) => {
  const start = async (id: string) => (await call('POST', `/api/tasks/${id}/delegate`, { provider: 'cloud' }, human)).json.run;
  const say = (run: any, body: object) => call('POST', `/api/delegates/${run.id}/callback`, { lease_id: run.lease_id, ...body }, { Authorization: `Bearer ${tokens.at(-1)}` });
  const ended = async (run: any) => {
    assert.ok(!(await get('/api/leases')).leases.some((l: any) => l.lease_id === run.lease_id), 'the lease is given back');
    assert.ok((await get('/api/team/tokens')).tokens.find((t: any) => t.id === run.token_id).revoked_at, 'the token is dead');
    const late = await say(run, { note: 'late' });
    assert.equal(late.status, 409); assert.match(late.json.error, /is already/);
  };
  const first = await start(card);
  const evidence = await say(first, { event: 'evidence', ci_sha: 'abc1234', summary: 'checks pass' });
  assert.deepEqual([evidence.status, Object.keys(evidence.json), evidence.json.run.status, evidence.json.run.summary, evidence.json.evidence.ci_sha], [200, ['run', 'evidence'], 'running', 'checks pass', 'abc1234']);
  const done = await say(first, { event: 'completed', pr_url: 'https://example.com/pull/1', context: { what: 'x', why: 'y' } });
  assert.deepEqual([done.status, Object.keys(done.json), done.json.run.status, done.json.run.pr_url, done.json.run.summary], [200, ['run'], 'completed', '', 'Cloud delegate completed']);
  const left = await get(`/api/tasks/${card}`);
  assert.deepEqual([left.status, left.pr ?? ''], ['doing', '']);
  await ended(first);

  const second = await start(other);
  const failed = await say(second, { event: 'failed', error: 'no disk left' });
  assert.deepEqual([failed.status, Object.keys(failed.json), failed.json.run.status, failed.json.run.error], [200, ['run'], 'failed', 'no disk left']);
  const back = await get(`/api/tasks/${other}?log=1`);
  assert.equal(back.claimed_by, ''); assert.match(JSON.stringify(back), /\[delegate:cloud\] failed: no disk left/);
  await ended(second);
}));

test('slack webhook: only a signed body is read, and each kind of body becomes its envelope', async () => {
  const slack = { enabled: true, mode: 'http', workspace_id: 'T1' };
  await withBoard({ ...TEAM, team: { ...TEAM.team, slack } }, async (root, _call, url) => {
    putSecret(root, 'slack.json', { signing_secret: 'slack-signing-key' });
    const sent = async (body: string, contentType: string, o: { key?: string; at?: number; actor?: string } = {}) => {
      const ts = String(o.at ?? Math.floor(Date.now() / 1000)), sig = `v0=${createHmac('sha256', o.key ?? 'slack-signing-key').update(`v0:${ts}:${body}`).digest('hex')}`;
      const r = await fetch(`${url}/webhooks/slack`, { method: 'POST', headers: { 'Content-Type': contentType, 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': sig, ...(o.actor ? { 'X-Dasks-Actor': o.actor } : {}) }, body });
      return { status: r.status, json: await r.json() };
    };
    const json = 'application/json', form = 'application/x-www-form-urlencoded; charset=utf-8', refused = { status: 401, json: { error: 'invalid Slack signature' } };
    const hello = JSON.stringify({ type: 'url_verification', challenge: 'abc' });
    assert.deepEqual(await sent(hello, json), { status: 200, json: { challenge: 'abc' } });
    assert.deepEqual(await sent(hello, json, { actor: 'alex' }), { status: 200, json: { challenge: 'abc' } }, 'a member\'s name asks for no login here');
    assert.deepEqual(await sent(hello, json, { key: 'other' }), refused);
    assert.deepEqual(await sent('{', json, { at: 1 }), refused, 'an old signature is refused before the body is read');
    for (const [body, type] of [['{', json], ['payload=%7B', form]]) assert.deepEqual(await sent(body, type), { status: 400, json: { error: 'invalid JSON' } });
    const foreign = { status: 200, json: { ok: false, error: 'workspace_id mismatch or missing' } };
    for (const [body, type] of [['', json], ['null', json], ['team_id=T2&command=%2Fdask', form]]) assert.deepEqual(await sent(body, type), foreign, body);
    assert.deepEqual(await sent(JSON.stringify({ team_id: 'T1', event: { type: 'other' } }), json), { status: 200, json: { ok: true, ignored: true } });
    // A form with a payload is a button, one without is a command: neither is taken for an event.
    const command = await sent('team_id=T1&command=%2Fother&user_id=U9', form), button = await sent(`payload=${encodeURIComponent(JSON.stringify({ team: { id: 'T1' }, user: { id: 'U9' } }))}`, form);
    assert.deepEqual([command.status, button.status], [200, 200]);
    for (const [a, b] of [[command, button], [command, { ok: true, ignored: true }], [button, { ok: true, ignored: true }]] as const) assert.notDeepEqual('json' in a ? a.json : a, 'json' in b ? b.json : b);
  }, 'enforce');
  await withBoard(TEAM, async (_root, call) => { assert.deepEqual(await call('POST', '/webhooks/slack', {}, {}), { status: 404, json: { error: 'slack webhook disabled' } }); }, 'enforce');
  await withBoard({}, async (_root, call) => { assert.deepEqual(await call('POST', '/api/delegates/del_000000000000/callback', {}, {}), { status: 404, json: { error: 'cloud delegates require team mode' } }); });
});
