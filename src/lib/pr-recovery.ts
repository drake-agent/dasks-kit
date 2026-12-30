// What a card's PR log does not say, found again: a log from before the board kept one or of an older format, a card file
// changed outside the board, a write made while the card's history could not be read. Also asked for a whole log that
// ends at the card, when a write changes the PR or a change made by hand may be hidden (pr-links.ts). Pure: the caller
// brings the history, or null when it cannot be read. What neither the log nor the history proves stays unknown;
// nobody guesses for good.
import { type LatestHead } from './handoff-types.ts';
import { parseOptionalVersion, sameSha } from './handoff-values.ts';
import {
  asLogged, type CardState, distinctLinks, headNamed, headsWait, isHead, isPlaced, knowsList, listOwner, type PrHead, type PrLink, type PrLog, type PrTimeline, UNKNOWN_PR,
} from './pr-log.ts';
import { keyOf, prAt, type RecordStamp, sameVersion } from './pr-records.ts';
import { headsAt, type PrHistory, waitsAt } from './pr-replay.ts';
import { samePr } from './pr-status.ts';

/** A log just written that is not whole, completed with the history before it: it ends at the card as it is. */
export function withHistory(log: PrLog, past: PrHistory): PrTimeline {
  const links = mergedLinks(log, past);
  return { ...asLogged(log), links, heads: mergedHeads(log, past, links), whole: true };
}

/** The log and the history as one, up to the card as it reads now. waiting: the records the log alone gives no PR. */
export function recovered(log: PrLog, past: PrHistory, card: CardState, waiting: RecordStamp[]): PrTimeline {
  const merged = mergedLinks(log, past), ended = endingAt(card, log, merged, {});
  const known = { ...log, links: withGaps(ended, past, waiting), heads: mergedHeads(log, past, merged), whole: true };
  return withNewList(known, log, card, elsewhere(listOwnerIn(log, card, past), card));
}

/** The same while the history cannot be read: only the log tells what waits, for a link and for a commit named now alike. */
export function recoveredAlone(log: PrLog, card: CardState): PrTimeline {
  const waits = waitsAt(card.version, log);
  const heads = headsAt(log.heads, card.pr, waits), links = endingAt(card, log, log.links, { gap: true });
  // What is left waiting is proven to, at the card's version: seen by the log, or a file list only the card shows.
  const seen = (t: PrTimeline) => (headsWait(t.heads) ? { ...t, seen: card.version } : t);
  return seen(withNewList({ ...log, links, heads, whole: false }, log, card, elsewhere(listOwnerAlone(log, card, waits), card)));
}

// ---------- whose the file list is ----------

const elsewhere = (owner: string | undefined, card: CardState) => (owner && !samePr(owner, card.pr) ? owner : undefined);

/** Did the log only guess whose this commit is, where the history knows? One named without a PR went to the PR the history
 *  tells. And a log written while the history could not be read could only take a file list it found on the card for new work
 *  of no PR: that is told by its commit, as the log has the version it was found at, not the one it was made at. */
const isOverruled = (h: LatestHead, log: PrLog, past: PrHistory) => past.namings.some((n) => n.sha === h.sha && n.source === h.source
  && ((!n.pr && n.version === h.version) || (!log.whole && h.source === 'touches_sha' && n.version <= h.version)));
const trustedHeads = (log: PrLog, past: PrHistory) => log.heads.filter((h) => !isPlaced(h) || !isOverruled(h, log, past));

/** The PR the card's file list is of, by both. */
function listOwnerIn(log: PrLog, card: CardState, past: PrHistory): string | undefined {
  if (!past.last) return listOwner(log, card.sha); // no stored version holds the card: its list is not committed yet
  if (!card.sha || !past.listed || past.last.sha !== card.sha) return undefined;
  const { pr, version } = past.listed;
  // The board may list the same head for the next PR, which the card file does not show.
  const again = trustedHeads(log, past).findLast((h) => isPlaced(h) && h.source === 'touches_sha' && h.version > version && sameSha(h.sha, card.sha))?.pr;
  if (again) return again;
  // Nor does a cut-off history tell whose the list it begins with was.
  const beginsWithIt = !!past.begins && isHead(past.begins, pr, card.sha) && version === past.links[0].version;
  return (beginsWithIt && listOwner(log, card.sha)) || pr;
}

/** The PR the card's file list is of, by the log alone. waits: whether what the log holds without a PR provably still waits. */
function listOwnerAlone(log: PrLog, card: CardState, waits: boolean): string | undefined {
  if (!card.sha) return undefined;
  const owner = listOwner(log, card.sha), lastPr = log.links.at(-1)?.pr;
  // One first seen once the last PR the log knows was unlinked or replaced by hand may be that PR's.
  const mayBeLastPrs = owner === undefined && !!lastPr && !samePr(lastPr, card.pr);
  return !waits && (owner === '' || mayBeLastPrs) ? UNKNOWN_PR : owner;
}

/** With the card's file list as its PR's newest commit, when the log is known to lack it and nothing else names it: it is
 *  newer than all the log does, also where no stored version places it. */
function withNewList(known: PrLog, log: PrLog, card: CardState, otherList: string | undefined): PrTimeline {
  const { list: _stored, ...t } = known, tracked = log.links.length > 0 && (log.whole || !!log.list);
  const isNew = !!card.sha && !otherList && tracked && !knowsList(log, card) && !t.heads.some((h) => isPlaced(h) && isHead(h, card.pr, card.sha));
  return { ...t, otherList, heads: isNew ? headNamed(t.heads, { pr: card.pr, sha: card.sha, source: 'touches_sha', version: card.version }) : t.heads };
}

// ---------- links ----------

/** Both lists of links as one, by version; within one version the log's own come first, as it was written before a later edit.
 *  A gap stays where the stored versions do not reach back to the log's end. */
function mergedLinks(log: PrLog, past: PrHistory): PrLink[] {
  const from = past.whole ? 0 : past.links[0].version;
  const isSame = (a: PrLink) => (b: PrLink) => a.version === b.version && samePr(a.pr, b.pr);
  const isClosed = (l: PrLink, i: number) => l.gap && i > 0 && (past.whole || from < log.links[i - 1].version);
  const own = log.links.map((l, i) => (isClosed(l, i) ? { version: l.version, pr: l.pr } : l));
  const startsLate = own.length > 0 && from > own.at(-1)!.version;
  const stored = past.links.map((l, i) => ((startsLate && i === 0) || own.some((o) => o.gap && isSame(l)(o)) ? { ...l, gap: true as const } : l));
  return distinctLinks([...own.filter((l) => !stored.some(isSame(l))), ...stored].sort((a, b) => a.version - b.version));
}

/** The links up to the card as it is. gap: whether what came between them and it is unknown. */
function endingAt(card: CardState, log: PrLog, links: PrLink[], gap: { gap?: true }): PrLink[] {
  const known = links.filter((l) => l.version <= card.version); // later ones are from a file that was put back since
  // A link no stored version holds is not committed yet. Without a PR, one linked for a moment may be missing too.
  const ends = known.length > 0 && samePr(known.at(-1)!.pr, card.pr) && !(gap.gap && !card.pr);
  return !log.links.length || ends ? known : [...known, { version: card.version, pr: card.pr, ...gap }];
}

/** With a gap after each waiting record the history does not place: one cut off since hides what came after it. */
function withGaps(links: PrLink[], past: PrHistory, waiting: RecordStamp[]): PrLink[] {
  for (const r of waiting) {
    const version = parseOptionalVersion(r.card_version);
    if (version === null || past.places.get(keyOf(r)) || links.some((l) => l.gap && l.version === version)) continue;
    const k = links.findLastIndex((l) => l.version <= version && !l.pr);
    if (k >= 0) links = links.toSpliced(k + 1, 0, { version, pr: '', gap: true });
  }
  return links;
}

// ---------- commits ----------

/** Both lists of commits as one, in the order they were named. */
function mergedHeads(log: PrLog, past: PrHistory, links: PrLink[]): PrHead[] {
  const own = trustedHeads(log, past).flatMap((h) => { const pr = h.pr || takerOf(h, past, links); return pr === null ? [] : [{ ...h, pr }]; });
  const isIn = (heads: PrHead[], h: PrHead) => heads.some((o) => isPlaced(o) && isHead(o, h.pr, h.sha));
  // A file list the log knows to be left behind by another PR.
  const isLeftBehind = (h: LatestHead) => {
    const owner = h.source === 'touches_sha' && listOwner(log, h.sha);
    return !!owner && h.version >= log.links.at(-1)!.version && !samePr(owner, h.pr);
  };
  // The version a cut-off history begins at only says that its head was named by then, not when, nor whose list it was.
  const isBeginning = (h: PrHead): h is LatestHead => !!past.begins && isPlaced(h) && isHead(past.begins, h.pr, h.sha);
  const stored = past.heads.filter((h) => !isBeginning(h) || !(isIn(own, h) || isLeftBehind(h)));
  return inOrder(own, stored).reduce(headNamed, []);
}

/** The PR that took a commit named without one, which the log may not have seen: '' while it waits, null when unknown, and
 *  then it is no PR's. Where the history does not hold it, the log's versions tell, unless the card had no PR more than once
 *  at that one. */
function takerOf(h: PrHead, past: PrHistory, links: PrLink[]): string | null {
  if (!isPlaced(h)) return links.at(-1)?.pr ? null : '';
  return past.whole || sameVersion(links, h.version, true) ? null : prAt(links, h.version, true);
}

/** The log's own commits set among the stored ones. Within its version one comes after those the log had before it, and
 *  before any the log never saw. */
function inOrder(own: PrHead[], stored: PrHead[]): PrHead[] {
  const isSame = (a: PrHead) => (b: PrHead) => isPlaced(a) && isPlaced(b) && a.version === b.version && a.source === b.source && a.sha === b.sha;
  const all = [...own.filter((h) => !isPlaced(h) && !stored.some((s) => isHead(s, h.pr, h.sha))), ...stored];
  for (const [i, h] of own.entries()) {
    if (!isPlaced(h) || stored.some(isSame(h))) continue;
    const later = all.findIndex((s) => isPlaced(s) && (s.version > h.version || (s.version === h.version && !own.slice(0, i).some(isSame(s)))));
    all.splice(later < 0 ? all.length : later, 0, h);
  }
  return all;
}
