// What a card stands on for its handoff: its evidence bundle, review passes and answered asks as stored, each record with the
// PR it was made for (pr-links.ts), and which of them count for the PR the card links now.
//
// The files are read here directly, not through evidence.ts / review-runs.ts / asks.ts: those import write.ts, which
// imports the handoff, and a card write or read must not fail on a broken neighbour file.
import path from 'node:path';
import * as boardFiles from './board-files.ts';
import { type AskFacts, type CardFacts, type DecisionRef, type EvidenceFacts, type ReviewFacts, type ReviewRef, type SummaryAnchor } from './handoff-types.ts';
import { cardFile, parseOptionalVersion, sha256, versionOf } from './handoff-values.ts';
import { prHistory } from './pr-history.ts';
import { latestHead, prResolver } from './pr-links.ts';
import { samePr } from './pr-status.ts';
import { type Task } from './schema.ts';

export const anchorRelPath = (id: string) => cardFile('handoffs', id, 'json');

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A JSON object, or null for anything else: a missing file, a torn line, a bare value. */
function parseObject(text: string): Json | null {
  try { const v: unknown = JSON.parse(text); return isObject(v) ? v : null; } catch { return null; }
}
function readText(root: string, rel: string): string {
  try { return boardFiles.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; }
}

// Told apart by the fields every reader needs; the others are optional in the types and read as such.
const isEvidence = (v: Json | null, id: string): v is Json & EvidenceFacts => v?.card === id;
const isReview = (v: Json | null): v is Json & ReviewFacts => Number.isInteger(v?.pass);
/** A superseded ask was closed by the card moving on: nobody answered it. */
const isAnswered = (v: unknown): v is AskFacts => isObject(v) && isObject(v.answer) && !!v.answer.choice && v.answer.effect !== 'superseded';
const isAnchor = (v: Json | null, id: string): v is Json & SummaryAnchor => v?.v === 1 && v.card === id && isObject(v.covered);

/** The card's evidence bundle, review rows and answered asks as on the board now; what is missing or unreadable is left out.
 *  prLog: the PR log as the write in progress stores it. */
export function readCardFacts(root: string, id: string, prLog?: string): CardFacts {
  const evidence = parseObject(readText(root, cardFile('evidence', id, 'json')));
  const reviews = readText(root, cardFile('review-runs', id, 'jsonl')).split('\n').map(parseObject).filter(isReview);
  const answered = parseObject(readText(root, cardFile('asks', id, 'json')))?.answered;
  const originOf = prResolver(root, id, prLog), pr_head = latestHead(root, id, prLog);
  // Every head named since the log began is in it: only a file list from before needs the stored versions.
  const old = !pr_head && /^touches_sha:/m.test(readText(root, cardFile('tasks', id, 'md')));
  return {
    evidence: isEvidence(evidence, id) ? { ...evidence, made_for: originOf(evidence).made_for } : null,
    reviewRuns: reviews.map((r) => ({ ...r, ...originOf(r) })),
    pr_head, ...(old ? { listed: prHistory(root, id)?.listed ?? null } : {}),
    answeredAsks: Array.isArray(answered) ? answered.filter(isAnswered) : [],
  };
}

/** The stored anchor, or null when there is none, it is unreadable, or it names a later version than the card has (the
 *  card file was put back by hand). */
export function readAnchor(root: string, t: Pick<Task, 'id' | 'version'>): SummaryAnchor | null {
  const a = parseObject(readText(root, anchorRelPath(t.id)));
  if (!isAnchor(a, t.id)) return null;
  const version = parseOptionalVersion(a.card_version);
  return version !== null && version <= versionOf(t) ? a : null;
}

/** An answered ask as a decision no ledger vouches for (yet): the board's routes check its entry and mark it verified. */
export function askDecision(a: AskFacts): DecisionRef {
  return { id: `ask:${a.id}`, source: 'ask', choice: a.answer!.choice, who: '', at: a.answer!.at, revision: null, verified: false };
}
export function bareDecision(d: DecisionRef | null): DecisionRef | null {
  if (!d) return null;
  const { scope: _signed, ...rest } = d;
  return rest;
}

export const reviewRef = (r: ReviewFacts | undefined): ReviewRef | null => (r ? {
  pass: r.pass, verdict: r.verdict ?? '', head: r.head ?? '', reviewer: r.reviewer ?? '', actor: r.actor ?? '', open: r.open ?? 0, noted: r.noted ?? 0, at: r.ts ?? r.at ?? '',
} : null);
/** The checks the evidence bundle records as failed. */
export const failedChecks = (e: EvidenceFacts | null) => (Array.isArray(e?.checks) ? e.checks : []).filter((c) => c?.status === 'fail');
/** The bundle by its stored bytes; the PR it was made for is worked out on every read. */
export function evidenceHash(e: EvidenceFacts | null): string | null {
  if (!e) return null;
  const { made_for: _resolved, ...stored } = e;
  return sha256(JSON.stringify(stored));
}

/** The PR a record was made for: as worked out on read, else as stored. '' for none yet, null when unknown. */
const prOf = (r: EvidenceFacts | ReviewFacts): string | null => (r.made_for !== undefined ? r.made_for : typeof r.card_pr === 'string' ? r.card_pr.trim() : null);
/** Is this record known to be of the card's PR (or of the next one)? Only such a record tells which commit the PR is at. */
export const ofCardPr = (t: Pick<Task, 'pr'>, r: EvidenceFacts | ReviewFacts) => prOf(r) !== null && !forDroppedPr(t, r);
/** Was this record made for a PR the card has since dropped? Only a known PR says so: an unknown one keeps counting as a
 *  blocker, so open findings and failed checks never vanish on a guess. */
const forDroppedPr = (t: Pick<Task, 'pr'>, r: EvidenceFacts | ReviewFacts) => !!prOf(r) && !samePr(prOf(r), t.pr);
/** The evidence bundle, unless it was made for a PR the card has since dropped. */
export const liveEvidence = (t: Pick<Task, 'pr'>, e: EvidenceFacts | null) => (e && !forDroppedPr(t, e) ? e : null);
/** The last review pass that counts for the card's PR, if any. */
export const liveReview = (t: Pick<Task, 'pr'>, rows: ReviewFacts[]) => rows.findLast((r) => !forDroppedPr(t, r));
/** The review pass to show: the live one, else the last of any PR, which then reads as stale. */
export const shownReview = (t: Pick<Task, 'pr'>, rows: ReviewFacts[]) => liveReview(t, rows) ?? rows.at(-1);

/** Whether the evidence and the live review were recorded after the anchor: known by identity, not by clock. */
export function sinceAnchor(a: SummaryAnchor, evidence: EvidenceFacts | null, review: ReviewRef | null) {
  const seen = a.covered.review;
  return {
    evidence: !!evidence && evidenceHash(evidence) !== a.covered.evidence_sha256,
    review: !!review && (!seen || review.pass > seen.pass || (review.pass === seen.pass && (review.head !== seen.head || review.at !== seen.at))),
  };
}
