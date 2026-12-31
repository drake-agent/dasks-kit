// One child process with a deadline, without blocking the event loop: the server and the runner keep answering (and
// sending heartbeats) while git or gh is slow. The child gets its own process group, so a timeout ends it and anything
// it started. Never throws: a missing binary is code -1 with the reason in err.
import { spawn } from 'node:child_process';
import { messageOf } from './unknown.ts';

/** truncated: present (true) only when stdout or stderr went past maxOut and the rest was dropped; out and err then
 *  hold the first maxOut characters each. A result that was not cut has no such key. */
export interface ProcResult { code: number; out: string; err: string; timedOut: boolean; truncated?: true }

/** Process groups of running stopWithParent children: ended when this process exits. */
const withParent = new Set<number>();
let exitHook = false;
const killGroup = (pid: number) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } };

/** o.stopWithParent: the child (and its group) also ends when this process exits, e.g. the board's export child when
 *  the board stops; without it a detached child outlives its parent. */
export function runBounded(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; maxOut?: number; stopWithParent?: boolean }): Promise<ProcResult> {
  const max = o.maxOut ?? 1024 * 1024;
  return new Promise((resolve) => {
    let out = '', err = '', done = false, timedOut = false, truncated = false;
    let child: ReturnType<typeof spawn>;
    const end = (code: number) => { if (!done) { done = true; clearTimeout(timer); if (child?.pid) withParent.delete(child.pid); resolve({ code, out, err, timedOut, ...(truncated ? { truncated: true as const } : {}) }); } };
    /** s plus as much of chunk d as fits under max; anything left over marks the result cut. */
    const add = (s: string, d: Buffer | string) => {
      const c = String(d);
      if (s.length + c.length <= max) return s + c;
      truncated = true;
      return s.length < max ? s + c.slice(0, max - s.length) : s;
    };
    try { child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ code: -1, out: '', err: messageOf(e), timedOut: false }); return; }
    if (o.stopWithParent && child.pid) {
      withParent.add(child.pid);
      if (!exitHook) { exitHook = true; process.on('exit', () => { for (const pid of withParent) killGroup(pid); }); }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      end(-1);
    }, o.timeoutMs);
    child.stdout!.on('data', (d) => { out = add(out, d); });
    child.stderr!.on('data', (d) => { err = add(err, d); });
    child.on('error', (e) => { err += e.message; end(-1); });
    child.on('close', (code) => end(code ?? -1));
  });
}

/** Text on one line, at most n characters. */
export function oneLine(text: string, n = 300): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

/** stderr (else stdout) on one line, at most n characters: what a log line or a status field says about a failure. */
export function why(r: ProcResult, n = 300): string {
  if (r.timedOut) return 'timed out';
  return oneLine(r.err || r.out || `exit ${r.code}`, n);
}
