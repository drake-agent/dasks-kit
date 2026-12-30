// Which PR a review pass or an evidence bundle was made for, as its own stamp and the card's PR links tell: the one linked
// when it was recorded, or the first one linked after. What these do not settle is asked of the card's history (pr-links.ts).
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { cardFile, parseOptionalVersion } from './handoff-values.ts';
import { type PrLink } from './pr-log.ts';
import { type Task } from './schema.ts';

/** The PR a record was made on, stamped by the board: the card's link then, '' when it had none. */
export interface PrStamp { card_pr: string }
export const prStamp = (t: Pick<Task, 'pr'>): PrStamp => ({ card_pr: t.pr?.trim() ?? '' });

/** The parts of a stored review row or evidence bundle that tell its PR. pass: only a review has one. */
export interface RecordStamp { card_pr?: unknown; card_version?: unknown; pass?: number; head?: string; ci_sha?: unknown; recorded_at?: unknown }
/** The PR a record is stamped with, '' for none then, null when it has no stamp. */
const stampOf = (r: RecordStamp) => (typeof r.card_pr === 'string' ? r.card_pr.trim() : null);

/** A card's review passes by number, and its evidence bundle, of which it has one at a time, by when and of what it was made. */
export type RecordKey = number | string;
export const bundleKey = (e: { card_version?: unknown; ci_sha?: unknown; recorded_at?: unknown }): string => JSON.stringify([e.recorded_at, e.card_version, e.ci_sha]);
export const keyOf = (r: RecordStamp): RecordKey => r.pass ?? bundleKey(r);

/** The card's evidence bundle and review rows as stored now; what is missing or unreadable is left out. */
export function storedRecords(root: string, id: string): { checks: RecordStamp | null; reviews: RecordStamp[] } {
  const read = (dir: string, ext: string) => { try { return boardFiles.readFileSync(path.join(root, cardFile(dir, id, ext)), 'utf8'); } catch { return ''; } };
  const parse = (text: string): RecordStamp[] => { try { const r = JSON.parse(text); return r && typeof r === 'object' ? [r] : []; } catch { return []; } };
  return { checks: parse(read('evidence', 'json'))[0] ?? null, reviews: read('review-runs', 'jsonl').split('\n').flatMap(parse) };
}
/** The card's records these links do not give a PR. */
export function waitingRecords(root: string, id: string, links: PrLink[]): RecordStamp[] {
  const { checks, reviews } = storedRecords(root, id);
  return [...(checks ? [checks] : []), ...reviews].filter((r) => !linkedAt(links, r));
}

/** Do the links tell the PR of this record, or does only the order the two were stored in? */
export function linksTell(links: PrLink[], r: RecordStamp): boolean {
  const version = parseOptionalVersion(r.card_version), stamp = stampOf(r);
  return !!stamp || (version !== null && !sameVersion(links, version, stamp === ''));
}
/** The PR of a record by its stamp or by these links alone: '' for none yet, null when they do not tell. */
export function linkedAt(links: PrLink[], r: RecordStamp): string | null {
  const stamp = stampOf(r);
  return stamp || (linksTell(links, r) ? prAt(links, parseOptionalVersion(r.card_version)!, stamp === '') : null);
}

/** The PR for a record made at this card version: '' when none was linked yet, null when that is unknown. unlinked: the card
 *  is known to have had no PR then, which tells it from an edit that kept the version. */
export function prAt(links: PrLink[], version: number, unlinked = false): string | null {
  const k = links.findLastIndex((l) => l.version <= version && !(unlinked && l.pr));
  if (k < 0 || (unlinked && links.slice(k + 1).some((l) => l.version < version))) return null;
  if (links[k].pr) return links[k].pr;
  const next = links.slice(k + 1).find((l) => l.pr || l.gap);
  return !next ? '' : next.gap ? null : next.pr;
}

/** Does the version alone not tell which link a record of it was made on? A change of the card file by hand may keep the version,
 *  so a record that names no PR may be older than a link made at its version, and one made without a PR may be of any of the
 *  times the card had none at it. Only the order they were stored in tells. */
export function sameVersion(links: PrLink[], version: number, unlinked: boolean): boolean {
  const at = links.filter((l) => l.version === version), linked = at.findIndex((l) => l.pr);
  if (at.some((l) => l.gap)) return true;
  return unlinked ? linked >= 0 && at.slice(linked).some((l) => !l.pr) : at.length > 0;
}
