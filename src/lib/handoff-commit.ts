// The commit a card is at, told from its PR file list, its evidence and its reviews.
import { type Activity } from './collab.ts';
import { ofCardPr, reviewRef, sinceAnchor } from './handoff-facts.ts';
import { movedHead, rowAfterReview, rowVersions, summaryRow, versionBounds } from './handoff-log.ts';
import { type CommitRef, type EvidenceFacts, type ReviewFacts, type SummaryAnchor } from './handoff-types.ts';
import { parseOptionalVersion, sameSha, secOf, versionOf } from './handoff-values.ts';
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

/** The commit the card is at: the later of its touches_sha and the evidence's commit, by time, or because the summary or
 *  an older review already knew the card at touches_sha. A review of another commit moves it only when an earlier pass
 *  read the one named so far, nothing named that one again since, and the card was not at the other before: a late
 *  review of an old commit moves nothing.
 *  Evidence and reviews not known to be of the card's PR say nothing here; as blockers they still count. */
export function latestCommit(t: Task, log: Activity[], evidence: EvidenceFacts | null, reviewRuns: ReviewFacts[], anchor: SummaryAnchor | null): CommitRef | null {
  const a = anchor?.cleared ? null : anchor;
  const reviews = reviewRuns.filter((x) => ofCardPr(t, x)), row = reviews.at(-1), r = reviewRef(row);
  const activeEv = evidence && ofCardPr(t, evidence) ? evidence : null;
  const news = a ? sinceAnchor(a, activeEv, r) : { evidence: false, review: false };
  const reviewIsLater = news.review !== news.evidence ? news.review : reviewAfterEvidence(row, activeEv);
  const named: CommitRef | null = t.touches_sha ? { sha: t.touches_sha, source: 'touches_sha' } : null;
  const checked: CommitRef | null = activeEv?.ci_sha ? { sha: activeEv.ci_sha, source: 'evidence' } : null;
  const namedRow = log.findLastIndex(movedHead);
  const checkedLater = activeEv && evidenceAfterRow(t, log, namedRow, activeEv, a);
  let at = named ?? checked;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const known = (!!r?.head && sameSha(r.head, named.sha) && !reviewIsLater) || readBefore(reviews, named.sha)
      || (news.evidence && !!a?.covered.commit && sameSha(a.covered.commit.sha, named.sha));
    if (checkedLater ?? known) at = checked;
  }
  if (!r?.head) return at;
  if (!at) return { sha: r.head, source: 'review_run' };
  // The commits the card is known to have left for `at`.
  const left = [...log.slice(0, Math.max(namedRow, 0)).map((x) => x.touches_sha), at === checked ? named?.sha : checkedLater === false ? checked?.sha : ''];
  if (left.some((sha) => !!sha && sameSha(sha, r.head))) return at;
  const later = at === checked ? reviewIsLater : namedRow < 0 || !rowAfterReview(log, namedRow, row!);
  return !sameSha(at.sha, r.head) && later && readBefore(reviews, at.sha) ? { sha: r.head, source: 'review_run' } : at;
}
