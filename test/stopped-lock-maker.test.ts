// A process that is stopped for a while in the middle of taking a lock never ends up beside another holder, wherever it was stopped.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withRepoLock } from '../src/lib/write.ts';
import { tempRepo } from './helpers.ts';
import { until } from './state-support.ts';

const STOP = path.resolve('test/fixtures/stop-at-lock.ts'), NODE = ['--disable-warning=ExperimentalWarning'];
const deadPid = () => spawnSync('true').pid;
/** As if the stop had lasted a minute: the lock, its owner and all that lies next to it. */
const aMinuteOn = (lock: string) => {
  const at = new Date(Date.now() - 60_000), dir = path.dirname(lock);
  for (const n of fs.readdirSync(dir)) if (n.startsWith(path.basename(lock))) fs.utimesSync(path.join(dir, n), at, at);
};
interface Run { p: ChildProcess; out: string }
const ended = (r: Run) => r.p.exitCode !== null || r.p.signalCode !== null;
const node = (args: string[], env: NodeJS.ProcessEnv): Run => {
  const p = spawn(process.execPath, [...NODE, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }), r: Run = { p, out: '' };
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { r.out += d; });
  return r;
};
const kill = async (r: Run) => { if (!ended(r)) { const gone = new Promise((done) => r.p.once('exit', done)); r.p.kill('SIGKILL'); await gone; } };
/** Runs step 1, 2, … (each on a board of its own, four at a time) until one says that there is no such step. */
async function everyStep(one: (at: number) => Promise<boolean>): Promise<void> {
  for (let at = 1; ; at += 4) {
    const were = await Promise.all([0, 1, 2, 3].map((n) => one(at + n)));
    if (at === 1) assert.ok(were[0], 'it was stopped at least once');
    if (were.includes(false)) return;
  }
}

describe('board lock', { concurrency: 2 }, () => {
  // Real case: the Mac was asleep, or short of memory, for a minute while a second program wrote to the board: the first one woke up in a
  // lock that was the other's by then, wrote at the same time and removed that lock.
  for (const stale of [false, true]) test(`${stale ? 'of a dead process' : 'that is free'}: its taker stopped after any step: one writer at a time`, () => everyStep(async (at) => {
    const { root, cleanup } = tempRepo(), lock = path.join(root, '.git/dasks.lock'), mark = path.join(root, 'stopped'), inside = path.join(root, 'inside'), runs: Run[] = [];
    if (stale) { fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'owner'), String(deadPid())); }
    const env = { ...process.env, STOP_LOCK: lock, STOP_MARK: mark, STOP_AT: String(at), ROOT: root, INSIDE: inside };
    const lib = `import fs from 'node:fs'; import { withRepoLock } from ${JSON.stringify(path.resolve('src/lib/write.ts'))}; const { ROOT, INSIDE, STOP_LOCK, FIRST } = process.env;`;
    const start = (args: string[], code: string, more = {}) => { const r = node([...args, '--input-type=module', '-e', lib + code], { ...env, ...more }); runs.push(r); return r; };
    try {
      const a = start(['--import', STOP], 'withRepoLock(ROOT, () => fs.writeFileSync(INSIDE, ""));');
      await until(() => fs.existsSync(mark) || ended(a), 30_000);
      if (!fs.existsSync(mark)) { assert.ok(fs.existsSync(inside), a.out); return false; }
      if (fs.existsSync(inside)) return true; // stopped while it gave the lock back
      const step = `step ${at} (${fs.readFileSync(mark, 'utf8')})`;
      aMinuteOn(lock);
      // The second writer wakes the first one while it is inside, and says who else came in and whether its lock is still there.
      const b = start([], `try { withRepoLock(ROOT, () => { process.kill(Number(FIRST), "SIGCONT"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        console.log(fs.existsSync(INSIDE) ? "both inside" : fs.existsSync(STOP_LOCK + "/owner") ? "alone" : "lock lost"); }, 200); } catch (e) { console.log(e.status === 503 ? "refused" : e); }`, { FIRST: String(a.p.pid) });
      await until(() => ended(b), 30_000);
      assert.match(b.out, /^(alone|refused)\n$/, step);
      a.p.kill('SIGCONT'); await until(() => ended(a), 30_000);
      assert.ok(fs.existsSync(inside), `${step}: it got its turn: ${a.out}`); assert.equal(fs.existsSync(lock), false, step);
      return true;
    } finally { for (const r of runs) await kill(r); cleanup(); }
  }));

  // Real case: the Mac lost power, or the process was killed, right while it freed a dead one's lock.
  for (const [what, owner] of [['names a dead process', String(deadPid())], ['is empty, from an older kit', '']]) test(`a breaker that ${what} does not stop the next writer`, () => {
    const { root, cleanup } = tempRepo(), lock = path.join(root, '.git/dasks.lock');
    try {
      for (const dir of [lock, `${lock}.dasks-break`]) fs.mkdirSync(dir);
      fs.writeFileSync(path.join(lock, 'owner'), String(deadPid())); if (owner) fs.writeFileSync(path.join(`${lock}.dasks-break`, 'owner'), owner);
      aMinuteOn(lock);
      assert.equal(withRepoLock(root, () => 'ran', 300), 'ran');
    } finally { cleanup(); }
  });
});

describe('runner lock', { concurrency: 2 }, () => {
  // Real case: launchd starts the runner on a Mac that then sleeps for a minute; a person starts a second one.
  for (const stale of [false, true]) test(`${stale ? 'of a dead runner' : 'that is free'}: its taker stopped after any step: exactly one runs`, () => everyStep(async (at) => {
    const { root, cleanup } = tempRepo(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-stop-')), dir = path.join(home, '.dasks/runner'), lock = path.join(dir, 'lock'), mark = path.join(home, 'stopped'), runs: Run[] = [];
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ runner: { enabled: false } }));
    if (stale) fs.writeFileSync(lock, String(deadPid()));
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^DASKS?_/.test(k))), HOME: home, DASKS_ROOT: root, DASKS_URL: 'http://127.0.0.1:9', STOP_LOCK: lock, STOP_MARK: mark, STOP_AT: String(at) };
    const start = (args: string[]) => { const r = node([...args, path.resolve('src/cli/runner.ts')], env); runs.push(r); return r; };
    const up = (r: Run) => r.out.includes('runner started');
    try {
      const a = start(['--import', STOP]); await until(() => fs.existsSync(mark) || up(a), 30_000);
      if (!fs.existsSync(mark)) return false;
      const step = `step ${at} (${fs.readFileSync(mark, 'utf8')})`;
      aMinuteOn(lock);
      const b = start([]); await until(() => ended(b) || up(b), 30_000);
      a.p.kill('SIGCONT'); await until(() => ended(a) || up(a), 30_000);
      const running = [a, b].filter((r) => !ended(r));
      assert.equal(running.length, 1, `${step}: ${a.out}---\n${b.out}`); assert.equal(fs.readFileSync(lock, 'utf8'), String(running[0].p.pid), step);
      return true;
    } finally { for (const r of runs) await kill(r); cleanup(); fs.rmSync(home, { recursive: true, force: true }); }
  }));
});
