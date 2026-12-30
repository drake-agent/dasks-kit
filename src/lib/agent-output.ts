// What a finished agent run said, and whether it built its card.
import { redact } from './redact.ts';

/** Usage or rate-limit text from Claude Code or Codex: the run failed for the account, not for the work. */
export const RATE_LIMITED = /rate[ _-]?limit|usage limit|hit your (?:weekly |session |5-hour |daily )?limit|limit reached|out of (?:extra )?usage|too many requests|\b429\b|quota exceeded|insufficient_quota/i;

/** What the agent said: the `result` text of `--output-format stream-json` lines, else the raw output. */
export function agentText(log: string): string {
  const results: string[] = [];
  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    try { const j = JSON.parse(line); if (j && j.type === 'result' && typeof j.result === 'string') results.push(j.result); } catch { /* not JSON */ }
  }
  return results.length ? results.join('\n') : log;
}

/** The last `RESULT:` line of a run ('' when there is none). */
export function resultLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('RESULT:'));
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

export type Verdict =
  | { ok: true }
  | { ok: false; kind: 'stopped' | 'rate-limited' | 'failed' | 'skipped'; reason: string };

/** Did this attempt build the card? Only an agent that exited 0, was not stopped, ended with `RESULT: built …` and made
 *  commits after start_sha did. Commits of a failed attempt are kept for the next one but do not make it a success. */
export function attemptVerdict(a: { code: number | null; stopped: string; result: string; newCommits: number; raw: string }): Verdict {
  if (a.stopped) return { ok: false, kind: 'stopped', reason: `timeout: ${a.stopped}` };
  // A builder that exited 0 and said skipped was not rate-limited, whatever its reason's words.
  const skip = /^RESULT:\s*skipped\b\s*(.*)$/.exec(a.result);
  if (skip && a.code === 0 && a.newCommits === 0) return { ok: false, kind: 'skipped', reason: `skipped: ${redact(skip[1].trim()) || 'no reason given'}` };
  if (a.newCommits === 0 && RATE_LIMITED.test(a.raw)) return { ok: false, kind: 'rate-limited', reason: 'usage or rate limit' };
  const said = a.result ? ` (${a.result})` : ' and no RESULT line';
  if (a.code !== 0) return { ok: false, kind: 'failed', reason: `the agent exited ${a.code} with ${a.newCommits} new commit(s)${said}` };
  if (a.newCommits === 0) return { ok: false, kind: 'failed', reason: `no commits${said}` };
  if (!/^RESULT:\s*built\b/.test(a.result)) return { ok: false, kind: 'failed', reason: `${a.newCommits} new commit(s) but no "RESULT: built" line${said}` };
  return { ok: true };
}
