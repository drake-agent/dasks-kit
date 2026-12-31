// The runner's state file (~/.dasks/runner/state.json): cards being worked, past results, the day's count and backoffs.
import { type Tool } from './agent-command.ts';
import { type Park } from './skip-park.ts';
import { type Fields, isFields } from './unknown.ts';

const PHASES = ['claimed', 'worktree', 'building', 'reviewing', 'fixing', 'pushing', 'handing-back', 'releasing', 'speccing'] as const;
export type Phase = typeof PHASES[number];

/** A run's draft PR, once it is open, and what the hand-back says of it. `blocked`: the review stopped at the pass limit; `skipped`:
 *  the HUMAN-STEP lines of the steps the agents left for a person. */
export interface DraftPr { pr: string; title: string; summary: string; review_note: string; open: string[]; blocked?: boolean; skipped?: string[] }

/** What a run is about to push and open as a draft PR, recorded before either (src/lib/run-publish.ts). */
export interface PublishIntent {
  at: string;
  /** Where origin pushed to then (src/lib/run-git.ts). Absent when git did not say, and in a record of an older runner. */
  to?: string;
  /** The reviewed and scanned commit: nothing else is pushed. */
  tip: string;
  /** The PR's base branch, its title and its body, with the mark by which the run knows it again. */
  base: string; title: string; body: string; mark: string;
  follow_ups: string[];
  draft: Omit<DraftPr, 'pr'>;
  /** The card's hand-back fields as they were before anything was published: what differs later is somebody's edit. Absent when the card
   *  could not be read whole. */
  card?: Record<string, string>;
  /** Set before gh is asked to open the PR: from then on it may be there. */
  creating?: boolean;
  /** An earlier run's open PR that has been brought up to date. */
  updated?: string;
}

/** The decision to give a card back, with all that a retry needs to end it the same way. `lost`: the branch belongs to another run;
 *  `note`: the release note, when it is not the usual one; `told_breaker`: the failure is counted there;
 *  `writer`: the pid of a process that may still write in the worktree, which so stays as it is. */
export interface Release { reason: string; count: boolean; outcome?: HistoryRow['outcome']; lost?: boolean; note?: string; told_breaker?: boolean; writer?: number }

/** One card being worked, saved right after the claim and kept until the board confirms the card was handed back or
 *  released. What is still to do of one that nobody works is src/lib/run-recovery.ts's to say. */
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
  /** When the process of `pid` started (epoch seconds; 0 = not known): a pid alone may be anybody's by now. */
  pid_start?: number;
  /** Since when nobody can tell whether the process of `pid` still is the agent (src/lib/run-recovery.ts). */
  unclear_since?: string;
  phase: Phase;
  /** Where this run's work is, as the card's note says it. Set once the save ran, so a retried release says the same. */
  saved?: string;
  /** Set once the card is to be given back. */
  pending?: Release;
  /** When the board first refused to let this run end (src/lib/run-claim.ts). */
  refused_at?: string;
  /** Set once the reviewed build is to be published. */
  publish?: PublishIntent;
  /** Set once the draft PR is open: what the hand-back needs if it has to be retried. `before`: the fields it writes as the first
   *  usable read had them, absent until there was one; `edited`: those found to be somebody's edit (src/lib/hand-back-fields.ts);
   *  `block_seen`: the block at the review limit stood on the card. */
  handback?: DraftPr & { before?: Record<string, string>; edited?: string[]; block_seen?: boolean };
  heavy?: boolean;
}

const HISTORY_OUTCOMES = ['review', 'released', 'rate-limited', 'error', 'skipped', 'spec-ready', 'spec-draft', 'parked'] as const;
export interface HistoryRow { card: string; tool: Tool; started: string; ended: string; outcome: typeof HISTORY_OUTCOMES[number]; detail: string; log: string; pr?: string }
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
  /** Cards given back while a process may still write in their worktree here: no build of them starts before it ends. */
  writers?: Record<string, { dir: string; pid: number }>;
}

export const emptyState = (): RunnerState => ({ backoff: {}, running: {}, history: [], daily: { day: '', count: 0 } });

// ---------- reading the stored state ----------
const isText = (v: unknown): v is string => typeof v === 'string';
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isFlag = (v: unknown) => v === undefined || typeof v === 'boolean';
const isTool = (v: unknown): v is Tool => v === 'claude' || v === 'codex';
/** What an older runner may not have stored; a value that is there must be of its type. */
const RECORD_DEFAULTS = { run_id: '', attempt: 0, machine: '', since: '', deadline: '', log: '', touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0 };

const isOutcome = (v: unknown): v is HistoryRow['outcome'] => (HISTORY_OUTCOMES as readonly unknown[]).includes(v);
const isMaybeText = (v: unknown) => v === undefined || isText(v);
const isRelease = (v: unknown): v is Release => isFields(v) && isText(v.reason) && typeof v.count === 'boolean' && (v.outcome === undefined || isOutcome(v.outcome)) && isFlag(v.lost) && isMaybeText(v.note) && isFlag(v.told_breaker) && (v.writer === undefined || isCount(v.writer));
const isIntent = (v: unknown): v is PublishIntent => isFields(v) && [v.at, v.tip, v.base, v.title, v.body, v.mark].every((x) => isText(x) && x !== '') && isTexts(v.follow_ups) && isFlag(v.creating) && isMaybeText(v.to) && isMaybeText(v.updated) && (v.card === undefined || isFields(v.card) && Object.values(v.card).every(isText))
  && isFields(v.draft) && [v.draft.title, v.draft.summary, v.draft.review_note].every(isText) && isTexts(v.draft.open) && isFlag(v.draft.blocked) && (v.draft.skipped === undefined || isTexts(v.draft.skipped));

function isRunRecord(r: Fields): r is Fields & RunRecord {
  const back = r.handback;
  return isTool(r.tool) && isText(r.job) && (PHASES as readonly unknown[]).includes(r.phase) && (r.kind === undefined || r.kind === 'spec')
    && [r.run_id, r.machine, r.since, r.deadline, r.log, r.repo, r.dir, r.branch, r.base, r.start_sha].every(isText)
    && isCount(r.attempt) && isCount(r.pid) && (r.pid_start === undefined || isCount(r.pid_start)) && isTexts(r.touches) && (r.saved === undefined || isText(r.saved)) && isFlag(r.heavy)
    && isMaybeText(r.unclear_since) && isMaybeText(r.refused_at) && (r.pending === undefined || isRelease(r.pending)) && (r.publish === undefined || isIntent(r.publish))
    && (back === undefined || isFields(back) && [back.pr, back.title, back.summary, back.review_note].every(isText) && isTexts(back.open) && isFlag(back.blocked) && isFlag(back.block_seen) && (back.skipped === undefined || isTexts(back.skipped)) && (back.edited === undefined || isTexts(back.edited)) && (back.before === undefined || isFields(back.before) && Object.values(back.before).every(isText)));
}
/** One stored run, or null when it cannot be acted on (its agent, claim or worktree would be a guess). */
export function runRecord(v: unknown): RunRecord | null {
  if (!isFields(v)) return null;
  const r: Fields = { ...RECORD_DEFAULTS, ...v };
  return isRunRecord(r) ? r : null;
}

const isPark = (v: unknown): v is Park => isFields(v) && isText(v.key) && isText(v.why) && isText(v.at);
const isSpecFailure = (v: unknown): v is { hash: string; count: number; at: string } => isFields(v) && isText(v.hash) && isCount(v.count) && isText(v.at);
const isWriter = (v: unknown): v is { dir: string; pid: number } => isFields(v) && isText(v.dir) && isCount(v.pid);
const isUpdateNote = (v: unknown): v is { at: string; note: string } => isFields(v) && isText(v.at) && isText(v.note);
const isDaily = (v: unknown): v is RunnerState['daily'] => isFields(v) && isText(v.day) && isCount(v.count);
const isHistoryRow = (v: unknown): v is HistoryRow => isFields(v) && isTool(v.tool) && isOutcome(v.outcome)
  && [v.card, v.started, v.ended, v.detail, v.log].every(isText) && (v.pr === undefined || isText(v.pr));

/** The stored state with everything in it that can be used, and what cannot (`problems`, empty for a good file). A part an
 *  older runner did not store is no problem. */
export function parseRunnerState(v: unknown): { state: RunnerState; problems: string[] } {
  const state = emptyState(), problems: string[] = [];
  if (!isFields(v)) return { state, problems: ['not a state object'] };
  /** The entries of a stored map that `read` takes; undefined when it is absent. */
  const entries = <T>(name: string, read: (x: unknown, key: string) => T | null): Record<string, T> | undefined => {
    const map = v[name];
    if (map === undefined) return undefined;
    if (!isFields(map)) { problems.push(`${name} is not a map`); return undefined; }
    return Object.fromEntries(Object.entries(map).flatMap(([key, x]) => {
      const kept = read(x, key);
      if (kept === null) problems.push(`${name}.${key} cannot be read`);
      return kept === null ? [] : [[key, kept] as const];
    }));
  };
  const checked = <T>(is: (x: unknown) => x is T) => (x: unknown) => (is(x) ? x : null);
  const known: RunnerState = {
    ...state,
    running: entries('running', runRecord) ?? {},
    backoff: entries('backoff', (x, tool) => (isTool(tool) && isText(x) ? x : null)) ?? {},
    history: Array.isArray(v.history) ? v.history.filter(isHistoryRow) : [],
    daily: isDaily(v.daily) ? v.daily : state.daily,
  };
  if (v.history !== undefined && (!Array.isArray(v.history) || known.history.length < v.history.length)) problems.push('history cannot be read');
  if (v.daily !== undefined && !isDaily(v.daily)) problems.push('daily cannot be read');
  if (v.update !== undefined && !isUpdateNote(v.update)) problems.push('update cannot be read');
  const held = entries('held', checked(isText)), parked = entries('parked', checked(isPark)), failures = entries('spec_failures', checked(isSpecFailure)), writers = entries('writers', checked(isWriter));
  const { held: _h, parked: _p, spec_failures: _f, writers: _w, update, ...rest } = v; // a newer runner's own fields stay
  return {
    state: { ...rest, ...known, ...(held ? { held } : {}), ...(parked ? { parked } : {}), ...(failures ? { spec_failures: failures } : {}), ...(writers ? { writers } : {}), ...(isUpdateNote(update) ? { update } : {}) },
    problems,
  };
}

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
