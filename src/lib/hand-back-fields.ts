// What a hand-back may write on a card that others edit too: each field as the card had it before the first try is kept in
// the run's record, and a field somebody changed or cleared since stays as they left it.
import { cardReply } from './board-replies.ts';
import { CONTEXT_FIELDS, hasText, parseContext } from './collab.ts';
import { samePr } from './pr-status.ts';
import { fieldsOf } from './unknown.ts';

/** The fields a hand-back writes besides the status and its note. */
const FIELDS = ['pr', 'pr_summary', 'result', 'summary', ...CONTEXT_FIELDS] as const;
export type HandBackFields = Record<typeof FIELDS[number], string>;

/** Does this reply carry the whole card? Every kit version since 1.0.0 sends its version (0 for one never written) and its body,
 *  result and pr_summary, empty or not; a PR or summary that is empty is left out. So only in a whole reply does a missing PR or
 *  summary mean that there is none, and only its version can guard a write. */
export function isWholeCard(card: unknown): boolean {
  const t = fieldsOf(card);
  return Number.isInteger(t.version) && Number(t.version) >= 0 && [t.body, t.result, t.pr_summary].every((v) => typeof v === 'string') && [t.pr, t.summary].every((v) => v === undefined || typeof v === 'string');
}

/** Those fields as a whole card has them; '' for each it does not have. */
export function handBackFields(card: unknown): HandBackFields {
  const t = fieldsOf(card), context: Record<string, string | undefined> = parseContext(cardReply(card)?.body ?? '') ?? {};
  return Object.fromEntries(FIELDS.map((k) => { const v = t[k] ?? context[k]; return [k, typeof v === 'string' ? v : '']; })) as HandBackFields;
}

/** What the tries of one hand-back remember of the card (the run's record, src/lib/runner-state.ts): the fields as the first usable
 *  read had them, and those found to be somebody's edit since, which stay theirs whatever they say later. */
export interface SeenFields { before?: Record<string, string>; edited?: readonly string[] }

/** One more look at the card, before anything is written: what to remember from now on, and the fields to leave as they are
 *  (`kept`, '' for one somebody cleared). `last`: what the earlier tries remember, absent on the first. Tries without a `before` (a
 *  record of an older runner, or no usable read until now) leave every filled field alone: it may be an edit. */
export function lookAgain(last: SeenFields | undefined, now: HandBackFields, pr: string): { seen: SeenFields; kept: Partial<HandBackFields> } {
  const before = last ? last.before : now, kept = editedSince(before, now, pr, last?.edited);
  // The runner's own link, put on the card by somebody, is nothing to keep but something to remember: a clear after it is theirs too.
  const linked = now.pr !== '' && now.pr !== (before?.pr ?? '');
  return { seen: { before: before ?? now, edited: [...new Set([...last?.edited ?? [], ...Object.keys(kept), ...(linked ? ['pr'] : [])])] }, kept };
}

/** The fields of `now` that are somebody's edit since `before`, '' for one they cleared. A link to the runner's own PR is one when it
 *  is not the runner's very link (`/files`, a line of the diff), on the first try too. What a card in review must have is filled
 *  again, also when what they left is not enough for the board: a blank result (parseCardAction), or a context field, or the PR
 *  summary of a card with a PR, that has no text (contextErrors). */
function editedSince(before: Record<string, string> | undefined, now: HandBackFields, pr: string, edited: readonly string[] = []): Partial<HandBackFields> {
  const cleared = (k: typeof FIELDS[number]) => now[k] === '' && (!!before?.[k] || edited.includes(k)), unlinked = cleared('pr');
  const isEnough = (k: typeof FIELDS[number]) => k === 'pr' || k === 'summary' || (k === 'result' ? now.result.trim() !== '' : (k === 'pr_summary' && unlinked) || hasText(now[k]));
  const isEdit = (k: typeof FIELDS[number]) => (k === 'pr' && samePr(now.pr, pr) ? now.pr !== pr : edited.includes(k) || now[k] !== (before?.[k] ?? ''));
  return Object.fromEntries(FIELDS.filter((k) => (now[k] === ''
    ? cleared(k) && (k === 'pr' || k === 'summary' || (k === 'pr_summary' && unlinked))
    : isEnough(k) && isEdit(k))).map((k) => [k, now[k]]));
}
