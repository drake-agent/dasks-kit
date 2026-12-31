// A card's PRs: which PR a review or an evidence bundle was made for, and which commit each PR is at. A review that read a
// commit the PR has left tells nothing about its latest. The one entry for writes (prLogFile) and reads (prFacts).
//
//   ordinary  Every board write stores the answer in the card's PR log (pr-log.ts), so a whole log that ends at what the card
//             says now is used as it is, without git (timeline), but for the last two cases below.
//   recovery  Else the log is completed from the card's stored versions (pr-history.ts, pr-recovery.ts), and the next write
//             that changes the log keeps the result: a card older than its log, or a card file changed outside the board; and,
//             also with a whole log that ends at the card, a write that changes the PR, or a change by hand that may have been
//             undone since and would matter all the same (mayHideAnEdit).
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { type CommitRef, type LatestHead } from './handoff-types.ts';
import { parseOptionalVersion, sameSha } from './handoff-values.ts';
import { historyUnread, prHistory } from './pr-history.ts';
import {
  afterWrite, asLogged, type BoardWrite, type CardState, cardState, createdLog, endsAt, headNamed, headsOf, headsWait, isHead, isPlaced, NO_LOG, otherListOf, parsePrLog, type PrHead, type PrLog, prLogPath, prLogText, type PrTimeline,
} from './pr-log.ts';
import { recovered, recoveredAlone, withHistory } from './pr-recovery.ts';
import { keyOf, linkedAt, linksTell, type RecordStamp, storedRecords, waitingRecords } from './pr-records.ts';
import { cardIn } from './pr-replay.ts';
import { samePr } from './pr-status.ts';
import { type Task } from './schema.ts';
import { boardText } from './write-commit.ts';

/** The log to read by: without it, or when it cannot be read, the card's stored versions tell. */
function storedLog(root: string, id: string): PrLog {
  try { return parsePrLog(id, boardFiles.readFileSync(path.join(root, prLogPath(id)), 'utf8')); } catch { return NO_LOG; }
}

// ---------- the card's PRs as it reads now ----------

/** What is known of the PRs of a card that now reads `card`. leaves: it is about to get another PR, which it may have had by
 *  hand for a moment. */
function timeline(root: string, id: string, log: PrLog, card: CardState, { leaves = false } = {}): PrTimeline {
  if (log.whole && !leaves && endsAt(log, card)) {
    const known = asLogged(log);
    if (!mayHideAnEdit(root, id, known, card)) return known;
  }
  return fromHistory(root, id, log, card);
}

/** The same for the log a write in progress stores, already ahead of the stored card. */
function timelineOfWrite(root: string, id: string, log: PrLog, card: CardState): PrTimeline {
  const past = log.whole ? null : prHistory(root, id, card);
  return past?.links.length ? withHistory(log, past) : asLogged(log);
}

/** The slow way: the log completed with the card's stored versions. */
function fromHistory(root: string, id: string, log: PrLog, card: CardState): PrTimeline {
  const read = (latest: boolean): PrTimeline => {
    const past = prHistory(root, id, card, { latest });
    const known = past?.links.length ? recovered(log, past, card, log.links.length ? waitingRecords(root, id, log.links) : []) : recoveredAlone(log, card);
    return latest && past ? { ...known, seen: card.version } : known;
  };
  if (log.links.length) return read(true);
  // A card from before the log is asked about once, unless what is found leaves it open.
  const known = read(false);
  return mayHideAnEdit(root, id, known, card) ? read(true) : known;
}

/** Could a change of the card file by hand, undone since, still matter? Neither the card nor its version need show it. */
const mayHideAnEdit = (root: string, id: string, known: PrTimeline, card: CardState) => (card.pr ? mayHaveMoved(root, id, known, card) : mayBeTaken(root, id, known, card));

/** Of a card without a PR: one linked for a moment takes the records, the commits and the file list that wait for one. */
function mayBeTaken(root: string, id: string, { links, heads, otherList, seen }: PrTimeline, card: CardState): boolean {
  const listMayBe = !!card.sha && !!otherList && seen !== card.version;
  return listMayBe || headsWait(heads) || waitingRecords(root, id, links).length > 0;
}

/** Of a card on a PR: a file list changed and put back names its head again, after the checks or the review that moved the PR
 *  on to another commit. On a PR without a list of its own, one made and undone leaves the PR at a head that nothing on the
 *  card names. An older log put back by hand lacks the last checks. */
function mayHaveMoved(root: string, id: string, { links, heads, otherList }: PrTimeline, card: CardState): boolean {
  const own = headsOf(heads, card.pr), last = own.at(-1);
  if (!card.sha || otherList || (last && !sameSha(last.sha, card.sha))) return true;
  const { checks, reviews } = storedRecords(root, id);
  if (checks?.ci_sha && samePr(linkedAt(links, checks) ?? '', card.pr) && !holdsChecks(own, checks)) return true;
  const read = reviews.findLast((r) => { const pr = linkedAt(links, r); return pr === null || samePr(pr, card.pr); })?.head;
  return !!read && !sameSha(read, card.sha) && !own.some((h) => sameSha(h.sha, read));
}

/** Does the log hold the commit these checks named, as this record of them or a later file list did? One put back by hand may not. */
const holdsChecks = (own: PrHead[], checks: RecordStamp) => own.some((h) => {
  if (!sameSha(h.sha, String(checks.ci_sha))) return false;
  const version = parseOptionalVersion(checks.card_version);
  if (!isPlaced(h) || version === null) return true; // from before the log told the order
  return h.source === 'evidence' ? h.version === version && h.at === checks.recorded_at : h.version > version;
});

// ---------- writes ----------

/** The log file of a card the board creates. */
export const newPrLog = (t: Task) => ({ rel: prLogPath(t.id), content: prLogText(t.id, createdLog(t)) });

/** What a board write tells the log. next: the card after it, when it changes the card; head: the commit it names for the PR;
 *  at: when the checks it records ran; standing: the commit the card before is proven to be at, asked only when it leaves a PR
 *  this log never placed. */
export interface PrWrite { next?: Task; head?: string; at?: string; standing?: () => CommitRef | null }

/** The PR log to commit with a write; none when the log already says so. The card before the write counts too: it starts the
 *  log, and what was changed outside the board since the last write is taken in. */
export function prLogFile(root: string, card: Task, { next, head, at, standing = () => null }: PrWrite = {}): { rel: string; content: string }[] {
  const id = card.id, before = cardState(card), after = next ? cardState(next) : before, leaves = !samePr(before.pr, after.pr);
  const write: BoardWrite = { before, after, ...(head ? { names: { sha: head, source: next ? 'touches_sha' : 'evidence' } } : {}), ...(at ? { checkedAt: at } : {}) };
  const rel = prLogPath(id), text = boardText(root, rel), stored = parsePrLog(id, text);
  if (next && !write.names && !leaves && before.sha === after.sha && isUpToDate(stored, before)) return [];

  const known = timeline(root, id, stored, before, { leaves });
  // A log that starts on a card without a PR, or goes on from format 1, also notes what waits for one.
  const looksBack = !!write.names || leaves || (!before.pr && !stored.list);
  const log = afterWrite(known, write, looksBack ? headsBefore(root, card, known, leaves ? standing : null) : known.heads);

  const content = prLogText(id, log);
  return text === content ? [] : [{ rel, content }];
}

/** Has a write that changes neither the PR nor a commit nothing to add? Not while the card shows a change made outside the
 *  board. Nor without a PR while commits wait for one or the list is another PR's: there the version moves on, as only what
 *  is seen to have waited until then is still the next PR's after the history is cut off. On a PR every read looks for itself. */
function isUpToDate(log: PrLog, card: CardState): boolean {
  if (!log.links.length) return true; // no log yet: a write that has something to say starts it
  return endsAt(log, card) && (!!card.pr || !(otherListOf(log) || headsWait(log.heads)));
}

/** The card's commits with those only the card itself still names, by its file list and last checks: from before the log, so
 *  in no known order. standing: asked for the order when the card leaves a PR with nothing but such commits. */
function headsBefore(root: string, card: Task, known: PrTimeline, standing: (() => CommitRef | null) | null): PrHead[] {
  const { pr, sha, version } = cardState(card), { checks } = storedRecords(root, card.id);
  const isMissing = (heads: PrHead[], sha: unknown): sha is string => typeof sha === 'string' && !!sha && !heads.some((h) => isHead(h, pr, sha));
  const isOfThisPr = (r: RecordStamp) => { const { made_for } = originIn(root, card.id, known, cardState(card))(r); return made_for !== null && samePr(made_for, pr); };
  const older: PrHead[] = [];
  if (isMissing(known.heads, checks?.ci_sha) && isOfThisPr(checks!)) older.push({ pr, sha: checks!.ci_sha as string });
  if (isMissing([...known.heads, ...older], sha) && !known.otherList) older.push({ pr, sha });
  const heads = [...older, ...known.heads], own = headsOf(heads, pr);
  const stood = standing && own.length && !own.some(isPlaced) ? standing() : null;
  return stood ? headNamed(heads, { pr, ...stood, version }) : heads;
}

// ---------- reads ----------

/** made_for: the PR a record was made for, '' for the next one to be linked, null when unknown. made_before: for a review that
 *  names no card version, that of a card change known to come after it; made_since: of the last one before it. left_head: it read a commit that PR has left,
 *  or one of several whose order is unknown. before_head: it is known to be older than the last naming of the PR's latest commit. */
export interface RecordOrigin { made_for: string | null; made_before?: number; made_since?: number; left_head?: true; before_head?: true }

/** Tells the origin of each of the card's records: by the links, else by where the history has it. */
function originIn(root: string, id: string, { links, heads, checked }: PrTimeline, card: CardState): (record: RecordStamp) => RecordOrigin {
  const originOf = (record: RecordStamp): RecordOrigin => {
    if (linksTell(links, record)) return { made_for: linkedAt(links, record) };
    const key = keyOf(record), place = prHistory(root, id, card, { record: key, checked: record.pass === undefined ? checked : undefined })?.places.get(key);
    if (!place) return { made_for: null };
    // The stored versions end at the card's last link, or just before one not committed yet.
    const made_for = place.pr || (place.next ?? links.at(-1))?.pr || '';
    if (parseOptionalVersion(record.card_version) !== null) return { made_for };
    const before = place.before ?? links.find((l) => l.version > place.since)?.version;
    return { made_for, made_since: place.since, ...(before !== undefined ? { made_before: before } : {}) };
  };
  return (record) => {
    const origin = originOf(record), { head } = record;
    if (!head || origin.made_for === null) return origin;
    const own = headsOf(heads, origin.made_for), left = isPlaced(own.at(-1)) ? own.slice(0, -1) : own;
    return left.some((h) => sameSha(h.sha, head)) ? { ...origin, left_head: true } : origin;
  };
}

/** What the card's PRs tell its handoff. originOf: which PR a record is of. head: the latest commit of the card's last PR,
 *  null when none was named, or an older record does not tell when. other_list: the card's file list is of another PR.
 *  guessed: the stored versions could not be read. */
export interface PrFacts { originOf: (record: RecordStamp) => RecordOrigin; head: LatestHead | null; other_list: boolean; guessed?: true }

/** cardText: the stored card file. pending: the PR log a write is about to store (prLogFile). */
export function prFacts(root: string, id: string, cardText: string, pending?: string): PrFacts {
  const card = cardIn(cardText || null) ?? { version: 0, pr: '', sha: '' };
  const known = pending === undefined ? timeline(root, id, storedLog(root, id), card) : timelineOfWrite(root, id, parsePrLog(id, pending), card);
  const latest = known.links.length ? headsOf(known.heads, known.links.at(-1)!.pr).at(-1) : undefined, head = isPlaced(latest) ? latest : null;
  const originOf = originIn(root, id, known, card);
  const facts: PrFacts = { originOf, head, other_list: !!known.otherList, ...(!known.whole && historyUnread(root) ? { guessed: true } : {}) };
  if (!head || !card.pr || !mayHideAnEdit(root, id, known, card)) return facts;
  // A version does not order a review and a file list put back by hand at that version; the stored order does.
  const isBeforeHead = ({ pass }: RecordStamp) => {
    const named = pass === undefined ? undefined : prHistory(root, id, card, { record: pass })?.places.get(pass)?.named;
    return !!named && sameSha(named, head.sha);
  };
  return { ...facts, originOf: (r) => ({ ...originOf(r), ...(isBeforeHead(r) ? { before_head: true } : {}) }) };
}
