// Milestones (docs/cards.md "Milestones"): checkable done criteria and the progress view.
//   1. A done criterion is one checkable sentence: what is true when the milestone is done and how it is checked.
//      Empty lines, placeholders, bare links and wishes with nothing to check ("works", "is better") are weak.
//   2. Weak criteria are a warning by default: a red flag in the milestones view and `criteria_warnings` in the reply of
//      a milestone write. Config `milestones.criteria: "enforce"` refuses such a write instead (400).
//   3. A build card names the criterion it serves with a body line `criterion: N` (1-based); the view links it.
// Progress numbers come from rollup.ts (rollMilestone); nothing here computes progress again. Pure: no board reads.
import { goalIdsOf, isClosedStatus, type Goal, type Milestone, type Task } from './schema.ts';
import { HttpError } from './write.ts';
import { localDate, rollMilestone, type MilestoneRoll, type Rollup } from './rollup.ts';

export type CriteriaMode = 'warn' | 'enforce';
export const CRITERIA_MODES = ['warn', 'enforce'] as const;
/** A criterion is at least this many characters (trimmed) ... */
export const CRITERION_MIN_CHARS = 12;
/** ... and at least this many words once links, file paths and #refs are taken out. */
export const CRITERION_MIN_WORDS = 3;
export const CRITERION_MAX_CHARS = 300;
export const CRITERIA_MAX = 12;

const URL_RE = /\bhttps?:\/\/\S+/gi;
// A token that is a path or a file name (`docs/plan.md`, `src/x.ts`) or a #123 / PR ref.
const NOISE_TOKEN = /^[([]*(?:\S*\/\S*|\S+\.(?:md|txt|ya?ml|json|ts|js|py|swift|html?)|#\d+|PR#?\d*)[)\],.;:]*$/i;
const POINTER_RE = /^\s*(?:see|refer to|cf\.?|per|as in|참고|참조|→|->)(?:\s|:|$)/i;
const PLACEHOLDER_RE = /^(?:tbd|tbc|todo|n\/a|none|-+|\?+|미정|나중에|없음)$/i;
const WORD_RE = /[\p{L}\p{N}]/u;
// A wish, not a result ("Improve the user experience"): weak unless the line also names something to check.
const VAGUE_RE = /\b(?:improve[sd]?|improving|better|enhance[sd]?|optimi[sz]e[sd]?|polish(?:ed)?|refine[sd]?|nicer|cleaner|smoother|faster)\b|개선|향상|좋게|다듬/i;
const CHECK_RE = /\d|["“”'‘’`]|\b(?:pass(?:es|ed|ing)?|green|fails?|shows?|returns?|opens?|refuse[sd]?|under|below|within|no|zero|every|all|test(?:s|ed)?|e2e|measured?|appears?|saved|stored|lists?|logged|done)\b|통과|확인|측정|보인다|열린다|나온다|없다|이하|이내|모두/i;

/** Why one criterion line is not a checkable sentence, or null when it is one. */
export function criterionProblem(text: unknown): string | null {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s || PLACEHOLDER_RE.test(s)) return 'empty or a placeholder';
  if (s.length > CRITERION_MAX_CHARS) return `over ${CRITERION_MAX_CHARS} characters: one criterion per line`;
  if (POINTER_RE.test(s)) return 'only points at a doc: copy its criteria here as sentences';
  const kept = s.replace(URL_RE, ' ').split(/\s+/).filter((w) => w && !NOISE_TOKEN.test(w));
  const words = kept.filter((w) => WORD_RE.test(w));
  if (!words.length) return 'only a link or a path';
  // A version number (v2, 1.2.3) names no result: only the rest of the line counts as a check.
  const checkText = kept.join(' ').replace(/\bv\d+(?:\.\d+)*\b|\b\d+(?:\.\d+){1,3}\b(?!\s*(?:%|ms|s\b))/gi, ' ');
  if (VAGUE_RE.test(s) && !CHECK_RE.test(checkText)) return 'a wish, not a result: say what is seen or passes when it is done';
  if (s.length < CRITERION_MIN_CHARS || words.length < CRITERION_MIN_WORDS)
    return `too short: one sentence saying what is true when done and how it is checked (at least ${CRITERION_MIN_CHARS} characters, ${CRITERION_MIN_WORDS} words)`;
  return null;
}

export interface CriteriaHealth {
  /** ok: every criterion is checkable; weak: some are not; none: not one checkable criterion. */
  state: 'ok' | 'weak' | 'none';
  /** 1-based numbers of the criteria that pass. */
  strong: number[];
  problems: { n: number; text: string; why: string }[];
}

const lines = (list: readonly unknown[] | null | undefined) => (Array.isArray(list) ? list : []).map((x) => String(x ?? '').trim()).filter(Boolean);

export function criteriaHealth(list: readonly unknown[] | null | undefined): CriteriaHealth {
  const strong: number[] = []; const problems: CriteriaHealth['problems'] = [];
  lines(list).forEach((text, i) => { const why = criterionProblem(text); if (why) problems.push({ n: i + 1, text, why }); else strong.push(i + 1); });
  return { state: !strong.length ? 'none' : problems.length ? 'weak' : 'ok', strong, problems };
}

/** Plain warning lines for a milestone's criteria ([] when every one is checkable). */
export function criteriaWarnings(id: string, list: readonly unknown[] | null | undefined): string[] {
  const items = lines(list);
  if (!items.length) return [`${id}: no done criteria; write one per line: what is true when it is done and how it is checked`];
  const out: string[] = [];
  if (items.length > CRITERIA_MAX) out.push(`${id}: ${items.length} done criteria; keep it to ${CRITERIA_MAX}`);
  for (const p of criteriaHealth(items).problems) out.push(`${id}: criterion ${p.n} "${p.text.slice(0, 80)}": ${p.why}`);
  return out;
}

/** A milestone write's criteria check. `before` is the stored milestone (null for a new one), `after` the result.
 *  Checked when the milestone is new, turns active, or its criteria are sent while it is not done; a title, due or
 *  status-to-done edit of an old milestone with weak criteria is not checked. warn: the warnings are returned;
 *  enforce: a write with any warning is refused (400) and nothing is written. */
type CriteriaNode = { status: string; done_criteria: readonly unknown[] };
export function milestoneCriteriaCheck(mode: CriteriaMode, id: string, before: CriteriaNode | null, after: CriteriaNode, criteriaSent: boolean): string[] {
  const checked = !before || (after.status !== 'done' && ((after.status === 'active' && before.status !== 'active') || criteriaSent));
  if (!checked) return [];
  const w = criteriaWarnings(id, after.done_criteria);
  if (w.length && mode === 'enforce')
    throw new HttpError(400, `${id}: done criteria must be checkable sentences (milestones.criteria is enforce): ${w.join('; ')}`, { rule: 'milestone-criteria', criteria_warnings: w });
  return w;
}

// ---------- cards: the criterion a build card serves ----------
/** A body line names the done criteria a card serves: `criterion: 2` or `criteria: 1, 3` (1-based), on its own line. */
const CRITERION_RE = /^[ \t>*-]*(?:criteri(?:on|a)|기준)[ \t]*[:：][ \t]*#?(\d{1,2}(?:[ \t]*,[ \t]*#?\d{1,2})*)[ \t]*$/gim;
export function criteriaOf(body: string, max: number): number[] {
  const out = new Set<number>();
  for (const m of String(body ?? '').matchAll(CRITERION_RE)) for (const n of m[1].split(',')) { const k = Number(n.replace('#', '').trim()); if (k >= 1 && k <= max) out.add(k); }
  return [...out].sort((a, b) => a - b);
}
const FIX_LINE = /^[ \t>*-]*(?:fix|bug|rethink)[*_`]*[ \t]*:/im;
/** Does this card need a `criterion: N` line? Only open build cards (kind impl) that are not fixes. */
const needsCriterion = (t: Pick<Task, 'kind' | 'status' | 'body'>) => t.kind === 'impl' && !isClosedStatus(t.status) && !FIX_LINE.test(t.body ?? '');

/** A warning for a build card that names none of its milestone's checkable criteria, or null. Never refuses. */
export function cardCriterionWarning(t: Pick<Task, 'id' | 'kind' | 'status' | 'body' | 'milestone'>, goals: readonly Pick<Goal, 'milestones'>[]): string | null {
  const m = goals.flatMap((g) => g.milestones).find((x) => x.id === t.milestone);
  if (!m || !needsCriterion(t)) return null;
  const h = criteriaHealth(m.done_criteria);
  if (!h.strong.length) return null; // nothing real to link to: the milestone carries the flag
  if (criteriaOf(t.body, lines(m.done_criteria).length).some((n) => h.strong.includes(n))) return null;
  return `${t.id}: name the done criterion of ${m.id} this card serves: add a body line "criterion: N" (N from ${h.strong.join(', ')}); a fix card says "fix: <what broke>" instead`;
}

// ---------- the progress view (GET /api/milestones, Home, the daily summary) ----------
export interface CriterionView { n: number; text: string; ok: boolean; problem?: string; state: 'met' | 'doing' | 'open' | 'unlinked'; cards: string[] }
export interface MilestoneView extends Omit<MilestoneRoll, 'id'> {
  id: string; goal: string; title: string; title_ko?: string; title_en?: string; status: string; due: string;
  /** The goal's version target (docs/versions.md). */
  current: boolean;
  /** Open cards (todo, doing, review, blocked-on-user). */
  open: number;
  criteria: CriterionView[];
  criteria_state: CriteriaHealth['state'];
  criteria_met: number;
  /** The red flag: why the criteria are not checkable ([] = fine). */
  criteria_warnings: string[];
  /** Open build cards that name none of the checkable criteria. */
  unlinked: string[];
}
export interface GoalMilestones { id: string; title: string; title_ko?: string; title_en?: string; milestones: MilestoneView[] }
export interface MilestonesReply { as_of: string; criteria_mode: CriteriaMode; goals: GoalMilestones[] }

const titles = (o: { title_ko?: string; title_en?: string }) => ({ ...(o.title_ko ? { title_ko: o.title_ko } : {}), ...(o.title_en ? { title_en: o.title_en } : {}) });

export function milestoneView(g: Goal, m: Milestone, tasks: readonly Task[], roll: MilestoneRoll): MilestoneView {
  const mine = tasks.filter((t) => t.milestone === m.id && t.status !== 'cancelled');
  const crit = lines(m.done_criteria);
  const h = criteriaHealth(crit);
  const linked = new Map<number, Task[]>();
  for (const t of mine) for (const n of criteriaOf(t.body, crit.length)) { const l = linked.get(n) ?? []; l.push(t); linked.set(n, l); }
  const criteria: CriterionView[] = crit.map((text, i) => {
    const cs = linked.get(i + 1) ?? [];
    const problem = h.problems.find((p) => p.n === i + 1)?.why;
    const state = !cs.length ? 'unlinked' : cs.every((t) => t.status === 'done') ? 'met' : cs.some((t) => t.status === 'doing' || t.status === 'review') ? 'doing' : 'open';
    return { n: i + 1, text, ok: !problem, ...(problem ? { problem } : {}), state, cards: cs.map((t) => t.id) };
  });
  const { id: _id, ...nums } = roll;
  return {
    id: m.id, goal: g.id, title: m.title, ...titles(m), status: m.status, due: m.due ?? '', current: g.version_target === m.id, ...nums,
    open: mine.filter((t) => !isClosedStatus(t.status)).length,
    criteria, criteria_state: h.state, criteria_met: criteria.filter((c) => c.ok && c.state === 'met').length,
    criteria_warnings: criteriaWarnings(m.id, crit),
    unlinked: h.strong.length ? mine.filter((t) => cardCriterionWarning(t, [g])).map((t) => t.id) : [],
  };
}

/** Every goal's milestones with their progress (the roll-up's numbers) and criteria. `goals` narrows to those goal ids. */
export function milestonesView(b: { goals: Goal[]; tasks: Task[] }, roll: Rollup, mode: CriteriaMode, now = new Date(), goals?: readonly string[]): MilestonesReply {
  const order = goalIdsOf(b);
  const rolls = new Map(roll.goals.flatMap((g) => g.milestones.map((m) => [m.id, m] as const)));
  const today = localDate(now);
  const out: GoalMilestones[] = [];
  for (const g of [...b.goals].sort((x, y) => (order.indexOf(x.id) + 1 || 1e9) - (order.indexOf(y.id) + 1 || 1e9))) {
    if (goals && !goals.includes(g.id)) continue;
    out.push({ id: g.id, title: g.title, ...titles(g), milestones: g.milestones.map((m) => milestoneView(g, m, b.tasks, rolls.get(m.id) ?? rollMilestone(m, b.tasks, today))) });
  }
  return { as_of: now.toISOString(), criteria_mode: mode, goals: out };
}

/** The daily summary's lead: one line per milestone that is active or the goal's version target, flags at the end. */
export function milestoneLines(v: MilestonesReply, max = 8): string[] {
  const all = v.goals.flatMap((g) => g.milestones.filter((m) => m.status === 'active' || m.current).map((m) => ({ g, m })));
  if (!all.length) return [];
  const out = [`Milestones: ${all.length} active`];
  for (const { g, m } of all.slice(0, max)) {
    const flags = [m.late ? `late (due ${m.due})` : '', m.criteria_warnings.length ? 'criteria not checkable' : '', m.unlinked.length ? `${m.unlinked.length} card(s) name no criterion` : ''].filter(Boolean);
    const crit = m.criteria.length ? ` · criteria ${m.criteria_met}/${m.criteria.length} met` : '';
    out.push(`  ${g.id} · ${m.title}: ${m.done}/${m.total} cards done (${m.pct}%)${crit}${m.open ? ` · ${m.open} open` : ''}${flags.length ? ` · ! ${flags.join(', ')}` : ''}`);
  }
  if (all.length > max) out.push(`  … ${all.length - max} more`);
  return out;
}
