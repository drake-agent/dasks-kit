// A process that is stopped for a while in the middle of taking a lock never ends up beside another holder, wherever it was stopped.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError, withRepoLock } from '../src/lib/write.ts';
import { tempRepo } from './helpers.ts';
import { until } from './state-support.ts';

const STOP = path.resolve('test/fixtures/stop-at-lock.ts');
const deadPid = () => spawnSync('true').pid;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** As if the stop had lasted a minute: the lock, its owner and all that lies next to it. */
const aMinuteOn = (lock: string) => {
  const at = new Date(Date.now() - 60_000), dir = path.dirname(lock);
  for (const n of fs.readdirSync(dir)) if (n.startsWith(path.basename(lock))) fs.utimesSync(path.join(dir, n), at, at);
};
const ended = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
const kill = async (p: ChildProcess) => { if (!ended(p)) { const gone = new Promise((r) => p.once('exit', r)); p.kill('SIGKILL'); await gone; } };

// Real case: the Mac was asleep, or short of memory, for a minute while a second program wrote to the board: the first one woke up in a lock
// that was the other's by then, wrote at the same time and removed that lock.
for (const stale of [false, true]) test(`board lock ${stale ? 'of a dead process' : 'that is free'}: its taker stopped after any step: one writer at a time`, async () => {
  let at = 1;
  for (; ; at++) {
    const { root, cleanup } = tempRepo(), lock = path.join(root, '.git/dasks.lock'), mark = path.join(root, 'stopped'), inside = path.join(root, 'inside');
    if (stale) { fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'owner'), String(deadPid())); }
    const code = `import fs from 'node:fs'; import { withRepoLock } from ${JSON.stringify(path.resolve('src/lib/write.ts'))}; withRepoLock(${JSON.stringify(root)}, () => fs.writeFileSync(${JSON.stringify(inside)}, ''));`;
    const a = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', STOP, '--input-type=module', '-e', code], { env: { ...process.env, STOP_LOCK: lock, STOP_MARK: mark, STOP_AT: String(at) }, stdio: 'ignore' });
    try {
      await until(() => fs.existsSync(mark) || ended(a), 20_000);
      if (!fs.existsSync(mark)) break; // no such step any more
      if (fs.existsSync(inside)) continue; // stopped while it gave the lock back
      const step = `step ${at} (${fs.readFileSync(mark, 'utf8')})`;
      aMinuteOn(lock);
      let both = false, kept = true, ran = false;
      try {
        withRepoLock(root, () => { ran = true; a.kill('SIGCONT'); pause(300); both = fs.existsSync(inside); kept = fs.existsSync(path.join(lock, 'owner')); }, 200);
      } catch (e) { assert.ok(e instanceof HttpError && e.status === 503, `${step}: ${e}`); }
      assert.deepEqual([both, kept], [false, true], `${step}: the stopped one came in beside the second writer`);
      if (!ran) a.kill('SIGCONT');
      await until(() => ended(a), 20_000);
      assert.ok(fs.existsSync(inside), `${step}: it got its turn`); assert.equal(fs.existsSync(lock), false, step);
    } finally { await kill(a); cleanup(); }
  }
  assert.ok(at > 2, 'it was stopped at least once');
});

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

describe('runner lock', { concurrency: 2 }, () => {
  // Real case: launchd starts the runner on a Mac that then sleeps for a minute; a person starts a second one.
  for (const stale of [false, true]) test(`${stale ? 'of a dead runner' : 'that is free'}: its taker stopped after any step: exactly one runs`, async () => {
    for (let at = 1; ; at++) {
      const { root, cleanup } = tempRepo(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-stop-')), dir = path.join(home, '.dasks/runner'), lock = path.join(dir, 'lock'), mark = path.join(home, 'stopped'), procs: ChildProcess[] = [];
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ runner: { enabled: false } }));
      if (stale) fs.writeFileSync(lock, String(deadPid()));
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^DASKS?_/.test(k))), HOME: home, DASKS_ROOT: root, DASKS_URL: 'http://127.0.0.1:9' };
      const start = (stop: boolean) => {
        const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...(stop ? ['--import', STOP] : []), path.resolve('src/cli/runner.ts')], { env: { ...env, STOP_LOCK: lock, STOP_MARK: mark, STOP_AT: String(at) }, stdio: ['ignore', 'pipe', 'pipe'] }), r = { p, out: '' };
        for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { r.out += d; });
        procs.push(p); return r;
      };
      const up = (r: { p: ChildProcess; out: string }) => r.out.includes('runner started');
      try {
        const a = start(true); await until(() => fs.existsSync(mark) || up(a), 20_000);
        if (!fs.existsSync(mark)) { assert.ok(at > 1); return; }
        const step = `step ${at} (${fs.readFileSync(mark, 'utf8')})`;
        aMinuteOn(lock);
        const b = start(false); await until(() => ended(b.p) || up(b), 20_000);
        a.p.kill('SIGCONT'); await until(() => ended(a.p) || up(a), 20_000);
        const running = [a, b].filter((r) => !ended(r.p));
        assert.equal(running.length, 1, `${step}: ${a.out}---\n${b.out}`); assert.equal(fs.readFileSync(lock, 'utf8'), String(running[0].p.pid), step);
      } finally { for (const p of procs) await kill(p); cleanup(); fs.rmSync(home, { recursive: true, force: true }); }
    }
  });
});
