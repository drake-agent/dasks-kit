// Which PR a review or an evidence bundle was made for: the one linked when it was recorded, or the first one linked after.
// A record made with a PR linked is stamped with it. For one made without, the board logs the card's PR links from then on
// in data/pr-links/<goal>/<slug>.json, committed with the write that changes them. A record older than both is looked up in
// the card's stored versions (pr-history.ts). What none of them proves stays unknown (null); nobody guesses.
// The same file keeps the commits each PR was at: a review that read one the PR has left tells nothing about its latest.
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { cardFile, parseOptionalVersion, sameSha, versionOf } from './handoff-values.ts';
import { distinctLinks, headNamed, headsLinked, isHead, isPlaced, prHistory, type PrHead, type PrLink } from './pr-history.ts';
import { cardPr, samePr } from './pr-status.ts';
import { type CommitRef, type LatestHead } from './handoff-types.ts';
import { type Task } from './schema.ts';

/** The PR a record was made on, stamped by the board: the card's link then, '' when it had none. */
export interface PrStamp { card_pr: string }
export const prStamp = (t: Pick<Task, 'pr'>): PrStamp => ({ card_pr: t.pr?.trim() ?? '' });

/** links: the card's PRs in order. heads: the commits each was at, the latest named last. whole: nothing older is missing, as
 *  the card was created with its log or its stored versions were taken in. */
interface PrLog { links: PrLink[]; heads: PrHead[]; whole: boolean }
/** The newest heads kept per card. */
const MAX_HEADS = 50;

const logPath = (id: string) => cardFile('pr-links', id, 'json');

function readLog(root: string, id: string, pending?: string): PrLog {
  try {
    const log = JSON.parse(pending ?? boardFiles.readFileSync(path.join(root, logPath(id)), 'utf8'));
    if (log?.v === 1 && log.card === id && Array.isArray(log.links)) return { links: log.links, heads: Array.isArray(log.heads) ? log.heads : [], whole: log.whole === true };
  } catch { /* none yet */ }
  return { links: [], heads: [], whole: false };
}
const logFile = (id: string, { links, heads, whole }: PrLog) => ({ rel: logPath(id), content: JSON.stringify({ v: 1, card: id, ...(whole ? { whole } : {}), links, heads }, null, 1) + '\n' });

/** The log with what the card's stored versions tell from before it began; as it is when they cannot be read. Never looked up
 *  for a card whose log is whole. */
function fullLog(root: string, id: string, log: PrLog): PrLog {
  const past = log.whole ? null : prHistory(root, id);
  if (!past) return log;
  const placed = log.heads.filter(isPlaced), unplaced = log.heads.filter((h) => !isPlaced(h) && !past.heads.some((p) => isHead(p, h.pr, h.sha)));
  return {
    // The log goes on where the stored versions were read, and may begin before their end.
    links: distinctLinks([...past.links.filter((l) => !log.links.length || l.version < log.links[0].version), ...log.links]),
    heads: placed.reduce(headNamed, [...unplaced, ...past.heads]), whole: true,
  };
}

const prName = (t: Task) => cardPr(t.pr) ?? t.pr?.trim() ?? '';

/** The commits the card's PR was at, in no known order, as its file list and last checks name them: those not in the log yet. */
function headsBefore(root: string, card: Task, heads: PrHead[]): PrHead[] {
  const pr = prName(card), out: PrHead[] = [];
  const add = (sha: unknown, ofPr: () => boolean) => { if (typeof sha === 'string' && sha && ![...heads, ...out].some((h) => isHead(h, pr, sha)) && ofPr()) out.push({ pr, sha }); };
  let checks: { ci_sha?: unknown; card_pr?: unknown; card_version?: unknown } | null = null;
  try { checks = JSON.parse(boardFiles.readFileSync(path.join(root, cardFile('evidence', card.id, 'json')), 'utf8')); } catch { /* none yet */ }
  add(checks?.ci_sha, () => { const of = prResolver(root, card.id)(checks!).made_for; return of !== null && samePr(of, pr); });
  add(card.touches_sha, () => true);
  return out;
}

/** The latest commit of the card's last logged PR, or null: none was named, or an older record does not tell when. */
export function latestHead(root: string, id: string, pending?: string): LatestHead | null {
  const { links, heads } = fullLog(root, id, readLog(root, id, pending)), pr = links.at(-1)?.pr;
  const head = pr === undefined ? undefined : heads.findLast((h) => samePr(h.pr, pr));
  return isPlaced(head) ? head : null;
}

/** The log a card is created with: whole from the start, so nothing about it is ever looked up in its stored versions. */
export const newPrLog = (t: Task) => logFile(t.id, { links: [{ version: versionOf(t), pr: prName(t) }], heads: [], whole: true });

/** The PR log to commit with a write: `next`, the card after it when the write changes the card; `head`, the commit it names
 *  for the PR, and `at`, when its checks ran; `standing`, the commit the card before is proven to be at, asked when it leaves
 *  a PR this log never placed. None when the log already says so. The card before counts too: it starts the log, and
 *  catches a link that was edited by hand. */
export function prLogFile(root: string, card: Task, { next = card, head = '', at, standing = () => null }: { next?: Task; head?: string; at?: string; standing?: () => CommitRef | null } = {}): { rel: string; content: string }[] {
  const stored = readLog(root, card.id), old = fullLog(root, card.id, stored), pr = prName(next), was = prName(card), leaves = !samePr(was, pr);
  // Entries past the card's own version are from a file that was put back since.
  const links = distinctLinks([...old.links.filter((l) => l.version <= versionOf(card)), ...[card, next].map((t) => ({ version: versionOf(t), pr: prName(t) }))]);
  let heads = head || leaves ? [...headsBefore(root, card, old.heads), ...old.heads] : old.heads;
  const own = heads.filter((h) => samePr(h.pr, was)), stood = leaves && own.length && !own.some(isPlaced) ? standing() : null;
  if (stood) heads = headNamed(heads, { pr: was, ...stood, version: versionOf(card) });
  if (!was && pr) heads = headsLinked(heads, pr);
  if (head) heads = headNamed(heads, { pr, sha: head, source: next === card ? 'evidence' : 'touches_sha', version: versionOf(next), ...(at ? { at } : {}) });
  heads = heads.slice(-MAX_HEADS);
  const log = { links, heads, whole: old.whole };
  return JSON.stringify(log) === JSON.stringify(stored) ? [] : [logFile(card.id, log)];
}

/** The PR for a record made at this card version: '' when none was linked yet, null when `links` begin later. */
function prAt(links: PrLink[], version: number): string | null {
  const k = links.findLastIndex((l) => l.version <= version);
  return k < 0 ? null : links.slice(k).find((l) => l.pr)?.pr ?? '';
}

/** made_for: the PR a record was made for, '' for the next one to be linked, null when unknown. made_before: for a review that
 *  names no card version, that of a card change known to come after it; made_since: of the last one before it. left_head: it read a commit that PR has left,
 *  or one of several whose order is unknown. */
export interface RecordOrigin { made_for: string | null; made_before?: number; made_since?: number; left_head?: true }

/** Tells the origin of each of the card's records. pending: the PR log a write is about to store (prLogFile). */
export function prResolver(root: string, id: string, pending?: string): (record: { card_pr?: unknown; card_version?: unknown; pass?: number; head?: string }) => RecordOrigin {
  const stored = readLog(root, id, pending), log = stored.links;
  const originOf = (record: { card_pr?: unknown; card_version?: unknown; pass?: number }): RecordOrigin => {
    if (typeof record.card_pr === 'string' && record.card_pr.trim()) return { made_for: record.card_pr };
    const version = parseOptionalVersion(record.card_version);
    if (version !== null && log.length && log[0].version <= version) return { made_for: prAt(log, version) };
    const past = prHistory(root, id);
    if (!past) return { made_for: null };
    const { links } = fullLog(root, id, { ...stored, whole: false });
    if (version !== null) return { made_for: prAt(links, version) };
    const place = past.passes.get(record.pass ?? 0);
    if (!place) return { made_for: null };
    const before = place.before ?? links.find((l) => l.version > place.on)?.version;
    return { made_for: prAt(links, place.on), made_since: place.since, ...(before !== undefined ? { made_before: before } : {}) };
  };
  return (record) => {
    const origin = originOf(record), { head } = record;
    if (!head || origin.made_for === null) return origin;
    const own = fullLog(root, id, stored).heads.filter((h) => samePr(h.pr, origin.made_for));
    return (isPlaced(own.at(-1)) ? own.slice(0, -1) : own).some((h) => sameSha(h.sha, head)) ? { ...origin, left_head: true } : origin;
  };
}
