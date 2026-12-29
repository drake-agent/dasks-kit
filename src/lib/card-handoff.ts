// Card handoff (docs/cards.md "Handoff"): what a teammate or agent picking a card up needs to know, computed on read.
//   work_summary   the handoff summary, and whether the commit, review and human decision it was written against still hold
//   handoff_delta  what changed since the last agent, what still blocks the card, and who is next
// The one stored piece is the summary's anchor, data/handoffs/<goal>/<slug>.json, committed with the card write that
// carries the summary. Everything else is a pure function of what the route passes in. Nothing here gates a write.
//
// Order, not clock: board timestamps have whole seconds, so what came after the summary is read from the activity log's
// order (the anchor names its own row), and ties across files are settled by card version and review pass.
// Unknown stays unknown: a card from before anchors existed has covered_version null, never 0, and evidence is called
// covered only when a timestamp proves it came first.
//
// The files below are read here directly, not through evidence.ts / review-runs.ts / asks.ts: those import write.ts,
// which imports this file, and a card write or read must not fail on a broken neighbour file.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { type Activity, decisionLines, holderOf, MAX_ACTIVITY } from './collab.ts';
import { cardOwner, isClosedStatus, type Task, TASK_ID_RE } from './schema.ts';
import { isoLocal } from './write-commit.ts';
import { displayActor, getTeamConfig, isHumanPrincipal, parseAgentActor, type TeamConfig } from './team.ts';
import * as boardFiles from './board-files.ts';
import { samePr } from './pr-status.ts';

// ---------- shapes ----------
export interface CommitRef { sha: string; source: 'touches_sha' | 'evidence' | 'review_run' }
export interface ReviewRef { pass: number; verdict: string; head: string; reviewer: string; actor: string; open: number; noted: number; at: string }
/** One human decision. verified: its signature was checked against a ledger that verifies as a whole. scope: the text that
 *  was signed, to compare the card with; it stays in here, never in an anchor or a reply (bareDecision). */
export interface DecisionRef { id: string; source: 'approval' | 'ask'; choice: string; who: string; at: string; revision: number | null; verified: boolean; scope?: string }
/** A card's human decisions, oldest first. `unverified`: a ledger exists but does not verify (or its key is missing), so
 *  the list may lack or misstate decisions. */
export interface HumanDecisions { state: 'verified' | 'unverified'; entries: DecisionRef[] }

/** The parts of an evidence bundle (evidence.ts) read here. */
export interface EvidenceFacts { card_version?: unknown; ci_sha?: string; checks?: { name: string; status: string; detail?: string }[]; recorded_by?: string; recorded_at?: string; card_pr?: unknown; pr_replaced?: unknown }
/** The parts of a stored review row (review-runs.ts) read here. */
export interface ReviewFacts { pass: number; verdict?: string; head?: string; reviewer?: string; actor?: string; open?: number; noted?: number; at?: string; ts?: string; builders?: string[]; card_version?: unknown; activity_count?: unknown; card_pr?: unknown; pr_replaced?: unknown }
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

export const MAX_CHANGES = 20;
const MAX_OWN_CHANGES = 8;
const MAX_TEXT = 200;

// ---------- small helpers ----------
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const short = (sha: string) => sha.slice(0, 10);
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

/** A version as stored or sent: 0 and '0' are version 0; undefined, null, '' and anything else that is no version are
 *  unknown (null). Never `Number(v || 0)`, which turns unknown into 0. */
export function parseOptionalVersion(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  return typeof v === 'string' && /^\d{1,15}$/.test(v.trim()) ? Number(v) : null;
}
/** A card file without a version is version 0 (schema.ts). */
const versionOf = (t: Pick<Task, 'version'>) => parseOptionalVersion(t.version) ?? 0;

/** Whole seconds of a timestamp, the finest the activity log has; null when there is none. */
const secOf = (at: unknown): number | null => { const ms = Date.parse(String(at ?? '')); return Number.isFinite(ms) ? Math.floor(ms / 1000) : null; };

/** Ledgers and messages keep UTC, the activity log this machine's own offset: shown side by side, both are the latter. */
const local = (at: string) => { const ms = Date.parse(at); return Number.isFinite(ms) ? isoLocal(new Date(ms)) : at; };

/** Two shas name the same commit: evidence may carry a short one (7-40 hex). */
export function sameSha(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()].sort((p, q) => p.length - q.length);
  return x.length >= 7 && y.startsWith(x);
}

// ---------- files ----------
const relIn = (dir: string, id: string, ext: string) => { const m = TASK_ID_RE.exec(id); return m ? path.join('data', dir, m[1], `${m[2]}.${ext}`) : ''; };
export const anchorRelPath = (id: string) => relIn('handoffs', id, 'json');

function readJson(root: string, rel: string): any {
  try { const j = JSON.parse(boardFiles.readFileSync(path.join(root, rel), 'utf8')); return j && typeof j === 'object' ? j : null; } catch { return null; }
}

export interface CardFacts { evidence: EvidenceFacts | null; reviewRuns: ReviewFacts[]; answeredAsks: AskFacts[] }
/** The card's evidence bundle, review rows and answered asks as on the board now; what is missing or unreadable is left out. */
export function readCardFacts(root: string, id: string): CardFacts {
  const ev = readJson(root, relIn('evidence', id, 'json'));
  const asks = readJson(root, relIn('asks', id, 'json'));
  let rows = '';
  try { rows = boardFiles.readFileSync(path.join(root, relIn('review-runs', id, 'jsonl')), 'utf8'); } catch { /* none yet */ }
  const reviewRuns: ReviewFacts[] = [];
  for (const l of rows.split('\n')) {
    if (!l.trim()) continue;
    try { const r = JSON.parse(l); if (Number.isInteger(r?.pass)) reviewRuns.push(r); } catch { /* a torn line */ }
  }
  return {
    evidence: ev?.card === id ? ev : null, reviewRuns,
    // A superseded ask was closed by the card moving on: nobody answered it.
    answeredAsks: Array.isArray(asks?.answered) ? asks.answered.filter((a: AskFacts) => a?.answer?.choice && a.answer.effect !== 'superseded') : [],
  };
}

/** The stored anchor, or null when there is none, it is unreadable, or it names a later version than the card has (the
 *  card file was put back by hand). */
export function readAnchor(root: string, t: Pick<Task, 'id' | 'version'>): SummaryAnchor | null {
  const a = readJson(root, anchorRelPath(t.id));
  const version = parseOptionalVersion(a?.card_version);
  if (a?.v !== 1 || a.card !== t.id || !a.covered || version === null || version > versionOf(t)) return null;
  return a;
}

/** An answered ask as a decision no ledger vouches for (yet): the board's routes check its entry and mark it verified. */
export function askDecision(a: AskFacts): DecisionRef {
  return { id: `ask:${a.id}`, source: 'ask', choice: a.answer!.choice, who: '', at: a.answer!.at, revision: null, verified: false };
}

function bareDecision(d: DecisionRef | null): DecisionRef | null {
  if (!d) return null;
  const { scope: _signed, ...rest } = d;
  return rest;
}
const reviewRef = (r: ReviewFacts | undefined): ReviewRef | null => (r ? {
  pass: r.pass, verdict: r.verdict ?? '', head: r.head ?? '', reviewer: r.reviewer ?? '', actor: r.actor ?? '', open: r.open ?? 0, noted: r.noted ?? 0, at: r.ts ?? r.at ?? '',
} : null);
const evidenceHash = (e: EvidenceFacts | null) => (e ? sha256(JSON.stringify(e)) : null);

/** Whether the evidence and the last review were recorded after the anchor: known by identity, not by clock. */
function sinceAnchor(a: SummaryAnchor, evidence: EvidenceFacts | null, reviewRuns: ReviewFacts[]) {
  const last = reviewRef(reviewRuns.at(-1)), seen = a.covered.review;
  return {
    evidence: !!evidence && evidenceHash(evidence) !== a.covered.evidence_sha256,
    review: !!last && !(seen?.pass === last.pass && seen.head === last.head && seen.at === last.at),
  };
}

/** Does this row say the write changed field k? An edit row lists its fields; a note is a person's own words. */
const wrote = (a: Activity, k: string) => a.action !== 'note' && (a.note ?? '').split(/,\s*/).includes(k);
/** Was row k written after review r? By the row count the review recorded, while the capped log still counts from the
 *  start; else by time. The same second is unknown and counts as after: a review is never credited with what it may not
 *  have seen. */
function rowAfterReview(log: Activity[], k: number, r: ReviewFacts): boolean {
  const count = parseOptionalVersion(r.activity_count);
  if (count !== null && log.length < MAX_ACTIVITY) return k >= count;
  return (secOf(log[k].at) ?? Infinity) >= (secOf(r.ts ?? r.at) ?? -Infinity);
}
/** An earlier review pass read this commit: the one proof that the last pass, on another commit, read a newer one. */
const readEarlier = (reviewRuns: ReviewFacts[], sha: string) => reviewRuns.slice(0, -1).some((p) => !!p.head && sameSha(p.head, sha));

/** The commit the card is at: the later of its touches_sha and the evidence's commit, by time, or because the summary or
 *  an older review already knew the card at touches_sha. A review of another commit moves it only when an earlier pass
 *  read the one named so far and nothing named that one again since: a late review of an old commit moves nothing. */
function latestCommit(t: Task, log: Activity[], evidence: EvidenceFacts | null, reviewRuns: ReviewFacts[], anchor: SummaryAnchor | null): CommitRef | null {
  const a = anchor?.cleared ? null : anchor;
  const news = a ? sinceAnchor(a, evidence, reviewRuns) : { evidence: false, review: false };
  const row = reviewRuns.at(-1), r = row && !reviewForOldPr(t, log, row) ? reviewRef(row) : null;
  const activeEv = liveEvidence(t, log, evidence, a);
  const evidenceSec = secOf(activeEv?.recorded_at) ?? 0;
  // In the same second the evidence counts as later, so a check of another commit is never missed.
  const reviewIsLater = news.review !== news.evidence ? news.review : (secOf(r?.at) ?? 0) > evidenceSec;
  const named: CommitRef | null = t.touches_sha ? { sha: t.touches_sha, source: 'touches_sha' } : null;
  const checked: CommitRef | null = activeEv?.ci_sha ? { sha: activeEv.ci_sha, source: 'evidence' } : null;
  const namedRow = log.findLastIndex((x) => wrote(x, 'touches_sha')), namedAt = secOf(log[namedRow]?.at);
  let at = named ?? checked;
  if (named && checked && !sameSha(named.sha, checked.sha)) {
    const known = (!!r?.head && sameSha(r.head, named.sha) && !reviewIsLater) || readEarlier(reviewRuns, named.sha)
      || (news.evidence && !!a?.covered.commit && sameSha(a.covered.commit.sha, named.sha));
    if (namedAt !== null && namedAt !== evidenceSec ? evidenceSec > namedAt : known) at = checked;
  }
  if (!r?.head) return at;
  if (!at) return { sha: r.head, source: 'review_run' };
  const later = at === checked ? reviewIsLater : namedRow < 0 || !rowAfterReview(log, namedRow, row!);
  return !sameSha(at.sha, r.head) && later && readEarlier(reviewRuns, at.sha) ? { sha: r.head, source: 'review_run' } : at;
}

/** The PR a review or an evidence bundle was recorded on, stamped by the board: the card's link then, and how many PRs the
 *  card had dropped by then. */
export interface PrStamp { card_pr: string; pr_replaced: number }
export const prStamp = (t: Pick<Task, 'pr' | 'pr_replaced'>): PrStamp => ({ card_pr: t.pr ?? '', pr_replaced: Number(t.pr_replaced || 0) });

/** Was this record made for a PR the card has since dropped? With a link, by the link. Without one it was made for the
 *  next PR to be linked, so it goes when that one is dropped: when the card's count moved on. A record from before the
 *  board stamped them is older than anything it counted; `byLog` tells what the log knows of swaps before the count. */
function madeForOldPr(t: Pick<Task, 'pr' | 'pr_replaced'>, record: { card_pr?: unknown; pr_replaced?: unknown }, byLog: () => boolean): boolean {
  if (typeof record.card_pr === 'string' && record.card_pr.trim()) return !samePr(record.card_pr, t.pr);
  const then = parseOptionalVersion(record.pr_replaced);
  return (parseOptionalVersion(t.pr_replaced) ?? 0) > (then ?? 0) || (then === null && byLog());
}
/** Uncounted swaps, from the log alone: the last edit of the PR link that comes after a row which may have linked one
 *  (a finish does not say). `from`: rows before it are known to have left the card without a PR. */
function swapRow(log: Activity[], from = 0): number | null {
  const first = log.findIndex((a, k) => k >= from && (wrote(a, 'pr') || a.action === 'finish' || a.to === 'review'));
  const last = log.findLastIndex((a) => wrote(a, 'pr'));
  return first >= 0 && last > first ? last : null;
}

function reviewForOldPr(t: Pick<Task, 'pr' | 'pr_replaced' | 'touches_sha'>, log: Activity[], r: ReviewFacts): boolean {
  return madeForOldPr(t, r, () => {
    if (t.touches_sha && r.head && sameSha(t.touches_sha, r.head)) return false; // the commit it read is still the card's
    const after = log.findIndex((_, k) => rowAfterReview(log, k, r));
    const swap = r.card_pr !== '' ? swapRow(log) : after < 0 ? null : swapRow(log, after);
    return swap !== null && rowAfterReview(log, swap, r);
  });
}

/** The evidence bundle, unless it was recorded for a PR the card has since dropped. Judged on its own: a review of the new
 *  PR says nothing about whose evidence this is. */
function liveEvidence(t: Task, log: Activity[], evidence: EvidenceFacts | null, anchor: SummaryAnchor | null): EvidenceFacts | null {
  if (!evidence) return null;
  const old = madeForOldPr(t, evidence, () => {
    const swap = swapRow(log);
    if (swap === null) return false;
    const at = secOf(evidence.recorded_at), rowAt = secOf(log[swap].at), v = parseOptionalVersion(evidence.card_version);
    if (at !== null && rowAt !== null && at !== rowAt) return at < rowAt;
    // In the same second the row's lowest possible version decides, so a later write never demotes the new PR's evidence.
    const { low } = versionBounds(log, rowVersions(log, versionOf(t), anchor, anchor ? summaryRow(t, anchor, log) : null), versionOf(t), new Map());
    return v !== null && v < low[swap];
  });
  return old ? null : evidence;
}

/** The anchor file to commit with the write that leaves the card as `next`. activityText: the activity log as that write
 *  stores it, its own row last. decisions: the card's human decisions now; without it (a library caller) the answered
 *  asks stand in, unverified. */
export function summaryAnchorFile(root: string, next: Task, activityText: string, actor: string, at: string, decisions?: () => HumanDecisions): { rel: string; content: string } {
  const rows = activityText.split('\n').filter(Boolean);
  const base = {
    v: 1 as const, card: next.id, card_version: versionOf(next), summary_by: next.summary_by || '', summary_at: next.summary_at || '',
    anchored_by: actor, anchored_at: at, activity_count: rows.length, activity_sha256: sha256(rows.at(-1) ?? ''),
  };
  let anchor: SummaryAnchor;
  if (!next.summary?.trim()) {
    anchor = { ...base, cleared: true, summary_sha256: null, covered: { commit: null, review: null, decision: null, decision_state: 'verified', evidence_version: null, evidence_at: null, evidence_sha256: null } };
  } else {
    const f = readCardFacts(root, next.id);
    const d = decisions?.() ?? { state: 'verified' as const, entries: f.answeredAsks.map(askDecision) };
    anchor = { ...base, summary_sha256: sha256(next.summary), covered: {
      commit: latestCommit(next, rows.map((l) => JSON.parse(l)), f.evidence, f.reviewRuns, null), review: reviewRef(f.reviewRuns.at(-1)), decision: bareDecision(d.entries.at(-1) ?? null), decision_state: d.state,
      evidence_version: parseOptionalVersion(f.evidence?.card_version), evidence_at: f.evidence?.recorded_at ?? null, evidence_sha256: evidenceHash(f.evidence),
    } };
  }
  return { rel: anchorRelPath(next.id), content: JSON.stringify(anchor, null, 1) + '\n' };
}

// ---------- reading the activity log ----------
/** Rows other cards or the board's timer add: they carry no version bump and are nobody's turn on this card. */
const NO_VERSION = new Set(['unblocked', 'alarm', 'hidden']);
/** Stands in for a row the caller may not see: it keeps the others' positions (anchors and review rows count rows) and
 *  shows up nowhere. */
export const HIDDEN_ROW: Activity = { at: '', actor: '', action: 'hidden' };
/** Writes that say nothing new about the work: names, the live now line, and picking the card up. */
const QUIET_ACTIONS = new Set(['rename', 'i18n', 'now', 'alarm', 'hidden']);
const QUIET_FIELDS = new Set(['touches_actual', 'touches_sha', 'stage', 'title_ko', 'title_en']);
function isQuiet(a: Activity): boolean {
  if (QUIET_ACTIONS.has(a.action)) return true;
  // The next one taking the card is the handoff working, not news the summary missed.
  if (a.action === 'claim' || a.to === 'doing') return !a.from || a.from === 'todo';
  // PR file lists have their own check (the commit row); a stage is a progress mark.
  return a.action === 'edit' && !a.to && !!a.note && a.note.split(', ').every((k) => QUIET_FIELDS.has(k));
}

/** Where the write that carried the summary sits in the log: its index, -1 when it fell off the front of the capped log
 *  (every row left is newer), null when it cannot be told. */
function summaryRow(t: Task, anchor: SummaryAnchor | null, log: Activity[]): number | null {
  if (anchor) {
    const is = (a: Activity | undefined) => !!a && sha256(JSON.stringify(a)) === anchor.activity_sha256;
    if (is(log[anchor.activity_count - 1])) return anchor.activity_count - 1;
    const i = log.findLastIndex(is);
    return i >= 0 ? i : log.length >= MAX_ACTIVITY ? -1 : null;
  }
  if (!t.summary_at) return null;
  const same = log.flatMap((a, i) => (a.at === t.summary_at && a.actor === t.summary_by ? [i] : []));
  // An edit row lists its fields; any other row (finish, release, a note) may have carried the summary too: the last one.
  return same.findLast((i) => /\bsummary\b/.test(log[i].note ?? '')) ?? same.at(-1) ?? null;
}

/** The rows after the summary's own write. Without a known row only a later second counts as after. */
function rowsAfterSummary(log: Activity[], row: number | null, at: string): Activity[] {
  if (row !== null) return log.slice(row + 1);
  const base = secOf(at);
  return base === null ? [] : log.filter((a) => (secOf(a.at) ?? -Infinity) > base);
}

/** The card version each row left behind, where it can be proven: every version since a known point has its own row. An
 *  alive beat bumps the version without a row, so a gap makes the rows before it unknown (null), not guessed. */
function rowVersions(log: Activity[], current: number, anchor: SummaryAnchor | null, row: number | null): (number | null)[] {
  if (current === 0) return log.map(() => 0); // versions only go up
  const out: (number | null)[] = log.map(() => null);
  const fill = (from: number, base: number) => {
    if (log.slice(from).filter((a) => !NO_VERSION.has(a.action)).length !== current - base) return;
    let v = base;
    for (let i = from; i < log.length; i++) { if (!NO_VERSION.has(log[i].action)) v++; out[i] = v; }
  };
  fill(0, 0);
  if (anchor && row !== null && row >= 0) { out[row] = anchor.card_version; fill(row + 1, anchor.card_version); }
  return out;
}

// ---------- work summary ----------
export interface WorkSummaryInput { task: Task; anchor: SummaryAnchor | null; activity: Activity[]; evidence: EvidenceFacts | null; reviewRuns: ReviewFacts[]; decisions: HumanDecisions }

/** When something was recorded, seen from the summary. `unknown`: the same second, or a time is missing. */
type When = 'before' | 'after' | 'unknown';
/** What the three coverage checks share. `a`: the anchor, unless it only records that the summary was cleared. */
interface Facts extends Pick<WorkSummaryInput, 'evidence' | 'reviewRuns' | 'decisions'> {
  t: Task; log: Activity[]; a: SummaryAnchor | null; row: number | null;
  when: (at: unknown) => When; evidenceWhen: When; reviewWhen: When;
  /** Adds a stale reason and returns its text. */
  flag: (kind: StaleReason['kind'], code: string, detail: string) => string;
}

function commitCoverage({ t, log, a, row, evidence, reviewRuns, evidenceWhen, reviewWhen, flag }: Facts): Coverage<CommitRef> {
  const current = latestCommit(t, log, evidence, reviewRuns, a);
  const touchedAt = log.findLastIndex((x) => wrote(x, 'touches_sha'));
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

function reviewCoverage({ t, log, a, reviewRuns, reviewWhen, when, flag }: Facts, head: CommitRef | null): Coverage<ReviewRef> {
  const row = reviewRuns.at(-1), current = reviewRef(row);
  const covered = a ? a.covered.review : reviewRef(reviewRuns.findLast((r) => when(r.ts ?? r.at) === 'before'));
  if (!covered && !current) return { status: 'absent', covered: null, current: null };
  if (!current) return { status: 'stale', covered, current: null, reason: flag('review', 'review_gone', `review pass ${covered!.pass} is no longer on the card`) };
  if (row && reviewForOldPr(t, log, row)) return { status: 'stale', covered, current, reason: flag('review', 'review_pr', `review pass ${current.pass} was for another PR`) };
  if (reviewWhen === 'after') return { status: 'stale', covered, current, reason: flag('review', covered ? 'review_newer' : 'review_added', `review pass ${current.pass} (${current.verdict}) was recorded after the summary`) };
  if (head && current.head && !sameSha(current.head, head.sha)) return { status: 'stale', covered, current, reason: flag('review', 'review_head', `review pass ${current.pass} read ${short(current.head)}; the card is at ${short(head.sha)}`) };
  if (reviewWhen === 'unknown') return { status: 'unlinked', covered: null, current, reason: 'no record of whether the summary was written after this review' };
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

/** No summary: nothing is covered, but what is on the card still shows. */
function uncovered({ task: t, anchor, activity, evidence, reviewRuns, decisions }: WorkSummaryInput): WorkSummary['coverage'] {
  const row = <T>(x: T | null): Coverage<T> => ({ status: x ? 'unlinked' : 'absent', covered: null, current: x });
  const decision = row(decisions.state === 'verified' ? bareDecision(decisions.entries.at(-1) ?? null) : null);
  if (decisions.state === 'unverified' || decision.current?.verified === false) decision.status = 'unverified';
  return { commit: row(latestCommit(t, activity, evidence, reviewRuns, anchor)), review: row(reviewRef(reviewRuns.at(-1))), decision };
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
  const last = reviewRef(reviewRuns.at(-1)), since = a && sinceAnchor(a, evidence, reviewRuns);
  const f: Facts = {
    evidence, reviewRuns, decisions, t, log, a, row, when, flag,
    evidenceWhen: !evidence ? 'before' : !since ? when(evidence.recorded_at) : since.evidence ? 'after' : 'before',
    reviewWhen: !last ? 'before' : !since ? when(last.at) : since.review ? 'after' : 'before',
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

// ---------- handoff delta ----------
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

/** Actor names the board itself writes under. */
const SYSTEM_ACTORS = new Set(['', 'board', 'board-alarm', 'server']);
/** 'user' is the person in every mode: a team board may hold cards from its solo days. */
const isPerson = (actor: string, team: TeamConfig) => actor === 'user' || isHumanPrincipal(actor, team);
const isAgent = (actor: string, team: TeamConfig) => !SYSTEM_ACTORS.has(actor) && !isPerson(actor, team);
const viaOf = (actor: string) => parseAgentActor(actor)?.via ?? null;

/** after: the log row it comes right behind (for a row, its own index). version only settles ties behind one row. */
interface Event { sec: number; after: number; phase: number; version: number; seq: number; row?: number; source?: 'activity' | 'review' | 'evidence'; change: HandoffChange }
const who = (actor: string) => ({ actor, display_actor: displayActor(actor) });

/** The lowest and the highest version each row can have left behind. Every write bumps the version by one and leaves a row,
 *  but an alive beat bumps it without one: `low` counts up as if the beats came after the row, `high` counts down from the
 *  card's version as if they came before. A proven version, and a review that recorded both its row count and its version,
 *  pin them. */
function versionBounds(log: Activity[], versions: (number | null)[], current: number, pins: Map<number, number>): { low: number[]; high: number[] } {
  const low: number[] = [], high: number[] = [];
  for (let k = 0, v = 0; k < log.length; k++) {
    if (!NO_VERSION.has(log[k].action)) v++;
    v = low[k] = versions[k] ?? v;
    v = Math.max(v, pins.get(k) ?? 0); // beats between the row and the review: only the rows after it are higher
  }
  for (let k = log.length - 1, v = current; k >= 0; k--) {
    v = high[k] = versions[k] ?? Math.min(v, pins.get(k) ?? v);
    if (!NO_VERSION.has(log[k].action)) v--;
  }
  return { low, high };
}

/** Everything that happened to the card, oldest first. Within one second the activity log keeps its own order, and each
 *  other event goes right behind one row: a review behind the row it was recorded after, else, like evidence, behind the
 *  last write that surely made no later version than it names; a decision behind the last write that may have made the
 *  version it names. Where beats leave that open an agent's record so goes early and a person's decision late, and news is
 *  never lost. A message goes last. An old review row names no version: it goes before the summary that covers it and
 *  after one that does not, and before a person's write in its second, which might be news. */
function timeline(i: HandoffDeltaInput, versions: (number | null)[], summaryAt: number | null, team: TeamConfig): Event[] {
  const { activity: log, task } = i, anchor = i.anchor?.cleared ? null : i.anchor;
  const out: Event[] = [];
  /** The row a review was recorded after, while the capped log still counts from the start: exact even across beats. */
  const rowOf = (r: ReviewFacts): number | null => {
    const n = parseOptionalVersion(r.card_version) === null || log.length >= MAX_ACTIVITY ? null : parseOptionalVersion(r.activity_count);
    return n !== null && n >= 1 && n <= log.length ? n - 1 : null;
  };
  const pins = new Map<number, number>();
  for (const r of i.reviewRuns) { const k = rowOf(r); if (k !== null && !pins.has(k)) pins.set(k, parseOptionalVersion(r.card_version)!); }
  const { low, high } = versionBounds(log, versions, versionOf(task), pins);
  const secs: number[] = [];
  let sec = -Infinity;
  log.forEach((a, k) => {
    secs[k] = sec = Math.max(sec, secOf(a.at) ?? -Infinity); // a row with a missing or earlier time still comes after the one above it
    if (a.action === HIDDEN_ROW.action) return;
    out.push({ sec, after: k, phase: 0, version: 0, seq: k, row: k, source: 'activity', change: {
      kind: a.action === 'answer' ? 'decision' : a.to && a.from ? 'status' : 'activity', at: a.at ?? '', ...who(a.actor ?? ''), action: a.action ?? '',
      ...(a.from ? { from: a.from } : {}), ...(a.to ? { to: a.to } : {}), ...(a.note ? { note: a.note } : {}), ...(versions[k] !== null ? { version: versions[k]! } : {}),
    } });
  });
  /** The last row of an earlier second than `at`, or of the same one if it `fits`. */
  const behind = (at: number, fits: (k: number) => boolean) => secs.findLastIndex((s, k) => s < at || (s === at && fits(k)));
  const reviewPlace = (r: ReviewFacts, at: number, v: number | null): { sec: number; after: number } => {
    const k = rowOf(r);
    if (k !== null) return { sec: Math.max(at, secs[k]), after: k };
    if (v !== null) return { sec: at, after: behind(at, (n) => high[n] <= v) };
    if (anchor?.covered.review && r.pass <= anchor.covered.review.pass) return { sec: at, after: behind(at, (n) => (summaryAt === null ? high[n] < anchor.card_version : n < summaryAt)) };
    const from = anchor && summaryAt !== null ? summaryAt + 1 : 0;
    const person = log.findIndex((a, n) => n >= from && secs[n] === at && !isAgent(a.actor ?? '', team));
    return { sec: at, after: behind(at, (n) => person < 0 || n < person) };
  };
  for (const [k, r] of i.reviewRuns.entries()) {
    const ref = reviewRef(r)!, v = parseOptionalVersion(r.card_version);
    out.push({ ...reviewPlace(r, secOf(ref.at) ?? -Infinity, v), phase: 1, version: v ?? -1, seq: k, source: 'review', change: {
      kind: 'review', at: ref.at, ...who(ref.actor), action: 'review', pass: ref.pass, verdict: ref.verdict, open: ref.open, ...(ref.head ? { head: ref.head } : {}), ...(v !== null ? { version: v } : {}),
    } });
  }
  const usedAnswer = new Set<number>();
  for (const [k, d] of i.decisions.entries.entries()) {
    // An ask's answer is signed first, then writes its own activity row; enrich that row once instead of dropping id/choice/verified.
    if (d.source === 'ask') {
      const dSec = secOf(d.at);
      const ans = out.find((e) => e.source === 'activity' && e.change.action === 'answer' && !usedAnswer.has(e.row!)
        && (dSec === null || e.sec >= dSec - 1) && (!d.who || e.change.actor === d.who)
        && (!e.change.note || !e.change.note.includes('answer: ') || e.change.note.includes(`answer: ${d.choice} `) || e.change.note.endsWith(`answer: ${d.choice}`)));
      if (ans) {
        usedAnswer.add(ans.row!);
        ans.change.id = d.id; ans.change.choice = d.choice; ans.change.verified = d.verified;
        continue;
      }
    }
    const at = secOf(d.at) ?? -Infinity, v = d.revision;
    out.push({ sec: at, after: behind(at, (n) => v === null || low[n] <= v), phase: 2, version: v ?? Infinity, seq: k, change: {
      kind: 'decision', id: d.id, at: local(d.at), ...who(d.who), action: 'decision', choice: d.choice, verified: d.verified, ...(v !== null ? { version: v } : {}),
    } });
  }
  if (i.evidence) {
    const e = i.evidence, v = parseOptionalVersion(e.card_version), at = secOf(e.recorded_at) ?? -Infinity;
    out.push({ sec: at, after: behind(at, (n) => v === null || high[n] <= v), phase: 1, version: v ?? Infinity, seq: 0, source: 'evidence', change: {
      kind: 'evidence', at: e.recorded_at ?? '', ...who(e.recorded_by ?? ''), action: 'evidence', ...(e.ci_sha ? { head: e.ci_sha } : {}), ...(v !== null ? { version: v } : {}),
      checks_failed: failedChecks(e).length,
    } });
  }
  for (const m of i.messages) out.push({ sec: secOf(m.ts) ?? -Infinity, after: Infinity, phase: 3, version: 0, seq: m.seq, change: { kind: 'message', at: local(m.ts), ...who(m.from), action: m.kind, note: oneLine(m.text), seq: m.seq } });
  const cmp = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => cmp(a.sec, b.sec) || cmp(a.after, b.after) || a.phase - b.phase || cmp(a.version, b.version) || a.seq - b.seq);
}

/** The card version right after an event. One that names none (an old review row) bumped none: it is the version of the
 *  write before it, when that is proven and no write shares its second, else unknown. */
function versionAt(events: Event[], k: number): number | null {
  if (events[k].change.version !== undefined) return events[k].change.version;
  const isWrite = (e: Event) => e.row !== undefined && !NO_VERSION.has(e.change.action);
  if (events.some((e) => isWrite(e) && e.sec === events[k].sec)) return null;
  return events.findLast((e, i) => i < k && isWrite(e))?.change.version ?? null;
}

export function buildHandoffDelta(i: HandoffDeltaInput): HandoffDelta {
  const team = i.team ?? getTeamConfig();
  const { task: t, activity: log, anchor } = i;
  const current = versionOf(t);
  const row = summaryRow(t, anchor, log);
  const versions = rowVersions(log, current, anchor, row);
  const events = timeline(i, versions, row, team);
  // A turn is something an agent did to this card: not a translation, not another card closing.
  const turn = (e: Event) => !!e.source && isAgent(e.change.actor, team) && !NO_VERSION.has(e.change.action) && e.change.action !== 'rename' && e.change.action !== 'i18n';
  let last = events.findLastIndex(turn);
  // Taking the card hands nothing off: the last agent is whoever worked on it before, also when the same one comes back.
  if (last >= 0 && events[last].change.action === 'claim') {
    const prev = events.findLastIndex((e, k) => k < last && turn(e) && e.change.action !== 'claim');
    if (prev >= 0) last = prev;
  }
  const L = last >= 0 ? events[last] : null;
  // A message it sent right after its last write belongs to its turn: it is not news since then.
  let end = last;
  while (L && events[end + 1]?.change.kind === 'message' && events[end + 1].change.actor === L.change.actor) end++;
  const since = events.slice(end + 1).map((e) => e.change);
  const own: HandoffChange[] = [];
  for (let k = end; k >= 0 && events[k].change.actor === L!.change.actor; k--) { own.unshift(events[k].change); if (events[k].change.action === 'claim') break; }
  const shown = since.slice(-MAX_CHANGES);
  const blockers = blockersOf(i);
  return {
    last_agent: L ? { ...who(L.change.actor), via_member: viaOf(L.change.actor), at: L.change.at, action: L.change.action, source: L.source! } : null,
    from_version: L ? versionAt(events, last) : null, to_version: current,
    changes_since_last_agent: shown, changes_omitted: since.length - shown.length,
    last_agent_changes: own.slice(-MAX_OWN_CHANGES),
    blockers, questions: questionsOf(i), next_responsible: nextOf(i, versions, team, L?.change.actor ?? '', blockers),
  };
}

/** Card ids in depends_on, as hand-written files spell it too ("none", a trailing "# note"). */
export const dependencies = (t: Pick<Task, 'depends_on'>) => [...new Set(String(t.depends_on ?? '').replace(/#[\s\S]*$/, '').split(/[\s,]+/).filter((d) => d && d.toLowerCase() !== 'none'))];

/** The checks the evidence bundle records as failed. */
const failedChecks = (e: EvidenceFacts | null) => (Array.isArray(e?.checks) ? e.checks : []).filter((c) => c?.status === 'fail');

function blockersOf({ task: t, anchor, activity, evidence, reviewRuns, items, lastOutcome, card }: HandoffDeltaInput): HandoffBlocker[] {
  if (isClosedStatus(t.status)) return [];
  const out: HandoffBlocker[] = [];
  for (const id of dependencies(t)) {
    const d = card(id);
    if (d && 'restricted' in d) { out.push({ kind: 'dependency', id, state: 'restricted', detail: `depends on ${id}, which this token may not read` }); continue; }
    if (d?.closed && !d.cancelled) continue;
    const state = !d ? 'missing' : d.cancelled ? 'cancelled' : 'open';
    out.push({ kind: 'dependency', id, state, ...(d?.status ? { status: d.status } : {}), ...(d?.title ? { title: d.title } : {}), detail: state === 'open' ? `waits on ${id}` : `waits on ${id}, which is ${state}` });
  }
  if (t.spec_state === 'blocked') out.push({ kind: 'spec_blocked', detail: `spec blocked${t.blocked_by ? ` by ${displayActor(t.blocked_by)}` : ''}${t.block_note ? `: ${oneLine(t.block_note)}` : ''}`, ...(t.block_note ? { note: oneLine(t.block_note) } : {}) });
  if (t.lane === 'failed-terminal') out.push({ kind: 'retry_cap', detail: 'retry cap reached: its attempts must be reset' });
  const rRow = reviewRuns.at(-1), r = rRow && !reviewForOldPr(t, activity, rRow) ? reviewRef(rRow) : null;
  if (r?.verdict === 'open') out.push({ kind: 'review_open', pass: r.pass, open: r.open, detail: `review pass ${r.pass} left ${r.open} open finding${r.open === 1 ? '' : 's'}` });
  for (const it of items) if (it.state === 'failed') { const note = `${oneLine(it.text)}${it.result ? ` (${oneLine(it.result)})` : ''}`; out.push({ kind: 'check_failed', item: it.n, note, detail: `check ${it.n} failed: ${note}` }); }
  const activeEv = liveEvidence(t, activity, evidence, anchor?.cleared ? null : anchor);
  for (const c of failedChecks(activeEv)) {
    const name = oneLine(c.name), note = oneLine(c.detail);
    out.push({ kind: 'evidence_failed', name, ...(note ? { note } : {}), detail: `CI check "${name}" failed${note ? `: ${note}` : ''}` });
  }
  // A failed run stands in the way until its attempts are reset or another run starts.
  const o = lastOutcome, sameRun = !o?.run_id || !t.run_id || o.run_id === t.run_id;
  if (o && sameRun && (o.as_state ?? o.state) === 'failed' && (o.reset_epoch ?? 0) === Number(t.reset_epoch || 0)) out.push({ kind: 'outcome_failed', note: oneLine(o.note), detail: `last run failed: ${oneLine(o.note)}` });
  return out;
}

function questionsOf({ task: t, ask, messages }: HandoffDeltaInput): HandoffQuestion[] {
  if (isClosedStatus(t.status)) return [];
  const out: HandoffQuestion[] = [];
  const from = (a: string) => ({ from: a, display_from: displayActor(a) });
  if (ask) out.push({ kind: 'ask', text: oneLine(ask.wants), ...from(ask.asked_by ?? ''), at: ask.asked_at ?? '' });
  else if (t.needs_user?.trim()) out.push({ kind: 'needs_user', text: oneLine(t.needs_user), ...from(''), at: '' }); // an ask writes needs_user too
  const answered = new Set(messages.filter((m) => m.kind === 'answer').map((m) => m.reply_to));
  for (const m of messages) if ((m.kind === 'question' || m.kind === 'blocked-on') && !answered.has(m.seq)) out.push({ kind: 'message', message_kind: m.kind, text: oneLine(m.text), ...from(m.from), at: local(m.ts), to: m.to, seq: m.seq });
  return out;
}

/** next_owner values that name a job, not an actor (outcome.ts routes). */
const ROLE_WORDS = new Set(['reviewer', 'fix', 'retry']);

/** A person's reject or retry that still stands: their latest signed word, and the card has not entered review again since.
 *  Within one second only a proven version tells the order; what cannot be told keeps standing. */
function turnedDown({ decisions, activity: log }: HandoffDeltaInput, versions: (number | null)[]): DecisionRef | null {
  const d = decisions.entries.findLast((x) => x.verified && x.source === 'approval');
  if (!d || (d.choice !== 'reject' && d.choice !== 'retry')) return null;
  const entered = log.findLastIndex((a) => a.to === 'review');
  const from = secOf(log[entered]?.at), at = secOf(d.at), v = versions[entered] ?? null;
  if (from === null || at === null) return d;
  const before = at === from ? d.revision !== null && v !== null && d.revision < v : at < from;
  return before ? null : d;
}

/** Who acts on the card next, from its state alone. First match wins. */
function nextOf(i: HandoffDeltaInput, versions: (number | null)[], team: TeamConfig, lastAgent: string, blockers: HandoffBlocker[]): NextResponsible {
  const { task: t, ask, reviewRuns, evidence } = i;
  const to = (actor: string, code: string, reason: string, role?: NextResponsible['role']): NextResponsible =>
    ({ ...who(actor), via_member: viaOf(actor), role: role ?? (isPerson(actor, team) ? 'human' : 'agent'), code, reason });
  const open = (role: 'reviewer' | 'unassigned' | 'none', code: string, reason: string): NextResponsible => ({ actor: null, display_actor: '', via_member: null, role, code, reason });
  const owner = cardOwner(t);
  const named = t.next_owner?.trim() && !ROLE_WORDS.has(t.next_owner.trim()) ? t.next_owner.trim() : '';
  // The person behind the card: a named one, the owner, whoever an agent works for, else the board's (first) owner.
  const isOnTeam = (a: string) => (team.mode === 'team' ? isHumanPrincipal(a, team) : a === 'user');
  const person = [named, owner, viaOf(owner) ?? '', viaOf(t.claimed_by ?? '') ?? '', viaOf(lastAgent) ?? ''].find((a) => a && isOnTeam(a)) ?? (team.mode === 'team' ? team.owners[0] ?? owner : 'user');

  if (isClosedStatus(t.status)) return open('none', 'closed', `the card is ${t.status}`);
  if (ask || t.status === 'blocked-on-user') return to(person, 'answer', 'an open question waits for a person', 'human');
  if (t.spec_state === 'blocked') return to(owner, 'spec_blocked', 'the spec is blocked: its owner writes it again', 'owner');
  if (t.status === 'review') {
    const rRow = reviewRuns.at(-1), r = rRow && !reviewForOldPr(t, i.activity, rRow) ? rRow : undefined;
    const activeEv = liveEvidence(t, i.activity, evidence, i.anchor?.cleared ? null : i.anchor);
    const builder = t.claimed_by || r?.builders?.at(-1) || '';
    const back = (code: string, reason: string) => (builder ? to(builder, code, reason) : to(owner, code, reason, 'owner'));
    if (r?.verdict === 'open') return back('fix_findings', 'the last review left open findings');
    const no = turnedDown(i, versions);
    if (no) return back('revise', `${no.who || 'a person'} answered "${no.choice}": the work goes back`);
    if (failedChecks(activeEv).length || i.items.some((x) => x.state === 'failed')) return back('fix_checks', 'a check failed');
    if (t.needs_user?.trim()) return to(person, 'needs_user', 'the card asks for a person', 'human');
    return named ? to(named, 'review', 'the card waits for a review') : open('reviewer', 'review', 'the card waits for a review');
  }
  const holder = holderOf(t);
  if (holder) return t.claimed_by ? to(holder, 'working', 'holds the card and is working on it') : to(holder, 'working', 'owns the running card', 'owner');
  if (blockers.some((b) => b.kind === 'dependency')) return open('none', 'blocked_dep', 'waiting on dependencies');
  if (named) return to(named, 'handed_to', 'the card was handed to them');
  if (t.lane === 'failed-terminal' || t.lane === 'spec-rework') return to(owner, t.lane === 'failed-terminal' ? 'reset' : 'spec_rework', t.lane === 'failed-terminal' ? 'the retry cap is reached: the owner resets it' : 'the spec needs rework by the owner', 'owner');
  if (t.lane && t.lane !== 'none') return open('unassigned', 'pickup', `ready to be picked up on lane ${t.lane}`);
  return to(owner, 'start', 'owns the card, which nobody has claimed', 'owner');
}
