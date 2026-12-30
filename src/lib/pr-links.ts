// Which PR a review or an evidence bundle was made for: the one linked when it was recorded, or the first one linked after.
// A record made with a PR linked is stamped with it. For one made without, the board logs the card's PR links from then on
// in data/pr-links/<goal>/<slug>.json, committed with the write that changes them. The same file keeps the commits each PR
// was at: a review that read one the PR has left tells nothing about its latest.
//
// The log misses what is older than it, and what was changed outside the board (a commit of the card file). Every reader and
// writer goes through reconciled(): a log that is whole and ends at what the card says now is used as it is, without git,
// unless a change undone since would matter (isOpen; to a write that changes the PR it always may); any other is merged with
// the card's stored versions (pr-history.ts), and the next write that changes the log keeps the result. What neither proves stays unknown (null); nobody guesses.
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { cardFile, parseOptionalVersion, sameSha, versionOf } from './handoff-values.ts';
import {
  bundleKey, cardIn, distinctLinks, headNamed, headsAt, headsLinked, historyUnread, isHead, isPlaced, prHistory, type PrHead, type PrHistory, type PrLink, type StoredCard, UNKNOWN_PR, waitsAt,
} from './pr-history.ts';
import { cardPr, samePr } from './pr-status.ts';
import { type CommitRef, type LatestHead } from './handoff-types.ts';
import { type Task } from './schema.ts';

/** The PR a record was made on, stamped by the board: the card's link then, '' when it had none. */
export interface PrStamp { card_pr: string }
export const prStamp = (t: Pick<Task, 'pr'>): PrStamp => ({ card_pr: t.pr?.trim() ?? '' });

/** links: the card's PRs in order. heads: the commits each was at, the latest named last. whole: nothing older is missing, as
 *  the card was created with its log or its stored versions were taken in. listed: the head its file list named then, undefined in format 1.
 *  named: how many writes named a head, each then the last of `heads`: so one that names the same again is in the history too.
 *  checked: the same for the writes that recorded checks, with a commit or without.
 *  listedFor: the PR that list is of, when it is not the card's, or that this is unknown (pr-history.ts): a change of only the link, by hand, leaves the list behind.
 *  seen: with listedFor, or commits that wait for a PR, the card's version up to which every change is taken in: they are proven
 *  to be so until then, also once the history is cut off. */
interface PrLog { links: PrLink[]; heads: PrHead[]; whole: boolean; listed?: string; named?: number; checked?: number; listedFor?: string; seen?: number }
/** The newest heads kept per card. */
const MAX_HEADS = 50;

const logPath = (id: string) => cardFile('pr-links', id, 'json');

function readLog(root: string, id: string, pending?: string): PrLog {
  try {
    const log = JSON.parse(pending ?? boardFiles.readFileSync(path.join(root, logPath(id)), 'utf8'));
    if ((log?.v === 1 || log?.v === 2) && log.card === id && Array.isArray(log.links)) {
      const heads: PrHead[] = Array.isArray(log.heads) ? log.heads : [];
      // Format 1 did not notice changes made outside the board: it is whole only while still as the card's creation wrote it.
      const whole = log.whole === true && (log.v === 2 || (log.links.length === 1 && !heads.length));
      return {
        links: log.links, heads, whole, listed: log.v === 2 ? String(log.listed ?? '') : undefined, named: parseOptionalVersion(log.named) ?? 0, checked: parseOptionalVersion(log.checked) ?? 0,
        seen: parseOptionalVersion(log.seen) ?? undefined, ...(typeof log.listed_for === 'string' && log.listed_for ? { listedFor: log.listed_for } : {}),
      };
    }
  } catch { /* none yet */ }
  return { links: [], heads: [], whole: false };
}
const logFile = (id: string, { links, heads, whole, listed, named, checked, listedFor, seen }: PrLog) =>
  ({ rel: logPath(id), content: JSON.stringify({ v: 2, card: id, ...(whole ? { whole } : {}), ...(listed ? { listed } : {}), ...(listed && listedFor ? { listed_for: listedFor } : {}), ...(seen !== undefined ? { seen } : {}), ...(named ? { named } : {}), ...(checked ? { checked } : {}), links, heads }, null, 1) + '\n' });

const prName = (t: Task) => cardPr(t.pr) ?? t.pr?.trim() ?? '';
const stateOf = (t: Task): StoredCard => ({ version: versionOf(t), pr: prName(t), sha: t.touches_sha?.trim() ?? '' });
const listsHead = (log: PrLog, card: StoredCard) => (log.listed !== undefined ? log.listed === card.sha : log.heads.some((h) => isHead(h, card.pr, card.sha)));
const endsAt = (log: PrLog, card: StoredCard) => log.links.length > 0 && samePr(log.links.at(-1)!.pr, card.pr) && ((!card.sha && !log.listed) || listsHead(log, card));

/** The PR the log says this file list is of: '' for the next one linked, undefined when it ends at another list. */
const loggedFor = (log: PrLog, sha: string) => (sha && log.listed === sha ? log.listedFor ?? log.links.at(-1)?.pr : undefined);
/** The commits of the log but those the stored versions know better: one named without a PR, with the PR it went to since; and,
 *  in a log written while they could not be read, a file list the card showed then, which the log could only guess to be new
 *  and of no PR: it is told by its commit, as the log has the version it was found at, not the one it was made at. */
const trusted = (log: PrLog, past: PrHistory): PrHead[] => log.heads.filter((h) => !isPlaced(h) || !past.namings.some((n) => n.sha === h.sha && n.source === h.source
  && ((!n.pr && n.version === h.version) || (!log.whole && h.source === 'touches_sha' && n.version <= h.version))));
/** The PR the card's file list is of, when it is not the card's own. */
function listedElsewhere(log: PrLog, card: StoredCard, past: PrHistory | null): string | undefined {
  if (!card.sha) return undefined;
  let of = past?.last ? undefined : loggedFor(log, card.sha); // a list no stored version holds is not committed yet, so it is new
  if (past?.listed && past.last?.sha === card.sha) {
    const { pr, version } = past.listed;
    // The board may list the same head for the next PR, which the card file does not show; nor does a cut-off history tell
    // whose the list it begins with was.
    const again = trusted(log, past).findLast((h) => isPlaced(h) && h.source === 'touches_sha' && h.version > version && sameSha(h.sha, card.sha))?.pr;
    of = again || (past.begins && isHead(past.begins, pr, card.sha) && version === past.links[0].version && loggedFor(log, card.sha)) || pr;
  }
  return of && !samePr(of, card.pr) ? of : undefined;
}

function storedRecords(root: string, id: string): { checks: RecordStamp | null; reviews: RecordStamp[] } {
  const read = (dir: string, ext: string) => { try { return boardFiles.readFileSync(path.join(root, cardFile(dir, id, ext)), 'utf8'); } catch { return ''; } };
  const parse = (text: string): RecordStamp[] => { try { const r = JSON.parse(text); return r && typeof r === 'object' ? [r] : []; } catch { return []; } };
  return { checks: parse(read('evidence', 'json'))[0] ?? null, reviews: read('review-runs', 'jsonl').split('\n').flatMap(parse) };
}
/** The PR of a record by its stamp or by these links alone: '' for none yet, null when they do not tell. */
function linkedAt(links: PrLink[], r: RecordStamp): string | null {
  const version = parseOptionalVersion(r.card_version), stamp = stampOf(r);
  return stamp || (version === null || sameVersion(links, version, stamp === '') ? null : prAt(links, version, stamp === ''));
}
/** The card's records these links do not give a PR. */
function waitingRecords(root: string, id: string, links: PrLink[]): RecordStamp[] {
  const { checks, reviews } = storedRecords(root, id);
  return [...(checks ? [checks] : []), ...reviews].filter((r) => !linkedAt(links, r));
}

/** Does the log hold the commit these checks named, as this record of them or a later file list did? One put back by hand may not. */
const holdsChecks = (own: PrHead[], checks: RecordStamp) => own.some((h) => {
  if (!sameSha(h.sha, String(checks.ci_sha))) return false;
  const version = parseOptionalVersion(checks.card_version);
  if (!isPlaced(h) || version === null) return true; // from before the log told the order
  return h.source === 'evidence' ? h.version === version && h.at === checks.recorded_at : h.version > version;
});

/** Would a change of the card file by hand matter even when it was undone since? Neither the card nor its version need show it.
 *  A PR linked for a moment takes the waiting records and commits of a card without one. A file list changed and put back
 *  names its head again, after the checks or the review that moved the PR on to another commit. On a PR without a list of its
 *  own, one made and undone leaves the PR at a head that nothing on the card names. An older log put back by hand lacks the
 *  last checks. */
function isOpen(root: string, id: string, { links, heads, listedFor, seen }: PrLog, card: StoredCard): boolean {
  if (!card.pr) return (!!card.sha && !!listedFor && seen !== card.version) || heads.some((h) => !h.pr) || waitingRecords(root, id, links).length > 0;
  const own = heads.filter((h) => samePr(h.pr, card.pr)), last = own.at(-1);
  if (!card.sha || listedFor || (last && !sameSha(last.sha, card.sha))) return true;
  const { checks, reviews } = storedRecords(root, id);
  if (checks?.ci_sha && samePr(linkedAt(links, checks) ?? '', card.pr) && !holdsChecks(own, checks)) return true;
  const row = reviews.findLast((r) => { const pr = linkedAt(links, r); return pr === null || samePr(pr, card.pr); });
  return !!row?.head && !own.some((h) => sameSha(h.sha, row.head!)) && !sameSha(row.head, card.sha);
}

/** Both lists of links as one, by version; within one version the log's own come first, as it was written before a later edit.
 *  A gap stays where the stored versions do not reach back to the log's end. */
function mergedLinks(log: PrLog, past: PrHistory): PrLink[] {
  const from = past.whole ? 0 : past.links[0].version;
  const own = log.links.map((l, i) => (l.gap && i > 0 && (past.whole || from < log.links[i - 1].version) ? { version: l.version, pr: l.pr } : l));
  const same = (a: PrLink) => (b: PrLink) => a.version === b.version && samePr(a.pr, b.pr);
  const cut = own.length > 0 && from > own.at(-1)!.version;
  const stored = past.links.map((l, i) => ((cut && i === 0) || own.some((o) => o.gap && same(l)(o)) ? { ...l, gap: true as const } : l));
  return distinctLinks([...own.filter((l) => !stored.some(same(l))), ...stored].sort((a, b) => a.version - b.version));
}

/** Both lists of commits as one, in the order they were named. */
function mergedHeads(log: PrLog, past: PrHistory, links: PrLink[]): PrHead[] {
  // Work without a PR went with the next one linked, which the log may not have seen; when that is unknown it is no PR's.
  // When the stored versions do not hold it, the log's versions tell, unless the card had no PR more than once at that one.
  const own = trusted(log, past).flatMap((h): PrHead[] => {
    if (h.pr) return [h];
    if (isPlaced(h) && (past.whole || sameVersion(links, h.version, true))) return [];
    const pr = isPlaced(h) ? prAt(links, h.version, true) : links.at(-1)?.pr ? null : '';
    return pr === null ? [] : [{ ...h, pr }];
  });
  // The version a cut-off history begins at only says that its head was named by then.
  // Nor does it tell a file list from one the log knows to be left behind by another PR.
  const leftBehind = (h: LatestHead) => { const of = h.source === 'touches_sha' && loggedFor(log, h.sha); return !!of && h.version >= log.links.at(-1)!.version && !samePr(of, h.pr); };
  const stored = past.heads.filter((h) => !past.begins || !isPlaced(h) || !isHead(past.begins, h.pr, h.sha) || !(own.some((o) => isPlaced(o) && isHead(o, h.pr, h.sha)) || leftBehind(h)));
  const all = [...own.filter((h) => !isPlaced(h) && !stored.some((s) => isHead(s, h.pr, h.sha))), ...stored];
  const same = (a: PrHead) => (b: PrHead) => isPlaced(a) && isPlaced(b) && a.version === b.version && a.source === b.source && a.sha === b.sha;
  for (const [i, h] of own.entries()) {
    if (!isPlaced(h) || stored.some(same(h))) continue;
    // Within its version it comes after those the log had before it, and before any the log never saw.
    const later = all.findIndex((s) => isPlaced(s) && (s.version > h.version || (s.version === h.version && !own.slice(0, i).some(same(s)))));
    all.splice(later < 0 ? all.length : later, 0, h);
  }
  return all.reduce(headNamed, []);
}

/** The log made to say all that is known of a card that now reads `card`. pending: the log is of a write in progress, already
 *  ahead of the stored card. leaves: the card is about to get another PR, which it may have had by hand for a moment. */
function reconciled(root: string, id: string, log: PrLog, card: StoredCard, { pending = false, leaves = false } = {}): PrLog {
  // A log written while the stored versions could not be read is never current: its end may be a guess.
  const current = pending || (log.whole && !leaves && endsAt(log, card) && !isOpen(root, id, log, card));
  if (log.whole && current) return log;
  // A card from before the log is asked about once, unless what is found leaves it open.
  const taken = (latest: boolean): PrLog => {
    const past = prHistory(root, id, card, { latest }), all = completed(root, id, log, card, current, past);
    return latest && past ? { ...all, seen: card.version } : all;
  };
  const latest = !current && log.links.length > 0, all = taken(latest);
  return latest || current || !isOpen(root, id, all, card) ? all : taken(true);
}

/** The log with what the stored versions add. current: it ends at the card as it is, so nothing is missing at its end. */
function completed(root: string, id: string, log: PrLog, card: StoredCard, current: boolean, read: PrHistory | null): PrLog {
  const past = read?.links.length ? read : null;
  if (current && !past) return log;
  // While the stored versions cannot be read, only the log tells what waits: for a read, a link and a commit named now alike.
  // A file list first seen once the last PR the log knows was unlinked or replaced by hand may be that PR's.
  const end = log.links.at(-1), waits = !past && waitsAt(card.version, { ...log, end }), of = loggedFor(log, card.sha);
  const unproven = !past && !waits && !!card.sha && (of === '' || (of === undefined && !!end?.pr && !samePr(end.pr, card.pr)));
  const listedFor = current && log.listed !== undefined ? log.listedFor : unproven ? UNKNOWN_PR : listedElsewhere(log, card, past);
  let links = past ? mergedLinks(log, past) : log.links, heads = past ? mergedHeads(log, past, links) : headsAt(log.heads, card.pr, waits);
  if (!current) {
    // Entries past the card's own version are from a file that was put back since.
    links = links.filter((l) => l.version <= card.version);
    // A link no stored version holds is not committed yet. When they cannot be read, what came between is unknown.
    if (log.links.length && (!links.length || !samePr(links.at(-1)!.pr, card.pr) || (!past && !card.pr)))
      links = [...links, { version: card.version, pr: card.pr, ...(past ? {} : { gap: true as const }) }];
    // So is what came after a waiting record they do not place: a history cut off since hides it.
    if (past && log.links.length) for (const r of waitingRecords(root, id, log.links)) {
      const version = parseOptionalVersion(r.card_version);
      if (version === null || past.places.get(keyOf(r)) || links.some((l) => l.gap && l.version === version)) continue;
      const k = links.findLastIndex((l) => l.version <= version && !l.pr);
      if (k >= 0) links = links.toSpliced(k + 1, 0, { version, pr: '', gap: true });
    }
    // A file list the log does not know is newer than all it does, also where no stored version places it.
    if (card.sha && !listedFor && log.links.length && (log.whole || log.listed !== undefined) && !listsHead(log, card) && !heads.some((h) => isPlaced(h) && isHead(h, card.pr, card.sha)))
      heads = headNamed(heads, { pr: card.pr, sha: card.sha, source: 'touches_sha', version: card.version });
  }
  // What is left waiting without them is proven to, at the card's version: seen by the log, or a file list only the card shows.
  return { ...log, links, heads, whole: !!past, listedFor, ...(!past && heads.some((h) => !h.pr) ? { seen: card.version } : {}) };
}

/** The commits the card's PR was at, in no known order, as its file list and last checks name them: those not in the log yet. */
function headsBefore(root: string, card: Task, log: PrLog): PrHead[] {
  const pr = prName(card), out: PrHead[] = [];
  const add = (sha: unknown, ofPr: () => boolean) => { if (typeof sha === 'string' && sha && ![...log.heads, ...out].some((h) => isHead(h, pr, sha)) && ofPr()) out.push({ pr, sha }); };
  const { checks } = storedRecords(root, card.id);
  add(checks?.ci_sha, () => { const of = originIn(root, card.id, log, stateOf(card))(checks!).made_for; return of !== null && samePr(of, pr); });
  add(card.touches_sha, () => !log.listedFor);
  return out;
}

/** The log a card is created with: whole from the start, so nothing is looked up while only the board changes the card. */
export const newPrLog = (t: Task) => logFile(t.id, { links: [{ version: versionOf(t), pr: prName(t) }], heads: [], whole: true });

/** The PR log to commit with a write: `next`, the card after it when the write changes the card; `head`, the commit it names
 *  for the PR, and `at`, when the checks it records ran; `standing`, the commit the card before is proven to be at, asked when it leaves
 *  a PR this log never placed. None when the log already says so. The card before counts too: it starts the log, and what
 *  was changed outside the board since the last write is taken in. */
export function prLogFile(root: string, card: Task, { next = card, head = '', at, standing = () => null }: { next?: Task; head?: string; at?: string; standing?: () => CommitRef | null } = {}): { rel: string; content: string }[] {
  const id = card.id, stored = readLog(root, id), now = stateOf(card), after = stateOf(next), was = now.pr, pr = after.pr, leaves = !samePr(was, pr);
  // Any other write changes nothing the log keeps, unless the card shows a change made outside the board.
  // A card without a PR needs its version moved on, while commits wait for one or its list is another PR's: only what is seen
  // to have waited until then is still the next PR's after the history is cut off. On a PR every read looks for itself.
  if (next !== card && !head && !leaves && now.sha === after.sha && (!stored.links.length || (endsAt(stored, now) && (!!was || (!stored.listedFor && stored.heads.every((h) => h.pr)))))) return [];
  const old = reconciled(root, id, stored, now, { leaves });
  const links = distinctLinks([...old.links, { version: now.version, pr: was }, { version: after.version, pr }]);
  // A log that starts on a card without a PR, or goes on from format 1, also notes what waits for one.
  let heads = head || leaves || (!was && stored.listed === undefined) ? [...headsBefore(root, card, old), ...old.heads] : old.heads;
  const own = heads.filter((h) => samePr(h.pr, was)), stood = leaves && own.length && !own.some(isPlaced) ? standing() : null;
  if (stood) heads = headNamed(heads, { pr: was, ...stood, version: now.version });
  // Work without a PR goes with this one: only what is proven to wait is left.
  if (!was && pr) heads = headsLinked(heads, pr);
  if (head) heads = headNamed(heads, { pr, sha: head, source: next === card ? 'evidence' : 'touches_sha', version: after.version, ...(at ? { at } : {}) });
  const kept = after.sha === now.sha && !(head && next !== card) ? old.listedFor ?? was : pr; // whose the file list is after this write
  // A commit named now, with none waiting before it, waits as of this write, whatever is unknown of the time before.
  // What was seen to wait at the card's version still does after the board's own write, also when the history cannot be read now.
  const first = !pr && heads.some((h) => !h.pr) && old.heads.every((h) => h.pr), seen = first || old.seen === now.version ? after.version : old.seen;
  const elsewhere = !!after.sha && !!kept && !samePr(kept, pr);
  const file = logFile(id, { links, heads: heads.slice(-MAX_HEADS), whole: old.whole, listed: after.sha, named: (stored.named ?? 0) + (head ? 1 : 0), checked: (stored.checked ?? 0) + (at ? 1 : 0),
    ...(elsewhere ? { listedFor: kept } : {}), ...(elsewhere || (!pr && heads.some((h) => !h.pr)) ? { seen } : {}) });
  try { if (boardFiles.readFileSync(path.join(root, file.rel), 'utf8') === file.content) return []; } catch { /* none yet */ }
  return [file];
}

/** The PR for a record made at this card version: '' when none was linked yet, null when that is unknown. unlinked: the card
 *  is known to have had no PR then, which tells it from an edit that kept the version. */
function prAt(links: PrLink[], version: number, unlinked = false): string | null {
  const k = links.findLastIndex((l) => l.version <= version && !(unlinked && l.pr));
  if (k < 0 || (unlinked && links.slice(k + 1).some((l) => l.version < version))) return null;
  if (links[k].pr) return links[k].pr;
  const next = links.slice(k + 1).find((l) => l.pr || l.gap);
  return !next ? '' : next.gap ? null : next.pr;
}

/** Does the version alone not tell which link a record of it was made on? A change of the card file by hand may keep the version,
 *  so a record that names no PR may be older than a link made at its version, and one made without a PR may be of any of the
 *  times the card had none at it. Only the order they were stored in tells. */
function sameVersion(links: PrLink[], version: number, unlinked: boolean): boolean {
  const at = links.filter((l) => l.version === version), linked = at.findIndex((l) => l.pr);
  if (at.some((l) => l.gap)) return true;
  return unlinked ? linked >= 0 && at.slice(linked).some((l) => !l.pr) : at.length > 0;
}

/** made_for: the PR a record was made for, '' for the next one to be linked, null when unknown. made_before: for a review that
 *  names no card version, that of a card change known to come after it; made_since: of the last one before it. left_head: it read a commit that PR has left,
 *  or one of several whose order is unknown. before_head: it is known to be older than the last naming of the PR's latest commit. */
export interface RecordOrigin { made_for: string | null; made_before?: number; made_since?: number; left_head?: true; before_head?: true }
interface RecordStamp { card_pr?: unknown; card_version?: unknown; pass?: number; head?: string; ci_sha?: unknown; recorded_at?: unknown }

/** The PR a record is stamped with, '' for none then, null when it has no stamp. */
const stampOf = (r: RecordStamp) => (typeof r.card_pr === 'string' ? r.card_pr.trim() : null);
const keyOf = (r: RecordStamp) => r.pass ?? bundleKey(r);

/** Tells the origin of each of the card's records, by its reconciled log. */
function originIn(root: string, id: string, { links, heads, checked }: PrLog, card: StoredCard): (record: RecordStamp) => RecordOrigin {
  const originOf = (record: RecordStamp): RecordOrigin => {
    const version = parseOptionalVersion(record.card_version);
    if (stampOf(record) || (version !== null && !sameVersion(links, version, stampOf(record) === ''))) return { made_for: linkedAt(links, record) };
    const key = keyOf(record), place = prHistory(root, id, card, { record: key, checked: record.pass === undefined ? checked ?? 0 : undefined })?.places.get(key);
    if (!place) return { made_for: null };
    // The stored versions end at the card's last link, or just before one not committed yet.
    const made_for = place.pr || (place.next ?? links.at(-1))?.pr || '';
    if (version !== null) return { made_for };
    const before = place.before ?? links.find((l) => l.version > place.since)?.version;
    return { made_for, made_since: place.since, ...(before !== undefined ? { made_before: before } : {}) };
  };
  return (record) => {
    const origin = originOf(record), { head } = record;
    if (!head || origin.made_for === null) return origin;
    const own = heads.filter((h) => samePr(h.pr, origin.made_for));
    return (isPlaced(own.at(-1)) ? own.slice(0, -1) : own).some((h) => sameSha(h.sha, head)) ? { ...origin, left_head: true } : origin;
  };
}

/** What the card's PRs tell its handoff. cardText: the stored card file. originOf: which PR a record is of. head: the latest
 *  commit of the card's last PR, null when none was named, or an older record does not tell when. other_list: the card's file
 *  list is of another PR. guessed: the stored versions could not be read. pending: the PR log a write is about to store (prLogFile). */
export function prFacts(root: string, id: string, cardText: string, pending?: string): { originOf: (record: RecordStamp) => RecordOrigin; head: LatestHead | null; other_list: boolean; guessed?: true } {
  const card = cardIn(cardText || null) ?? { version: 0, pr: '', sha: '' };
  const log = reconciled(root, id, readLog(root, id, pending), card, { pending: pending !== undefined }), pr = log.links.at(-1)?.pr;
  const head = pr === undefined ? undefined : log.heads.findLast((h) => samePr(h.pr, pr));
  const originOf = originIn(root, id, log, card), other_list = !!log.listedFor, guessed = !log.whole && historyUnread(root) ? { guessed: true as const } : {};
  if (!isPlaced(head) || !card.pr || !isOpen(root, id, log, card)) return { originOf, head: isPlaced(head) ? head : null, other_list, ...guessed };
  // A version does not order a review and a file list put back by hand at that version; the stored order does.
  const beforeHead = (r: RecordStamp) => { const named = r.pass === undefined ? undefined : prHistory(root, id, card, { record: r.pass })?.places.get(r.pass)?.named; return !!named && sameSha(named, head.sha); };
  return { originOf: (r) => ({ ...originOf(r), ...(beforeHead(r) ? { before_head: true as const } : {}) }), head, other_list, ...guessed };
}
