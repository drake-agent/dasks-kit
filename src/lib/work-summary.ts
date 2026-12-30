// The work summary of a card handoff: its text, and whether the commit, review and human decision it was written against
// still hold. A pure function of what the route passes in; nothing here gates a write.
//
// Unknown stays unknown: a card from before anchors existed has covered_version null, never 0, and evidence is called
// covered only when a timestamp proves it came first.
import { type Activity, decisionLines } from './collab.ts';
import { latestCommit } from './handoff-commit.ts';
import { bareDecision, liveReview, ofCardPr, reviewRef, shownReview, sinceAnchor } from './handoff-facts.ts';
import { isQuiet, NO_VERSION, QUIET_FIELDS, rowsAfterSummary, summaryRow, movedHead } from './handoff-log.ts';
import {
  type CommitRef, type Coverage, type DecisionRef, type ReviewRef, type StaleReason, type SummaryAnchor, type WorkSummary,
  type WorkSummaryInput,
} from './handoff-types.ts';
import { parseOptionalVersion, sameSha, secOf, sha256, short, versionOf } from './handoff-values.ts';
import { isClosedStatus, type Task } from './schema.ts';
import { displayActor } from './team.ts';

/** When something was recorded, seen from the summary. `unknown`: the same second, or a time is missing. */
type When = 'before' | 'after' | 'unknown';
/** What the three coverage checks share. `a`: the anchor, unless it only records that the summary was cleared. */
interface Facts extends Pick<WorkSummaryInput, 'evidence' | 'reviewRuns' | 'pr_head' | 'unsure' | 'other_list' | 'decisions'> {
  /** The review pass to show (shownReview). */
  review: ReviewRef | null;
  t: Task; log: Activity[]; a: SummaryAnchor | null; row: number | null;
  when: (at: unknown) => When; evidenceWhen: When; reviewWhen: When;
  /** Adds a stale reason and returns its text. */
  flag: (kind: StaleReason['kind'], code: string, detail: string) => string;
}

function commitCoverage({ t, log, a, row, evidence, reviewRuns, pr_head, unsure, other_list, evidenceWhen, reviewWhen, flag }: Facts): Coverage<CommitRef> {
  const current = latestCommit({ task: t, activity: log, evidence, reviewRuns, pr_head, unsure, other_list, anchor: a });
  const touchedAt = log.findLastIndex(movedHead);
  const touched: When = touchedAt < 0 || row === null ? 'unknown' : touchedAt > row ? 'after' : 'before';
  const when = current?.source === 'evidence' ? evidenceWhen : current?.source === 'review_run' ? reviewWhen : touched;
  const covered = a ? a.covered.commit : when === 'before' ? current : null;
  if (!covered && !current) return { status: 'absent', covered: null, current: null };
  if (!covered && !a && when === 'unknown') return { status: 'unlinked', covered: null, current, reason: 'no record of whether the summary was written for this commit' };
  if (!covered) return { status: 'stale', covered: null, current, reason: flag('commit', 'commit_added', `commit ${short(current!.sha)} was recorded after the summary`) };
  if (!current) return { status: 'stale', covered, current: null, reason: flag('commit', 'commit_gone', `the card no longer names commit ${short(covered.sha)}`) };
  if (sameSha(covered.sha, current.sha)) return { status: 'current', covered, current };
  return { status: 'stale', covered, current, reason: flag('commit', 'commit_changed', `the summary covers ${short(covered.sha)}; the card is at ${short(current.sha)}`) };
}

function reviewCoverage({ t, a, reviewRuns, review: current, reviewWhen, when, flag }: Facts, head: CommitRef | null): Coverage<ReviewRef> {
  const covered = a ? a.covered.review : reviewRef(reviewRuns.findLast((r) => when(r.ts ?? r.at) === 'before'));
  if (!covered && !current) return { status: 'absent', covered: null, current: null };
  if (!current) return { status: 'stale', covered, current: null, reason: flag('review', 'review_gone', `review pass ${covered!.pass} is no longer on the card`) };
  if (!liveReview(t, reviewRuns)) return { status: 'stale', covered, current, reason: flag('review', 'review_pr', ofAnotherPr(current)) };
  if (covered && covered.pass > current.pass) return { status: 'stale', covered, current, reason: flag('review', 'review_pr', `the summary covers review pass ${covered.pass}, of another PR`) };
  if (reviewWhen === 'after') return { status: 'stale', covered, current, reason: flag('review', covered ? 'review_newer' : 'review_added', `review pass ${current.pass} (${current.verdict}) was recorded after the summary`) };
  if (head && current.head && !sameSha(current.head, head.sha)) return { status: 'stale', covered, current, reason: flag('review', 'review_head', `review pass ${current.pass} read ${short(current.head)}; the card is at ${short(head.sha)}`) };
  if (reviewWhen === 'unknown') return { status: 'unlinked', covered: null, current, reason: 'no record of whether the summary was written after this review' };
  // Having read the very commit the card is at, it holds whichever PR it was for.
  const live = liveReview(t, reviewRuns)!;
  if (!(head && current.head) && !ofCardPr(t, live)) return { status: 'unlinked', covered: null, current, reason: 'no record of which PR this review was for' };
  if (!head && live.left_head) return { status: 'unlinked', covered: null, current, reason: 'no record of whether the PR is still at the commit this review read' };
  return { status: 'current', covered, current };
}

/** A ledger that does not verify proves nothing either way: say so, and never show its entries as approvals. */
function decisionCoverage(f: Facts): Coverage<DecisionRef> {
  const c = decisionStatus(f);
  return { ...c, covered: bareDecision(c.covered), current: bareDecision(c.current) };
}
function decisionStatus({ t, log, a, row, decisions, when, flag }: Facts): Coverage<DecisionRef> {
  if (decisions.state === 'unverified') return { status: 'unverified', covered: null, current: null, reason: 'the decision ledger does not verify, so no approval on it counts' };
  const current = decisions.entries.at(-1) ?? null;
  const covered = a ? a.covered.decision : decisions.entries.findLast((d) => when(d.at) === 'before') ?? null;
  if (current && !current.verified) return { status: 'unverified', covered, current, reason: 'the latest answer has no signed ledger entry' };
  if (!covered && !current) return { status: 'absent', covered: null, current: null };
  if (!current) return { status: 'stale', covered, current: null, reason: flag('decision', 'decision_gone', 'the decision the summary covers is no longer on record') };
  if (a?.covered.decision_state === 'unverified') return { status: 'unlinked', covered: null, current, reason: 'the ledger did not verify when the summary was written' };
  if (!a && when(current.at) === 'unknown') return { status: 'unlinked', covered: null, current, reason: 'no record of whether the summary was written after this decision' };
  if (covered?.id !== current.id) return { status: 'stale', covered, current, reason: flag('decision', covered ? 'decision_newer' : 'decision_added', `${current.who || 'a person'} decided "${current.choice}" after the summary`) };
  if (changedSinceApproval(current, t, log, row)) return { status: 'stale', covered, current, reason: flag('decision', 'decision_revision', `"${current.choice}" was given for v${current.revision}; the card changed since and is at v${versionOf(t)}`) };
  return { status: 'current', covered, current };
}

const ofAnotherPr = (r: ReviewRef) => `review pass ${r.pass} was for another PR`;

/** No summary: nothing is covered, but what is on the card still shows. */
function uncovered(i: WorkSummaryInput): WorkSummary['coverage'] {
  const { task: t, reviewRuns, decisions } = i;
  const row = <T>(x: T | null): Coverage<T> => ({ status: x ? 'unlinked' : 'absent', covered: null, current: x });
  const decision = row(decisions.state === 'verified' ? bareDecision(decisions.entries.at(-1) ?? null) : null);
  if (decisions.state === 'unverified' || decision.current?.verified === false) decision.status = 'unverified';
  const review = row(reviewRef(shownReview(t, reviewRuns)));
  if (review.current && !liveReview(t, reviewRuns)) { review.status = 'stale'; review.reason = ofAnotherPr(review.current); }
  return { commit: row(latestCommit(i)), review, decision };
}

export function buildWorkSummary(i: WorkSummaryInput): WorkSummary {
  const { task: t, anchor, activity: log, evidence, reviewRuns, decisions } = i;
  const text = t.summary?.trim() ? t.summary : '';
  const base = { present: !!text, text, by: t.summary_by ?? '', display_by: displayActor(t.summary_by ?? ''), at: t.summary_at ?? '', current_version: versionOf(t) };
  if (!text) {
    const coverage = uncovered(i);
    return { ...base, covered_version: null, state: 'missing', coverage, stale_reasons: [], absent: ['summary', ...absentOf(coverage)] };
  }
  const stale: StaleReason[] = [];
  const flag: Facts['flag'] = (kind, code, detail) => { stale.push({ kind, code, detail }); return detail; };
  if (anchor && anchor.summary_sha256 !== sha256(text)) flag('summary_edited', 'summary_edited', 'the summary text was changed outside the board after it was recorded');
  const a = anchor?.cleared ? null : anchor;
  const row = summaryRow(t, a, log);
  const when = (at: unknown): When => {
    const x = secOf(at), y = secOf(t.summary_at);
    return x === null || y === null || x === y ? 'unknown' : x < y ? 'before' : 'after';
  };
  const review = reviewRef(shownReview(t, reviewRuns)), since = a && sinceAnchor(a, evidence, review);
  const f: Facts = {
    evidence, reviewRuns, pr_head: i.pr_head, unsure: i.unsure, other_list: i.other_list, review, decisions, t, log, a, row, when, flag,
    evidenceWhen: !evidence ? 'before' : !since ? when(evidence.recorded_at) : since.evidence ? 'after' : 'before',
    reviewWhen: !review ? 'before' : !since ? when(review.at) : since.review ? 'after' : 'before',
  };
  const commit = commitCoverage(f);
  const coverage = { commit, review: reviewCoverage(f, commit.current), decision: decisionCoverage(f) };
  if (f.evidenceWhen === 'after' && !(commit.status === 'stale' && commit.current?.source === 'evidence')) flag('evidence', 'evidence_updated', 'verification evidence was recorded after the summary');
  // An answer is already told as the decision row, unless that row cannot vouch for it.
  const news = rowsAfterSummary(log, row, a?.anchored_at ?? t.summary_at ?? '').filter((x) => !isQuiet(x) && !(x.action === 'answer' && coverage.decision.status === 'stale'));
  if (news.length) {
    const x = news.at(-1)!;
    flag('card_updated', 'card_updated', `${news.length} card update${news.length === 1 ? '' : 's'} after the summary, last: ${displayActor(x.actor)} ${x.action}${x.to ? ` -> ${x.to}` : ''}`);
  }
  // Without an anchor the version is unknown, so nobody can say the summary is the card's latest word.
  const whole = !!a && Object.values(coverage).every((c) => c.status === 'current');
  return { ...base, covered_version: a ? parseOptionalVersion(a.card_version) : null, state: stale.length ? 'stale' : whole ? 'current' : 'partial', coverage, stale_reasons: stale, absent: absentOf(coverage) };
}

const absentOf = (c: WorkSummary['coverage']) => (['commit', 'review', 'decision'] as const).filter((k) => c[k].status === 'absent');

/** The card's text against the text that was signed: `changed` when a signed line reads differently now, `unknown` when the
 *  scope is not (all of) that text. Closing a card may clear what it asked for; that is the approval being used. */
function signedText(d: DecisionRef, t: Task): 'same' | 'changed' | 'unknown' {
  const label = (l: string) => l.slice(0, l.indexOf(': '));
  const signed = new Map((d.scope ?? '').split('\n').map((l) => [label(l), l]));
  const lines = decisionLines(t).filter((l) => !(isClosedStatus(t.status) && !t.needs_user?.trim() && label(l) === 'needs'));
  if (lines.some((l) => signed.has(label(l)) && signed.get(label(l)) !== l)) return 'changed';
  return lines.every((l) => signed.has(label(l))) ? 'same' : 'unknown';
}

/** Did the write that carried the summary change nothing else? An edit row lists its fields. A finish or release row does
 *  not, so it counts only when the signed text is known to read the same. A status move is a change (a closing one is
 *  judged by the caller). */
function summaryOnly(a: Activity, text: ReturnType<typeof signedText>): boolean {
  if (a.to) return false;
  if (a.action === 'edit') return !!a.note && a.note.split(', ').every((k) => k === 'summary' || QUIET_FIELDS.has(k));
  return text === 'same';
}

/** Did the card change after an approval of an older version of it? First the signed text against the card now, then the
 *  writes since. A write of only the summary, the approver's own writes and the move that closes the card are the approval
 *  being used, not a change to what was approved. An ask's answer picks an option for the work that follows, so later work
 *  does not undo it. */
function changedSinceApproval(d: DecisionRef, t: Task, log: Activity[], summaryAt: number | null): boolean {
  if (d.source !== 'approval' || d.revision === null) return false;
  const text = signedText(d, t);
  if (text === 'changed') return true;
  let writes = versionOf(t) - d.revision;
  const from = secOf(d.at) ?? Infinity;
  for (let i = log.length - 1; i >= 0 && writes > 0; i--) {
    const a = log[i];
    if (NO_VERSION.has(a.action)) continue;
    writes--;
    if (i === summaryAt && summaryOnly(a, text)) continue;
    if (a.actor !== d.who && !isClosedStatus(a.to) && !isQuiet(a) && (secOf(a.at) ?? -Infinity) >= from) return true;
  }
  return false;
}
