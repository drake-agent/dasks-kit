// The runner's own short git calls in a project's clone or a run's worktree. They block, so only quick commands belong here; what
// can take long (saving, cleaning up) is in keep-work.ts.
import { spawnSync } from 'node:child_process';
import { oneLine } from './proc.ts';

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${oneLine(r.stderr || r.stdout || String(r.error), 400)}`);
  return r.stdout.trim();
}
export const gitOk = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120_000 }).status === 0;

/** Where origin pushes to, without a login that its URL may carry; '' when git does not say. */
export function pushesTo(cwd: string): string {
  const r = spawnSync('git', ['remote', 'get-url', '--push', 'origin'], { cwd, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/]*@/i, '$1') : '';
}

export function defaultBase(repo: string): string {
  const r = spawnSync('git', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { cwd: repo, encoding: 'utf8', timeout: 30_000 });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) if (gitOk(repo, 'rev-parse', '-q', '--verify', b)) return b;
  throw new Error('no default branch (origin/HEAD, main or master) in ' + repo);
}

/** Commits on the local branch after `from`; 0 when git cannot say. */
export function commitsAfter(repo: string, from: string, branch: string): number {
  try { return Number(git(repo, 'rev-list', '--count', `${from}..refs/heads/${branch}`)); } catch { return 0; }
}
