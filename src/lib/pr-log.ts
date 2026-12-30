// A card's PR log, data/pr-links/<goal>/<slug>.json: the one record of whose its commits and its file list are. Every board
// write that links a PR, names a commit or records checks stores the answer here, in the same commit (afterWrite):
//   links   the PRs the card linked, in order, each from the card version it was linked at
//   heads   the commits, each with the PR it was named for; '' = work without a PR, which goes to the next one linked
//   list    the card's file list and the PR it was listed for
// Most reads and writes need no more than a whole log that ends at what the card says; pr-links.ts tells when the card's
// history is asked all the same. What a log can miss, and how that is found again, is in pr-recovery.ts. This file is the
// format and the rules of a write: no git, no other file.
import { type LatestHead } from './handoff-types.ts';
import { cardFile, parseOptionalVersion, sameSha, versionOf } from './handoff-values.ts';
import { cardPr, samePr } from './pr-status.ts';
import { type Task } from './schema.ts';

/** From this card version on, the card linked this PR ('' = none). gap: links between the one before and this may be missing. */
export interface PrLink { version: number; pr: string; gap?: true }
/** A commit a PR was at, as a write named it: the head of its file list, or the commit its checks ran on, and the card's
 *  version after that write. One whose order among the others is unknown has only its sha. */
export type PrHead = LatestHead | { pr: string; sha: string };
/** What a card says of its PR: the link, and the head its file list names. */
export interface CardState { version: number; pr: string; sha: string }

/** The PR of a file list listed without one, when another PR may have taken it since: it is no PR's own, now or later. */
export const UNKNOWN_PR = 'unknown';
/** The newest heads kept per card. */
const MAX_HEADS = 50;

interface Entries {
  links: PrLink[];
  /** The latest named last. */
  heads: PrHead[];
  /** Nothing older is missing: the card was created with its log, or its stored versions were taken in. */
  whole: boolean;
  /** How many writes named a head, each then the last of `heads`: so one that names the same again is in the history too. */
  named: number;
  /** The same for the writes that recorded checks, with a commit or without. */
  checked: number;
  /** The card's version up to which every change is taken in. Kept only while something still depends on it (afterWrite). */
  seen?: number;
}
/** The log as stored. list: undefined in format 1, which did not keep it; its sha is '' for a card without a file list. */
export interface PrLog extends Entries { list?: { sha: string; pr: string } }
/** What is known of a card's PRs as it reads now. otherList: the PR its file list is of when that is not the card's own, or
 *  UNKNOWN_PR: a change of only the link, by hand, leaves the list behind. */
export interface PrTimeline extends Entries { otherList?: string }

export const NO_LOG: PrLog = { links: [], heads: [], whole: false, named: 0, checked: 0 };

// ---------- the file ----------

export const prLogPath = (id: string) => cardFile('pr-links', id, 'json');

/** The stored log of this card, NO_LOG for none or a text that is no log of it. */
export function parsePrLog(id: string, text: string | null): PrLog {
  try {
    const log = JSON.parse(text ?? 'null');
    if ((log?.v !== 1 && log?.v !== 2) || log.card !== id || !Array.isArray(log.links)) return NO_LOG;
    const links: PrLink[] = log.links, heads: PrHead[] = Array.isArray(log.heads) ? log.heads : [];
    return {
      links, heads,
      // Format 1 did not notice changes made outside the board: it is whole only while still as the card's creation wrote it.
      whole: log.whole === true && (log.v === 2 || (links.length === 1 && !heads.length)),
      named: parseOptionalVersion(log.named) ?? 0, checked: parseOptionalVersion(log.checked) ?? 0, seen: parseOptionalVersion(log.seen) ?? undefined,
      // The file leaves the owner out while it is the PR the card links.
      ...(log.v === 2 ? { list: { sha: String(log.listed ?? ''), pr: String(log.listed_for || links.at(-1)?.pr || '') } } : {}),
    };
  } catch { return NO_LOG; }
}

export function prLogText(id: string, log: PrLog): string {
  const { links, heads, whole, named, checked, seen, list } = log, elsewhere = otherListOf(log);
  return JSON.stringify({
    v: 2, card: id, ...(whole ? { whole } : {}), ...(list?.sha ? { listed: list.sha } : {}), ...(elsewhere ? { listed_for: elsewhere } : {}),
    ...(seen !== undefined ? { seen } : {}), ...(named ? { named } : {}), ...(checked ? { checked } : {}), links, heads,
  }, null, 1) + '\n';
}

// ---------- links and commits ----------

export const cardState = (t: Task): CardState => ({ version: versionOf(t), pr: cardPr(t.pr) ?? t.pr?.trim() ?? '', sha: t.touches_sha?.trim() ?? '' });

export const isPlaced = (h: PrHead | undefined): h is LatestHead => !!h && 'source' in h && 'version' in h;
export const isHead = (h: PrHead, pr: string, sha: string) => samePr(h.pr, pr) && sameSha(h.sha, sha);
export const headsOf = (heads: PrHead[], pr: string) => heads.filter((h) => samePr(h.pr, pr));

/** `links` without the entries that change nothing: a PR sent again, or written another way. */
export function distinctLinks(links: PrLink[]): PrLink[] {
  const out: PrLink[] = [];
  for (const l of links) if (!out.length || l.gap || !samePr(out.at(-1)!.pr, l.pr)) out.push(l);
  return out;
}
/** `heads` once a write names this one: the latest of its PR, also when it was named before. */
export const headNamed = (heads: PrHead[], head: PrHead): PrHead[] => [...heads.filter((h) => !isHead(h, head.pr, head.sha)), head];
/** Work without a PR goes with the next one linked. */
export const headsLinked = (heads: PrHead[], pr: string): PrHead[] => heads.map((h) => (h.pr ? h : { ...h, pr }));
export const headsWait = (heads: PrHead[]) => heads.some((h) => !h.pr);

// ---------- the file list ----------

/** The PR the stored file list is of when that is not the one the card linked then. */
export const otherListOf = ({ list, links }: PrLog): string | undefined => (list?.sha && list.pr && !samePr(list.pr, links.at(-1)?.pr) ? list.pr : undefined);
/** The PR the log says this file list is of: '' for the next one linked, undefined when it ends at another list. */
export const listOwner = ({ list }: PrLog, sha: string): string | undefined => (sha && list?.sha === sha ? list.pr : undefined);
/** Does the log know the card's file list? Format 1 only by its commits. */
export const knowsList = (log: PrLog, card: CardState) => (log.list ? log.list.sha === card.sha : log.heads.some((h) => isHead(h, card.pr, card.sha)));
/** Does the log end at the PR and the file list the card shows? */
export const endsAt = (log: PrLog, card: CardState) => log.links.length > 0 && samePr(log.links.at(-1)!.pr, card.pr) && ((!card.sha && !log.list?.sha) || knowsList(log, card));

/** The log of a card that still reads as the log ends: nothing to add. */
export const asLogged = ({ list, ...entries }: PrLog): PrTimeline => ({ ...entries, otherList: otherListOf({ ...entries, list }) });

// ---------- a write ----------

/** One write of the board. names: the commit it names for the PR it leaves the card on. checkedAt: when the checks it records ran. */
export interface BoardWrite { before: CardState; after: CardState; names?: { sha: string; source: 'touches_sha' | 'evidence' }; checkedAt?: string }

/** The log a card is created with: whole from the start, as nothing is older than it. The history is still asked
 *  when a write changes the PR, or when a change made by hand may be hidden (pr-links.ts). */
export const createdLog = (t: Task): PrLog => ({ ...NO_LOG, links: [{ version: versionOf(t), pr: cardState(t).pr }], whole: true });

/** The log after a write: whose every commit and the file list are is decided here and nowhere else.
 *  - A commit is of the PR the write leaves the card on.
 *  - Work without a PR goes to the first one linked after it.
 *  - The file list is of the PR it was written for; a write that leaves it alone leaves its owner.
 *  known: the card's PRs before it. heads: its commits, with those only an older card tells (pr-links.ts headsBefore). */
export function afterWrite(known: PrTimeline, { before, after, names, checkedAt }: BoardWrite, heads: PrHead[] = known.heads): PrLog {
  const { pr } = after;
  if (pr && !before.pr) heads = headsLinked(heads, pr);
  if (names) heads = headNamed(heads, { pr, ...names, version: after.version, ...(checkedAt ? { at: checkedAt } : {}) });

  const relisted = after.sha !== before.sha || names?.source === 'touches_sha';
  const list = { sha: after.sha, pr: (relisted ? '' : known.otherList ?? before.pr) || pr };

  // Work that starts to wait with this write waits as of it, whatever is unknown of the time before. What was seen to wait at
  // the card's version still does after the board's own write, also when the history cannot be read now.
  const waits = !pr && headsWait(heads), startsToWait = waits && !headsWait(known.heads);
  const seen = startsToWait || known.seen === before.version ? after.version : known.seen;
  const log: PrLog = {
    links: distinctLinks([...known.links, { version: before.version, pr: before.pr }, { version: after.version, pr }]), heads: heads.slice(-MAX_HEADS),
    whole: known.whole, named: known.named + (names ? 1 : 0), checked: known.checked + (checkedAt ? 1 : 0), list,
  };
  return waits || otherListOf(log) ? { ...log, seen } : log;
}
