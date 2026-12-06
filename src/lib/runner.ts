// Card runner, the pure parts: settings, which cards to start, how to read an agent's output, prompts and the state
// file's shape. The run itself is src/lib/run-flow.ts; the loop is src/cli/runner.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseTouches, touchesOverlap, touchesValue } from './touches.ts';
import { toolIdentity } from './spec-state.ts';
import { HUMAN_STEP_RULE } from './human-steps.ts';
import { versionHold } from './version-mode.ts';
import { redact } from './redact.ts';
import { activeImportHold, openPrOverlap, type OpenPrEntry } from './overlap-gate.ts';
import { PROVEN_REVIEW_MODES, type ProvenReviewMode } from './proven-findings.ts';
import type { MapView } from './codemap/map.ts';

export type Tool = 'claude' | 'codex';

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
  const int = (k: keyof RunnerConfig, min: number) => { if (!Number.isSafeInteger(c[k]) || (c[k] as number) < min) errs.push(`runner.${k} must be a whole number >= ${min}`); };
  const num = (k: keyof RunnerConfig, min: number, strict: boolean) => { const v = c[k] as number; if (typeof v !== 'number' || !Number.isFinite(v) || (strict ? v <= min : v < min)) errs.push(`runner.${k} must be a number ${strict ? '>' : '>='} ${min}`); };
  if (typeof c.enabled !== 'boolean') errs.push('runner.enabled must be true or false');
  if (typeof c.nudge !== 'boolean') errs.push('runner.nudge must be true or false');
  if (typeof c.spec !== 'boolean') errs.push('runner.spec must be true or false');
  if (c.update !== undefined && typeof c.update !== 'boolean') errs.push('runner.update must be true or false');
  int('max_parallel', 1); int('daily_cap', 1); int('pr_limit', 0); int('rethinks', 0);
  num('poll_minutes', 0, true); num('timeout_min', 0, true); num('idle_min', 0, false); num('max_min', 0, true); num('backoff_min', 0, false);
  if (typeof c.model !== 'string' || !/^[A-Za-z0-9._:\[\]-]{0,80}$/.test(c.model)) errs.push('runner.model must be a model name, or empty for the CLI default');
  if (c.machine !== undefined && (typeof c.machine !== 'string' || !/^[a-z0-9-]{1,16}$/.test(c.machine))) errs.push('runner.machine must be 1-16 lowercase letters, digits or -');
  if (c.hold_import_overlap !== undefined && typeof c.hold_import_overlap !== 'boolean') errs.push('runner.hold_import_overlap must be true or false');
  if (c.split_heavy_queue !== undefined && typeof c.split_heavy_queue !== 'boolean') errs.push('runner.split_heavy_queue must be true or false');
  if (c.max_heavy_parallel !== undefined && (!Number.isSafeInteger(c.max_heavy_parallel) || c.max_heavy_parallel < 1)) errs.push('runner.max_heavy_parallel must be a whole number >= 1');
  if (c.proven_review_mode !== undefined && !(PROVEN_REVIEW_MODES as readonly string[]).includes(c.proven_review_mode)) errs.push(`runner.proven_review_mode must be ${PROVEN_REVIEW_MODES.join(' or ')}`);
  if (c.breaker !== undefined) {
    if (!c.breaker || typeof c.breaker !== 'object' || Array.isArray(c.breaker)) errs.push('runner.breaker must be an object');
    else {
      if (c.breaker.enabled !== undefined && typeof c.breaker.enabled !== 'boolean') errs.push('runner.breaker.enabled must be true or false');
      if (c.breaker.threshold !== undefined && (!Number.isSafeInteger(c.breaker.threshold) || c.breaker.threshold < 1)) errs.push('runner.breaker.threshold must be a whole number >= 1');
    }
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

// ---------- picking ----------

/** Paths of a card's `touches:` line (spec text, else board body); [] overlaps nothing. */
export function cardTouches(text: string): string[] { return parseTouches(touchesValue(text)); }


export interface Candidate {
  id: string; goal: string; lane: string; priority: string; spec_state?: string; touches: string[];
  /** the current spec version's writer */
  spec_by?: string | null;
  /** the authors of the current Acceptance tests and Oracle sections: the answer key, what the board checks */
  answer_key_by?: string[];
  /** the card's kind (bug fixes start first) and whether the user pushed it */
  kind?: string; pushed?: boolean;
  /** the card's milestone and its goal's version target (docs/versions.md) */
  milestone?: string; version_target?: string;
  /** the fix for its repo's red main (isMainFix): it starts first, also past the PR-first hold */
  main_fix?: boolean;
  /** why the card is parked (its last run ended `RESULT: skipped` and the card has not changed since) */
  parked?: string;
  breaker?: string;
  heavy?: boolean;
}
export interface Running { card: string; tool: Tool; repo: string; touches: string[]; heavy?: boolean }
export interface PickInput {
  ready: Candidate[];
  running: Running[];
  cfg: Pick<RunnerConfig, 'max_parallel' | 'daily_cap'>;
  startedToday: number;
  /** Tools on PATH. */
  tools: Set<Tool>;
  /** Tool -> ISO time its backoff ends (absent = none). */
  backoff: Partial<Record<Tool, string>>;
  repos: Map<string, string>;
  now: Date;
  /** Repos that get no new cards now, with the reason (prHolds). */
  held?: Map<string, string>;
  /** This runner's machine: a card whose current spec was written by <tool>@<machine> is not built by that tool. */
  machine?: string;
  codemap?: (repo: string) => MapView | null;
  holdImportOverlap?: boolean;
  splitHeavyQueue?: boolean;
  maxHeavyParallel?: number;
  openPrFiles?: Map<string, OpenPrEntry[]>;
}
export interface Picked { card: string; tool: Tool; repo: string; touches: string[]; heavy?: boolean }

const PRIO = (p: string) => { const m = /^p(\d)$/.exec(p); return m ? Number(m[1]) : 9; };

/** The fix card for a red main (docs/runner.md "A red main's fix card"): kind `bug` and a title that starts with
 *  `main is red:` (any case), e.g. `main is red: web 1a2b3c4d5e6f`. Whoever sees the red main files it. */
export function isMainFix(t: { kind?: string; title?: string }): boolean {
  // A rethink of a fix card (title `Rethink: main is red: …`) still fixes the red main.
  return t.kind === 'bug' && /^(?:rethink:\s*)*main is red:/i.test(String(t.title ?? '').trim());
}

/** The cards to start now, and why the others wait. Order: a red main's fix card, the user's pushes, then bug fixes
 *  (kind bug), then priority; the board's ready order within each. A main fix is not held by PR-first; a parked card
 *  waits. Ready means what `dask ready` shows: open, unclaimed, deps done, spec ready
 *  (the caller passes that list). */
export function pickCards(x: PickInput): { picked: Picked[]; skipped: { card: string; why: string }[] } {
  const picked: Picked[] = [], skipped: { card: string; why: string }[] = [];
  const busy = new Set(x.running.map((r) => r.card));
  // Touches only conflict inside one repo: `src/` in two projects' checkouts is two different folders.
  const holding = x.running.map((r) => ({ card: r.card, repo: r.repo, touches: r.touches }));
  let slots = Math.min(x.cfg.max_parallel - x.running.length, x.cfg.daily_cap - x.startedToday - x.running.length);
  const splitHeavy = x.splitHeavyQueue === true;
  const maxHeavy = Math.max(1, x.maxHeavyParallel ?? 1);
  let heavyRunning = x.running.filter((r) => r.heavy).length;
  const holdImports = x.holdImportOverlap !== false;
  const first = (c: Candidate) => (c.main_fix ? 0 : c.pushed ? 1 : c.kind === 'bug' ? 2 : 3);
  const order = x.ready.map((c, i) => ({ c, i })).sort((a, b) => first(a.c) - first(b.c) || PRIO(a.c.priority) - PRIO(b.c.priority) || a.i - b.i).map((o) => o.c);
  for (const c of order) {
    if (busy.has(c.id)) continue;
    if (c.breaker) { skipped.push({ card: c.id, why: c.breaker }); continue; }
    if (c.parked) { skipped.push({ card: c.id, why: `parked: its last run ended RESULT: skipped (${c.parked}); it waits until the card changes` }); continue; }
    const off = versionHold(c);
    if (off) { skipped.push({ card: c.id, why: off }); continue; }
    if (c.spec_state !== undefined && c.spec_state !== 'ready') { skipped.push({ card: c.id, why: `spec is ${c.spec_state || 'none'}, not ready` }); continue; }
    const tool = c.lane === 'claude' || c.lane === 'codex' ? c.lane : null;
    if (!tool) { skipped.push({ card: c.id, why: `lane ${c.lane || 'none'} is not claude or codex` }); continue; }
    if (!x.tools.has(tool)) { skipped.push({ card: c.id, why: `${tool} is not installed` }); continue; }
    // The answer key's authors, as the board checks them; the version's writer only when no section has an author.
    const authors = c.answer_key_by?.length ? c.answer_key_by : c.spec_by ? [c.spec_by] : [];
    if (x.machine && authors.some((a) => toolIdentity(a) === `${tool}@${x.machine}`)) { skipped.push({ card: c.id, why: `${tool} wrote its spec's answer key, and the spec author cannot build it` }); continue; }
    const until = x.backoff[tool];
    if (until && Date.parse(until) > x.now.getTime()) { skipped.push({ card: c.id, why: `${tool} backs off until ${until}` }); continue; }
    const repo = x.repos.get(c.goal);
    if (!repo) { skipped.push({ card: c.id, why: `project ${c.goal} has no repo in config.json (projects[].repo)` }); continue; }
    const held = c.main_fix ? undefined : x.held?.get(repo);
    if (held) { skipped.push({ card: c.id, why: held }); continue; }
    const repoPrs = c.main_fix ? undefined : x.openPrFiles?.get(repo);
    if (repoPrs?.length) {
      const hits = openPrOverlap(c.touches, repoPrs);
      if (hits.length) {
        const summary = hits.slice(0, 3).map((h) => `#${h.pr} (${h.files.slice(0, 2).join(', ')})`).join('; ');
        skipped.push({ card: c.id, why: `touches overlap open PR ${summary}` });
        continue;
      }
    }
    const repoHolding = holding.filter((h) => h.repo === repo);
    if (repoHolding.some((h) => touchesOverlap(h.touches, c.touches))) { skipped.push({ card: c.id, why: 'touches overlap a card being built' }); continue; }
    if (holdImports && x.codemap && repoHolding.length && c.touches.length) {
      const imp = activeImportHold(c.touches, repoHolding, x.codemap(repo));
      if (imp) {
        skipped.push({ card: c.id, why: `import overlap: 1 hop from ${imp.other} (${imp.from} -> ${imp.to})` });
        continue;
      }
    }
    if (splitHeavy && c.heavy && heavyRunning >= maxHeavy) {
      skipped.push({ card: c.id, why: `heavy build slot busy (${heavyRunning}/${maxHeavy}); light cards can backfill` });
      continue;
    }
    if (slots <= 0) { skipped.push({ card: c.id, why: x.startedToday + x.running.length >= x.cfg.daily_cap ? `daily cap ${x.cfg.daily_cap} reached` : `all ${x.cfg.max_parallel} slots busy` }); continue; }
    picked.push({ card: c.id, tool, repo, touches: c.touches, ...(c.heavy ? { heavy: true } : {}) });
    holding.push({ card: c.id, repo, touches: c.touches });
    if (c.heavy) heavyRunning++;
    slots--;
  }
  return { picked, skipped };
}

// ---------- the spec pass ----------

/** Failed spec runs (nothing stored and nothing reviewed) on one card text before the runner stops trying it. */
export const SPEC_RETRIES = 2;

export interface SpecCandidate {
  id: string; goal: string; lane: string; priority: string; spec_state: string;
  /** a draft whose current version has a review already */
  reviewed?: boolean;
  /** the model family that wrote the current draft's answer key (its Acceptance tests, else the version's writer) */
  authorFamily?: string | null;
  /** failed spec runs on this card's current text (runner state, by content hash) */
  failures?: number;
  /** the card's content hash (src/lib/spec-flow.ts cardHash) */
  hash?: string;
  /** the card's milestone and its goal's version target: a held card takes no spec slot */
  milestone?: string; version_target?: string;
  /** the fix for its repo's red main (isMainFix): its spec is written first */
  main_fix?: boolean;
}
export interface SpecPickInput {
  cands: SpecCandidate[];
  running: { card: string }[];
  cfg: Pick<RunnerConfig, 'max_parallel' | 'daily_cap'>;
  startedToday: number;
  tools: Set<Tool>;
  backoff: Partial<Record<Tool, string>>;
  /** Projects whose code can be read (projects[].repo: a checkout or a GitHub owner/name). */
  repos: Map<string, string>;
  now: Date;
  held?: Map<string, string>;
  /** Each tool's model family on this board (config families can map both to one). */
  toolFamily: Record<Tool, string | null>;
}
export interface SpecPicked { card: string; goal: string; lane: Tool; repo: string; drafter: Tool; reviewer: Tool | null; mode: 'none' | 'draft'; hash?: string }

/** Cards whose spec the runner writes now: open cards (the board's full ready queue: unclaimed, deps done, not blocked
 *  for Spec) with no spec, or a draft nobody has reviewed yet.
 *  - No spec: the drafter is the tool that will not build the card (its lane's other tool) when installed, so the
 *    builder never wrote its answer key; the reviewer is the other tool when it is another family.
 *  - A draft: the reviewer is the tool whose family did not write it (whoever wrote it, whatever the lane); the other
 *    tool revises. No such reviewer here: left for a Mac that has one.
 *  A card whose last SPEC_RETRIES runs on the same text failed waits until the card changes; cards with fewer failures
 *  go first. */
export function pickSpecCards(x: SpecPickInput): { picked: SpecPicked[]; skipped: { card: string; why: string }[] } {
  const picked: SpecPicked[] = [], skipped: { card: string; why: string }[] = [];
  const busy = new Set(x.running.map((r) => r.card));
  let slots = Math.min(x.cfg.max_parallel - x.running.length, x.cfg.daily_cap - x.startedToday - x.running.length);
  const order = x.cands.map((c, i) => ({ c, i })).sort((a, b) => Number(!!b.c.main_fix) - Number(!!a.c.main_fix) || (a.c.failures ?? 0) - (b.c.failures ?? 0) || PRIO(a.c.priority) - PRIO(b.c.priority) || a.i - b.i).map((o) => o.c);
  const free = (t: Tool) => x.tools.has(t) && !(x.backoff[t] && Date.parse(x.backoff[t]!) > x.now.getTime());
  const twoFamilies = !!x.toolFamily.claude && !!x.toolFamily.codex && x.toolFamily.claude !== x.toolFamily.codex;
  for (const c of order) {
    if (busy.has(c.id) || (c.spec_state !== 'none' && c.spec_state !== 'draft')) continue;
    if (c.lane !== 'claude' && c.lane !== 'codex') continue;
    const off = versionHold(c);
    if (off) { skipped.push({ card: c.id, why: `spec: ${off}` }); continue; }
    if (c.spec_state === 'draft' && c.reviewed) continue;   // reviewed and not passed: waits for a new version
    const lane = c.lane as Tool;
    const repo = x.repos.get(c.goal);
    if (!repo) continue;
    const held = c.main_fix ? undefined : x.held?.get(repo);
    if (held) { skipped.push({ card: c.id, why: `spec: ${held}` }); continue; }
    if ((c.failures ?? 0) >= SPEC_RETRIES) { skipped.push({ card: c.id, why: `spec: ${c.failures} spec runs on this card text failed; it waits until the card changes` }); continue; }
    let drafter: Tool | null, reviewer: Tool | null;
    if (c.spec_state === 'draft') {
      reviewer = (['claude', 'codex'] as Tool[]).find((t) => free(t) && free(otherOf(t)) && twoFamilies && x.toolFamily[t] !== c.authorFamily) ?? null;
      if (!reviewer) { skipped.push({ card: c.id, why: `spec: the draft was written by the ${c.authorFamily ?? 'unknown'} family; no reviewer of another family (with the other tool to revise) is free here` }); continue; }
      drafter = otherOf(reviewer);
    } else {
      drafter = free(otherOf(lane)) ? otherOf(lane) : free(lane) ? lane : null;
      if (!drafter) { skipped.push({ card: c.id, why: 'spec: no harness free to draft (not installed or backing off)' }); continue; }
      reviewer = twoFamilies && free(otherOf(drafter)) ? otherOf(drafter) : null;
    }
    if (slots <= 0) { skipped.push({ card: c.id, why: x.startedToday + x.running.length >= x.cfg.daily_cap ? `daily cap ${x.cfg.daily_cap} reached` : `all ${x.cfg.max_parallel} slots busy` }); continue; }
    picked.push({ card: c.id, goal: c.goal, lane, repo, drafter, reviewer, mode: c.spec_state as 'none' | 'draft', ...(c.hash ? { hash: c.hash } : {}) });
    slots--;
  }
  return { picked, skipped };
}
const otherOf = (t: Tool): Tool => (t === 'claude' ? 'codex' : 'claude');

// ---------- PR-first ----------

/** The runner opens draft PRs and never merges, so they pile up. Open PRs in a repo, or why they could not be counted. */
export type PrCount = { ok: true; open: number } | { ok: false; why: string };

/** Seconds one `gh pr list` may take before the count is given up (fails open). */
export const PR_COUNT_TIMEOUT_MS = 20_000;
/** Repos counted at the same time. */
export const PR_COUNT_PARALLEL = 4;

/** Every open PR of the repo checked out at `repo`, via `gh pr list` (its own GitHub remote). Async, so the runner's
 *  kill timers and heartbeats keep running while gh is slow; given up after timeoutMs. Never throws. */
export function countOpenPrs(repo: string, gh: string | null, timeoutMs = PR_COUNT_TIMEOUT_MS): Promise<PrCount> {
  if (!gh) return Promise.resolve({ ok: false, why: 'gh is not installed' });
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const end = (r: PrCount) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    // Its own process group, so a timeout ends gh and anything it started, and the answer does not wait for them.
    try { child = spawn(gh, ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'number', '--jq', 'length'], { cwd: repo, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e: any) { return resolve({ ok: false, why: `gh pr list failed (${e.message})` }); }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      end({ ok: false, why: `gh pr list timed out after ${Math.round(timeoutMs / 100) / 10} s` });
    }, timeoutMs);
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { err += d; });
    child.on('error', (e) => end({ ok: false, why: `gh pr list failed (${e.message})` }));
    child.on('close', (code) => {
      const n = out.trim();
      if (code !== 0 || !/^\d+$/.test(n)) end({ ok: false, why: `gh pr list failed (${(err || n || `exit ${code}`).replace(/\s+/g, ' ').trim().slice(0, 200)})` });
      else end({ ok: true, open: Number(n) });
    });
  });
}

/** Open PRs of each repo, at most `parallel` gh calls at a time. */
export async function countAllOpenPrs(repos: string[], gh: string | null, o: { parallel?: number; timeoutMs?: number } = {}): Promise<Map<string, PrCount>> {
  const out = new Map<string, PrCount>();
  const queue = [...repos];
  const worker = async () => { for (let r = queue.shift(); r !== undefined; r = queue.shift()) out.set(r, await countOpenPrs(r, gh, o.timeoutMs)); };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.parallel ?? PR_COUNT_PARALLEL, queue.length)) }, worker));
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

// ---------- run output ----------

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

/** Spec review findings by severity: lines like `- [P1] section ...`, `P0: ...` or `**P1** ...`. Code reviews are read
 *  by readCodeReview. */
export function reviewFindings(text: string): { severity: string; line: string }[] {
  const out: { severity: string; line: string }[] = [];
  for (const l of text.split('\n')) {
    const m = /^\s*(?:[-*]\s*)?(?:\*\*)?\[?(P[0-3])\]?(?:\*\*)?\s*[:\-–]?\s+\S/.exec(l);
    if (m) out.push({ severity: m[1], line: l.trim().slice(0, 400) });
  }
  return out;
}
export const blocking = <F extends { severity: string }>(f: F[]): F[] => f.filter((x) => x.severity === 'P0' || x.severity === 'P1');

/** Tags that block a code review finding with or without a repro. */
const ALWAYS_BLOCK = new Set(['security', 'data-loss', 'approval', 'money']);
const FINDING_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:R\d+\s+)?\[?(P[0-3])\]?(?:\*\*)?(?:\s*\[([A-Za-z -]+)\])?\s*[:\-–]?\s+\S/;
const REPRO_RE = /^\s*(?:[-*]\s*)?repro:\s*\S.*?\s(?:->|→)\s+\S/i;

export interface CodeFinding { severity: string; tag: string; line: string; blocks: boolean }
export interface CodeReview { findings: CodeFinding[]; blockers: CodeFinding[]; followUps: CodeFinding[]; verdict: string; clean: boolean }

/** One code review answer. A finding blocks when a `repro:` line right under it gives a command or input and the wrong
 *  result, or when it is tagged security, data-loss, approval or money. The P level only orders the list. Clean needs
 *  the reviewer's own `VERDICT: clean` and nothing blocking; the last verdict line counts. */
export function readCodeReview(text: string): CodeReview {
  const lines = text.split('\n');
  const findings: CodeFinding[] = [];
  lines.forEach((l, i) => {
    const m = FINDING_RE.exec(l);
    if (!m) return;
    const tag = (m[2] ?? '').trim().toLowerCase().replace(/ /g, '-').replace(/^approval-gate$/, 'approval');
    const repro = REPRO_RE.test(lines[i + 1] ?? '') ? lines[i + 1].trim().replace(/^[-*]\s*/, '').slice(0, 400) : '';
    findings.push({ severity: m[1], tag, line: l.trim().slice(0, 400) + (repro ? `\n  ${repro}` : ''), blocks: !!repro || ALWAYS_BLOCK.has(tag) });
  });
  const verdict = [...text.matchAll(/VERDICT:\s*(clean|changes)\b/g)].at(-1)?.[1] ?? '';
  const blockers = findings.filter((f) => f.blocks);
  return { findings, blockers, followUps: findings.filter((f) => !f.blocks), verdict, clean: !blockers.length && verdict === 'clean' };
}

/** The `## Follow-ups` section of a PR body, one list item per finding. */
export function followUpSection(lines: string[]): string {
  return ['## Follow-ups', '', ...lines.map((l) => `- ${l.replace(/^[-*]\s+/, '').replace(/\n\s*/g, ' ')}`)].join('\n');
}

/** A PR body with its `## Follow-ups` section replaced, or added at the end. */
export function withFollowUps(body: string, lines: string[]): string {
  const section = followUpSection(lines);
  const at = body.search(/^## Follow-ups[ \t]*$/m);
  if (at < 0) return `${body.trimEnd()}\n\n${section}\n`;
  const rest = body.slice(at + 1);
  const next = rest.search(/^## /m);
  return `${body.slice(0, at)}${section}\n${next < 0 ? '' : `\n${rest.slice(next)}`}`;
}

/** The PR body with these follow-ups, or null when the body already says exactly that (trailing whitespace aside: `gh`
 *  prints the body with a newline): an unchanged PR costs no edit call. */
export function followUpsEdit(body: string, lines: string[]): string | null {
  const next = withFollowUps(body, lines);
  return next.trimEnd() === body.trimEnd() ? null : next;
}

/** A runner PR's body: open findings first when any are left, follow-ups in their own section. */
export function prBody(o: { summary: string; card: string; note: string; open: string[]; blocked: boolean; followUps: string[]; skipped?: string[]; actor: string }): string {
  const open = o.open.length ? [o.blocked ? 'Not clean after the last review pass; this PR stays a draft. Open findings:' : 'Findings still to check:', ...o.open.map((l) => '  ' + l), ''] : [];
  return [...open, o.summary, '', `Card: ${o.card} (Dasks)`, `Review: ${o.note}.`, '',
    ...(o.followUps.length ? [followUpSection(o.followUps), ''] : []),
    ...(o.skipped?.length ? ['Not done, skipped for you to do:', ...o.skipped.map((s) => `- ${s}`), ''] : []),
    `Opened by the Dasks runner (${o.actor}) as a draft. Merging is the user's call.`].join('\n');
}

// ---------- prompts ----------

/** In `claude -p` the turn is the process: ending the turn on a background wait kills the work half done. */
export const HEADLESS_WAIT_RULE = 'Headless run: this is an unattended `claude -p` / `codex exec` process, so ending your turn ends the process and kills everything you started. Never end a turn while background work (a run_in_background command, a background agent, a Monitor) is running or while you wait on one. Wait in the foreground instead: a bounded loop with a timeout that fits one tool call (under 10 min, e.g. `for i in $(seq 1 18); do test -s <file> && break; sleep 30; done`), repeated as needed. Always finish with the RESULT line, also when you give up.';

/** How a build goes about the work, whatever the card: look before changing, prove a bug before fixing it. */
export const BUILD_METHOD_RULE = 'How to build: for a feature, first read the code around the change (the callers, the tests, how similar things are done here) and only then write it. For a bug, reproduce it first (a failing test, or a command and its wrong output), rule out causes with evidence from running the code, then fix the root cause. When the approach is unclear, a quick throwaway prototype (never committed) is fine to settle it before the real change.';

/** Every helper a run starts gets this word for word: prompts are the only control the runner has over helpers. */
export function helperRule(card: string): string {
  return `Helpers stay read-only on the board: any helper process you start for card ${card} (codex exec, claude -p, a subagent) never runs the \`dask\` subcommands begin, claim, release, block, submit or merge, nor the board API calls behind them, and never records a spec review of a spec it wrote itself; a reviewer helper only records its own review. Copy this rule word for word into every helper's prompt.`;
}

/** The runner's part of a build prompt, after the `dask start` text. */
export function runnerRules(card: string, branch: string, base: string): string {
  return [
    '----- runner rules (these override the claim and submit steps above) -----',
    `The card runner on this Mac already claimed ${card} and checked out branch ${branch} (from ${base}) in this worktree, your working directory.`,
    `Do not run \`dask begin\`, \`dask claim\`, \`dask submit\`, \`dask release\` or \`dask block\`, do not push, do not open a PR and never merge: the runner gets a cross-model review, pushes the branch and opens a draft PR after you stop.`,
    `Do the card's work here and commit it on ${branch}; every commit message starts with "${card}: ". Commit often: if this run is stopped, the runner tries to save uncommitted changes as a WIP commit, but that can fail.`,
    'If the card cannot be done as written (a missing decision, a wrong spec), make no commits and say why in the RESULT line.',
    'If there is nothing to do on this card now for a reason outside it (the change is already on the default branch, or it waits on something outside this repo), make no commits and end with `RESULT: skipped <why>`: the runner then leaves the card alone until the card changes.',
    BUILD_METHOD_RULE,
    HUMAN_STEP_RULE,
    HEADLESS_WAIT_RULE,
    alarmRule(card),
    helperRule(card),
    'End your final message with exactly one line: `RESULT: built <one-line summary>`, `RESULT: stopped <why>`, `RESULT: skipped <why>` or `RESULT: alarm <id>`.',
  ].join('\n');
}

/** How a build waits longer than one tool call: a card alarm, then a parked session (src/lib/alarm-park.ts). */
export function alarmRule(card: string): string {
  return `To wait longer than one tool call (CI, a review, the user's answer), set a card alarm: \`dask alarm ${card} --in 10m "<what to do when it rings>"\` (1m to 24h, or --at <ISO time>) prints its id. Then end your turn with \`RESULT: alarm <id>\`: the runner keeps the claim, parks this session and resumes it here with that prompt when the alarm fires (or sooner, when the user answers on the card). Only Claude builds are resumed; a Codex build that ends this way counts as not built.`;
}

/** How a code reviewer writes findings, for both passes. Examples stay inside sentences: the reader only takes whole lines. */
const FINDING_RULES = [
  'Write each finding on its own line, in this order: an id that runs on across passes (R1, R2, ...), a priority ([P0] to [P3]; it only orders the list and never blocks), a block tag if one applies, `<file>:<line>`, what is wrong, then `Expected: <the right result>`.',
  'Block tags: [repro] when you can show it, with the very next line reading `repro: <exact command, input or failing test> -> <the wrong result it shows>`. [security], [data-loss], [approval] (a human approval gate is skipped) and [money] block with or without a repro.',
  'Any other finding gets no tag: it is a follow-up, listed in the PR and not blocking. No style nits.',
].join('\n');
const VERDICT_RULE = 'End with exactly one line: `VERDICT: clean` (nothing blocks; follow-ups may remain) or `VERDICT: changes` (a finding blocks).';

/** Pass 1: the whole change. */
export function reviewPrompt(card: string, base: string, builder: Tool): string {
  return [
    `Review the commits of Dasks card ${card} on the current branch (\`git log ${base}..HEAD\`, \`git diff ${base}...HEAD\`). ${builder === 'claude' ? 'Claude' : 'Codex'} wrote them; you are the cross-model reviewer. Pass 1 of 2: review the whole change.`,
    'Read-only: do not edit files, commit, push or touch the board. Look for bugs, regressions, missing tests and anything the card asked for that is not done.',
    FINDING_RULES,
    helperRule(card),
    VERDICT_RULE,
  ].join('\n');
}

/** Pass 2: only the pass-1 findings and what the fixes broke. They are quoted with `> ` so an echoed prompt reads as no finding. */
export function recheckPrompt(card: string, base: string, builder: Tool, previous: string[], since: string): string {
  return [
    `Re-check the commits of Dasks card ${card} on the current branch (\`git diff ${since ? `${since}..HEAD` : `${base}...HEAD`}\` shows the fixes). ${builder === 'claude' ? 'Claude' : 'Codex'} wrote them; you are the cross-model reviewer. Pass 2 of 2, the last one: check only the findings below and regressions the fixes caused. Raise nothing else.`,
    'Read-only: do not edit files, commit, push or touch the board.',
    ...(previous.length ? ['Pass 1 findings:', ...previous.flatMap((f) => f.split('\n').map((l) => `> ${l.trim()}`))] : []),
    'Answer each one on its own line: `<id> resolved`, or repeat its finding line, with its tag and a new `repro:` line, as it shows on this head.',
    FINDING_RULES,
    helperRule(card),
    VERDICT_RULE,
  ].join('\n');
}

export function fixPrompt(card: string, branch: string, findings: string[]): string {
  return [
    `The cross-model review of ${card} found these blocking problems. Fix them on ${branch} with the smallest change and commit (messages start with "${card}: "). Do not push, open a PR or touch the board.`,
    ...findings.map((f) => '  ' + f),
    'If a finding is wrong, leave the code and say why in your final message.',
    HUMAN_STEP_RULE,
    HEADLESS_WAIT_RULE,
    helperRule(card),
    'End with exactly one line: `RESULT: fixed <summary>` or `RESULT: stopped <why>`.',
  ].join('\n');
}

/** The one nudge to a build that stopped without a RESULT line, sent into the same Claude session. */
export function continuePrompt(card: string, branch: string): string {
  return [
    `Your run for ${card} ended without a RESULT line, so the runner cannot tell whether the work is done. Continue where you stopped: finish the card's work on ${branch} and commit it (messages start with "${card}: "). Do not push, open a PR or touch the board.`,
    `${HUMAN_STEP_RULE} Repeat any such line from earlier in this run: only your final message counts.`,
    HEADLESS_WAIT_RULE,
    'End your final message with exactly one line: `RESULT: built <one-line summary>` or `RESULT: stopped <why>`.',
  ].join('\n');
}

/** The prompt line of a build that starts from an earlier run's saved branch. */
export function resumeLine(branch: string, from: 'origin' | 'local', sha: string, base: string): string {
  const where = from === 'origin' ? `origin's ${branch} @ ${sha.slice(0, 7)}` : `the local ${branch} @ ${sha.slice(0, 7)}`;
  return [
    `You are continuing: an earlier run of this card stopped before it finished and this worktree starts from its work (${where}).`,
    `Read \`git log ${base}..HEAD\` and \`git diff ${base}...HEAD\` first and carry on from there; do not start over. Commits with "wip:" in the title are unfinished saves, so check them before you rely on them. If ${base} has moved, merge it; never rebase or force.`,
    'If nothing is left to do, make one empty commit that says so (`git commit --allow-empty`): the runner counts a run as built only by its new commits.',
  ].join('\n');
}

/** The only tools a Claude spec run has, and the ones it is refused outright. */
export const SPEC_TOOLS = 'Read,Grep,Glob';
export const SPEC_DENIED_TOOLS = 'Bash Edit Write MultiEdit NotebookEdit WebFetch WebSearch Task';

/** A Claude spec run, confined to its view: only the built-in Read, Grep and Glob exist (--tools); no MCP server
 *  (--strict-mcp-config with an empty config); no user, project or local settings (--setting-sources ""), so no allow
 *  rule from elsewhere applies; the only allow rules are those three tools under the view, and dontAsk refuses every
 *  other use (a path outside the view included) instead of asking. The run's cwd is the view. Variadic flags come
 *  before --model so none of them swallows the prompt. */
export function specClaudeArgs(model: string, view: string, prompt: string): string[] {
  const roots = [...new Set([view, (() => { try { return fs.realpathSync(view); } catch { return view; } })()])].map((d) => d.replace(/\/+$/, '')); // not-board: a repo view
  const allow = roots.flatMap((d) => ['Read', 'Grep', 'Glob'].map((t) => `${t}(/${d}/**)`));
  return ['-p', '--tools', SPEC_TOOLS, '--disallowedTools', SPEC_DENIED_TOOLS, '--permission-mode', 'dontAsk', '--setting-sources', '',
    '--settings', JSON.stringify({ permissions: { allow, defaultMode: 'dontAsk' } }), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    ...(model ? ['--model', model] : []), '--output-format', 'stream-json', '--verbose', prompt];
}

/** The agent command for a phase. Claude: `claude -p` with auto permissions in the worktree; Codex: `codex exec`. */
export function agentCommand(tool: Tool, phase: 'build' | 'fix' | 'review' | 'spec', o: { model: string; prompt: string; dir: string; session: string; resume?: boolean }): { cmd: string; args: string[] } {
  // A spec run (draft or review) only reads: Claude gets the file-read tools and no shell at all (a git subcommand can
  // still write, e.g. `git show --output=`), Codex its read-only sandbox; the git facts it needs are in the prompt.
  if (phase === 'spec') {
    if (tool === 'claude') return { cmd: 'claude', args: specClaudeArgs(o.model, o.dir, o.prompt) };
    return { cmd: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
  }
  if (tool === 'claude') {
    const out = ['--output-format', 'stream-json', '--verbose'];
    const model = o.model ? ['--model', o.model] : [];
    if (phase === 'review') return { cmd: 'claude', args: ['-p', ...model, ...out, '--allowedTools', 'Read Grep Glob Bash(git log:*) Bash(git diff:*) Bash(git show:*)', o.prompt] };
    return { cmd: 'claude', args: ['-p', ...(o.resume ? ['--resume', o.session] : ['--session-id', o.session]), ...model, '--permission-mode', 'auto', ...out, o.prompt] };
  }
  if (phase === 'review') return { cmd: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
  return { cmd: 'codex', args: ['exec', '--full-auto', '--skip-git-repo-check', '-C', o.dir, o.prompt] };
}

// ---------- state ----------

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
export interface Park { key: string; why: string; at: string }

/** What a parked card's spec is compared by: its spec version (a new version may leave the task file alone). Writes
 *  to the task itself are read from its activity (readParkKey). */
export function parkKey(spec: { metadata?: { version?: unknown } } | null | undefined): string {
  return `v${Number(spec?.metadata?.version ?? 0)}`;
}
/** Runners and their build and review tools: their claims, releases and notes are no change to a parked card, so two
 *  runners that both skip a card do not unpark it for each other. */
export const RUNNER_ACTOR = /^(?:runner|claude|codex)@/;
/** none: not parked; parked: unchanged (or unreadable: key null); changed: the card changed, start it again; pending: the
 *  park's key was never read (the board was down), the caller keys it now. */
export function parkStatus(p: Park | undefined, key: string | null): 'none' | 'parked' | 'changed' | 'pending' {
  if (!p) return 'none';
  if (!p.key) return 'pending';
  if (key === null || key === p.key) return 'parked';
  return 'changed';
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

/** The card's parkKey now; 'changed' when anyone but a runner (RUNNER_ACTOR) wrote the card, or a spec version was
 *  written, since `since` (the skipped run's start: a change made during the run is what the park would wait for);
 *  null when unreadable. Board times have whole seconds, so `since` is cut to its second (a same-second write counts). */
export async function readParkKey(api: (method: string, route: string) => Promise<any>, card: string, since: string): Promise<string | null> {
  let task: any, spec: any = null;
  try { task = await api('GET', `/api/tasks/${card}?log=50`); } catch { return null; }
  try { spec = await api('GET', `/api/tasks/${card}/spec`); } catch (e: any) { if (e?.status !== 404) return null; }
  const t0 = Math.floor(Date.parse(since) / 1000) * 1000;
  const after = (at: unknown) => !Number.isFinite(t0) || Date.parse(String(at ?? '')) >= t0;
  if ((Array.isArray(task?.activity) ? task.activity : []).some((a: any) => after(a?.at) && !RUNNER_ACTOR.test(String(a?.actor ?? '')))) return 'changed';
  if (spec && after(spec.metadata?.at)) return 'changed';
  return parkKey(spec);
}

// ---------- one attempt ----------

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
