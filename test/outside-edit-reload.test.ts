// An edit made under data/ by another process reaches the running server within seconds, also when the file watcher drops
// the event: on a busy Mac `fs.watch` (FSEvents) can lose most of them, and the board then showed a stale card until the
// 10-minute full reload. Each case below is one outside edit the server must show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createTask, serializeTask } from '../src/lib/write.ts';
import { tempRepo, task } from './helpers.ts';
import { dataStamps, unwatched } from '../src/lib/board-files.ts';
import { ledgerRel } from '../src/lib/outcome-history.ts';
import { recordOutcome } from '../src/lib/outcome.ts';

const SERVER = path.resolve(import.meta.dirname, '../src/server.ts');
const DROP_WATCH = path.resolve(import.meta.dirname, 'drop-watch-preload.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Within this the server shows an outside edit (the sweep runs every 2 s; the rest is room for a loaded machine). */
const SEEN_MS = 8000;
const mk = (id: string, over: Record<string, unknown> = {}) => task({ id, goal: 'beta', milestone: 'beta.m1', ...over } as any);

function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); s.on('error', rej); });
}
async function startServer(root: string, nodeArgs: string[] = []): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const cfgFile = path.join(root, 'test-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ server: { hosts: ['127.0.0.1'], port } }));
  const proc = spawn(process.execPath, [...nodeArgs, SERVER], { env: { ...process.env, DASKS_ROOT: root, DASKS_CONFIG: cfgFile, DASKS_PORT: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout!.resume(); proc.stderr!.resume();
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return { url, proc }; } catch { /* starting */ }
    await sleep(100);
  }
  proc.kill(); throw new Error('server did not start');
}
async function stopServer(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const gone = new Promise((r) => proc.once('exit', r));
  proc.kill(); await gone;
}
async function seen(url: string, id: string, want: (t: any) => boolean): Promise<boolean> {
  for (const end = Date.now() + SEEN_MS; Date.now() < end; await sleep(50)) {
    const r = await fetch(`${url}/api/tasks/${id}`, { headers: { 'X-Dasks-Actor': 'test@scratch' } });
    if (want(r.ok ? await r.json() : null)) return true;
  }
  return false;
}

async function outsideEdits(nodeArgs: string[]) {
  const { root, cleanup } = tempRepo([mk('beta.t-hand', { title: 'Hand 0' })]);
  const s = await startServer(root, nodeArgs);
  try {
    for (let i = 0; i < 3; i++) {
      const id = createTask(root, { goal: 'beta', milestone: 'beta.m1', title: `Outside ${i}` } as any, 'other@scratch').id; // another process's commit
      assert.ok(await seen(s.url, id, (t) => t !== null), `the server never loaded ${id}`);
    }
    const file = path.join(root, 'data/tasks/beta/t-hand.md');
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(file, serializeTask(mk('beta.t-hand', { title: `Hand ${i}` }))); // not committed
      assert.ok(await seen(s.url, 'beta.t-hand', (t) => t?.title === `Hand ${i}`), `no reload: hand edit ${i} not shown`);
    }
    fs.rmSync(file);
    assert.ok(await seen(s.url, 'beta.t-hand', (t) => t === null), 'no reload: a removed card is still shown');
  } finally { await stopServer(s.proc); cleanup(); }
}

// Another process (a runner's CLI, a hand edit in an editor) writes under data/ while the server runs.
test('outside edits under data/ reach the server: committed new cards, uncommitted hand edits, a removed file', () => outsideEdits([]));

// Another process records a run's outcome, a person breaks one of another card, then removes it.
for (const [how, nodeArgs] of [['', []], [', when the file watcher drops every event', ['--import', DROP_WATCH]]] as const) test(`an outcome written or damaged by another process shows on the card${how}`, async () => {
  const { root, cleanup } = tempRepo([mk('beta.t-hand', { status: 'doing' }), mk('beta.t-other', { status: 'doing' })]);
  const s = await startServer(root, [...nodeArgs]);
  const until = async (want: (status: number, t: any) => boolean, why: string) => {
    for (const end = Date.now() + SEEN_MS; Date.now() < end; await sleep(50)) { const r = await fetch(`${s.url}/api/tasks/beta.t-hand`, { headers: { 'X-Dasks-Actor': 'test@scratch' } }); if (want(r.status, await r.json())) return; }
    assert.fail(why);
  };
  try {
    await until((status, t) => status === 200 && t.outcomes.length === 0, 'none yet');
    recordOutcome(root, 'beta.t-hand', { job: 'j1', state: 'failed', note: 'n', evidence: [] }, 'job-runner');
    await until((_, t) => t.outcomes?.length === 1, 'a new outcome');
    const bad = path.join(root, ledgerRel('j2')); fs.writeFileSync(bad, '{');
    await until((status, t) => status === 200 && t.outcomes_incomplete === true, 'damage');
    fs.rmSync(bad);
    await until((status, t) => status === 200 && t.outcomes.length === 1 && t.outcomes_incomplete === undefined, 'the damaged one is gone');
  } finally { await stopServer(s.proc); cleanup(); }
});

// The same edits on a busy Mac where the watcher delivers none of them (forced: the watcher reports nothing).
test('outside edits reach the server when the file watcher drops every event', () => outsideEdits(['--import', DROP_WATCH]));

// A server write, then a hand `rm` and `git restore` of that file, while the watcher drops every event: the restored
// bytes equal what the server last wrote, and the card must still come back.
test('a card the server wrote, removed and then restored by hand, comes back when the watcher drops every event', async () => {
  const { root, cleanup } = tempRepo([mk('beta.t-hand', { title: 'Hand 0' })]);
  const s = await startServer(root, ['--import', DROP_WATCH]);
  try {
    const r = await fetch(`${s.url}/api/tasks/beta.t-hand`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'test@scratch' }, body: JSON.stringify({ note: 'saved' }) });
    assert.ok(r.ok, `save: ${r.status}`);
    const file = path.join(root, 'data/tasks/beta/t-hand.md');
    fs.rmSync(file);
    assert.ok(await seen(s.url, 'beta.t-hand', (t) => t === null), 'no reload: a removed card is still shown');
    execFileSync('git', ['restore', '--source=HEAD', '--', 'data/tasks/beta/t-hand.md'], { cwd: root });
    assert.ok(await seen(s.url, 'beta.t-hand', (t) => t?.title === 'Hand 0' && /saved/.test(t?.body ?? '')), 'no reload: the restored card is not shown');
  } finally { await stopServer(s.proc); cleanup(); }
});

test('the sweep stats only watched files and gives up past its file cap instead of reporting unseen files as removed', () => {
  const { root, cleanup } = tempRepo([mk('beta.t-a'), mk('beta.t-b')]);
  try {
    for (const rel of ['data/decisions/ledger.jsonl', 'data/tasks/beta/t-a.md.123.tmp', 'data/digest/.last-run', 'data/.hidden/x.md'])
      { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), 'x'); }
    const all = dataStamps(root)!.files;
    assert.ok(all.has(path.join('tasks', 'beta', 't-a.md')) && all.has(path.join('goals', 'beta.yaml')));
    assert.deepEqual([...all.keys()].filter((k) => /decisions|\.tmp$|\.last-run|\.hidden/.test(k)), []);
    assert.equal(dataStamps(root, '', all.size)!.files.size, all.size);
    assert.equal(dataStamps(root, '', all.size - 1), null, 'past the cap: no partial map');
    assert.ok(unwatched(path.join('decisions', 'x')) && unwatched('decisions') && unwatched('a.tmp') && unwatched(path.join('digest', '.last-run')));
    assert.ok(!unwatched(path.join('tasks', 'beta', 't-a.md')));
  } finally { cleanup(); }
});
