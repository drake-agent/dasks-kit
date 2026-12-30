// The commit a card is at, told from its PR file list, its evidence and its reviews.
import { type Activity, readActivity } from './collab.ts';
import { ofCardPr, readAnchor, readCardFacts, reviewRef, sinceAnchor } from './handoff-facts.ts';
import { mayHideHead, movedHead, rowAfterReview, rowVersions, summaryRow, versionBounds } from './handoff-log.ts';
import { type CommitRef, type EvidenceFacts, type LatestHead, type ListedHead, type ReviewFacts, type SummaryAnchor, type WorkSummaryInput } from './handoff-types.ts';
import { parseOptionalVersion, sameSha, secOf, versionOf } from './handoff-values.ts';
import { samePr } from './pr-status.ts';
import { type Task } from './schema.ts';

/** A pass before the last one read this commit: the one proof that the last, on another commit, read a newer one. */
const readBefore = (rows: ReviewFacts[], sha: string) => rows.slice(0, -1).some((p) => !!p.head && sameSha(p.head, sha));

/** Was this evidence recorded after log row k was written? Within one second by the card version it names, against those the
 *  row can have left; null when that proves nothing. */
function evidenceAfterRow(t: Task, log: Activity[], k: number, e: EvidenceFacts, anchor: SummaryAnchor | null): boolean | null {
  const at = secOf(log[k]?.at), sec = secOf(e.recorded_at) ?? 0, v = parseOptionalVersion(e.card_version);
  if (at === null || at !== sec) return at === null ? null : sec > at;
  if (v === null) return null;
  const { low, high } = versionBounds(log, rowVersions(log, versionOf(t), anchor, anchor && summaryRow(t, anchor, log)), versionOf(t), new Map());
  return v < low[k] ? false : v >= high[k] ? true : null;
}
/** Was the review recorded after the evidence? In one second only a later card version says so: else the evidence counts as
 *  later, so a check of another commit is never missed. */
function reviewAfterEvidence(r: ReviewFacts | undefined, e: EvidenceFacts | null): boolean {
  const at = secOf(r?.ts ?? r?.at) ?? 0, sec = secOf(e?.recorded_at) ?? 0;
  const rv = parseOptionalVersion(r?.card_version), ev = parseOptionalVersion(e?.card_version);
  return at !== sec ? at > sec : rv !== null && ev !== null && rv > ev;
}

/** What is known of the card's PR when no pass moved it on: the commit it is at, whether the last review came after that was
 *  named, and a commit it left. proven: false when the file list and the checks name two commits in no known order. */
interface Standing { at: CommitRef | null; reviewLater: boolean; left: CommitRef | null; proven: boolean }
/** The records one reading works on: those of the card's PR only. */
interface Records { t: Task; reviews: ReviewFacts[]; checks: EvidenceFacts | null; named: CommitRef | null; checked: CommitRef | null; listed?: ListedHead | null }

/** By the PR's own log of commits: exact, whatever the activity log and the summaries still hold. */
function standingByLog({ reviews, named, checked }: Records, head: LatestHead): Standing {
  const row = reviews.at(-1), v = parseOptionalVersion(row?.card_version);
  const at = [named, checked].find((c) => !!c && sameSha(c.sha, head.sha)) ?? { sha: head.sha, source: head.source };
  // A file list makes the version it names; checks leave the card at theirs, where only the time can tell a review from them.
  const checkedAt = secOf(head.at), readAt = secOf(row?.ts ?? row?.at);
  const reviewLater = v !== null && (v !== head.version ? v > head.version : head.source === 'touches_sha' || (checkedAt !== null && readAt !== null && readAt > checkedAt));
  return { at, reviewLater, left: null, proven: true };
}

/** For a card whose commits were named before the board logged them: the later of its touches_sha and the evidence's commit,
 *  by the version that set the file list where the card's stored versions tell it, else by time, or because the summary or an
 *  older review already knew the card at touches_sha. */
function standingByTime({ t, reviews, checks, named, checked, listed }: Records, log: Activity[], a: SummaryAnchor | null): Standing {
  const row = reviews.at(-1), r = reviewRef(row);
  const news = a ? sinceAnchor(a, checks, r) : { evidence: false, review: false };
  const reviewIsLater = news.review !== news.evidence ? news.review : reviewAfterEvidence(row, checks);
  const namedRow = log.findLastIndex(movedHead);
  const listedAt = listed && named && sameSha(listed.sha, named.sha) ? listed.version : null;
  const checksAt = parseOptionalVersion(checks?.card_version), rowAt = parseOptionalVersion(row?.card_version);
  // The stored versions could not tell: a row that hides what it changed may have named the head after what `seen` says came last.
  const hidden = (seen: (k: number) => boolean) => listed !== undefined && listedAt === null && log.some((x, k) => mayHideHead(x) && !seen(k));
  const afterRow = (k: number) => !!checks && evidenceAfterRow(t, log, k, checks, a) === true;
  const checkedLater = !checks ? null : listedAt !== null && checksAt !== null ? checksAt >= listedAt
    : afterRow(namedRow) && hidden(afterRow) ? null : evidenceAfterRow(t, log, namedRow, checks, a);
  let at = named ?? checked, proven = true;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const known = (!!r?.head && sameSha(r.head, named.sha) && !reviewIsLater) || readBefore(reviews, named.sha)
      || (news.evidence && !!a?.covered.commit && sameSha(a.covered.commit.sha, named.sha));
    if (checkedLater ?? known) at = checked;
    proven = checkedLater !== null || known;
  }
  const readLater = !row || (listedAt !== null && rowAt !== null ? rowAt >= listedAt
    : (namedRow < 0 || !rowAfterReview(log, namedRow, row)) && !hidden((k) => !rowAfterReview(log, k, row)));
  // The file list and the checks may both name this commit: the review must have come after each that does.
  const names = (c: CommitRef | null) => !!c && !!at && sameSha(c.sha, at.sha);
  const reviewLater = (!names(checked) || reviewIsLater) && (!names(named) || readLater);
  return { at, reviewLater, left: at === checked ? named : checkedLater === false ? checked : null, proven };
}

/** The commit the card is at: the latest its PR's file list or checks named. A review of another commit moves it only when an
 *  earlier pass read the one named so far, nothing named that one again since, and the PR was not at the other before: a
 *  late review of an old commit moves nothing.
 *  Evidence and reviews not known to be of the card's PR say nothing here; as blockers they still count. */
export const latestCommit = (i: CommitInput): CommitRef | null => commitOf(i).commit;
type CommitInput = Omit<WorkSummaryInput, 'decisions'>;

function commitOf({ task: t, activity: log, evidence, reviewRuns, pr_head, listed, anchor }: CommitInput): { commit: CommitRef | null; proven: boolean } {
  const reviews = reviewRuns.filter((x) => ofCardPr(t, x)), checks = evidence && ofCardPr(t, evidence) ? evidence : null;
  const records: Records = {
    t, reviews, checks, listed, named: t.touches_sha ? { sha: t.touches_sha, source: 'touches_sha' } : null, checked: checks?.ci_sha ? { sha: checks.ci_sha, source: 'evidence' } : null,
  };
  const row = reviews.at(-1);
  // The log speaks for the PR the card links (one linked by hand is not in it). Without a PR it only orders what the card still names.
  const stands = (h: LatestHead) => samePr(h.pr, t.pr) && (!!t.pr?.trim() || [records.named, records.checked].some((c) => !!c && sameSha(c.sha, h.sha)));
  const head = pr_head && stands(pr_head) ? pr_head : null;
  const { at, reviewLater, left, proven } = head ? standingByLog(records, head) : standingByTime(records, log, anchor?.cleared ? null : anchor);
  if (!row?.head || row.left_head || (left && sameSha(left.sha, row.head))) return { commit: at, proven };
  const read: CommitRef = { sha: row.head, source: 'review_run' };
  return { commit: !at || (!sameSha(at.sha, read.sha) && reviewLater && readBefore(reviews, at.sha)) ? read : at, proven };
}

/** The same for the card as it is stored now, with all a read of it goes by. */
const stored = (root: string, t: Task) => commitOf({ ...readCardFacts(root, t.id), task: t, activity: readActivity(root, t.id), anchor: readAnchor(root, t) });
export const commitNow = (root: string, t: Task): CommitRef | null => stored(root, t).commit;
/** Only when something proves it: null for a card whose file list and checks name two commits in no known order. */
export function provenCommit(root: string, t: Task): CommitRef | null { const { commit, proven } = stored(root, t); return proven ? commit : null; }
