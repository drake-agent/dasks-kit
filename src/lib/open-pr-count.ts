// PR-first (docs/runner.md): the runner opens draft PRs and never merges, so they pile up. Counts each repo's open PRs and
// holds new cards in a repo over the limit.
import { runBounded } from './proc.ts';

/** Open PRs in a repo, or why they could not be counted. */
export type PrCount = { ok: true; open: number } | { ok: false; why: string };

/** Milliseconds one `gh pr list` may take before the count is given up (fails open). */
const COUNT_TIMEOUT_MS = 20_000;
/** Repos counted at the same time. */
const COUNT_PARALLEL = 4;

/** Every open PR of the repo checked out at `repo`, via `gh pr list` (its own GitHub remote). Async, so the runner's
 *  kill timers and heartbeats keep running while gh is slow; given up after timeoutMs. Never throws. */
export async function countOpenPrs(repo: string, gh: string | null, timeoutMs = COUNT_TIMEOUT_MS): Promise<PrCount> {
  if (!gh) return { ok: false, why: 'gh is not installed' };
  const r = await runBounded(gh, ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'number', '--jq', 'length'], { cwd: repo, timeoutMs });
  if (r.timedOut) return { ok: false, why: `gh pr list timed out after ${Math.round(timeoutMs / 100) / 10} s` };
  const said = r.out.trim();
  if (r.code === 0 && /^\d+$/.test(said)) return { ok: true, open: Number(said) };
  return { ok: false, why: `gh pr list failed (${(r.err || said || `exit ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 200)})` };
}

/** Open PRs of each repo, at most `parallel` gh calls at a time. */
export async function countAllOpenPrs(repos: string[], gh: string | null, o: { parallel?: number; timeoutMs?: number } = {}): Promise<Map<string, PrCount>> {
  const out = new Map<string, PrCount>();
  const queue = [...repos];
  const worker = async () => { for (let r = queue.shift(); r !== undefined; r = queue.shift()) out.set(r, await countOpenPrs(r, gh, o.timeoutMs)); };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel ?? COUNT_PARALLEL, queue.length)) }, worker));
  return new Map(repos.filter((r) => out.has(r)).map((r) => [r, out.get(r)!]));
}

/** Repos over the PR limit, with the line the runner logs for each card it holds. A count that failed holds nothing
 *  (fails open): the limit is a brake, not a gate. limit 0 = off. */
export function prHolds(counts: Map<string, PrCount>, limit: number): Map<string, string> {
  const out = new Map<string, string>();
  if (limit <= 0) return out;
  for (const [repo, c] of counts) if (c.ok && c.open > limit) out.set(repo, `PR-first: ${c.open} open PRs in ${repo}, over runner.pr_limit ${limit}; no new cards until some merge or close`);
  return out;
}
