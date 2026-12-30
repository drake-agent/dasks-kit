// The commit a card is at: the latest its PR log has (pr-links.ts), or, for a card from before the log, what its file list,
// checks and reviews tell (handoff-unlogged.ts); then moved on by a review known to have read a newer one.
import { readActivity } from './collab.ts';
import { ofCardPr, readAnchor, readCardFacts } from './handoff-facts.ts';
import { type CommitRef, type LatestHead, type WorkSummaryInput } from './handoff-types.ts';
import { type CommitRecords, readBefore, type Standing, standingByTime } from './handoff-unlogged.ts';
import { parseOptionalVersion, sameSha, secOf } from './handoff-values.ts';
import { samePr } from './pr-status.ts';
import { type Task } from './schema.ts';

/** By the PR's own log of commits: exact, whatever the activity log and the summaries still hold. */
function standingByLog({ reviews, named, checked }: CommitRecords, head: LatestHead): Standing {
  const at = [named, checked].find((c) => !!c && sameSha(c.sha, head.sha)) ?? { sha: head.sha, source: head.source };
  return { at, reviewLater: isReviewLater(reviews.at(-1), head), left: null, proven: true };
}
/** Did this review come after the head was named? A file list makes the version it names; checks leave the card at theirs,
 *  where only the time can tell a review from them. */
function isReviewLater(row: CommitRecords['reviews'][number] | undefined, head: LatestHead): boolean {
  const version = parseOptionalVersion(row?.card_version) ?? row?.made_since ?? null;
  if (!row || row.before_head || version === null) return false;
  if (version !== head.version) return version > head.version;
  if (head.source === 'touches_sha') return true;
  const checkedAt = secOf(head.at), readAt = secOf(row.ts ?? row.at);
  return checkedAt !== null && readAt !== null && readAt > checkedAt;
}

/** The commit the card is at: the latest its PR's file list or checks named. A review of another commit moves it only when an
 *  earlier pass read the one named so far, nothing named that one again since, and the PR was not at the other before: a
 *  late review of an old commit moves nothing.
 *  Evidence and reviews not known to be of the card's PR say nothing here; as blockers they still count. */
export const latestCommit = (i: CommitInput): CommitRef | null => commitOf(i).commit;
type CommitInput = Omit<WorkSummaryInput, 'decisions'>;

function commitOf(i: CommitInput): { commit: CommitRef | null; proven: boolean } {
  const { task: t, evidence, anchor } = i;
  const reviews = i.reviewRuns.filter((x) => ofCardPr(t, x)), checks = evidence && ofCardPr(t, evidence) ? evidence : null;
  const records: CommitRecords = {
    t, reviews, checks, unsure: i.unsure,
    named: t.touches_sha && !i.other_list ? { sha: t.touches_sha, source: 'touches_sha' } : null,
    checked: checks?.ci_sha ? { sha: checks.ci_sha, source: 'evidence' } : null,
  };
  const head = i.pr_head && speaksFor(i.pr_head, records, evidence) ? i.pr_head : null;
  const { at, reviewLater, left, proven } = head ? standingByLog(records, head) : standingByTime(records, i.activity, anchor?.cleared ? null : anchor);
  const row = reviews.at(-1);
  if (!row?.head || row.left_head || (left && sameSha(left.sha, row.head))) return { commit: at, proven };
  const readsNewer = !at || (!sameSha(at.sha, row.head) && reviewLater && readBefore(reviews, at.sha));
  return { commit: readsNewer ? { sha: row.head, source: 'review_run' } : at, proven };
}

/** Does the logged head speak for the card? For the PR it links (one linked by hand is not in the log). Without a PR the log
 *  only orders what the card still names. Checks name their commit also when a cut-off history leaves their PR unknown: the
 *  log tells that the commit waits, but not that no PR had them for a moment at that very version, so for blockers they stay
 *  of an unknown PR. */
function speaksFor(head: LatestHead, { t, checks, named }: CommitRecords, evidence: CommitInput['evidence']): boolean {
  if (!samePr(head.pr, t.pr)) return false;
  const checkedSha = checks || evidence?.made_for === null ? evidence?.ci_sha : undefined;
  return !!t.pr?.trim() || [named?.sha, checkedSha].some((sha) => !!sha && sameSha(sha, head.sha));
}

/** The same for the card as it is stored now, with all a read of it goes by. */
function stored(root: string, t: Task): ReturnType<typeof commitOf> & { guessed: boolean } {
  const facts = readCardFacts(root, t.id);
  return { ...commitOf({ ...facts, task: t, activity: readActivity(root, t.id), anchor: readAnchor(root, t) }), guessed: !!facts.guessed };
}
export const commitNow = (root: string, t: Task): CommitRef | null => stored(root, t).commit;
/** Is the card surely at this commit? Not while its history cannot be read: what it seems to be at may be a guess. */
export function isAt(root: string, t: Task, sha: string): boolean { const { commit, guessed } = stored(root, t); return !guessed && !!commit && sameSha(commit.sha, sha); }
/** Only when something proves it: null for a card whose file list and checks name two commits in no known order. */
export function provenCommit(root: string, t: Task): CommitRef | null { const { commit, proven } = stored(root, t); return proven ? commit : null; }
