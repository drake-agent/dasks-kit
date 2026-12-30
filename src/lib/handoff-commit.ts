// The commit a card is at, told from its PR file list, its evidence and its reviews.
import { type Activity } from './collab.ts';
import { ofCardPr, reviewRef, sinceAnchor } from './handoff-facts.ts';
import { rowAfterReview, wrote } from './handoff-log.ts';
import { type CommitRef, type EvidenceFacts, type ReviewFacts, type SummaryAnchor } from './handoff-types.ts';
import { sameSha, secOf } from './handoff-values.ts';
import { type Task } from './schema.ts';

/** A pass before the last one read this commit: the one proof that the last, on another commit, read a newer one. */
const readBefore = (rows: ReviewFacts[], sha: string) => rows.slice(0, -1).some((p) => !!p.head && sameSha(p.head, sha));

/** The commit the card is at: the later of its touches_sha and the evidence's commit, by time, or because the summary or
 *  an older review already knew the card at touches_sha. A review of another commit moves it only when an earlier pass
 *  read the one named so far and nothing named that one again since: a late review of an old commit moves nothing.
 *  Evidence and reviews not known to be of the card's PR say nothing here; as blockers they still count. */
export function latestCommit(t: Task, log: Activity[], evidence: EvidenceFacts | null, reviewRuns: ReviewFacts[], anchor: SummaryAnchor | null): CommitRef | null {
  const a = anchor?.cleared ? null : anchor;
  const reviews = reviewRuns.filter((x) => ofCardPr(t, x)), row = reviews.at(-1), r = reviewRef(row);
  const activeEv = evidence && ofCardPr(t, evidence) ? evidence : null;
  const news = a ? sinceAnchor(a, activeEv, r) : { evidence: false, review: false };
  const evidenceSec = secOf(activeEv?.recorded_at) ?? 0;
  // In the same second the evidence counts as later, so a check of another commit is never missed.
  const reviewIsLater = news.review !== news.evidence ? news.review : (secOf(r?.at) ?? 0) > evidenceSec;
  const named: CommitRef | null = t.touches_sha ? { sha: t.touches_sha, source: 'touches_sha' } : null;
  const checked: CommitRef | null = activeEv?.ci_sha ? { sha: activeEv.ci_sha, source: 'evidence' } : null;
  const namedRow = log.findLastIndex((x) => wrote(x, 'touches_sha')), namedAt = secOf(log[namedRow]?.at);
  let at = named ?? checked;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const known = (!!r?.head && sameSha(r.head, named.sha) && !reviewIsLater) || readBefore(reviews, named.sha)
      || (news.evidence && !!a?.covered.commit && sameSha(a.covered.commit.sha, named.sha));
    if (namedAt !== null && namedAt !== evidenceSec ? evidenceSec > namedAt : known) at = checked;
  }
  if (!r?.head) return at;
  if (!at) return { sha: r.head, source: 'review_run' };
  const later = at === checked ? reviewIsLater : namedRow < 0 || !rowAfterReview(log, namedRow, row!);
  return !sameSha(at.sha, r.head) && later && readBefore(reviews, at.sha) ? { sha: r.head, source: 'review_run' } : at;
}
