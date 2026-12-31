// Loaded with --import into a process that takes a lock: it stops itself (SIGSTOP) right after its STOP_AT-th file call on STOP_LOCK or a
// name next to it, as a Mac under load or put to sleep does. STOP_MARK is written first, so the test knows that it stopped.
import fs from 'node:fs';

const real = { ...fs }, lock = String(process.env.STOP_LOCK), mark = String(process.env.STOP_MARK), at = Number(process.env.STOP_AT);
let calls = 0;
for (const name of ['mkdirSync', 'openSync', 'writeFileSync', 'readFileSync', 'statSync', 'renameSync', 'linkSync', 'rmSync', 'rmdirSync'] as const) {
  const call = real[name] as (...a: unknown[]) => unknown;
  Object.assign(fs, { [name]: (...a: unknown[]) => {
    try { return call(...a); } finally {
      if (a.slice(0, 2).some((p) => typeof p === 'string' && p.startsWith(lock)) && ++calls === at) { real.writeFileSync(mark, name); process.kill(process.pid, 'SIGSTOP'); }
    }
  } });
}
