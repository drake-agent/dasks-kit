// scripts/test-run.ts: npm test hands node:test run() the files longest-first by test/file-times.json
// (README.md "Test order"). Fixtures are written to a temp dir, outside the test/*.test.ts glob.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { concurrencyFor, HEAVY_FILE, heavyConcurrencyFor, joinRuns, orderFiles, readHeavy, readTimes, shardFiles, TIMES_FILE } from '../scripts/test-run.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'scripts', 'test-run.ts');

test('order: unknown files first by name, then known longest first, ties by name', () => {
  const times = { 'test/a.test.ts': 10, 'test/b.test.ts': 300, 'test/c.test.ts': 10, 'test/d.test.ts': 50, 'test/bad.test.ts': -1 };
  const files = ['test/a.test.ts', 'test/z-new.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts', 'test/bad.test.ts', 'test/m-new.test.ts'];
  assert.deepEqual(orderFiles(files, times), [
    'test/bad.test.ts', 'test/m-new.test.ts', 'test/z-new.test.ts',
    'test/b.test.ts', 'test/d.test.ts', 'test/a.test.ts', 'test/c.test.ts',
  ]);
});

test('concurrency: cores minus one, raised to the floor, never below 1', () => {
  assert.equal(concurrencyFor(10, 4), 9);
  assert.equal(concurrencyFor(3, 4), 4);
  assert.equal(concurrencyFor(3, 1), 2);
  assert.equal(concurrencyFor(1, 1), 1);
});

test('concurrency: cores that are busy as the run starts are left alone, down to the floor; heavy files take a third of the rest', () => {
  assert.deepEqual([concurrencyFor(18, 4), concurrencyFor(18, 4, 7.9), concurrencyFor(18, 4, 18), concurrencyFor(3, 4, 3)], [17, 10, 4, 4]);
  assert.deepEqual([heavyConcurrencyFor(18), heavyConcurrencyFor(18, 3), heavyConcurrencyFor(18, 18), heavyConcurrencyFor(3)], [6, 5, 4, 2]);
});

test('shardFiles: partitions every file exactly once, balanced by recorded ms', () => {
  const times = { a: 100, b: 80, c: 70, d: 60, e: 50, f: 40 };
  const ordered = orderFiles(Object.keys(times), times);
  const s1 = shardFiles(ordered, times, 1, 3);
  const s2 = shardFiles(ordered, times, 2, 3);
  const s3 = shardFiles(ordered, times, 3, 3);
  assert.deepEqual([...s1, ...s2, ...s3].sort(), Object.keys(times).sort());
  const sum = (xs: string[]) => xs.reduce((a, k) => a + times[k as keyof typeof times], 0);
  assert.equal(sum(s1), 140);
  assert.equal(sum(s2), 130);
  assert.equal(sum(s3), 130);
});

test('shardFiles: new files are spread like average ones, and a heavy file counts twice', () => {
  const times = { h1: 100, h2: 100, a: 100, b: 100, c: 100, d: 100 }, heavy = new Set(['h1', 'h2']);
  const files = [...Object.keys(times), 'new1', 'new2', 'new3', 'new4'];
  const shards = [1, 2].map((i) => shardFiles(orderFiles(files, times), times, i, 2, heavy));
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  for (const s of shards) assert.deepEqual([s.length, s.filter((f) => heavy.has(f)).length, s.filter((f) => f.startsWith('new')).length], [5, 1, 2]);
});

test('the shards CI runs hold every test file of this checkout exactly once, and none is far from its share', () => {
  const files = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`);
  const times = readTimes(path.join(ROOT, TIMES_FILE)), heavy = readHeavy(path.join(ROOT, HEAVY_FILE));
  const total = Number(/--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/.exec(fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'))![1]);
  const shards = Array.from({ length: total }, (_, i) => shardFiles(orderFiles(files, times), times, i + 1, total, heavy));
  assert.deepEqual(shards.flat().sort(), files.sort());
  const loads = shards.map((s) => s.reduce((sum, f) => sum + (times[f] ?? 0) * (heavy.has(f) ? 2 : 1), 0));
  const share = loads.reduce((a, b) => a + b, 0) / total;
  for (const load of loads) assert.ok(Math.abs(load - share) < share / 4, `${loads.map(Math.round).join(', ')} ms`);
});

test('the heavy files are test files of this checkout, each with a recorded time', () => {
  const times = readTimes(path.join(ROOT, TIMES_FILE)), heavy = readHeavy(path.join(ROOT, HEAVY_FILE));
  assert.ok(heavy.size > 0);
  for (const f of heavy) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} is gone: drop it from ${HEAVY_FILE}`);
    assert.ok(times[f] >= 0, `${f} has no time: run it with --write-times`);
  }
});

test('--min-concurrency=N runs N files at once on any machine; the run says how many', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    // Each file waits until all of them have started (a marker per file), so the run only ends when N ran together.
    const n = Math.max(os.availableParallelism() + 2, 4);
    const names = Array.from({ length: n }, (_, i) => `f${i}.test.mjs`);
    for (const f of names) write(f, `import fs from 'node:fs';\nfs.writeFileSync('started-${f}', '');\ntest('${f}', async () => { const t = Date.now(); while (fs.readdirSync('.').filter((x) => x.startsWith('started-')).length < ${n}) { if (Date.now() - t > 20000) throw new Error('not all files ran at once'); await new Promise((r) => setTimeout(r, 50)); } });`);
    const r = spawnSync(process.execPath, [RUNNER, `--min-concurrency=${n}`, ...names], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`^test-run: ${n} files, ${n} at once$`, 'm'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every test file in the times file still exists, and the times are whole ms', () => {
  const times = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'file-times.json'), 'utf8'));
  for (const [f, ms] of Object.entries(times)) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} is gone: rerun with --write-times or drop it`);
    assert.ok(Number.isInteger(ms) && (ms as number) >= 0, `${f}: ${ms}`);
  }
});

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-run-'));
  fs.mkdirSync(path.join(dir, 'test'));
  const write = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `import { test } from 'node:test';\nimport assert from 'node:assert';\n${body}\n`);
  return { dir, write };
}
const env = () => {
  const e = { ...process.env };
  delete e.NODE_TEST_CONTEXT; // a nested runner that inherits it reports to the outer one
  return e;
};

test('the run starts files in recorded order, passes --test-timeout and --import to each file, exit 0', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    for (const n of ['a', 'b', 'c']) write(`${n}.test.mjs`, `test('${n}', () => { console.error('START ${n} ' + process.execArgv.filter((a) => a.startsWith('--test-timeout=') || a.startsWith('--import=')).join(' ')); });`);
    fs.writeFileSync(path.join(dir, 'test', 'file-times.json'), JSON.stringify({ 'a.test.mjs': 1, 'b.test.mjs': 30, 'c.test.mjs': 20 }));
    fs.writeFileSync(path.join(dir, 'pre.mjs'), '');
    const r = spawnSync(process.execPath, [RUNNER, '--test-timeout=7000', '--test-force-exit', '--import=./pre.mjs', 'a.test.mjs', 'b.test.mjs', 'c.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^TAP version/m);
    const starts = [...(r.stdout + r.stderr).matchAll(/START (\w) (.*)/g)];
    assert.deepEqual(starts.map((m) => m[1]), ['b', 'c', 'a']);
    for (const m of starts) {
      assert.match(m[2], /--test-timeout=7000/);
      assert.match(m[2], /--import=\.\/pre\.mjs/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing test exits 1; --write-times records the files that ran and keeps the others', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    write('ok.test.mjs', `test('ok', () => {});`);
    write('bad.test.mjs', `test('bad', () => { assert.equal(1, 2); });`);
    write('kept.test.mjs', '');
    fs.writeFileSync(path.join(dir, 'test', 'file-times.json'), JSON.stringify({ 'ok.test.mjs': 5, 'gone.test.mjs': 9, 'kept.test.mjs': 4 }));
    const r = spawnSync(process.execPath, [RUNNER, '--write-times', 'ok.test.mjs', 'bad.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const times = JSON.parse(fs.readFileSync(path.join(dir, 'test', 'file-times.json'), 'utf8'));
    assert.deepEqual(Object.keys(times), ['bad.test.mjs', 'kept.test.mjs', 'ok.test.mjs']);
    assert.equal(times['kept.test.mjs'], 4);
    assert.ok(Number.isInteger(times['ok.test.mjs']));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bad input exits 2 with a reason', { timeout: 30_000 }, () => {
  for (const args of [[], ['--test-timeout=abc', 'x.test.ts'], ['--min-concurrency=0', 'x.test.ts'], ['--min-concurrency=2.5', 'x.test.ts'], ['--nope', 'x.test.ts'], ['missing.test.ts']]) {
    const r = spawnSync(process.execPath, [RUNNER, ...args], { cwd: ROOT, env: env(), encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /^test-run: /m);
  }
});

// A path with a space or a Korean name must still run its tests; `todo: ''` must not fail the
// run; a file's recorded time includes module load and after hooks.
test('from a folder named with a space and Korean, a failing test still runs and exits 1', { timeout: 60_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test run 리뷰 '));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(RUNNER, path.join(dir, 'scripts', 'test-run.ts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'test-time-preload.ts'), path.join(dir, 'scripts', 'test-time-preload.ts'));
    fs.writeFileSync(path.join(dir, 'bad.test.mjs'), `import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('bad', () => { assert.equal(1, 2); });\n`);
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'test-run.ts'), 'bad.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /not ok \d+ - bad/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing test marked todo: '' does not fail the run", { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    write('todo.test.mjs', `test('todo', { todo: '' }, () => { throw new Error('expected todo'); });\ntest('ok', () => {});`);
    const r = spawnSync(process.execPath, [RUNNER, 'todo.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A late uncaught error in a todo test still fails the file.
test('P1: a late uncaught error after a failing todo test fails the run, as node --test does', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    write('late.test.mjs', `test('todo', { todo: true }, () => { setTimeout(() => { throw new Error('late'); }, 10); throw new Error('todo'); });\ntest('wait', () => new Promise((r) => setTimeout(r, 100)));`);
    const r = spawnSync(process.execPath, [RUNNER, '--test-force-exit', 'late.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file time counts its load and after hooks, not only its test bodies', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    write('slow.test.mjs', `import { after } from 'node:test';\nawait new Promise((r) => setTimeout(r, 1200));\nafter(() => new Promise((r) => setTimeout(r, 800)));\ntest('quick', () => {});`);
    const r = spawnSync(process.execPath, [RUNNER, '--write-times', 'slow.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const ms = JSON.parse(fs.readFileSync(path.join(dir, 'test', 'file-times.json'), 'utf8'))['slow.test.mjs'];
    assert.ok(ms >= 2000, `recorded ${ms} ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Real case: two git-heavy files next to fifteen others reached the 900 s file timeout; by themselves they pass in minutes.
test('heavy files run before the others and never next to them; both parts are one report, and exit 0', { timeout: 60_000 }, () => {
  const { dir, write } = rig();
  try {
    // Every file says when it starts and ends; a heavy one stays long enough for a neighbour to show.
    const file = (n: string, ms: number) => write(`${n}.test.mjs`, `import fs from 'node:fs';\nfs.appendFileSync('log', 'start ${n}\\n');\ntest('${n}', () => new Promise((r) => setTimeout(r, ${ms})));\nprocess.on('exit', () => fs.appendFileSync('log', 'end ${n}\\n'));`);
    for (const n of ['h1', 'h2', 'h3']) file(n, 300);
    for (const n of ['a', 'b', 'c', 'd']) file(n, 0);
    fs.copyFileSync(path.join(ROOT, 'test/fixtures/test-run/marks.fixture.mjs'), path.join(dir, 'marks.test.mjs'));
    fs.writeFileSync(path.join(dir, 'test', 'heavy-files.txt'), '# by themselves\nh1.test.mjs\nh2.test.mjs # why\n\nh3.test.mjs\nnot-asked-for.test.mjs\n');
    const names = ['a', 'h1', 'b', 'h2', 'c', 'h3', 'd', 'marks'].map((n) => `${n}.test.mjs`);
    const r = spawnSync(process.execPath, [RUNNER, '--test-force-exit', '--min-concurrency=4', ...names], { cwd: dir, env: env(), encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n');
    assert.deepEqual([log.slice(0, 6).every((l) => l.includes(' h')), log.slice(6).some((l) => l.includes(' h')), log.length], [true, false, 14], log.join(', '));
    assert.match(r.stderr, /^test-run: 8 files, 3 heavy ones first, \d+ at once; then \d+ at once$/m);

    const top = r.stdout.split('\n').filter((l) => /^(?:ok|not ok|1\.\.|TAP|# (?:tests|suites|pass|fail|cancelled|skipped|todo) )/.test(l));
    assert.deepEqual(top.filter((l) => /^(?:not )?ok/.test(l)).map((l) => Number(/ok (\d+)/.exec(l)![1])), Array.from({ length: 11 }, (_, i) => i + 1), r.stdout);
    assert.deepEqual(top.filter((l) => !/^(?:not )?ok/.test(l)), ['TAP version 13', '1..11', '# tests 11', '# suites 1', '# pass 9', '# fail 0', '# cancelled 0', '# skipped 1', '# todo 1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failure in either part fails the run, a late uncaught error and a file timeout too, and the other part still runs', { timeout: 60_000 }, () => {
  const bad = {
    'a failing test': `test('bad', () => { assert.equal(1, 2); });`,
    'a late uncaught error': `test('done first', () => { setTimeout(() => { throw new Error('late'); }, 10); });\ntest('wait', () => new Promise((r) => setTimeout(r, 100)));`,
    'an error on load': `throw new Error('load');`,
    'a hang': `await new Promise(() => setInterval(() => {}, 1000));`,
  };
  const { dir, write } = rig();
  try {
    write('fine.test.mjs', `test('fine', () => { console.error('RAN fine'); });`);
    for (const [name, body] of Object.entries(bad)) {
      write('bad.test.mjs', body);
      for (const heavy of ['bad.test.mjs', 'fine.test.mjs']) {
        fs.writeFileSync(path.join(dir, 'test', 'heavy-files.txt'), `${heavy}\n`);
        const limit = `--import=${path.join(ROOT, 'test/file-limit-preload.ts')}`;
        const r = spawnSync(process.execPath, [RUNNER, '--test-force-exit', '--test-timeout=1500', limit, 'bad.test.mjs', 'fine.test.mjs'], { cwd: dir, env: env(), encoding: 'utf8', timeout: 20_000 });
        assert.equal(r.status, 1, `${name}, heavy: ${heavy}\n${r.stdout}${r.stderr}`);
        assert.match(r.stdout + r.stderr, /RAN fine/, `${name}, heavy: ${heavy}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('joined runs: the next starts when the one before has ended; one that stops without its summary is no success', async () => {
  const seen: string[] = [];
  const run = (n: string, summary: boolean) => async function* () {
    seen.push(`start ${n}`);
    yield { type: 'test:pass', data: { nesting: 0, testNumber: 1, name: n, file: n } };
    yield { type: 'test:pass', data: { nesting: 1, testNumber: 7, name: 'inner', file: n } };
    yield { type: 'test:diagnostic', data: { nesting: 0, message: 'pass 1' } };
    yield { type: 'test:diagnostic', data: { nesting: 0, message: 'pass the salt' } };
    if (summary) yield { type: 'test:summary', data: { success: true, counts: { tests: 2, passed: 2 }, duration_ms: 5 } };
    seen.push(`end ${n}`);
  };
  const joined = async (second: boolean) => { const out = []; for await (const e of joinRuns([run('a', true), run('b', second)])) out.push(e); return out; };
  const all = await joined(true);
  assert.deepEqual(seen, ['start a', 'end a', 'start b', 'end b']);
  assert.deepEqual(all.filter((e) => e.type === 'test:pass').map((e) => e.data.testNumber), [1, 7, 2, 7]);
  assert.deepEqual(all.filter((e) => e.type === 'test:diagnostic' && /^pass/.test(e.data.message!)).map((e) => e.data.message), ['pass the salt', 'pass the salt', 'pass 4']);
  assert.deepEqual([all.at(-1)!.type, all.at(-1)!.data.success, all.at(-1)!.data.duration_ms], ['test:summary', true, 10]);
  assert.equal((await joined(false)).at(-1)!.data.success, false);
});
