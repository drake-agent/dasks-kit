// The shapes of a card handoff (card-handoff.ts): what is read, what a summary is anchored to, and the two replies.
import { type Activity } from './collab.ts';
import { type Task } from './schema.ts';
import { type TeamConfig } from './team.ts';

export interface CommitRef { sha: string; source: 'touches_sha' | 'evidence' | 'review_run' }
/** The latest commit the board logged a PR at (pr-links.ts): what named it, the card's version then, and for checks the time. */
export interface LatestHead extends CommitRef { version: number; at?: string; pr: string }
export interface ReviewRef { pass: number; verdict: string; head: string; reviewer: string; actor: string; open: number; noted: number; at: string }
/** One human decision. verified: its signature was checked against a ledger that verifies as a whole. scope: the text that
 *  was signed, to compare the card with; it stays in here, never in an anchor or a reply (bareDecision). */
export interface DecisionRef { id: string; source: 'approval' | 'ask'; choice: string; who: string; at: string; revision: number | null; verified: boolean; scope?: string }
/** A card's human decisions, oldest first. `unverified`: a ledger exists but does not verify (or its key is missing), so
 *  the list may lack or misstate decisions. */
export interface HumanDecisions { state: 'verified' | 'unverified'; entries: DecisionRef[] }

/** The parts of an evidence bundle (evidence.ts) read here. card_pr: the PR linked when it was recorded, as stored; made_for:
 *  the PR it belongs to, worked out on read (pr-links.ts). */
export interface EvidenceFacts { card?: string; card_version?: unknown; ci_sha?: string; checks?: { name: string; status: string; detail?: string }[]; recorded_by?: string; recorded_at?: string; card_pr?: unknown; made_for?: string | null }
/** The parts of a stored review row (review-runs.ts) read here; its PR as in EvidenceFacts. made_before: for a row that
 *  names no card version, a later one it surely came before; made_since: one it surely came after. left_head: it read a commit its PR has left since,
 *  or one of several whose order is unknown. before_head: the PR's latest commit was named after it. */
export interface ReviewFacts { pass: number; verdict?: string; head?: string; reviewer?: string; actor?: string; open?: number; noted?: number; at?: string; ts?: string; builders?: string[]; card_version?: unknown; activity_count?: unknown; card_pr?: unknown; made_for?: string | null; made_before?: number; made_since?: number; left_head?: true; before_head?: true }
/** The parts of an ask (asks.ts) read here. */
export interface AskFacts { id: string; kind?: string; wants?: string; asked_by?: string; asked_at?: string; options?: { key: string; text: string }[]; answer?: { choice: string; effect: string; at: string; entry: string } }
/** The parts of a card message read here (the routes pass messages in; no module under src/lib/ reads them itself). */
export interface MessageFacts { seq: number; from: string; to: string; kind: string; reply_to: number | null; text: string; ts: string }

export interface SummaryAnchor {
  v: 1; card: string;
  /** The summary was cleared by this write; the anchor covers nothing. */
  cleared?: true;
  card_version: number; summary_sha256: string | null; summary_by: string; summary_at: string;
  /** The write that carried the summary: a summary sent again unchanged keeps its author stamp but covers this write. */
  anchored_by: string; anchored_at: string;
  /** Rows in the activity log including this write's own (the log is capped), and that row's hash, to find it again. */
  activity_count: number; activity_sha256: string;
  covered: {
    commit: CommitRef | null; review: ReviewRef | null; decision: DecisionRef | null; decision_state: HumanDecisions['state'];
    evidence_version: number | null; evidence_at: string | null; evidence_sha256: string | null;
  };
}

export type CoverageStatus = 'current' | 'stale' | 'absent' | 'unlinked' | 'unverified';
export interface Coverage<T> { status: CoverageStatus; covered: T | null; current: T | null; reason?: string }
export interface StaleReason { kind: 'commit' | 'review' | 'decision' | 'card_updated' | 'evidence' | 'summary_edited'; code: string; detail: string }
export interface WorkSummary {
  present: boolean; text: string; by: string; display_by: string; at: string;
  covered_version: number | null; current_version: number; state: 'missing' | 'current' | 'partial' | 'stale';
  coverage: { commit: Coverage<CommitRef>; review: Coverage<ReviewRef>; decision: Coverage<DecisionRef> };
  stale_reasons: StaleReason[];
  absent: ('summary' | 'commit' | 'review' | 'decision')[];
}

export interface HandoffChange {
  kind: 'activity' | 'status' | 'review' | 'decision' | 'evidence' | 'message';
  at: string; actor: string; display_actor: string; action: string;
  from?: string; to?: string; note?: string;
  /** A decision's own id (`ask:k1`, a ledger entry id): two may share person, choice and version. */
  id?: string;
  version?: number; pass?: number; verdict?: string; open?: number; head?: string; choice?: string; verified?: boolean; checks_failed?: number; seq?: number;
}
export interface HandoffBlocker {
  kind: 'dependency' | 'spec_blocked' | 'retry_cap' | 'review_open' | 'check_failed' | 'evidence_failed' | 'outcome_failed';
  detail: string;
  /** The free text behind it (a block note, a failed check, a run's note), without the English around it in detail. */
  note?: string;
  id?: string; state?: 'open' | 'missing' | 'cancelled' | 'restricted'; status?: string; title?: string; open?: number; pass?: number; item?: number;
  /** The failed check's name in the evidence bundle. */
  name?: string;
}
export interface HandoffQuestion { kind: 'ask' | 'needs_user' | 'message'; text: string; from: string; display_from: string; at: string; to?: string; seq?: number; message_kind?: string }
export interface NextResponsible {
  actor: string | null; display_actor: string; via_member: string | null;
  role: 'human' | 'agent' | 'owner' | 'reviewer' | 'unassigned' | 'none';
  /** code: stable, for translations; reason: the same in English. */
  code: string; reason: string;
}
export interface HandoffDelta {
  last_agent: { actor: string; display_actor: string; via_member: string | null; at: string; action: string; source: 'activity' | 'review' | 'evidence' } | null;
  from_version: number | null; to_version: number;
  /** The newest MAX_CHANGES of them, oldest first; changes_omitted counts the older rest. */
  changes_since_last_agent: HandoffChange[]; changes_omitted: number;
  last_agent_changes: HandoffChange[];
  blockers: HandoffBlocker[]; questions: HandoffQuestion[]; next_responsible: NextResponsible;
}

/** pr_head: of the PR the card links, null when no write named one. unsure: the card's file list is from
 *  before the board logged commits, and its stored versions do not place it (pr-history.ts). other_list: it is of another PR,
 *  left behind when only the link was changed by hand: it tells nothing of this one. guessed: the card's stored versions could not
 *  be read just now, and the log alone may be wrong. */
export interface CardFacts { evidence: EvidenceFacts | null; reviewRuns: ReviewFacts[]; pr_head: LatestHead | null; unsure: boolean; other_list: boolean; guessed?: true; answeredAsks: AskFacts[] }

export interface WorkSummaryInput { task: Task; anchor: SummaryAnchor | null; activity: Activity[]; evidence: EvidenceFacts | null; reviewRuns: ReviewFacts[]; pr_head?: LatestHead | null; unsure?: boolean; other_list?: boolean; decisions: HumanDecisions }

export interface HandoffDeltaInput extends WorkSummaryInput {
  messages: MessageFacts[];
  /** The card's live ask, or null. */
  ask: AskFacts | null;
  /** Check items (items.ts) and the card's newest recorded outcome (outcome.ts). */
  items: { n: number; text: string; state: string; result: string }[];
  lastOutcome: { state: string; as_state?: string; note: string; reset_epoch?: number; run_id?: string } | null;
  /** Another card by id, or null when the board has none. `restricted`: the caller may not read that card, so nothing about
   *  it is told, not even whether it exists. */
  card: (id: string) => { closed: boolean; cancelled: boolean; status?: string; title?: string } | { restricted: true } | null;
  team?: TeamConfig;
}
