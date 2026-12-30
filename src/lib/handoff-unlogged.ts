// The commit a card is at when its PR log does not tell (pr-links.ts): its commits were named before the board logged them, so
// only times, card versions, the summary's anchor and the reviews order its file list and its checks.
import { type Activity } from './collab.ts';
import { reviewRef, sinceAnchor } from './handoff-facts.ts';
import { mayHideHead, movedHead, rowAfterReview, rowVersions, summaryRow, versionBounds } from './handoff-log.ts';
import { type CommitRef, type EvidenceFacts, type ReviewFacts, type SummaryAnchor } from './handoff-types.ts';
import { parseOptionalVersion, sameSha, secOf, versionOf } from './handoff-values.ts';
import { type Task } from './schema.ts';

/** The records one reading works on: those of the card's PR only. named: the commit of its file list; checked: of its checks.
 *  unsure: the card's stored versions do not tell either. */
export interface CommitRecords { t: Task; reviews: ReviewFacts[]; checks: EvidenceFacts | null; named: CommitRef | null; checked: CommitRef | null; unsure?: boolean }
/** What is known of the card's PR when no pass moved it on: the commit it is at, whether the last review came after that was
 *  named, and a commit it left. proven: false when the file list and the checks name two commits in no known order. */
export interface Standing { at: CommitRef | null; reviewLater: boolean; left: CommitRef | null; proven: boolean }

/** A pass before the last one read this commit: the one proof that the last, on another commit, read a newer one. */
export const readBefore = (rows: ReviewFacts[], sha: string) => rows.slice(0, -1).some((p) => !!p.head && sameSha(p.head, sha));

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

/** The later of the file list's commit and the checks', by time, or because the summary or an older review already knew the
 *  card at the file list's. Where even the stored versions do not tell (unsure), a row that hides what it changed may have
 *  named the head later than its own rows say. */
export function standingByTime({ t, reviews, checks, named, checked, unsure }: CommitRecords, log: Activity[], a: SummaryAnchor | null): Standing {
  const row = reviews.at(-1), r = reviewRef(row);
  const news = a ? sinceAnchor(a, checks, r) : { evidence: false, review: false };
  const reviewIsLater = news.review !== news.evidence ? news.review : reviewAfterEvidence(row, checks);
  const namedRow = log.findLastIndex(movedHead);
  const mayBeHidden = (isOlder: (k: number) => boolean) => !!unsure && log.some((x, k) => mayHideHead(x) && !isOlder(k));

  // Were the checks recorded after the file list was written? null when nothing tells.
  const isBeforeChecks = (k: number) => !!checks && evidenceAfterRow(t, log, k, checks, a) === true;
  const checkedLater = !checks || (isBeforeChecks(namedRow) && mayBeHidden(isBeforeChecks)) ? null : evidenceAfterRow(t, log, namedRow, checks, a);
  let at = named ?? checked, proven = true;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const isNamed = (sha: string | undefined) => !!sha && sameSha(sha, named.sha);
    const listKnownFirst = (isNamed(r?.head) && !reviewIsLater) || readBefore(reviews, named.sha) || (news.evidence && isNamed(a?.covered.commit?.sha));
    if (checkedLater ?? listKnownFirst) at = checked;
    proven = checkedLater !== null || listKnownFirst;
  }

  // The file list and the checks may both name this commit: the review must have come after each that does.
  const isBeforeReview = (k: number) => !!row && !rowAfterReview(log, k, row);
  const readLater = !row || ((namedRow < 0 || isBeforeReview(namedRow)) && !mayBeHidden(isBeforeReview));
  const isAt = (c: CommitRef | null) => !!c && !!at && sameSha(c.sha, at.sha);
  const reviewLater = (!isAt(checked) || reviewIsLater) && (!isAt(named) || readLater);
  return { at, reviewLater, left: at === checked ? named : checkedLater === false ? checked : null, proven };
}
