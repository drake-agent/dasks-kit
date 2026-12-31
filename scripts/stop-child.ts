// Ends a script's own server before its folder is removed: a server still finishing its last write puts files back under a
// folder being deleted (ENOTEMPTY).
import { type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** SIGTERM, then wait until the child is gone. A child still there after graceMs gets SIGKILL (the board server gives its
 *  open requests 5 s). At once for none, one that never started, and one that already ended. */
export async function stopChild(child: ChildProcess | null, graceMs = 15_000): Promise<void> {
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  const force = setTimeout(() => child.kill('SIGKILL'), graceMs);
  try { child.kill('SIGTERM'); await gone; } finally { clearTimeout(force); }
}
