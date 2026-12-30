// The runner's state file (~/.dasks/runner/state.json): cards being worked, past results, the day's count and backoffs.
import { type Tool } from './agent-command.ts';
import { type Park } from './skip-park.ts';

export type Phase = 'claimed' | 'worktree' | 'building' | 'reviewing' | 'fixing' | 'pushing' | 'handing-back' | 'releasing' | 'speccing';

/** One card being worked, saved right after the claim and kept until the board confirms the card was handed back or
 *  released. A runner that starts and finds one recovers it (src/cli/runner.ts recover). */
export interface RunRecord {
  /** 'spec' = a spec run (no branch, no PR; dir is its read-only view of repo). Absent = a build. */
  kind?: 'spec';
  tool: Tool;
  /** The board's run for this claim: a release or outcome names it, so it never touches a later run of the card. */
  run_id: string;
  attempt: number;
  /** Unique per card run (a UUID): the outcome store refuses one job shared by two cards. */
  job: string;
  machine: string;
  since: string;
  /** since + max_min: one absolute limit for build, review and fix together. */
  deadline: string;
  log: string;
  touches: string[];
  repo: string;
  dir: string;
  branch: string;
  base: string;
  /** The branch tip before this attempt: success is judged on commits after it, not ones an earlier attempt left. */
  start_sha: string;
  pid: number;
  phase: Phase;
  /** Where this run's work is, as the card's note says it. Set once the save ran, so a retried release says the same. */
  saved?: string;
  /** Set when a release or hand-back failed: what the next look (or a restart) must still tell the board. */
  pending?: { reason: string; count: boolean };
  /** Set once the draft PR is open: what the hand-back needs if it has to be retried. */
  handback?: { pr: string; title: string; summary: string; review_note: string; open: string[]; blocked?: boolean; skipped?: string[] };
  heavy?: boolean;
}

export interface HistoryRow { card: string; tool: Tool; started: string; ended: string; outcome: 'review' | 'released' | 'rate-limited' | 'error' | 'skipped' | 'spec-ready' | 'spec-draft' | 'parked'; detail: string; log: string; pr?: string }
export interface RunnerState {
  backoff: Partial<Record<Tool, string>>;
  running: Record<string, RunRecord>;
  /** The last 50 results, for `--status`. */
  history: HistoryRow[];
  /** Cards started on one local day; kept apart from history so the cap holds whatever history keeps. */
  daily: { day: string; count: number };
  /** Repos held at the last look (PR-first) and goals held for their version, with the reason, for `--status`. */
  held?: Record<string, string>;
  /** Failed spec runs per card: the card text's hash and how many runs on it stored nothing and recorded no review. */
  spec_failures?: Record<string, { hash: string; count: number; at: string }>;
  /** Why the last self-update check held (src/lib/self-update.ts), for `--status`. */
  update?: { at: string; note: string };
  /** Cards parked after a run that ended `RESULT: skipped`: the card's parkKey right after the release ('' = not read
   *  yet), the run's reason, and when its run started (changes are looked for from then on). */
  parked?: Record<string, Park>;
}

export const emptyState = (): RunnerState => ({ backoff: {}, running: {}, history: [], daily: { day: '', count: 0 } });

export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** Cards started today (local day) that count toward daily_cap. */
export function startedToday(s: RunnerState, now: Date): number {
  return s.daily?.day === localDay(now) ? s.daily.count : 0;
}
/** Count one start today (delta 1) or take back a start that hit a usage limit (delta -1). */
export function countStart(s: RunnerState, now: Date, delta: 1 | -1): void {
  const day = localDay(now);
  const n = s.daily?.day === day ? s.daily.count : 0;
  s.daily = { day, count: Math.max(0, n + delta) };
}
