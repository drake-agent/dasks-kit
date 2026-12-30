// The one stored piece of a card handoff: what the card stood on when its summary was written, kept in
// data/handoffs/<goal>/<slug>.json and committed with the card write that carries the summary.
import { latestCommit } from './handoff-commit.ts';
import { anchorRelPath, askDecision, bareDecision, evidenceHash, readCardFacts, reviewRef, shownReview } from './handoff-facts.ts';
import { type HumanDecisions, type SummaryAnchor } from './handoff-types.ts';
import { parseOptionalVersion, sha256, versionOf } from './handoff-values.ts';
import { type Task } from './schema.ts';

/** The anchor file to commit with the write that leaves the card as `next`. activityText: the activity log as that write
 *  stores it, its own row last. decisions: the card's human decisions now; without it (a library caller) the answered
 *  asks stand in, unverified. prLog: the PR log that write stores too, when it changes it. */
export function summaryAnchorFile(root: string, next: Task, activityText: string, actor: string, at: string, decisions?: () => HumanDecisions, prLog?: string): { rel: string; content: string } {
  const rows = activityText.split('\n').filter(Boolean);
  const base = {
    v: 1 as const, card: next.id, card_version: versionOf(next), summary_by: next.summary_by || '', summary_at: next.summary_at || '',
    anchored_by: actor, anchored_at: at, activity_count: rows.length, activity_sha256: sha256(rows.at(-1) ?? ''),
  };
  let anchor: SummaryAnchor;
  if (!next.summary?.trim()) {
    anchor = { ...base, cleared: true, summary_sha256: null, covered: { commit: null, review: null, decision: null, decision_state: 'verified', evidence_version: null, evidence_at: null, evidence_sha256: null } };
  } else {
    const f = readCardFacts(root, next.id, prLog);
    const d = decisions?.() ?? { state: 'verified' as const, entries: f.answeredAsks.map(askDecision) };
    anchor = { ...base, summary_sha256: sha256(next.summary), covered: {
      commit: latestCommit({ ...f, task: next, activity: rows.map((l) => JSON.parse(l)), anchor: null }), review: reviewRef(shownReview(next, f.reviewRuns)), decision: bareDecision(d.entries.at(-1) ?? null), decision_state: d.state,
      evidence_version: parseOptionalVersion(f.evidence?.card_version), evidence_at: f.evidence?.recorded_at ?? null, evidence_sha256: evidenceHash(f.evidence),
    } };
  }
  return { rel: anchorRelPath(next.id), content: JSON.stringify(anchor, null, 1) + '\n' };
}
