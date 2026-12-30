// What a hand-back may write on a card that others edit too: each field as the card had it before the first try is kept in
// the run's record, and a field somebody changed since keeps what they wrote.
import { cardReply } from './board-replies.ts';
import { CONTEXT_FIELDS, parseContext } from './collab.ts';
import { samePr } from './pr-status.ts';
import { fieldsOf } from './unknown.ts';

/** The fields a hand-back writes besides the status and its note. */
const FIELDS = ['pr', 'pr_summary', 'result', 'summary', ...CONTEXT_FIELDS] as const;
export type HandBackFields = Record<typeof FIELDS[number], string>;

/** Those fields as a read card has them; '' for each it does not have. */
export function handBackFields(card: unknown): HandBackFields {
  const t = fieldsOf(card), context: Record<string, string | undefined> = parseContext(cardReply(card)?.body ?? '') ?? {};
  return Object.fromEntries(FIELDS.map((k) => { const v = t[k] ?? context[k]; return [k, typeof v === 'string' ? v : '']; })) as HandBackFields;
}

/** The fields of `now` that are somebody's edit since `before`. Without `before` (a record of an older runner, or a card that
 *  could not be read before the first try) every filled field may be one. */
export function editedSince(before: Record<string, string> | undefined, now: HandBackFields, pr: string): Partial<HandBackFields> {
  return Object.fromEntries(FIELDS.filter((k) => now[k] !== '' && now[k] !== (before?.[k] ?? '') && !(k === 'pr' && samePr(now.pr, pr))).map((k) => [k, now[k]]));
}
