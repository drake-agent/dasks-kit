// The runner's own settings, `runner` in config.json, and the checkout each project builds in. What the board tells one
// machine's runner on top of these is runner-config.ts.
import os from 'node:os';
import path from 'node:path';
import { PROVEN_REVIEW_MODES, type ProvenReviewMode } from './proven-findings.ts';

/** `runner` in config.json. Off unless install.sh --with-runner (or the user) turns it on. */
export interface RunnerConfig {
  enabled: boolean;
  /** Cards built at the same time. */
  max_parallel: number;
  /** Cards started per local day (rate-limited starts do not count). */
  daily_cap: number;
  /** Minutes between looks in the loop mode. */
  poll_minutes: number;
  /** Claude model for builds, fixes and Claude reviews; '' = the claude CLI's own default. */
  model: string;
  /** Card time limits, minutes: before timeout_min a run is never stopped; past it, a run still writing (new log output
   *  or a change in its worktree) is kept and one quiet for idle_min is stopped (0 = stop at timeout_min); every run
   *  stops at max_min. */
  timeout_min: number;
  idle_min: number;
  max_min: number;
  /** Minutes to wait after a usage / rate-limit failure before that tool builds again. */
  backoff_min: number;
  /** One "continue" to a Claude build that exited 0 without a RESULT line (it ended its turn mid-work), in the same
   *  session. Codex builds get none: `codex exec` runs here have no session to resume. */
  nudge: boolean;
  /** PR-first: a repo with more open PRs than this (every open PR, counted with gh) gets no new cards until some merge
   *  or close. 0 = no limit. */
  pr_limit: number;
  /** The spec pass (docs/specs.md): when no ready card starts, free slots draft and review specs of cards without a
   *  ready spec. Only while the runner is enabled. */
  spec: boolean;
  /** This runner's name on the board (runner@<machine>); default: the machine name of the stored connection. */
  machine?: string;
  /** Between cards, fast-forward the kit checkout to its remote's default branch and restart (src/lib/self-update.ts).
   *  Unset = on for a Mac that joined a fleet (settings in ~/.dasks/runner.json), off on the board's own Mac. */
  update?: boolean;
  /** Rethink cards one line of cards gets when its review is not clean after the last pass (src/lib/rethink.ts); 0 = off. */
  rethinks: number;
  hold_import_overlap?: boolean;
  split_heavy_queue?: boolean;
  max_heavy_parallel?: number;
  proven_review_mode?: ProvenReviewMode;
  breaker?: { enabled?: boolean; threshold?: number };
}

export const RUNNER_DEFAULTS: RunnerConfig = {
  enabled: false, max_parallel: 1, daily_cap: 10, poll_minutes: 10, model: '',
  timeout_min: 180, idle_min: 150, max_min: 720, backoff_min: 60, nudge: true, pr_limit: 10, spec: true, rethinks: 3,
};

/** The runner settings from a parsed config.json (missing keys take the defaults); throws one message per bad value. */
export function runnerConfig(doc: unknown): RunnerConfig {
  const raw = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>).runner : undefined;
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('config: runner must be an object');
  const c = { ...RUNNER_DEFAULTS, ...(raw as Partial<RunnerConfig> | undefined ?? {}) };
  const errs: string[] = [];
  const check = (ok: boolean, name: string, rule: string) => { if (!ok) errs.push(`runner.${name} must be ${rule}`); };
  const flag = (name: string, v: unknown) => check(typeof v === 'boolean', name, 'true or false');
  const whole = (name: string, v: unknown, min: number) => check(Number.isSafeInteger(v) && (v as number) >= min, name, `a whole number >= ${min}`);
  const aboveZero = (name: string, v: unknown) => check(Number.isFinite(v) && (v as number) > 0, name, 'a number > 0');
  const zeroOrMore = (name: string, v: unknown) => check(Number.isFinite(v) && (v as number) >= 0, name, 'a number >= 0');

  flag('enabled', c.enabled);
  flag('nudge', c.nudge);
  flag('spec', c.spec);
  if (c.update !== undefined) flag('update', c.update);
  whole('max_parallel', c.max_parallel, 1);
  whole('daily_cap', c.daily_cap, 1);
  whole('pr_limit', c.pr_limit, 0);
  whole('rethinks', c.rethinks, 0);
  aboveZero('poll_minutes', c.poll_minutes);
  aboveZero('timeout_min', c.timeout_min);
  zeroOrMore('idle_min', c.idle_min);
  aboveZero('max_min', c.max_min);
  zeroOrMore('backoff_min', c.backoff_min);
  check(typeof c.model === 'string' && /^[A-Za-z0-9._:\[\]-]{0,80}$/.test(c.model), 'model', 'a model name, or empty for the CLI default');
  if (c.machine !== undefined) check(typeof c.machine === 'string' && /^[a-z0-9-]{1,16}$/.test(c.machine), 'machine', '1-16 lowercase letters, digits or -');
  if (c.hold_import_overlap !== undefined) flag('hold_import_overlap', c.hold_import_overlap);
  if (c.split_heavy_queue !== undefined) flag('split_heavy_queue', c.split_heavy_queue);
  if (c.max_heavy_parallel !== undefined) whole('max_heavy_parallel', c.max_heavy_parallel, 1);
  if (c.proven_review_mode !== undefined) check((PROVEN_REVIEW_MODES as readonly string[]).includes(c.proven_review_mode), 'proven_review_mode', PROVEN_REVIEW_MODES.join(' or '));
  if (c.breaker !== undefined) {
    const isObject = !!c.breaker && typeof c.breaker === 'object' && !Array.isArray(c.breaker);
    check(isObject, 'breaker', 'an object');
    if (isObject && c.breaker.enabled !== undefined) flag('breaker.enabled', c.breaker.enabled);
    if (isObject && c.breaker.threshold !== undefined) whole('breaker.threshold', c.breaker.threshold, 1);
  }
  if (errs.length) throw new Error('config: ' + errs.join('; '));
  return { ...c, max_min: Math.max(c.timeout_min, c.max_min) };
}

/** The local repo path each project's cards build in (`projects[].repo`, `~/` expanded); projects without one are absent. */
export function projectRepos(doc: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const list = doc && typeof doc === 'object' ? (doc as { projects?: unknown }).projects : undefined;
  if (!Array.isArray(list)) return out;
  for (const p of list) {
    if (p && typeof p === 'object' && typeof p.id === 'string' && typeof p.repo === 'string' && p.repo.trim())
      out.set(p.id, p.repo.startsWith('~/') ? path.join(os.homedir(), p.repo.slice(2)) : p.repo.trim());
  }
  return out;
}
