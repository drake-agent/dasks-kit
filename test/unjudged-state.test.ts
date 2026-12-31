// What cannot be judged is left as it is: a landed write whose commit git cannot read, a lock whose owner cannot be read, and the last
// line of a file that was cut.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CaptainChat } from '../src/lib/captain.ts';
import { addIdea, ideasArchiveRelPath, MAX_IDEAS } from '../src/lib/idea-store.ts';
import { addLesson, lessonsArchiveRelPath, MAX_LESSONS } from '../src/lib/lessons.ts';
import { postMessage, readMessages } from '../src/lib/messages.ts';
import { createTask, git, HttpError, journalPath, withRepoLock } from '../src/lib/write.ts';
import { tempRepo } from './helpers.ts';
import { serve, until } from './state-support.ts';

const ME = 'codex@desktop', AT = '2026-10-10T10:00:00+09:00';

// ---------- recovery ----------
// Real case: the board died right after its commit, and a disk error hid the commit before it (or a folder of that commit): the start put
// the old card back over the landed edit, and the next edit committed it so.
for (const [what, rev] of [['parent commit', 'HEAD~1'], ['parent commit\'s tree', 'HEAD~1^{tree}']] as const)
  test(`a landed write whose ${what} cannot be read: nothing is undone, writes are a 503 that says what to do, and recovery ends once it can be read`, async () => {
    const { root, cleanup } = tempRepo(), journal = journalPath(root);
    let s: Awaited<ReturnType<typeof serve>> | undefined;
    const stop = async () => { if (s && s.proc.exitCode === null && s.proc.signalCode === null) await s.stop(); s = undefined; };
    try {
      const t = createTask(root, { goal: 'beta', title: 'Landed' }, 'helper'), file = path.join(root, t.file);
      s = await serve(root, { DASKS_TEST_CRASH_AT: 'after-commit' });
      const gone = new Promise((r) => s!.proc.once('exit', (_c, signal) => r(signal)));
      await assert.rejects(s.post(`/api/tasks/${t.id}`, { priority: 'p1' })); assert.equal(await gone, 'SIGKILL');
      const id = git(root, ['rev-parse', rev]).trim(), object = path.join(root, '.git/objects', id.slice(0, 2), id.slice(2)), before = [fs.readFileSync(file, 'utf8'), fs.readFileSync(journal, 'utf8')];
      assert.match(before[0], /priority: p1/);
      fs.renameSync(object, `${object}.hidden`);
      s = await serve(root);
      const refused = await s.post(`/api/tasks/${t.id}`, { title: 'too early' }), said = await refused.text();
      assert.equal(refused.status, 503, said); assert.ok(said.includes('dasks-txn.json') && said.includes('fsck'), said);
      await stop();
      assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(journal, 'utf8')], before);
      fs.renameSync(`${object}.hidden`, object);
      s = await serve(root);
      assert.match(s.logs(), /already committed, nothing undone/); assert.equal(fs.existsSync(journal), false);
      const next = await s.post(`/api/tasks/${t.id}`, { title: 'after it' }); assert.equal(next.status, 200, await next.text());
      const stored = git(root, ['show', `HEAD:${t.file}`]); assert.match(stored, /priority: p1/); assert.match(stored, /title: after it/);
    } finally { await stop(); cleanup(); }
  });

// ---------- locks ----------
const long = () => spawn('sleep', ['60'], { stdio: 'ignore' });
const deadPid = () => spawnSync('true').pid;
const age = (file: string, seconds: number) => { const at = new Date(Date.now() - seconds * 1000); fs.utimesSync(file, at, at); };
/** owner: the text of the owner file. `free`: the lock may be taken over. */
const OWNERS: [what: string, owner: (live: number) => string, old: number, unreadable: boolean, free: boolean][] = [
  ['the owner cannot be read, old', () => String(deadPid()), 60, true, false],
  ['the owner is empty, new', () => '', 0, false, false],
  ['the owner is empty, older than 5 seconds', () => '', 6, false, true],
  ['the recorded process is dead', () => String(deadPid()), 0, false, true],
  ['the recorded process is alive, old', (live) => String(live), 60, false, false],
];

// Real case: a second program wrote to the board while the holder's owner file could not be read for a moment.
for (const [what, owner, old, unreadable, free] of OWNERS) test(`board lock: ${what}: ${free ? 'taken over' : 'held'}`, () => {
  const { root, cleanup } = tempRepo(), lock = path.join(root, '.git/dasks.lock'), file = path.join(lock, 'owner'), live = long();
  try {
    fs.mkdirSync(lock); const text = owner(live.pid!); fs.writeFileSync(file, text); if (unreadable) fs.chmodSync(file, 0); age(lock, old);
    const take = () => withRepoLock(root, () => 'ran', 300);
    if (free) return assert.equal(take(), 'ran');
    assert.throws(take, (e) => e instanceof HttpError && e.status === 503);
    fs.chmodSync(file, 0o644); assert.equal(fs.readFileSync(file, 'utf8'), text);
  } finally { live.kill(); cleanup(); }
});

/** A runner that is switched off on a board of its own: it takes the lock, looks once and waits. */
function runnerHome() {
  const { root, cleanup } = tempRepo(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-lock-')), dir = path.join(home, '.dasks/runner'), procs: ChildProcess[] = [];
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ runner: { enabled: false } }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^DASKS?_/.test(k))), HOME: home, DASKS_ROOT: root, DASKS_URL: 'http://127.0.0.1:9' };
  const start = () => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.resolve('src/cli/runner.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] }), r = { p, out: '', code: undefined as number | null | undefined };
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { r.out += d; });
    p.on('exit', (code) => { r.code = code; }); procs.push(p); return r;
  };
  const done = async () => { for (const p of procs) if (p.exitCode === null && p.signalCode === null) { const gone = new Promise((r) => p.once('exit', r)); p.kill('SIGKILL'); await gone; } cleanup(); fs.rmSync(home, { recursive: true, force: true }); };
  return { lock: path.join(dir, 'lock'), start, done };
}

describe('runner lock', { concurrency: 3 }, () => {
  // Real case: launchd and a person start a runner on one Mac, and the lock of the first cannot be read, or has no number yet.
  for (const [what, owner, old, unreadable, free] of OWNERS) test(`${what}: ${free ? 'taken over' : 'held'}`, async () => {
    const h = runnerHome(), live = long();
    try {
      const text = owner(live.pid!); fs.writeFileSync(h.lock, text); if (unreadable) fs.chmodSync(h.lock, 0); age(h.lock, old);
      const r = h.start();
      if (free) { await until(() => r.out.includes('runner started'), 20_000); assert.equal(fs.readFileSync(h.lock, 'utf8'), String(r.p.pid)); return; }
      await until(() => r.code !== undefined || r.out.includes('runner started'), 20_000);
      assert.equal(r.code, 1, r.out); assert.ok(r.out.includes(live.pid === Number(text) ? `pid ${live.pid}` : h.lock), r.out);
      fs.chmodSync(h.lock, 0o644); assert.equal(fs.readFileSync(h.lock, 'utf8'), text);
    } finally { live.kill(); await h.done(); }
  });

  // Real case: after a crash launchd starts the runner while a person starts one by hand: both found the dead one's lock.
  for (const stale of [false, true]) test(`runners started together, ${stale ? 'over a dead one\'s lock' : 'with no lock'}: exactly one runs`, async () => {
    const h = runnerHome();
    try {
      if (stale) fs.writeFileSync(h.lock, String(deadPid()));
      const all = Array.from({ length: 6 }, h.start), running = () => all.filter((r) => r.code === undefined);
      await until(() => running().length <= 1 && all.some((r) => r.out.includes('runner started')), 30_000);
      assert.equal(all.filter((r) => r.out.includes('runner started')).length, 1, all.map((r) => r.out).join('---\n'));
      assert.equal(fs.readFileSync(h.lock, 'utf8'), String(running()[0].p.pid));
    } finally { await h.done(); }
  });
});

// ---------- one row on a line of its own ----------
const row = (r: object) => JSON.stringify(r);
const item = { added_by: ME, added_at: AT, version: 1, updated: AT, updated_by: ME };
const HALF = '{"seq":3,"te';

// Real case: the disk was full, or the Mac lost power, while a chat message was written; the next one was answered with a number and was
// gone after a restart.
for (const [what, tail] of [['no newline', ''], ['half a row', `\n${HALF}`]]) test(`chat and card messages, ${what} at the end: every whole row and the new one are there after a restart`, () => {
  const { root, cleanup } = tempRepo(), chat = path.join(root, 'run/captain-chat.jsonl'), card = path.join(root, 'run/messages/beta/t-a.jsonl');
  try {
    new CaptainChat(root).post('user', 'one'); new CaptainChat(root).post('user', 'two');
    for (const text of ['one', 'two']) postMessage(root, 'beta.t-a', { text, kind: 'fyi' }, ME);
    const cut = (file: string) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trimEnd() + tail), said = () => new CaptainChat(root).since(0).map((m) => [m.seq, m.text]);
    cut(chat); cut(card);
    const running = new CaptainChat(root); assert.equal(running.post('user', 'three').seq, 3);
    assert.deepEqual(said(), [[1, 'one'], [2, 'two'], [3, 'three']]);
    // The same server goes on after its own write was cut.
    cut(chat); assert.equal(running.post('user', 'four').seq, 4);
    assert.deepEqual(said(), [[1, 'one'], [2, 'two'], [3, 'three'], [4, 'four']]);
    postMessage(root, 'beta.t-a', { text: 'three', kind: 'fyi' }, ME);
    assert.deepEqual(readMessages(root, 'beta.t-a').map((m) => m.text), ['one', 'two', 'three']);
  } finally { cleanup(); }
});

// Real case: the disk was full just at the newline of a chat message: its whole row was stored, though the post was refused, and the next
// message got the same number, so a reader that asked for what came after the first never saw it.
test('a chat message whose append failed after its whole row: the next one gets a number of its own', (t) => {
  const { root, cleanup } = tempRepo(), append = fs.appendFileSync;
  try {
    const chat = new CaptainChat(root);
    t.mock.method(fs, 'appendFileSync', (file: string, text: string) => { append(file, text.slice(0, -1)); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }, { times: 1 });
    assert.throws(() => chat.post('user', 'first'), /disk full/);
    assert.equal(chat.post('user', 'next').seq, 2);
    for (const c of [chat, new CaptainChat(root)]) { assert.deepEqual(c.since(0).map((m) => [m.seq, m.text]), [[1, 'first'], [2, 'next']]); assert.deepEqual(c.since(1).map((m) => m.text), ['next']); }
  } finally { cleanup(); }
});

// Real case: an archive edited by hand, in an editor that writes no newline at the end; the next archived row joined its last one, and
// both were gone.
for (const [what, rel, list, archive, add] of [
  ['ideas', 'data/ideas/beta.json', ideasArchiveRelPath('beta'), { version: 1, ideas: Array.from({ length: MAX_IDEAS }, (_, i) => ({ ...item, id: `beta.i-n${i}`, title: `n${i}`, note: '', source: '', status: 'dropped' })) }, (root: string) => addIdea(root, 'beta', { title: 'one more' }, ME)],
  ['lessons', 'data/lessons/beta.json', lessonsArchiveRelPath('beta'), { version: 1, lessons: Array.from({ length: MAX_LESSONS }, (_, i) => ({ ...item, id: `beta.l-n${i}`, text: `n${i}`, files: [], task: '', status: 'retired' })) }, (root: string) => addLesson(root, 'beta', { text: 'one more' }, ME)],
].map((c) => [c[0], c[1], c[3], c[2], c[4]] as [string, string, object, string, (root: string) => unknown]))
  test(`${what} archive without a newline at its end: its last row and the new one are both there`, () => {
    const { root, cleanup } = tempRepo(), put = (at: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, at)), { recursive: true }); fs.writeFileSync(path.join(root, at), text); };
    try {
      put(rel, JSON.stringify(list)); put(archive, `${row({ id: 'old-1' })}\n${row({ id: 'old-2' })}`);
      git(root, ['add', '-A']); git(root, ['commit', '-qm', 'months later']);
      add(root);
      const ids = fs.readFileSync(path.join(root, archive), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l).id);
      assert.deepEqual(ids.slice(0, 2), ['old-1', 'old-2']); assert.match(ids[2], /^beta\.[il]-n0$/); assert.equal(ids.length, 3);
    } finally { cleanup(); }
  });
