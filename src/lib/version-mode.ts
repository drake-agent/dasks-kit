// Version mode (docs/versions.md): a goal may name one milestone as its active version (`version_target`). The runner then
// starts only that milestone's cards in the goal, and a finished version gets one card that asks you to judge it. A goal
// without a target, or with one that is not its own milestone, behaves as if this file did not exist.
import { createHash } from 'node:crypto';
import { MAX_ID_LEN, type Board, type Goal, type Task } from './schema.ts';

type Targeted = Pick<Goal, 'id' | 'version_target' | 'milestones'>;

/** The goal's target when it really is one of its milestones, else ''. `dasks check` reports the other case. */
export function versionTarget(g: Targeted): string {
  return g.version_target && g.milestones.some((m) => m.id === g.version_target) ? g.version_target : '';
}
/** Goal id → its valid target; goals without one are absent. */
export function versionTargets(goals: Targeted[]): Map<string, string> {
  return new Map(goals.filter(versionTarget).map((g) => [g.id, versionTarget(g)]));
}

/** Why the runner leaves a card alone, or ''. p0 cards always start; the kit has no card that "unblocks a PR". */
export function versionHold(c: { priority: string; milestone?: string; version_target?: string }): string {
  return c.version_target && c.milestone !== c.version_target && c.priority !== 'p0' ? `not in version ${c.version_target}` : '';
}
/** One `dask runner status` line per goal that has cards held for its version, keyed by goal. */
export function versionHolds(items: { goal: string; priority: string; milestone?: string; version_target?: string }[]): Map<string, string> {
  const held = new Map<string, { target: string; n: number }>();
  for (const c of items) if (versionHold(c)) held.set(c.goal, { target: c.version_target!, n: (held.get(c.goal)?.n ?? 0) + 1 });
  return new Map([...held].map(([goal, h]) => [goal, `version: ${goal} starts only ${h.target}; ${h.n} other card(s) wait`]));
}

// A context write puts the "## Context" block on top of the body, so the marker's "first line" is read past that block.
const CONTEXT_ON_TOP = /^## Context[ \t]*\n[\s\S]*?(?:\n[ \t]*\n|$)/;
const GATE_LINE = /^version_gate:[ \t]*(\S+)[ \t]*$/;
// A board note reaches the body as `- <date> <time> <actor>: <text>`; the marker must then be the whole text.
const NOTE_HEAD = /^- \S+ \S+ \S+: /;
const LAUNCH_KEY = 'launch_gate:';

/** The milestone a gate card marks, or ''. */
export function gateOf(body: string | undefined): string {
  const first = (body ?? '').trimStart().replace(CONTEXT_ON_TOP, '').trimStart().split('\n')[0];
  return GATE_LINE.exec(first)?.[1] ?? '';
}
/** The milestone one body line names as its launch gate, or ''. */
export function launchGateOf(line: string): string {
  const text = line.replace(NOTE_HEAD, '').trim();
  if (!text.startsWith(LAUNCH_KEY)) return '';
  const value = text.slice(LAUNCH_KEY.length).trim();
  return /\s/.test(value) ? '' : value;
}
// What a card's body says about gates (the milestone it is the gate card of, the milestones it names as launch gates),
// per card object while its body is the one read: the roll-up and the project status read every card per goal.
const gateMemo = new WeakMap<object, { body: string | undefined; gate: string; launch: string[] }>();
function gatesOf(t: Pick<Task, 'body'>): { gate: string; launch: string[] } {
  const m = gateMemo.get(t);
  if (m && m.body === t.body) return m;
  const g = { body: t.body, gate: gateOf(t.body), launch: [...new Set((t.body ?? '').split('\n').map(launchGateOf))] };
  gateMemo.set(t, g);
  return g;
}
const closesAfterGate = (t: Pick<Task, 'body' | 'milestone'>) => gatesOf(t).launch.includes(t.milestone);

export interface VersionStatus {
  goal: string;
  milestone: string;
  /** Cards that count, and how those split. */
  total: number;
  done: number;
  open: number;
  /** Time to judge the version. */
  ready: boolean;
  /** The gate card's id once one exists, in any status. */
  gate_card: string | null;
}

/** Where a goal's version stands, or null without a valid target. Cancelled cards, launch-gate cards and the gate card are
 *  not counted. Ready: at least one card done and none open. A gate card counts in any status: once made, never again. */
export function versionStatus(g: Targeted, tasks: Pick<Task, 'id' | 'goal' | 'milestone' | 'status' | 'body'>[]): VersionStatus | null {
  const milestone = versionTarget(g);
  if (!milestone) return null;
  const own = tasks.filter((t) => t.goal === g.id);
  const cards = own.filter((t) => t.milestone === milestone && t.status !== 'cancelled' && gatesOf(t).gate !== milestone && !closesAfterGate(t));
  const open = cards.filter((t) => t.status !== 'done').length;
  const total = cards.length;
  const gate_card = own.find((t) => gatesOf(t).gate === milestone)?.id ?? null;
  return { goal: g.id, milestone, total, done: total - open, open, ready: total > 0 && open === 0, gate_card };
}

/** Every goal's version, in goal order. */
export function versionRows(b: Pick<Board, 'goals' | 'tasks'>): VersionStatus[] {
  return b.goals.flatMap((g) => versionStatus(g, b.tasks) ?? []);
}

/** The fixed id of a milestone's gate card: a second create of it can only fail. Very long ids fall back to a hash. */
export function gateCardId(goal: string, milestone: string): string {
  const id = `${goal}.t-version-gate-${milestone.slice(goal.length + 1)}`;
  return id.length <= MAX_ID_LEN ? id : `${goal}.t-version-gate-${createHash('sha256').update(milestone).digest('hex').slice(0, 16)}`;
}

/** The create body of a ready version's gate card: it waits on you, and no runner picks it up (lane none). */
export function gateCard(s: VersionStatus, owner: string): Record<string, string> {
  const m = s.milestone;
  return {
    id: gateCardId(s.goal, m), goal: s.goal, milestone: m, owner, priority: 'p1', kind: 'review', lane: 'none', status: 'blocked-on-user',
    title: `Judge version ${m}: e2e and batch review`, title_en: `Judge version ${m}: e2e and batch review`, title_ko: `버전 ${m} 판단: e2e와 묶음 리뷰`,
    needs_user: `Do the e2e run and the batch review of version ${m} look good to you? If approved, the version counts as accepted and you can name the next one.`,
    body: [`version_gate: ${m}`, '',
      '## Context',
      `What: All ${s.done} card(s) of ${m} are done`,
      'Why: Single cards were reviewed one by one; nobody has yet tried the version as a whole',
      'Do: Run the end-to-end flow on the default branch and review the whole version diff in one pass',
      'Recommend: Add a card to this milestone for each problem before you accept the version',
      'After: Close this card, finish the cards marked launch_gate, and set the next version_target', '',
      '## Done when',
      '- The e2e result is saved and linked here.',
      '- The batch review over the whole version is read, with a card for each problem.',
      '- You have judged the version.', ''].join('\n'),
  };
}
