// Runs test files like `node --test`, but the heavy ones first and by themselves, and the slowest files first.
// `node --test <files>` sorts its files by name, so a slow file late in the alphabet started last and the whole run
// waited for it alone. node:test run() keeps the order it is given; this hands it the files longest-first by the times
// recorded in test/file-times.json. A file with no recorded time (new) goes first, since it may be slow; the run names it.
// The files in test/heavy-files.txt each keep a core busy with git and child processes for a minute or more. Next to a run
// that fills every core they took several times as long and reached the file timeout, so they run first, a third of the
// cores at once, and the other files start when the last of them is done. Both parts are one TAP report with one count.
// Usage: node scripts/test-run.ts [--test-timeout=MS] [--test-force-exit] [--import=MODULE]... [--min-concurrency=N] [--write-times] <file>...
//   --min-concurrency=N  run at least N files at once (default: cores minus one, as `node --test`, less the cores that
//                  are busy when the run starts, half of them at most). The files mostly wait on child processes, git and
//                  HTTP, so a 3-core CI runner idles at 2; this raises the floor only. Heavy files are not raised to it.
//   --shard=I/N    only part I of N. The parts depend on the files and the two metadata files alone, never on the machine.
//   --write-times  rewrite test/file-times.json from this run (every file that finished; others keep their old time).
//   --times-from=<json file>  instead of running, merge a {file: ms} object (e.g. a CI log's `test-run: file-times`
//                  line) into test/file-times.json the same way, then exit.
// Output: TAP when stdout is not a terminal (as `node --test`), spec on a terminal. Exit 1 when any test fails.
import { run } from 'node:test';
import { spec, tap } from 'node:test/reporters';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const TIMES_FILE = 'test/file-times.json';
export const HEAVY_FILE = 'test/heavy-files.txt';

/** Files ordered for the run: unknown first (by name), then known by recorded ms, longest first (ties by name). */
export function orderFiles(files: string[], times: Record<string, number>): string[] {
  const known = (f: string) => Number.isFinite(times[f]) && times[f] >= 0;
  const unknown = files.filter((f) => !known(f)).sort();
  const rest = files.filter(known).sort((a, b) => times[b] - times[a] || (a < b ? -1 : a > b ? 1 : 0));
  return [...unknown, ...rest];
}

/** Files run at once: cores minus one (what `node --test` uses) less the `busy` ones, never below the floor. */
export function concurrencyFor(cores: number, min: number, busy = 0): number {
  return Math.max(cores - 1 - Math.floor(busy), min, 1);
}
/** Heavy files run at once: a third of the cores left. Never below a quarter of all cores or two: one by one, on a busy or a
 *  small machine, they would outlast the wall clock of the whole run (scripts/test-wall.ts). */
export function heavyConcurrencyFor(cores: number, busy = 0): number {
  return Math.max(Math.floor((cores - busy) / 3), Math.floor(cores / 4), 2);
}

/** Partition ordered files into `total` balanced shards (LPT greedy by recorded ms) and return 1-based shard `index`. */
export function shardFiles(ordered: string[], times: Record<string, number>, index: number, total: number, heavy: ReadonlySet<string> = new Set()): string[] {
  const buckets: string[][] = Array.from({ length: total }, () => []);
  const loads = new Array<number>(total).fill(0);
  // A new file counts as the average one, so new files spread over the shards too. A heavy file counts twice: a CI runner
  // runs two of them at once, and four of the others (--min-concurrency).
  const known = ordered.map((f) => times[f]).filter((ms) => Number.isFinite(ms) && ms >= 0);
  const average = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const weight = (f: string) => (Number.isFinite(times[f]) && times[f] >= 0 ? times[f] : average) * (heavy.has(f) ? 2 : 1);
  for (const f of [...ordered].sort((a, b) => weight(b) - weight(a))) {
    let best = 0;
    for (let i = 1; i < total; i++) if (loads[i] < loads[best]) best = i;
    buckets[best].push(f);
    loads[best] += weight(f);
  }
  return buckets[index - 1];
}

export function readTimes(file = TIMES_FILE): Record<string, number> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch {}
  return {};
}

/** The files that run by themselves: one path per line, `#` starts a comment. None when the list is not there. */
export function readHeavy(file = HEAVY_FILE): Set<string> {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return new Set(text.split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean));
}

/** One run() event. Its data differs by type; only what is read here is named. */
interface RunEvent { type: string; data: { nesting?: number; file?: string; testNumber?: number; count?: number; message?: string; success?: boolean; counts?: Record<string, number>; duration_ms?: number } }
const COUNT_LINE = /^(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/;
/** The runs one after the other as the events of a single run: a run starts when the one before it has ended, top-level tests
 *  are numbered through, and one plan and one summary at the end stand for those of each run. */
export async function* joinRuns(starts: (() => AsyncIterable<unknown>)[]): AsyncGenerator<RunEvent> {
  const counts: Record<string, number> = { tests: 0, suites: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0 };
  let number = 0, planned = 0, ms = 0, success = true, ended = 0;
  for (const start of starts) {
    for await (const event of start()) {
      const { type, data } = event as RunEvent, top = data?.nesting === 0;
      if (type === 'test:plan' && top && !data.file) planned += data.count ?? 0;
      else if (type === 'test:diagnostic' && top && !data.file && COUNT_LINE.test(data.message ?? '')) continue; // said once, below
      else if (type === 'test:summary' && !data.file) {
        for (const [k, n] of Object.entries(data.counts ?? {})) counts[k] = (counts[k] ?? 0) + n;
        ms += data.duration_ms ?? 0; ended++;
        if (data.success === false) success = false;
      } else yield top && (type === 'test:pass' || type === 'test:fail') ? { type, data: { ...data, testNumber: ++number } } : { type, data };
    }
  }
  // A run that stopped without its summary did not finish: that is no success, whatever its tests said.
  if (ended < starts.length) success = false;
  yield { type: 'test:plan', data: { nesting: 0, count: planned } };
  const said: [string, number][] = [['tests', counts.tests], ['suites', counts.suites], ['pass', counts.passed], ['fail', counts.failed], ['cancelled', counts.cancelled], ['skipped', counts.skipped], ['todo', counts.todo], ['duration_ms', ms]];
  for (const [k, n] of said) yield { type: 'test:diagnostic', data: { nesting: 0, message: `${k} ${n}` } };
  yield { type: 'test:summary', data: { success, counts, duration_ms: ms } };
}

/** Writes test/file-times.json: fresh times win, old ones stay, files no longer on disk drop out; keys sorted. */
function writeMerged(old: Record<string, number>, fresh: Record<string, number>) {
  const next: Record<string, number> = {};
  for (const f of Object.keys({ ...old, ...fresh }).sort()) {
    const ms = f in fresh ? fresh[f] : old[f];
    if (!fs.existsSync(f) || !Number.isFinite(ms) || ms < 0) continue;
    next[f] = Math.round(ms);
  }
  fs.writeFileSync(TIMES_FILE, JSON.stringify(next, null, 1) + '\n');
  process.stderr.write(`test-run: wrote ${Object.keys(fresh).length} file times to ${TIMES_FILE}\n`);
}

async function main(argv: string[]) {
  let timeout: number | undefined;
  let forceExit = false;
  let writeTimes = false;
  let minConcurrency = 1;
  let shard: { index: number; total: number } | undefined;
  const imports: string[] = [];
  const files: string[] = [];
  for (const a of argv) {
    if (a.startsWith('--test-timeout=')) {
      timeout = Number(a.slice('--test-timeout='.length));
      if (!Number.isInteger(timeout) || timeout <= 0) throw new Error(`bad ${a}`);
    } else if (a === '--test-force-exit') forceExit = true;
    else if (a === '--write-times') writeTimes = true;
    else if (a.startsWith('--min-concurrency=')) {
      minConcurrency = Number(a.slice('--min-concurrency='.length));
      if (!Number.isInteger(minConcurrency) || minConcurrency < 1 || minConcurrency > 64) throw new Error(`bad ${a}`);
    }
    else if (a.startsWith('--shard=')) {
      const m = /^(\d+)\/(\d+)$/.exec(a.slice('--shard='.length));
      const index = m ? Number(m[1]) : 0;
      const total = m ? Number(m[2]) : 0;
      if (!m || total < 1 || index < 1 || index > total) throw new Error(`bad ${a}`);
      shard = { index, total };
    }
    else if (a.startsWith('--times-from=')) {
      const fresh = JSON.parse(fs.readFileSync(a.slice('--times-from='.length), 'utf8'));
      if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) throw new Error(`${a}: not a {file: ms} object`);
      writeMerged(readTimes(), fresh);
      return;
    }
    else if (a.startsWith('--import=')) imports.push(a);
    else if (a.startsWith('-')) throw new Error(`unknown flag ${a}`);
    else files.push(path.relative(process.cwd(), path.resolve(a)));
  }
  if (files.length === 0) throw new Error('no test files');
  for (const f of files) if (!fs.statSync(f).isFile()) throw new Error(`not a file: ${f}`);

  const times = readTimes(), heavy = readHeavy();
  let ordered = orderFiles([...new Set(files)], times);
  if (shard) {
    ordered = orderFiles(shardFiles(ordered, times, shard.index, shard.total, heavy), times);
    if (ordered.length === 0) {
      process.stderr.write(`test-run: shard ${shard.index}/${shard.total} has 0 files\n`);
      return;
    }
  }
  // Each file process gets the same flags `node --test` would hand it; test/file-limit-preload.ts reads --test-timeout.
  // scripts/test-time-preload.ts writes each file process's lifetime into timesDir on exit (whole-file times).
  const timesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-test-times-'));
  process.env.DASKS_TEST_TIMES_DIR = timesDir;
  // On macOS, /usr/bin/git is an xcrun trampoline (~20 ms extra per spawn). Resolve the real git once into a temp bin
  // dir (cleaned up with timesDir) so every test file and subprocess bypasses xcrun.
  if (process.platform === 'darwin' && !process.env.DASKS_FAST_GIT_BIN) {
    try {
      const whichGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (whichGit === '/usr/bin/git') {
        const realGit = execFileSync('xcrun', ['-f', 'git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (realGit && realGit !== '/usr/bin/git' && fs.existsSync(realGit)) {
          const fastBin = path.join(timesDir, 'bin');
          const gitUsr = path.resolve(path.dirname(realGit), '..');
          fs.mkdirSync(fastBin, { recursive: true });
          fs.symlinkSync(realGit, path.join(fastBin, 'git'));
          for (const sub of ['libexec', 'share']) {
            const target = path.join(gitUsr, sub);
            if (fs.existsSync(target)) fs.symlinkSync(target, path.join(timesDir, sub));
          }
          process.env.PATH = `${fastBin}:${process.env.PATH ?? ''}`;
          process.env.DASKS_FAST_GIT_BIN = fastBin;
        }
      }
    } catch { /* keep PATH as-is */ }
  }
  // Skip hardware fsync and background gc/maintenance in throwaway test repos without overriding repo-local hooksPath.
  if (process.env.DASKS_TEST_GIT_FSYNC !== '1') {
    const fastGitCfg = "'core.fsync=none' 'gc.auto=0' 'maintenance.auto=false'";
    process.env.GIT_CONFIG_PARAMETERS = process.env.GIT_CONFIG_PARAMETERS
      ? `${process.env.GIT_CONFIG_PARAMETERS} ${fastGitCfg}`
      : fastGitCfg;
  }
  const timePreload = `--import=${new URL('./test-time-preload.ts', import.meta.url).href}`;
  // The flag goes to each file's process, where it is meant; as an option of run() it could end this process, and with it
  // the second part of the run.
  const execArgv = [timePreload, ...imports, ...(timeout ? [`--test-timeout=${timeout}`] : []), ...(forceExit ? ['--test-force-exit'] : [])];
  // What else this machine does as the run starts (0 where the system does not say), up to half of it: with fewer files at
  // once than that leaves, the run would be cut off by its own wall clock.
  const cores = os.availableParallelism(), busy = Math.min(os.loadavg()[0], cores / 2);
  const parts = [
    { files: ordered.filter((f) => heavy.has(f)), concurrency: heavyConcurrencyFor(cores, busy) },
    { files: ordered.filter((f) => !heavy.has(f)), concurrency: concurrencyFor(cores, minConcurrency, busy) },
  ].filter((p) => p.files.length);
  const heavyPart = parts.length > 1 ? `${parts[0].files.length} heavy ones first, ${parts[0].concurrency} at once; then ` : '';
  process.stderr.write(`test-run: ${ordered.length} files, ${heavyPart}${parts[parts.length - 1].concurrency} at once${shard ? ` (shard ${shard.index}/${shard.total})` : ''}\n`);
  const untimed = ordered.filter((f) => !(times[f] >= 0));
  if (untimed.length) process.stderr.write(`test-run: ${untimed.length} file(s) without a time in ${TIMES_FILE} (--write-times records it): ${untimed.join(', ')}\n`);
  const stream = Readable.from(joinRuns(parts.map(({ files, concurrency }) => () => run({ files: files.map((f) => path.resolve(f)), concurrency, timeout, execArgv }))));

  let failed = false;
  const fileMs: Record<string, number> = {};
  // A todo or skip mark counts by its presence: `todo: ''` is still a todo to node:test.
  const marked = (v: unknown) => v !== undefined && v !== false;
  const onFail = (d: any) => {
    if (!marked(d.todo) && !marked(d.skip)) failed = true;
  };
  // Any summary counts, a file's too: a late uncaught error in a file fails that file's summary while the run's own
  // summary can still say success; `node --test` exits 1 then.
  const onSummary = (d: any) => {
    if (d.success === false) failed = true;
  };
  // A file's time is how long its process lived (scripts/test-time-preload.ts); the sum of its top-level tests is the
  // floor, and the only number for a file whose process was killed before it could write.
  const summed: Record<string, number> = {};
  const record = (d: any) => {
    if (d.nesting !== 0 || !d.file) return;
    const f = path.relative(process.cwd(), d.file);
    summed[f] = (summed[f] ?? 0) + Math.round(Number(d.details?.duration_ms) || 0);
  };
  stream.on('data', ({ type, data }: RunEvent) => {
    if (type === 'test:pass' || type === 'test:fail') record(data);
    if (type === 'test:fail') onFail(data);
    if (type === 'test:summary') onSummary(data);
  });

  const reporter = process.stdout.isTTY ? new spec() : tap;
  await new Promise<void>((resolve, reject) => {
    stream.on('error', reject);
    const out = stream.compose(reporter as any);
    out.on('error', reject);
    out.on('end', resolve);
    out.pipe(process.stdout, { end: false });
  });
  const lived: Record<string, number> = {};
  const wanted = new Set(ordered);
  try {
    for (const name of fs.readdirSync(timesDir)) {
      try {
        const { file, ms } = JSON.parse(fs.readFileSync(path.join(timesDir, name), 'utf8'));
        const f = path.relative(process.cwd(), String(file));
        // A forked child inherits the preload; only the test file processes themselves count.
        if (wanted.has(f) && Number.isFinite(ms)) lived[f] = Math.max(lived[f] ?? 0, ms);
      } catch {}
    }
  } finally {
    fs.rmSync(timesDir, { recursive: true, force: true });
  }
  for (const f of new Set([...Object.keys(summed), ...Object.keys(lived)])) fileMs[f] = Math.max(lived[f] ?? 0, summed[f] ?? 0);

  if (writeTimes) writeMerged(times, fileMs);
  const slow = Object.entries(fileMs).sort((a, b) => b[1] - a[1]).slice(0, 5);
  process.stderr.write(`test-run: slowest files: ${slow.map(([f, ms]) => `${f} ${(ms / 1000).toFixed(1)}s`).join(', ')}\n`);
  // On GitHub Actions the run's own times go in the log as one line, so test/file-times.json can be refreshed from a
  // green CI run (--times-from).
  if (process.env.GITHUB_ACTIONS === 'true') process.stderr.write(`test-run: file-times ${JSON.stringify(fileMs)}\n`);
  process.exitCode = failed ? 1 : 0;
}

// Run as a script, not when a test imports orderFiles. Compared as real paths: a URL escapes spaces and non-ASCII names.
const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (isMain) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`test-run: ${e.message}\n`);
    process.exitCode = 2;
  });
}
