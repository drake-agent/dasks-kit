// Which PR a review or an evidence bundle was made for: the one linked when it was recorded, or the first one linked after.
// A record made with a PR linked is stamped with it. For one made without, the board logs the card's PR links from then on
// in data/pr-links/<goal>/<slug>.json, committed with the write that changes them. The same file keeps the commits each PR
// was at: a review that read one the PR has left tells nothing about its latest.
//
// The log misses what is older than it, and what was changed outside the board (a commit of the card file). Every reader and
// writer goes through reconciled(): a log that is whole and ends at what the card says now is used as it is, without git;
// any other is merged with the card's stored versions (pr-history.ts), and the next write of the card keeps the result.
// What neither proves stays unknown (null); nobody guesses.
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { cardFile, parseOptionalVersion, sameSha, versionOf } from './handoff-values.ts';
import {
  bundleKey, cardIn, distinctLinks, endsAt, hasRecords, headNamed, headsLinked, isHead, isPlaced, prHistory, type PrHead, type PrHistory, type PrLink, type StoredCard,
} from './pr-history.ts';
import { cardPr, samePr } from './pr-status.ts';
import { type CommitRef, type LatestHead } from './handoff-types.ts';
import { type Task } from './schema.ts';

/** The PR a record was made on, stamped by the board: the card's link then, '' when it had none. */
export interface PrStamp { card_pr: string }
export const prStamp = (t: Pick<Task, 'pr'>): PrStamp => ({ card_pr: t.pr?.trim() ?? '' });

/** links: the card's PRs in order. heads: the commits each was at, the latest named last. whole: nothing older is missing, as
 *  the card was created with its log or its stored versions were taken in. seen: the card's version when last logged, kept
 *  while the card is open (isOpen). listed: the head its file list named then, undefined in format 1. */
interface PrLog { links: PrLink[]; heads: PrHead[]; whole: boolean; seen?: number; listed?: string }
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
      return { links: log.links, heads, whole, seen: parseOptionalVersion(log.seen) ?? undefined, listed: log.v === 2 ? String(log.listed ?? '') : undefined };
    }
  } catch { /* none yet */ }
  return { links: [], heads: [], whole: false };
}
const logFile = (id: string, { links, heads, whole, seen, listed }: PrLog) =>
  ({ rel: logPath(id), content: JSON.stringify({ v: 2, card: id, ...(whole ? { whole } : {}), ...(seen !== undefined ? { seen } : {}), ...(listed ? { listed } : {}), links, heads }, null, 1) + '\n' });

const prName = (t: Task) => cardPr(t.pr) ?? t.pr?.trim() ?? '';
const stateOf = (t: Task): StoredCard => ({ version: versionOf(t), pr: prName(t), sha: t.touches_sha?.trim() ?? '' });
const listsHead = (log: PrLog, card: StoredCard) => (log.listed !== undefined ? log.listed === card.sha : log.heads.some((h) => isHead(h, card.pr, card.sha)));
/** Would a change of the card file by hand matter even when it was undone since? A PR linked for a moment takes the records of
 *  a card without one; a file list changed and put back names its head again, after the checks that moved the PR on. */
function isOpen(root: string, id: string, { heads }: Pick<PrLog, 'heads'>, card: StoredCard): boolean {
  if (!card.pr) return hasRecords(root, id);
  const head = card.sha ? heads.findLast((h) => samePr(h.pr, card.pr)) : undefined;
  return !!head && !sameSha(head.sha, card.sha);
}
const isCurrent = (root: string, id: string, log: PrLog, card: StoredCard) =>
  log.links.length > 0 && endsAt({ pr: log.links.at(-1)!.pr, seen: log.seen }, listsHead(log, card), card, () => isOpen(root, id, log, card));

/** Both lists of links as one, by version; within one version the log's own come first, as it was written before a later edit.
 *  A gap stays where the stored versions do not reach back to the log's end. */
function mergedLinks(log: PrLog, past: PrHistory): PrLink[] {
  const from = past.whole ? 0 : past.links[0].version;
  const own = log.links.map((l, i) => (l.gap && i > 0 && (past.whole || from < log.links[i - 1].version) ? { version: l.version, pr: l.pr } : l));
  const same = (a: PrLink) => (b: PrLink) => a.version === b.version && samePr(a.pr, b.pr);
  const cut = own.length > 0 && from > Math.max(own.at(-1)!.version, log.seen ?? 0);
  const stored = past.links.map((l, i) => ((cut && i === 0) || own.some((o) => o.gap && same(l)(o)) ? { ...l, gap: true as const } : l));
  return distinctLinks([...own.filter((l) => !stored.some(same(l))), ...stored].sort((a, b) => a.version - b.version));
}

/** Both lists of commits as one, in the order they were named. */
function mergedHeads(log: PrLog, past: PrHistory, links: PrLink[]): PrHead[] {
  // Work without a PR went with the next one linked, which the log may not have seen; when that is unknown it is no PR's.
  const own = log.heads.flatMap((h): PrHead[] => {
    if (h.pr) return [h];
    const pr = isPlaced(h) ? prAt(links, h.version, true) : links.at(-1)?.pr ? null : '';
    return pr === null ? [] : [{ ...h, pr }];
  });
  // The version a cut-off history begins at only says that the head was named by then.
  const stored = past.heads.filter((h) => past.whole || !isPlaced(h) || h.version !== past.links[0].version || !own.some((o) => isPlaced(o) && isHead(o, h.pr, h.sha)));
  const all = [...own.filter((h) => !isPlaced(h) && !stored.some((s) => isHead(s, h.pr, h.sha))), ...stored];
  for (const h of own) {
    if (!isPlaced(h) || stored.some((s) => isPlaced(s) && s.version === h.version && s.source === h.source && s.sha === h.sha)) continue;
    const later = all.findIndex((s) => isPlaced(s) && s.version > h.version);
    all.splice(later < 0 ? all.length : later, 0, h);
  }
  return all.reduce(headNamed, []);
}

/** The log made to say all that is known of a card that now reads `card`. pending: the log is of a write in progress, already
 *  ahead of the stored card. recheck: read the stored versions whatever the log says. */
function reconciled(root: string, id: string, log: PrLog, card: StoredCard, { pending = false, recheck = false } = {}): PrLog {
  const current = pending || (!recheck && isCurrent(root, id, log, card));
  if (log.whole && current) return log;
  const read = prHistory(root, id, card, { ...(log.links.length ? { log: JSON.stringify(log), exact: !current } : {}), fresh: recheck }), past = read?.links.length ? read : null;
  if (current && !past) return log;
  let links = past ? mergedLinks(log, past) : log.links, heads = past ? mergedHeads(log, past, links) : log.heads;
  if (!current) {
    // Entries past the card's own version are from a file that was put back since.
    links = links.filter((l) => l.version <= card.version);
    // A link no stored version holds is not committed yet. When they cannot be read, what came between is unknown.
    if (log.links.length && (!links.length || !samePr(links.at(-1)!.pr, card.pr) || (!past && !card.pr)))
      links = [...links, { version: card.version, pr: card.pr, ...(past ? {} : { gap: true as const }) }];
    // A file list the log does not know is newer than all it does, also where no stored version places it.
    if (card.sha && log.links.length && (log.whole || log.listed !== undefined) && !listsHead(log, card) && !heads.some((h) => isPlaced(h) && isHead(h, card.pr, card.sha)))
      heads = headNamed(heads, { pr: card.pr, sha: card.sha, source: 'touches_sha', version: card.version });
  }
  return { ...log, links, heads, whole: !!past };
}

function storedRecords(root: string, id: string): { checks: RecordStamp | null; reviews: RecordStamp[] } {
  const read = (dir: string, ext: string) => { try { return boardFiles.readFileSync(path.join(root, cardFile(dir, id, ext)), 'utf8'); } catch { return ''; } };
  const parse = (text: string): RecordStamp[] => { try { const r = JSON.parse(text); return r && typeof r === 'object' ? [r] : []; } catch { return []; } };
  return { checks: parse(read('evidence', 'json'))[0] ?? null, reviews: read('review-runs', 'jsonl').split('\n').flatMap(parse) };
}
/** The records of a card without a PR that go with the next one linked, as far as the log tells. */
function waitingRecords(root: string, id: string, { links }: PrLog): RecordStamp[] {
  const { checks, reviews } = storedRecords(root, id);
  return [...(checks ? [checks] : []), ...reviews].filter((r) => {
    const version = parseOptionalVersion(r.card_version), unlinked = r.card_pr === '';
    return !(typeof r.card_pr === 'string' && r.card_pr.trim()) && (version === null || sameVersion(links, version, unlinked) || !prAt(links, version, unlinked));
  });
}
/** The log of a card without a PR right before one is linked. That link takes the waiting records for good, and a change by hand
 *  that kept the card's version shows in the stored versions only: they are read once here, and a record they do not place is
 *  of no known PR. */
function beforeFirstLink(root: string, id: string, stored: PrLog, now: StoredCard): PrLog {
  const waiting = waitingRecords(root, id, stored);
  const log = reconciled(root, id, stored, now, { recheck: waiting.length > 0 });
  if (!log.links.length || log.links.at(-1)!.gap || waiting.every((r) => { const key = keyOf(r); return !!prHistory(root, id, now, { record: key })?.places.get(key); })) return log;
  return { ...log, links: [...log.links, { version: now.version, pr: '', gap: true }] };
}

/** The commits the card's PR was at, in no known order, as its file list and last checks name them: those not in the log yet. */
function headsBefore(root: string, card: Task, log: PrLog): PrHead[] {
  const pr = prName(card), out: PrHead[] = [];
  const add = (sha: unknown, ofPr: () => boolean) => { if (typeof sha === 'string' && sha && ![...log.heads, ...out].some((h) => isHead(h, pr, sha)) && ofPr()) out.push({ pr, sha }); };
  const { checks } = storedRecords(root, card.id);
  add(checks?.ci_sha, () => { const of = originIn(root, card.id, log, stateOf(card))(checks!).made_for; return of !== null && samePr(of, pr); });
  add(card.touches_sha, () => true);
  return out;
}

/** The log a card is created with: whole from the start, so nothing is looked up while only the board changes the card. */
export const newPrLog = (t: Task) => logFile(t.id, { links: [{ version: versionOf(t), pr: prName(t) }], heads: [], whole: true });

/** The PR log to commit with a write: `next`, the card after it when the write changes the card; `head`, the commit it names
 *  for the PR, and `at`, when its checks ran; `standing`, the commit the card before is proven to be at, asked when it leaves
 *  a PR this log never placed. None when the log already says so. The card before counts too: it starts the log, and what
 *  was changed outside the board since the last write is taken in. */
export function prLogFile(root: string, card: Task, { next = card, head = '', at, standing = () => null }: { next?: Task; head?: string; at?: string; standing?: () => CommitRef | null } = {}): { rel: string; content: string }[] {
  const id = card.id, stored = readLog(root, id), now = stateOf(card), after = stateOf(next), was = now.pr, pr = after.pr, leaves = !samePr(was, pr);
  // Any other write only keeps up the version, while the card is open, and takes in a change made outside the board.
  if (next !== card && !head && !leaves && now.sha === after.sha && !isOpen(root, id, stored, after) && (!stored.links.length || isCurrent(root, id, stored, now))) return [];
  const old = !was && pr ? beforeFirstLink(root, id, stored, now) : reconciled(root, id, stored, now);
  const links = distinctLinks([...old.links, { version: now.version, pr: was }, { version: after.version, pr }]);
  let heads = head || leaves ? [...headsBefore(root, card, old), ...old.heads] : old.heads;
  const own = heads.filter((h) => samePr(h.pr, was)), stood = leaves && own.length && !own.some(isPlaced) ? standing() : null;
  if (stood) heads = headNamed(heads, { pr: was, ...stood, version: now.version });
  // Work without a PR goes with this one, unless another may have come between.
  if (!was && pr) heads = old.links.at(-1)?.gap ? heads.filter((h) => h.pr) : headsLinked(heads, pr);
  if (head) heads = headNamed(heads, { pr, sha: head, source: next === card ? 'evidence' : 'touches_sha', version: after.version, ...(at ? { at } : {}) });
  const open = (next === card && !pr) || isOpen(root, id, { heads }, after); // the record being written is one too
  const file = logFile(id, { links, heads: heads.slice(-MAX_HEADS), whole: old.whole, seen: open ? after.version : undefined, listed: after.sha });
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
 *  or one of several whose order is unknown. */
export interface RecordOrigin { made_for: string | null; made_before?: number; made_since?: number; left_head?: true }
interface RecordStamp { card_pr?: unknown; card_version?: unknown; pass?: number; head?: string; ci_sha?: unknown; recorded_at?: unknown }

const keyOf = (r: RecordStamp) => r.pass ?? bundleKey(r);

/** Tells the origin of each of the card's records, by its reconciled log. */
function originIn(root: string, id: string, { links, heads }: PrLog, card: StoredCard): (record: RecordStamp) => RecordOrigin {
  const originOf = (record: RecordStamp): RecordOrigin => {
    const stamp = typeof record.card_pr === 'string' ? record.card_pr.trim() : null, version = parseOptionalVersion(record.card_version);
    if (stamp) return { made_for: stamp };
    if (version !== null && !sameVersion(links, version, stamp === '')) return { made_for: prAt(links, version, stamp === '') };
    const key = keyOf(record), place = prHistory(root, id, card, { record: key })?.places.get(key);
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
 *  commit of the card's last PR, null when none was named, or an older record does not tell when. pending: the PR log a
 *  write is about to store (prLogFile). */
export function prFacts(root: string, id: string, cardText: string, pending?: string): { originOf: (record: RecordStamp) => RecordOrigin; head: LatestHead | null } {
  const card = cardIn(cardText || null) ?? { version: 0, pr: '', sha: '' };
  const log = reconciled(root, id, readLog(root, id, pending), card, { pending: pending !== undefined }), pr = log.links.at(-1)?.pr;
  const head = pr === undefined ? undefined : log.heads.findLast((h) => samePr(h.pr, pr));
  return { originOf: originIn(root, id, log, card), head: isPlaced(head) ? head : null };
}
