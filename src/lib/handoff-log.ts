// Reading a card's activity log for its handoff: which rows are news, where the summary was written, and the card version
// each row left behind.
//
// Order, not clock: board timestamps have whole seconds, so what came after the summary is read from the log's order (the
// anchor names its own row), and ties across files are settled by card version and review pass.
import { type Activity, MAX_ACTIVITY } from './collab.ts';
import { type ReviewFacts, type SummaryAnchor } from './handoff-types.ts';
import { parseOptionalVersion, secOf, sha256 } from './handoff-values.ts';
import { type Task, TASK_ALL_FIELDS } from './schema.ts';

/** Rows other cards or the board's timer add: they carry no version bump and are nobody's turn on this card. */
export const NO_VERSION = new Set(['unblocked', 'alarm', 'hidden']);
/** Stands in for a row the caller may not see: it keeps the others' positions (anchors and review rows count rows) and
 *  shows up nowhere. */
export const HIDDEN_ROW: Activity = { at: '', actor: '', action: 'hidden' };
/** Writes that say nothing new about the work: names, the live now line, and picking the card up. */
const QUIET_ACTIONS = new Set(['rename', 'i18n', 'now', 'alarm', 'hidden']);
export const QUIET_FIELDS = new Set(['touches_actual', 'touches_sha', 'stage', 'title_ko', 'title_en']);
export function isQuiet(a: Activity): boolean {
  if (QUIET_ACTIONS.has(a.action)) return true;
  // The next one taking the card is the handoff working, not news the summary missed.
  if (a.action === 'claim' || a.to === 'doing') return !a.from || a.from === 'todo';
  // PR file lists have their own check (the commit row); a stage is a progress mark.
  return a.action === 'edit' && !a.to && !!a.note && a.note.split(', ').every((k) => QUIET_FIELDS.has(k));
}

/** Where the write that carried the summary sits in the log: its index, -1 when it fell off the front of the capped log
 *  (every row left is newer), null when it cannot be told. */
export function summaryRow(t: Task, anchor: SummaryAnchor | null, log: Activity[]): number | null {
  if (anchor) {
    const is = (a: Activity | undefined) => !!a && sha256(JSON.stringify(a)) === anchor.activity_sha256;
    if (is(log[anchor.activity_count - 1])) return anchor.activity_count - 1;
    const i = log.findLastIndex(is);
    return i >= 0 ? i : log.length >= MAX_ACTIVITY ? -1 : null;
  }
  if (!t.summary_at) return null;
  const same = log.flatMap((a, i) => (a.at === t.summary_at && a.actor === t.summary_by ? [i] : []));
  // An edit row lists its fields; any other row (finish, release, a note) may have carried the summary too: the last one.
  return same.findLast((i) => /\bsummary\b/.test(log[i].note ?? '')) ?? same.at(-1) ?? null;
}

/** The rows after the summary's own write. Without a known row only a later second counts as after. */
export function rowsAfterSummary(log: Activity[], row: number | null, at: string): Activity[] {
  if (row !== null) return log.slice(row + 1);
  const base = secOf(at);
  return base === null ? [] : log.filter((a) => (secOf(a.at) ?? -Infinity) > base);
}

/** The card version each row left behind, where it can be proven: every version since a known point has its own row. An
 *  alive beat bumps the version without a row, so a gap makes the rows before it unknown (null), not guessed. */
export function rowVersions(log: Activity[], current: number, anchor: SummaryAnchor | null, row: number | null): (number | null)[] {
  if (current === 0) return log.map(() => 0); // versions only go up
  const out: (number | null)[] = log.map(() => null);
  const fill = (from: number, base: number) => {
    if (log.slice(from).filter((a) => !NO_VERSION.has(a.action)).length !== current - base) return;
    let v = base;
    for (let i = from; i < log.length; i++) { if (!NO_VERSION.has(log[i].action)) v++; out[i] = v; }
  };
  fill(0, 0);
  if (anchor && row !== null && row >= 0) { out[row] = anchor.card_version; fill(row + 1, anchor.card_version); }
  return out;
}

/** Did this write change the head commit of the card's PR? Rows from before they said so only list the field, and only when
 *  they carry no note of their own. */
export const movedHead = (a: Activity) => a.touches_sha !== undefined || (a.action !== 'note' && (a.note ?? '').split(/,\s*/).includes('touches_sha'));
const NO_HEAD_ACTIONS = new Set([...NO_VERSION, 'note', 'now', 'i18n', 'rename', 'create', 'claim']);
const LISTED_NAMES = new Set<string>([...TASK_ALL_FIELDS, 'context', 'note', 'body']);
/** May this row have changed that head without a word? One with a note of its own, or a finish, does not list its fields. */
export const mayHideHead = (a: Activity) => !movedHead(a) && !NO_HEAD_ACTIONS.has(a.action) && !(a.action === 'edit' && !!a.note && a.note.split(', ').every((k) => LISTED_NAMES.has(k)));
/** Was row k written after review r? By the row count the review recorded, while the capped log still counts from the
 *  start; else by time. The same second is unknown and counts as after: a review is never credited with what it may not
 *  have seen. */
export function rowAfterReview(log: Activity[], k: number, r: ReviewFacts): boolean {
  const count = parseOptionalVersion(r.activity_count);
  if (count !== null && log.length < MAX_ACTIVITY) return k >= count;
  return (secOf(log[k].at) ?? Infinity) >= (secOf(r.ts ?? r.at) ?? -Infinity);
}

/** The lowest and the highest version each row can have left behind. Every write bumps the version by one and leaves a row,
 *  but an alive beat bumps it without one: `low` counts up as if the beats came after the row, `high` counts down from the
 *  card's version as if they came before. A proven version, and a review that recorded both its row count and its version,
 *  pin them. */
export function versionBounds(log: Activity[], versions: (number | null)[], current: number, pins: Map<number, number>): { low: number[]; high: number[] } {
  const low: number[] = [], high: number[] = [];
  for (let k = 0, v = 0; k < log.length; k++) {
    if (!NO_VERSION.has(log[k].action)) v++;
    v = low[k] = versions[k] ?? v;
    v = Math.max(v, pins.get(k) ?? 0); // beats between the row and the review: only the rows after it are higher
  }
  for (let k = log.length - 1, v = current; k >= 0; k--) {
    v = high[k] = versions[k] ?? Math.min(v, pins.get(k) ?? v);
    if (!NO_VERSION.has(log[k].action)) v--;
  }
  return { low, high };
}
