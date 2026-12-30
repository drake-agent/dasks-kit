// Which cards a runner starts on one look, and why the others wait: builds first, then specs in the slots left. Pure: the
// caller (src/cli/runner.ts) brings the board's ready cards and the state of this machine.
import { isTool, otherTool, type Tool } from './agent-command.ts';
import { type MapView } from './codemap/map.ts';
import { activeImportHold, openPrOverlap, type OpenPrEntry } from './overlap-gate.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { toolIdentity } from './spec-state.ts';
import { parseTouches, touchesOverlap, touchesValue } from './touches.ts';
import { versionHold } from './version-mode.ts';

/** Paths of a card's `touches:` line (spec text, else board body); [] overlaps nothing. */
export function cardTouches(text: string): string[] { return parseTouches(touchesValue(text)); }

/** What this machine can start now, for builds and specs alike. */
interface Capacity {
  running: { card: string }[];
  cfg: Pick<RunnerConfig, 'max_parallel' | 'daily_cap'>;
  startedToday: number;
  /** Tools on PATH. */
  tools: Set<Tool>;
  /** Tool -> ISO time its backoff ends (absent = none). */
  backoff: Partial<Record<Tool, string>>;
  now: Date;
}
export interface Skipped { card: string; why: string }

const freeSlots = (x: Capacity) => Math.min(x.cfg.max_parallel - x.running.length, x.cfg.daily_cap - x.startedToday - x.running.length);
const noSlot = (x: Capacity) => (x.startedToday + x.running.length >= x.cfg.daily_cap ? `daily cap ${x.cfg.daily_cap} reached` : `all ${x.cfg.max_parallel} slots busy`);
/** When the tool may start again, '' for now. */
const backsOffUntil = (x: Capacity, t: Tool) => { const until = x.backoff[t]; return until && Date.parse(until) > x.now.getTime() ? until : ''; };

const priorityOf = (c: { priority: string }) => { const m = /^p(\d)$/.exec(c.priority); return m ? Number(m[1]) : 9; };
/** The cards by these ranks, lowest first, a later rank deciding ties; equal cards keep their order. */
function ranked<C>(cards: C[], ...ranks: ((c: C) => number)[]): C[] {
  return cards.toSorted((a, b) => ranks.map((rank) => rank(a) - rank(b)).find((d) => d !== 0) ?? 0);
}

/** The fix card for a red main (docs/runner.md "A red main's fix card"): kind `bug` and a title that starts with
 *  `main is red:` (any case), e.g. `main is red: web 1a2b3c4d5e6f`. Whoever sees the red main files it. */
export function isMainFix(t: { kind?: string; title?: string }): boolean {
  // A rethink of a fix card (title `Rethink: main is red: …`) still fixes the red main.
  return t.kind === 'bug' && /^(?:rethink:\s*)*main is red:/i.test(String(t.title ?? '').trim());
}

// ---------- builds ----------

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
/** A card being built, or one picked to be. */
export interface Building { card: string; tool: Tool; repo: string; touches: string[]; heavy?: boolean }
export interface PickInput extends Capacity {
  ready: Candidate[];
  running: Building[];
  repos: Map<string, string>;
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

/** Why the card waits wherever it would be built, '' when nothing holds it. */
function heldByCard(c: Candidate): string {
  if (c.breaker) return c.breaker;
  if (c.parked) return `parked: its last run ended RESULT: skipped (${c.parked}); it waits until the card changes`;
  const version = versionHold(c);
  if (version) return version;
  return c.spec_state !== undefined && c.spec_state !== 'ready' ? `spec is ${c.spec_state || 'none'}, not ready` : '';
}

/** Why this machine's tool cannot build the card now, '' when it can. */
function heldByTool(c: Candidate, tool: Tool, x: PickInput): string {
  if (!x.tools.has(tool)) return `${tool} is not installed`;
  // The answer key's authors, as the board checks them; the version's writer only when no section has an author.
  const authors = c.answer_key_by?.length ? c.answer_key_by : c.spec_by ? [c.spec_by] : [];
  if (x.machine && authors.some((a) => toolIdentity(a) === `${tool}@${x.machine}`)) return `${tool} wrote its spec's answer key, and the spec author cannot build it`;
  const until = backsOffUntil(x, tool);
  return until ? `${tool} backs off until ${until}` : '';
}

/** Why the card's repo has no room for it now, '' when it has. Touches only conflict inside one repo: `src/` in two
 *  projects' checkouts is two different folders. */
function heldByRepo(c: Candidate, repo: string, building: Building[], x: PickInput): string {
  if (!c.main_fix) { // a red main's fix waits for no open PR
    const held = x.held?.get(repo);
    if (held) return held;
    const hits = openPrOverlap(c.touches, x.openPrFiles?.get(repo) ?? []);
    if (hits.length) return `touches overlap open PR ${hits.slice(0, 3).map((h) => `#${h.pr} (${h.files.slice(0, 2).join(', ')})`).join('; ')}`;
  }
  const here = building.filter((b) => b.repo === repo);
  if (here.some((b) => touchesOverlap(b.touches, c.touches))) return 'touches overlap a card being built';
  if (x.holdImportOverlap === false || !x.codemap || !here.length || !c.touches.length) return '';
  const hop = activeImportHold(c.touches, here, x.codemap(repo));
  return hop ? `import overlap: 1 hop from ${hop.other} (${hop.from} -> ${hop.to})` : '';
}

/** Why no build slot is free for the card, '' when one is. */
function heldBySlots(c: Candidate, building: Building[], slots: number, x: PickInput): string {
  const heavy = building.filter((b) => b.heavy).length, maxHeavy = Math.max(1, x.maxHeavyParallel ?? 1);
  if (x.splitHeavyQueue && c.heavy && heavy >= maxHeavy) return `heavy build slot busy (${heavy}/${maxHeavy}); light cards can backfill`;
  return slots <= 0 ? noSlot(x) : '';
}

/** The cards to start now, and why the others wait. Order: a red main's fix card, the user's pushes, then bug fixes
 *  (kind bug), then priority; the board's ready order within each. A main fix is not held by PR-first; a parked card
 *  waits. Ready means what `dask ready` shows: open, unclaimed, deps done, spec ready
 *  (the caller passes that list). */
export function pickCards(x: PickInput): { picked: Building[]; skipped: Skipped[] } {
  const picked: Building[] = [], skipped: Skipped[] = [];
  const running = new Set(x.running.map((r) => r.card)), slots = freeSlots(x);
  /** The build to start for this card, or why it waits. */
  const plan = (c: Candidate): Building | string => {
    const byCard = heldByCard(c);
    if (byCard) return byCard;
    if (!isTool(c.lane)) return `lane ${c.lane || 'none'} is not claude or codex`;
    const byTool = heldByTool(c, c.lane, x);
    if (byTool) return byTool;
    const repo = x.repos.get(c.goal);
    if (!repo) return `project ${c.goal} has no repo in config.json (projects[].repo)`;
    const building = [...x.running, ...picked];
    return heldByRepo(c, repo, building, x) || heldBySlots(c, building, slots - picked.length, x)
      || { card: c.id, tool: c.lane, repo, touches: c.touches, ...(c.heavy ? { heavy: true } : {}) };
  };
  for (const c of ranked(x.ready, (r) => (r.main_fix ? 0 : r.pushed ? 1 : r.kind === 'bug' ? 2 : 3), priorityOf)) {
    if (running.has(c.id)) continue;
    const next = plan(c);
    if (typeof next === 'string') skipped.push({ card: c.id, why: next });
    else picked.push(next);
  }
  return { picked, skipped };
}

// ---------- specs ----------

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
export interface SpecPickInput extends Capacity {
  cands: SpecCandidate[];
  /** Projects whose code can be read (projects[].repo: a checkout or a GitHub owner/name). */
  repos: Map<string, string>;
  held?: Map<string, string>;
  /** Each tool's model family on this board (config families can map both to one). */
  toolFamily: Record<Tool, string | null>;
}
export interface SpecPicked { card: string; goal: string; lane: Tool; repo: string; drafter: Tool; reviewer: Tool | null; mode: 'none' | 'draft'; hash?: string }

/** Who drafts and who reviews the card's spec here, or why nobody can now.
 *  - No spec: the drafter is the tool that will not build the card (its lane's other tool) when installed, so the
 *    builder never wrote its answer key; the reviewer is the other tool when it is another family.
 *  - A draft: the reviewer is the tool whose family did not write it (whoever wrote it, whatever the lane); the other
 *    tool revises. No such reviewer here: left for a Mac that has one. */
function specRoles(c: SpecCandidate, lane: Tool, x: SpecPickInput): Pick<SpecPicked, 'drafter' | 'reviewer'> | string {
  const free = (t: Tool) => x.tools.has(t) && !backsOffUntil(x, t);
  const { claude, codex } = x.toolFamily, twoFamilies = !!claude && !!codex && claude !== codex;
  if (c.spec_state === 'draft') {
    const canPair = twoFamilies && free('claude') && free('codex');
    const reviewer = canPair ? (['claude', 'codex'] as const).find((t) => x.toolFamily[t] !== c.authorFamily) : undefined;
    if (!reviewer) return `the draft was written by the ${c.authorFamily ?? 'unknown'} family; no reviewer of another family (with the other tool to revise) is free here`;
    return { reviewer, drafter: otherTool(reviewer) };
  }
  const drafter = [otherTool(lane), lane].find(free);
  if (!drafter) return 'no harness free to draft (not installed or backing off)';
  return { drafter, reviewer: twoFamilies && free(otherTool(drafter)) ? otherTool(drafter) : null };
}

/** Cards whose spec the runner writes now: open cards (the board's full ready queue: unclaimed, deps done, not blocked
 *  for Spec) with no spec, or a draft nobody has reviewed yet (a reviewed one that did not pass waits for a new version).
 *  A card whose last SPEC_RETRIES runs on the same text failed waits until the card changes; cards with fewer failures
 *  go first. */
export function pickSpecCards(x: SpecPickInput): { picked: SpecPicked[]; skipped: Skipped[] } {
  const picked: SpecPicked[] = [], skipped: Skipped[] = [];
  const running = new Set(x.running.map((r) => r.card)), slots = freeSlots(x);
  for (const c of ranked(x.cands, (s) => (s.main_fix ? 0 : 1), (s) => s.failures ?? 0, priorityOf)) {
    const mode = c.spec_state, skip = (why: string) => { skipped.push({ card: c.id, why }); };
    if (running.has(c.id) || (mode !== 'none' && mode !== 'draft') || !isTool(c.lane)) continue;
    const version = versionHold(c);
    if (version) { skip(`spec: ${version}`); continue; }
    const repo = x.repos.get(c.goal);
    if (!repo || (mode === 'draft' && c.reviewed)) continue;
    const held = c.main_fix ? undefined : x.held?.get(repo);
    if (held) { skip(`spec: ${held}`); continue; }
    if ((c.failures ?? 0) >= SPEC_RETRIES) { skip(`spec: ${c.failures} spec runs on this card text failed; it waits until the card changes`); continue; }
    const roles = specRoles(c, c.lane, x);
    if (typeof roles === 'string') { skip(`spec: ${roles}`); continue; }
    if (picked.length >= slots) { skip(noSlot(x)); continue; }
    picked.push({ card: c.id, goal: c.goal, lane: c.lane, repo, ...roles, mode, ...(c.hash ? { hash: c.hash } : {}) });
  }
  return { picked, skipped };
}
