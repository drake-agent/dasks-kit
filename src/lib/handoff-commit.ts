// The commit a card is at, told from its PR file list, its evidence and its reviews.
import { type Activity } from './collab.ts';
import { liveEvidence, liveReview, ofOnePr, reviewRef, sinceAnchor } from './handoff-facts.ts';
import { rowAfterReview, wrote } from './handoff-log.ts';
import { type CommitRef, type EvidenceFacts, type ReviewFacts, type SummaryAnchor } from './handoff-types.ts';
import { sameSha, secOf } from './handoff-values.ts';
import { type Task } from './schema.ts';

/** An earlier pass on the same PR as `row` read this commit: the one proof that `row`, on another commit, read a newer one. */
const readBefore = (rows: ReviewFacts[], row: ReviewFacts | undefined, sha: string) => rows.some((p) => !!row && p.pass < row.pass && ofOnePr(p, row) && !!p.head && sameSha(p.head, sha));

/** The commit the card is at: the later of its touches_sha and the evidence's commit, by time, or because the summary or
 *  an older review already knew the card at touches_sha. A review of another commit moves it only when an earlier pass
 *  read the one named so far and nothing named that one again since: a late review of an old commit moves nothing. */
export function latestCommit(t: Task, log: Activity[], evidence: EvidenceFacts | null, reviewRuns: ReviewFacts[], anchor: SummaryAnchor | null): CommitRef | null {
  const a = anchor?.cleared ? null : anchor;
  const row = liveReview(t, reviewRuns), r = reviewRef(row), activeEv = liveEvidence(t, evidence);
  const news = a ? sinceAnchor(a, activeEv, r) : { evidence: false, review: false };
  const evidenceSec = secOf(activeEv?.recorded_at) ?? 0;
  // In the same second the evidence counts as later, so a check of another commit is never missed.
  const reviewIsLater = news.review !== news.evidence ? news.review : (secOf(r?.at) ?? 0) > evidenceSec;
  const named: CommitRef | null = t.touches_sha ? { sha: t.touches_sha, source: 'touches_sha' } : null;
  const checked: CommitRef | null = activeEv?.ci_sha ? { sha: activeEv.ci_sha, source: 'evidence' } : null;
  const namedRow = log.findLastIndex((x) => wrote(x, 'touches_sha')), namedAt = secOf(log[namedRow]?.at);
  let at = named ?? checked;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const known = (!!r?.head && sameSha(r.head, named.sha) && !reviewIsLater) || readBefore(reviewRuns, row, named.sha)
      || (news.evidence && !!a?.covered.commit && sameSha(a.covered.commit.sha, named.sha));
    if (namedAt !== null && namedAt !== evidenceSec ? evidenceSec > namedAt : known) at = checked;
  }
  if (!r?.head) return at;
  if (!at) return { sha: r.head, source: 'review_run' };
  const later = at === checked ? reviewIsLater : namedRow < 0 || !rowAfterReview(log, namedRow, row!);
  return !sameSha(at.sha, r.head) && later && readBefore(reviewRuns, row, at.sha) ? { sha: r.head, source: 'review_run' } : at;
}
