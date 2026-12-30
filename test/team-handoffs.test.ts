// Handoffs (src/lib/card-handoff.ts): work_summary against its evidence, handoff_delta since the last agent, both through
// the library, HTTP, MCP and the two CLIs; and the card panel's activity folding and handoff sections (app.js in a vm).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appSource } from './app-source.ts';
import { task, tempRepo } from './helpers.ts';
import { loadKey } from '../src/lib/auth.ts';
import { type Activity, decisionLines, MAX_ACTIVITY, readActivity } from '../src/lib/collab.ts';
import {
  anchorRelPath, buildHandoffDelta, buildWorkSummary, type DecisionRef, type EvidenceFacts, type HandoffDeltaInput, type HumanDecisions,
  parseOptionalVersion, readAnchor, readCardFacts, type ReviewFacts, sameSha, type SummaryAnchor, summaryAnchorFile,
} from '../src/lib/card-handoff.ts';
import { appendDecision, decisionRequest, entryId, WITNESS_REL, witnessContent } from '../src/lib/decisions.ts';
import { readEvidence, writeEvidence } from '../src/lib/evidence.ts';
import { appendReviewRun, parseReviewRun } from '../src/lib/review-runs.ts';
import { type Task } from '../src/lib/schema.ts';
import { recordTeamApproval } from '../src/lib/team-approvals.ts';
import { DEFAULT_TEAM, type TeamConfig } from '../src/lib/team.ts';
import { issueTeamToken } from '../src/lib/team-tokens.ts';
import { createTask, readTask, updateTask } from '../src/lib/write.ts';
import { askScope } from '../public/user-ask.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const SOLO: TeamConfig = DEFAULT_TEAM;
const TEAM: TeamConfig = { ...DEFAULT_TEAM, mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@acme.com' }, mina: { login: 'mina@acme.com' } } };
const VERIFIED = (...entries: DecisionRef[]): HumanDecisions => ({ state: 'verified', entries });
const at = (hms: string) => `2026-12-01T${hms}+09:00`;

// ---------- pure fixtures ----------
const row = (hms: string, actor: string, action: string, more: Partial<Activity> = {}): Activity => ({ at: at(hms), actor, action, ...more });
const review = (pass: number, head: string, hms: string, more: Partial<ReviewFacts> = {}): ReviewFacts => ({ pass, head, verdict: 'clean', open: 0, noted: 0, reviewer: 'gpt', actor: 'codex--mina', ts: at(hms), card_pr: '', ...more });
const approval = (revision: number, hms: string, more: Partial<DecisionRef> = {}): DecisionRef => ({ id: `A-${revision}`, source: 'approval', choice: 'approve', who: 'mina', at: at(hms), revision, verified: true, ...more });
const evidence = (sha: string, hms: string, version = 1): EvidenceFacts => ({ card_version: version, ci_sha: sha, checks: [], recorded_by: 'claude--alex', recorded_at: at(hms), card: 'atlas.t-auth', card_pr: '' });
const card = (over: Partial<Task> = {}): Task => task({ id: 'atlas.t-auth', owner: 'alex', version: '2', summary: 'Parser done.\nNext: wire the UI.', summary_by: 'claude--alex', summary_at: at('10:00:00'), ...over });

interface World { task: Task; log: Activity[]; evidence: EvidenceFacts | null; reviewRuns: ReviewFacts[]; decisions: HumanDecisions }
/** The anchor a write of this world's card would store, made by the real writer against real files: the card committed as it
 *  was created, without a PR, then its records. */
function anchorOf(w: World): SummaryAnchor {
  const { root, cleanup } = tempRepo([{ ...w.task, version: '1', pr: '' }]);
  try {
    const put = (rel: string, s: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), s); };
    if (w.evidence) put('data/evidence/atlas/t-auth.json', JSON.stringify(w.evidence));
    if (w.reviewRuns.length) put('data/review-runs/atlas/t-auth.jsonl', w.reviewRuns.map((r) => JSON.stringify(r)).join('\n') + '\n');
    if (w.evidence || w.reviewRuns.length) { execFileSync('git', ['-C', root, 'add', 'data']); execFileSync('git', ['-C', root, 'commit', '-qm', 'records']); }
    return JSON.parse(summaryAnchorFile(root, w.task, w.log.map((a) => JSON.stringify(a)).join('\n') + '\n', w.log.at(-1)!.actor, w.log.at(-1)!.at, () => w.decisions).content);
  } finally { cleanup(); }
}
const WRITE = row('10:00:00', 'claude--alex', 'release', { from: 'doing', to: 'todo' });
const world = (over: Partial<World> = {}): World => ({ task: card(), log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), WRITE], evidence: null, reviewRuns: [], decisions: VERIFIED(), ...over });
const summary = (w: World, anchor: SummaryAnchor | null) => buildWorkSummary({ task: w.task, anchor, activity: w.log, evidence: w.evidence, reviewRuns: w.reviewRuns, decisions: w.decisions });
const codes = (s: { stale_reasons: { code: string }[] }) => s.stale_reasons.map((r) => r.code);
// Approved, then only the summary was written: the one kind of write an approval survives besides the closing move.
const SUMMARY = row('10:00:00', 'claude--alex', 'edit', { note: 'summary' });
const FULL = (): World => world({ log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), SUMMARY], task: card({ touches_sha: A }), evidence: evidence(A, '09:50:00'), reviewRuns: [review(1, A, '09:51:00')], decisions: VERIFIED(approval(1, '09:52:00')) });

function delta(w: World, over: Partial<HandoffDeltaInput> = {}) {
  return buildHandoffDelta({ task: w.task, anchor: null, activity: w.log, evidence: w.evidence, reviewRuns: w.reviewRuns, decisions: w.decisions, messages: [], ask: null, items: [], lastOutcome: null, card: () => null, team: TEAM, ...over });
}

// ---------- feature 1: work summary ----------
test('parseOptionalVersion: 0 is a version; missing, empty and junk are unknown', () => {
  for (const [v, want] of [[0, 0], ['0', 0], [3, 3], ['12', 12], [undefined, null], [null, null], ['', null], ['x', null], [-1, null], [1.5, null], [NaN, null]] as const) assert.equal(parseOptionalVersion(v), want, String(v));
  assert.equal(sameSha(A, A.slice(0, 7).toUpperCase()), true);
  assert.equal(sameSha(A, B), false); assert.equal(sameSha('', A), false); assert.equal(sameSha('aaa', A), false, 'too short to name a commit');
});

test('work_summary: current when commit, review and decision all still hold', () => {
  const w = FULL(), s = summary(w, anchorOf(w));
  assert.equal(s.state, 'current', JSON.stringify(s.stale_reasons));
  assert.equal(s.covered_version, 2); assert.equal(s.current_version, 2);
  assert.equal(s.display_by, 'claude via alex');
  assert.deepEqual(s.coverage.commit.covered, { sha: A, source: 'touches_sha' });
  assert.equal(s.coverage.review.covered!.pass, 1); assert.equal(s.coverage.decision.covered!.who, 'mina');
  assert.deepEqual(s.absent, []); assert.deepEqual(s.stale_reasons, []);
});

test('work_summary: absent evidence is named, never invented; no summary is missing', () => {
  const w = world(), s = summary(w, anchorOf(w));
  assert.equal(s.state, 'partial'); assert.deepEqual(s.absent, ['commit', 'review', 'decision']);
  assert.deepEqual(Object.values(s.coverage).map((c) => [c.status, c.covered, c.current]), Array(3).fill(['absent', null, null]));
  const none = summary({ ...FULL(), task: card({ summary: '', summary_by: '', summary_at: '', touches_sha: A }) }, null);
  assert.equal(none.state, 'missing'); assert.equal(none.present, false); assert.equal(none.covered_version, null);
  assert.deepEqual(none.absent, ['summary']); assert.equal(none.coverage.commit.status, 'unlinked');
});

test('work_summary: commit drift, by the card, by evidence and by a review; a short sha of the same commit is no drift', () => {
  const w = FULL(), a = anchorOf(w);
  const moved = summary({ ...w, task: { ...w.task, touches_sha: B } }, a);
  assert.equal(moved.state, 'stale'); assert.equal(moved.coverage.commit.status, 'stale'); assert.ok(codes(moved).includes('commit_changed'));
  assert.equal(moved.coverage.review.status, 'stale', 'the review read another commit'); assert.ok(codes(moved).includes('review_head'));
  // touches_sha still names the old head; evidence recorded since names the new one
  const byEvidence = summary({ ...w, evidence: evidence(B, '10:05:00', 2) }, a);
  assert.deepEqual(byEvidence.coverage.commit.current, { sha: B, source: 'evidence' }); assert.ok(codes(byEvidence).includes('commit_changed'));
  const sameCommit = summary({ ...w, evidence: evidence(A.slice(0, 8), '10:05:00', 2) }, a);
  assert.equal(sameCommit.coverage.commit.status, 'current'); assert.deepEqual(codes(sameCommit), ['evidence_updated']);
  const n = world(), first = summary({ ...n, evidence: evidence(A, '10:05:00', 2) }, anchorOf(n));
  assert.equal(first.coverage.commit.status, 'stale'); assert.equal(first.coverage.commit.covered, null); assert.ok(codes(first).includes('commit_added'));
  assert.ok(codes(summary({ ...w, task: card(), evidence: null, reviewRuns: [] }, a)).includes('commit_gone'));
});

test('work_summary: a newer review pass is stale, in the same second too', () => {
  const w = FULL(), a = anchorOf(w);
  const s = summary({ ...w, reviewRuns: [...w.reviewRuns, review(2, A, '10:00:00', { verdict: 'open', open: 2 })] }, a);
  assert.equal(s.coverage.review.status, 'stale'); assert.equal(s.coverage.review.covered!.pass, 1); assert.equal(s.coverage.review.current!.pass, 2);
  assert.deepEqual(codes(s), ['review_newer']);
});

test('work_summary: a newer decision, and an approval the card outgrew, are stale', () => {
  const w = FULL(), a = anchorOf(w);
  const newer = summary({ ...w, decisions: VERIFIED(...w.decisions.entries, approval(2, '10:00:00', { choice: 'reject', who: 'alex' })) }, a);
  assert.deepEqual(codes(newer), ['decision_newer']); assert.equal(newer.coverage.decision.current!.choice, 'reject');
  // approved at v1, the PR changed at v2, the summary came at v3: the approval is for another card
  const log = [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('09:55:00', 'claude--alex', 'edit', { note: 'pr, pr_summary' }), WRITE];
  const drift: World = { ...w, log, task: card({ touches_sha: A, version: '3' }) };
  const s = summary(drift, anchorOf(drift));
  assert.equal(s.coverage.decision.status, 'stale'); assert.deepEqual(codes(s), ['decision_revision']);
  // the write that carries the summary, and the move that uses the approval, are not a drift
  const used = summary({ ...w, log: [...w.log, row('10:10:00', 'claude--alex', 'finish', { from: 'review', to: 'done' })], task: { ...w.task, version: '3', status: 'done' } }, a);
  assert.equal(used.coverage.decision.status, 'current'); assert.deepEqual(codes(used), ['card_updated']);
});

test('work_summary: a ledger that does not verify is unverified, never an approval and never "absent"', () => {
  const w = FULL(), a = anchorOf(w);
  const s = summary({ ...w, decisions: { state: 'unverified', entries: [] } }, a);
  assert.equal(s.coverage.decision.status, 'unverified'); assert.equal(s.coverage.decision.current, null); assert.equal(s.coverage.decision.covered, null);
  assert.equal(s.state, 'partial'); assert.ok(!s.absent.includes('decision'));
  const forged = summary({ ...w, decisions: VERIFIED(approval(1, '09:52:00', { id: 'ask:k1', source: 'ask', who: '', verified: false })) }, a);
  assert.equal(forged.coverage.decision.status, 'unverified');
  const none = summary({ ...world(), task: card({ summary: '' }), decisions: { state: 'unverified', entries: [] } }, null);
  assert.equal(none.coverage.decision.status, 'unverified');
  // unverified when the summary was written, verified now: it was never linked
  const blind = { ...w, decisions: { state: 'unverified' as const, entries: [] } };
  assert.equal(summary(w, anchorOf(blind)).coverage.decision.status, 'unlinked');
});

test('work_summary: later card updates count by order, not clock; names, now lines and claims do not', () => {
  const w = FULL(), a = anchorOf(w);
  const add = (...rows: Activity[]) => codes(summary({ ...w, log: [...w.log, ...rows], task: { ...w.task, version: String(2 + rows.length) } }, a));
  assert.deepEqual(add(row('10:00:00', 'alex', 'note', { note: 'use the v2 endpoint' })), ['decision_revision', 'card_updated'], 'same second, after the summary: the approval was for the card before it');
  assert.deepEqual(add(row('10:01:00', 'dasks-i18n', 'i18n'), row('10:02:00', 'alex', 'rename', { note: 'x' }), row('10:03:00', 'codex--mina', 'claim', { from: 'todo', to: 'doing' }), row('10:04:00', 'codex--mina', 'now', { note: 'reading' }), row('10:05:00', 'runner@mac', 'edit', { note: 'touches_actual, touches_sha' })), []);
  // rows of the same second before the summary's own row are not after it
  const early = { ...w, log: [w.log[0], row('10:00:00', 'alex', 'note', { note: 'before' }), SUMMARY] };
  assert.deepEqual(codes(summary(early, anchorOf(early))), []);
});

test('work_summary: the capped activity log still finds the summary\'s row; once it fell out every row is newer', () => {
  const old = Array.from({ length: MAX_ACTIVITY - 1 }, (_, i) => row('09:00:00', 'claude--alex', 'now', { note: `step ${i}` }));
  const w = world({ log: [...old, WRITE] }), a = anchorOf(w);
  assert.equal(a.activity_count, MAX_ACTIVITY);
  const slide = (...rows: Activity[]) => codes(summary({ ...w, log: [...w.log, ...rows].slice(-MAX_ACTIVITY) }, a));
  assert.deepEqual(slide(), []);
  assert.deepEqual(slide(row('10:00:00', 'alex', 'note', { note: 'hi' })), ['card_updated']);
  const flood = Array.from({ length: MAX_ACTIVITY }, () => row('09:00:00', 'alex', 'note', { note: 'clock went back' }));
  assert.deepEqual(slide(...flood), ['card_updated']);
});

test('work_summary: a summary edited in the file, or typed in after it was cleared, is stale', () => {
  const w = FULL(), a = anchorOf(w);
  assert.deepEqual(codes(summary({ ...w, task: { ...w.task, summary: 'Something else.' } }, a)), ['summary_edited']);
  const cleared = anchorOf({ ...w, task: card({ summary: '', summary_by: '', summary_at: '' }) });
  assert.equal(cleared.cleared, true); assert.equal(cleared.summary_sha256, null); assert.equal(cleared.covered.commit, null);
  const s = summary(w, cleared);
  assert.ok(codes(s).includes('summary_edited')); assert.equal(s.covered_version, null);
});

test('work_summary: version 0 stays 0 and an old card without an anchor stays unknown', () => {
  const w = world({ task: card({ version: '0' }) }), a = { ...anchorOf(w) };
  assert.equal(a.card_version, 0); assert.equal(summary(w, a).covered_version, 0); assert.equal(summary(w, a).current_version, 0);
  const old = summary(world({ task: card({ version: undefined }) }), null);
  assert.equal(old.covered_version, null); assert.equal(old.current_version, 0); assert.equal(old.state, 'partial');
});

test('work_summary: an old card links only what a timestamp proves', () => {
  const before = summary(FULL(), null);
  assert.equal(before.covered_version, null); assert.equal(before.state, 'partial', 'the version is unknown, so never "current"');
  assert.equal(before.coverage.review.status, 'current'); assert.equal(before.coverage.decision.status, 'current');
  assert.equal(before.coverage.commit.status, 'unlinked', 'touches_sha carries no time');
  const same = summary({ ...world(), evidence: evidence(A, '10:00:00'), reviewRuns: [review(1, A, '10:00:00')], decisions: VERIFIED(approval(1, '10:00:00')) }, null);
  assert.deepEqual(Object.values(same.coverage).map((c) => c.status), ['unlinked', 'unlinked', 'unlinked'], 'same second proves nothing');
  assert.deepEqual(same.absent, []);
  const after = summary({ ...world(), reviewRuns: [review(1, A, '09:00:00'), review(2, B, '11:00:00')] }, null);
  assert.equal(after.coverage.review.status, 'stale'); assert.equal(after.coverage.review.covered!.pass, 1);
  const bare = summary({ ...world({ log: [] }), task: card({ version: undefined, summary_by: undefined, summary_at: undefined }) }, null);
  assert.equal(bare.state, 'partial'); assert.equal(bare.by, ''); assert.deepEqual(bare.stale_reasons, []);
});

// ---------- feature 2: delta ----------
test('handoff_delta: the last agent, what people did since, and what that agent did in its own turn', () => {
  const w = world({ task: card({ version: '5' }), log: [
    row('09:00:00', 'alex', 'create', { to: 'todo' }), row('09:10:00', 'claude--alex', 'claim', { from: 'todo', to: 'doing' }), row('09:20:00', 'claude--alex', 'note', { note: 'parser' }),
    row('10:00:00', 'claude--alex', 'release', { from: 'doing', to: 'todo' }), row('10:30:00', 'mina', 'note', { note: 'use the v2 endpoint' }),
  ] });
  const d = delta(w);
  assert.deepEqual(d.last_agent, { actor: 'claude--alex', display_actor: 'claude via alex', via_member: 'alex', at: at('10:00:00'), action: 'release', source: 'activity' });
  assert.equal(d.from_version, 4); assert.equal(d.to_version, 5);
  assert.deepEqual(d.changes_since_last_agent.map((c) => [c.actor, c.action, c.note]), [['mina', 'note', 'use the v2 endpoint']]);
  assert.deepEqual(d.last_agent_changes.map((c) => c.action), ['claim', 'note', 'release']);
  // the next agent takes the card: its claim hands nothing off, so the delta still tells alex's agent's work
  const taken = delta({ ...w, task: { ...w.task, version: '6' }, log: [...w.log, row('10:31:00', 'codex--mina', 'claim', { from: 'todo', to: 'doing' })] });
  assert.equal(taken.last_agent!.actor, 'claude--alex'); assert.deepEqual(taken.changes_since_last_agent.map((c) => c.action), ['note', 'claim']);
  // a question it sent right after its last write is part of its turn, not news since
  const ask = delta({ ...w, log: w.log.slice(0, 4), task: { ...w.task, version: '4' } }, { messages: [{ seq: 1, from: 'claude--alex', to: '*', kind: 'question', reply_to: null, text: 'v1 or v2?', ts: at('10:00:05') }] });
  assert.deepEqual([ask.changes_since_last_agent.length, ask.last_agent!.action, ask.last_agent_changes.at(-1)!.kind, ask.questions.length], [0, 'release', 'message', 1]);
  // members are people in team mode only; "user" always is; board rows and other cards closing are nobody's turn
  assert.equal(delta(world({ log: [row('09:00:00', 'alex', 'create'), row('09:01:00', 'mina', 'note', { note: 'x' }), row('09:02:00', 'user', 'note', { note: 'x' }), row('09:03:00', 'board-alarm', 'alarm', { note: 'x' }), row('09:04:00', 'claude--alex', 'unblocked', { note: 'x' })] })).last_agent, null);
  for (const actor of ['claude-code@laptop', 'runner@mac']) assert.equal(delta(world({ log: [row('09:00:00', 'user', 'create'), row('09:01:00', actor, 'note', { note: 'x' })] }), { team: SOLO }).last_agent!.actor, actor);
});

test('handoff_delta: v0 is not unknown', () => {
  const agent = row('09:00:00', 'claude-code@laptop', 'note', { note: 'x' });
  const zero = delta(world({ task: card({ version: undefined }), log: [agent] }), { team: SOLO });
  assert.equal(zero.from_version, 0); assert.equal(zero.to_version, 0);
  // a log with more rows or fewer rows than versions proves nothing about the agent's row
  const gap = delta(world({ task: card({ version: '7' }), log: [agent, row('09:05:00', 'user', 'note', { note: 'y' })] }), { team: SOLO });
  assert.equal(gap.from_version, null); assert.equal(gap.to_version, 7);
  const byEvidence = delta(world({ task: card({ version: '2' }), log: [row('09:00:00', 'user', 'create')], evidence: evidence(A, '09:30:00', 0) }));
  assert.equal(byEvidence.last_agent!.source, 'evidence'); assert.equal(byEvidence.from_version, 0);
  const empty = delta(world({ task: card({ version: undefined }), log: [] }));
  assert.equal(empty.last_agent, null); assert.equal(empty.from_version, null); assert.equal(empty.to_version, 0); assert.deepEqual(empty.changes_since_last_agent, []);
  // the anchor names its row's version even when beats broke the count
  const w = world({ task: card({ version: '40' }) }), a = anchorOf(w);
  assert.equal(delta(w, { anchor: a }).from_version, 40);
});

test('handoff_delta: one second holds a write, a review, a decision, an answer and a message in causal order', () => {
  const T = '10:00:00';
  const log = [row('09:00:00', 'alex', 'create', { to: 'todo' }), row(T, 'claude--alex', 'finish', { from: 'doing', to: 'review' }), row(T, 'mina', 'note', { note: 'looks right' })];
  const w = world({ task: card({ version: '3', status: 'review' }), log, decisions: VERIFIED(approval(2, T)) });
  const d = delta(w, { messages: [{ seq: 1, from: 'mina', to: '*', kind: 'question', reply_to: null, text: 'ship today?', ts: at(T) }] });
  assert.equal(d.last_agent!.action, 'finish');
  // approved at v2 (what the agent handed over), before mina's note made v3
  assert.deepEqual(d.changes_since_last_agent.map((c) => c.kind), ['decision', 'activity', 'message']);
  // the pass the summary covers is before the agent's write, the next one after it
  const r = world({ task: card({ version: '2' }), log: log.slice(0, 2), reviewRuns: [review(1, A, T, { verdict: 'open', open: 1 })] }), a = anchorOf(r);
  assert.equal(delta(r, { anchor: a }).last_agent!.source, 'activity');
  const two = delta({ ...r, reviewRuns: [...r.reviewRuns, review(2, A, T)] }, { anchor: a });
  assert.equal(two.last_agent!.source, 'review'); assert.equal(two.last_agent!.actor, 'codex--mina');
  // a clock that went back does not reorder the log
  const back = delta(world({ log: [row('10:00:00', 'claude--alex', 'note', { note: 'a' }), row('09:00:00', 'mina', 'note', { note: 'b' })] }));
  assert.deepEqual(back.changes_since_last_agent.map((c) => c.note), ['b']);
});

test('handoff_delta: an ask\'s answer is told once; long tails are counted, not dropped silently', () => {
  const log = [row('09:00:00', 'claude--alex', 'ask', { to: 'blocked-on-user', from: 'doing', note: 'user decision k1 (taste)' }), row('09:30:00', 'mina', 'answer', { from: 'blocked-on-user', to: 'todo', note: 'mina answer: A' })];
  const d = delta(world({ log, decisions: VERIFIED(approval(1, '09:30:00', { id: 'ask:k1', source: 'ask', choice: 'A' })) }));
  assert.deepEqual(d.changes_since_last_agent.map((c) => [c.kind, c.action]), [['decision', 'answer']]);
  const many = delta(world({ log: [row('09:00:00', 'claude--alex', 'note', { note: 'x' }), ...Array.from({ length: 30 }, (_, i) => row('10:00:00', 'mina', 'note', { note: `n${i}` }))] }));
  assert.equal(many.changes_since_last_agent.length, 20); assert.equal(many.changes_omitted, 10); assert.equal(many.changes_since_last_agent.at(-1)!.note, 'n29');
});

test('handoff_delta: blockers and unanswered questions; a closed card has neither', () => {
  const w = world({ task: card({ status: 'todo', lane: 'failed-terminal' as any, spec_state: 'blocked', blocked_by: 'codex--mina', block_note: 'scope unclear', depends_on: 'atlas.t-open, atlas.t-done, atlas.t-gone, atlas.t-cut', needs_user: 'pick a colour' }), reviewRuns: [review(1, A, '09:00:00', { verdict: 'open', open: 2 })] });
  const cards: Record<string, any> = { 'atlas.t-open': { closed: false, cancelled: false, status: 'doing', title: 'Open one' }, 'atlas.t-done': { closed: true, cancelled: false }, 'atlas.t-cut': { closed: true, cancelled: true } };
  const msg = (seq: number, kind: string, reply_to: number | null = null) => ({ seq, from: 'codex--mina', to: '*', kind, reply_to, text: `m${seq}`, ts: at('09:30:00') });
  const extra: Partial<HandoffDeltaInput> = {
    card: (id) => cards[id] ?? null, items: [{ n: 1, text: 'loads fast', state: 'failed', result: '4 s' }, { n: 2, text: 'ok', state: 'done', result: '' }],
    lastOutcome: { state: 'failed', note: 'tests red' }, messages: [msg(1, 'question'), msg(2, 'blocked-on'), msg(3, 'answer', 1), msg(4, 'fyi')],
  };
  const d = delta(w, extra);
  assert.deepEqual(d.blockers.map((b) => [b.kind, b.id ?? '', b.state ?? '']), [['dependency', 'atlas.t-open', 'open'], ['dependency', 'atlas.t-gone', 'missing'], ['dependency', 'atlas.t-cut', 'cancelled'], ['spec_blocked', '', ''], ['retry_cap', '', ''], ['review_open', '', ''], ['check_failed', '', ''], ['outcome_failed', '', '']]);
  assert.match(d.blockers[3].detail, /codex via mina: scope unclear/); assert.equal(d.blockers[0].title, 'Open one');
  assert.deepEqual(d.questions.map((q) => [q.kind, q.seq ?? 0]), [['needs_user', 0], ['message', 2]]);
  const asked = delta({ ...w, task: { ...w.task, status: 'blocked-on-user' } }, { ...extra, ask: { id: 'k1', wants: 'JWT or sessions', asked_by: 'claude--alex', asked_at: at('09:00:00') } });
  assert.deepEqual(asked.questions.map((q) => q.kind), ['ask', 'message'], 'the ask and its needs_user copy count once');
  const shut = delta({ ...w, task: { ...w.task, status: 'done' } }, extra);
  assert.deepEqual([shut.blockers, shut.questions, shut.next_responsible.role], [[], [], 'none']);
  const rerun = delta({ ...w, task: { ...w.task, run_id: 'r2' } }, { ...extra, lastOutcome: { state: 'failed', note: 'tests red', run_id: 'r1' } });
  assert.ok(!rerun.blockers.some((b) => b.kind === 'outcome_failed'), 'another run has started since');
  const reset = delta({ ...w, task: { ...w.task, reset_epoch: '1' } }, extra);
  assert.ok(!reset.blockers.some((b) => b.kind === 'outcome_failed'), 'reset attempts leave the failed run behind');
});

test('handoff_delta: who is next, on a team board and alone', () => {
  const next = (over: Partial<Task>, extra: Partial<HandoffDeltaInput> = {}, more: Partial<World> = {}) => { const n = delta(world({ task: card(over), ...more }), extra).next_responsible; return [n.role, n.actor, n.via_member, n.code]; };
  assert.deepEqual(next({ status: 'done' }), ['none', null, null, 'closed']);
  assert.deepEqual(next({ status: 'blocked-on-user', owner: 'claude--mina' }), ['human', 'mina', null, 'answer'], 'the person behind the owner agent');
  assert.deepEqual(next({ status: 'blocked-on-user', owner: 'alex', next_owner: 'mina' }), ['human', 'mina', null, 'answer']);
  assert.deepEqual(next({ spec_state: 'blocked' }), ['owner', 'alex', null, 'spec_blocked']);
  assert.deepEqual(next({ status: 'review', claimed_by: 'claude--alex' }, {}, { reviewRuns: [review(1, A, '09:00:00', { verdict: 'open', open: 1 })] }), ['agent', 'claude--alex', 'alex', 'fix_findings']);
  assert.deepEqual(next({ status: 'review' }, {}, { reviewRuns: [review(1, A, '09:00:00', { verdict: 'open', open: 1 })] }), ['owner', 'alex', null, 'fix_findings']);
  assert.deepEqual(next({ status: 'review', needs_user: 'ok?' }), ['human', 'alex', null, 'needs_user']);
  assert.deepEqual(next({ status: 'review' }), ['reviewer', null, null, 'review']);
  assert.deepEqual(next({ status: 'review', next_owner: 'reviewer' }), ['reviewer', null, null, 'review'], 'a role word is no actor');
  assert.deepEqual(next({ status: 'review', next_owner: 'codex--mina' }), ['agent', 'codex--mina', 'mina', 'review']);
  assert.deepEqual(next({ status: 'review' }, {}, { reviewRuns: [review(1, A, '09:00:00')] }), ['reviewer', null, null, 'review'], 'handoff never independently recommends landing');
  assert.deepEqual(next({ status: 'review', touches_sha: B }, {}, { reviewRuns: [review(1, A, '09:00:00')] }), ['reviewer', null, null, 'review']);
  assert.deepEqual(next({ status: 'doing', claimed_by: 'codex--mina@ab12' }), ['agent', 'codex--mina@ab12', 'mina', 'working']);
  assert.deepEqual(next({ next_owner: 'mina' }), ['human', 'mina', null, 'handed_to']);
  assert.deepEqual(next({ lane: 'spec-rework' as any }), ['owner', 'alex', null, 'spec_rework']);
  assert.deepEqual(next({ lane: 'failed-terminal' as any }), ['owner', 'alex', null, 'reset']);
  assert.deepEqual(next({ lane: 'codex' as any, next_owner: 'retry' }), ['unassigned', null, null, 'pickup']);
  assert.deepEqual(next({}), ['owner', 'alex', null, 'start']);
  const solo = { team: SOLO };
  assert.deepEqual(next({ owner: 'claude-code@laptop', status: 'blocked-on-user' }, solo), ['human', 'user', null, 'answer']);
  assert.deepEqual(next({ owner: 'user', status: 'doing', claimed_by: 'claude-code@laptop' }, solo), ['agent', 'claude-code@laptop', null, 'working']);
});

// ---------- the anchor on disk ----------
test('anchor: committed with the summary write, refreshed when sent again with news, cleared with the summary', () => {
  const { root, cleanup } = tempRepo();
  const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).trim();
  try {
    const t = createTask(root, { goal: 'beta', title: 'Card' }, 'claude-code@laptop'), rel = anchorRelPath(t.id);
    assert.equal(rel, path.join('data', 'handoffs', 'beta', 't-card.json'));
    updateTask(root, t.id, { priority: 'p1' }, 'claude-code@laptop');
    assert.equal(fs.existsSync(path.join(root, rel)), false, 'a write without a summary stores none');
    writeEvidence(root, t.id, { ci_sha: A.slice(0, 12) }, 'claude-code@laptop');
    const a = updateTask(root, t.id, { summary: 'One.\nTwo.' }, 'claude-code@laptop');
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['data/activity/beta/t-card.jsonl', rel, 'data/tasks/beta/t-card.md', 'data/pr-links/beta/t-card.json'].sort(), 'one commit, with the PR log while the checked commit waits for a PR');
    const anchor = readAnchor(root, a)!;
    assert.equal(anchor.card_version, Number(a.version)); assert.equal(anchor.summary_sha256, sha256(readTask(root, t.id).summary!));
    assert.equal(anchor.activity_count, readActivity(root, t.id).length); assert.equal(anchor.covered.commit!.source, 'evidence'); assert.equal(anchor.covered.evidence_version, 2);
    const view = () => { const x = readTask(root, t.id); return buildWorkSummary({ task: x, anchor: readAnchor(root, x), activity: readActivity(root, t.id), ...readCardFacts(root, t.id), decisions: VERIFIED() }); };
    assert.deepEqual(view().stale_reasons, []); assert.equal(view().covered_version, 3);
    updateTask(root, t.id, {}, 'user', { appendNote: 'try the other endpoint' });
    assert.deepEqual(codes(view()), ['card_updated']);
    // the same text sent with a finish: the author stands by it now, and keeps the first stamp
    updateTask(root, t.id, { summary: 'One.\nTwo.', result: 'see logs/run.log', status: 'done' }, 'codex@laptop', { action: 'finish' });
    assert.deepEqual(codes(view()), []); assert.equal(view().covered_version, 5); assert.equal(view().by, 'claude-code@laptop');
    updateTask(root, t.id, { summary: '' }, 'codex@laptop');
    const gone = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    assert.equal(gone.cleared, true); assert.equal(gone.summary_sha256, null); assert.equal(view().state, 'missing');
    // neighbours that do not parse never stop a summary write or a read
    fs.writeFileSync(path.join(root, 'data/evidence/beta/t-card.json'), '{'); git('commit', '-qam', 'hand edit');
    updateTask(root, t.id, { summary: 'Again.' }, 'codex@laptop');
    assert.equal(view().coverage.commit.status, 'absent');
    // an anchor from the card's future (its file put back by hand) is not believed
    assert.equal(readAnchor(root, { id: t.id, version: '1' }), null);
  } finally { cleanup(); }
});

// ---------- live: HTTP, MCP, CLIs ----------
const freePort = () => new Promise<number>((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
/** prep: writes board files and ledgers before the server (and a sqlite import) reads them. */
async function board(root: string, config: Record<string, unknown> = {}, prep?: (secrets: string) => void) {
  const port = await freePort(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-handoff-')), cfg = path.join(home, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ server: { hosts: ['127.0.0.1'], port }, ...config }));
  const url = `http://127.0.0.1:${port}`, secrets = path.join(home, 'secrets');
  const env: Record<string, string> = { ...process.env as any, DASKS_HOME: home, DASKS_ROOT: root, DASKS_CONFIG: cfg, DASKS_PORT: '', DASKS_SECRETS_DIR: secrets, DASKS_URL: url, DASKS_TOKEN: '', DASKS_MACHINE: '' }; // never this machine's own token
  prep?.(secrets);
  if ((config.store as any)?.mode === 'sqlite') execFileSync(process.execPath, [path.join(ROOT, 'bin/board-store.ts'), 'import', '--root', root], { env, stdio: 'pipe' });
  const proc = spawn(process.execPath, [path.join(ROOT, 'src/server.ts')], { env, stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* starting */ }
    if (i > 150) { proc.kill(); throw new Error('server did not start'); }
    await new Promise((r) => setTimeout(r, 80));
  }
  const post = async (p: string, body: unknown, actor = 'claude-code@laptop') => {
    const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor }, body: JSON.stringify(body) });
    const j = await r.json() as any; assert.ok(r.ok, `${p} ${r.status} ${JSON.stringify(j)}`); return j;
  };
  const get = async (p: string) => { const r = await fetch(url + p); assert.equal(r.status, 200, p); return r.json() as Promise<any>; };
  const cli = (cmd: string, args: string[]) => new Promise<string>((res, rej) => {
    const p = spawn(cmd, args, { env: { ...env, DASKS_ACTOR: 'codex@laptop' } }); let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c === 0 ? res(out) : rej(new Error(`${args.join(' ')} -> ${c}: ${err}`))));
  });
  return { url, secrets, env, post, get, show: (id: string) => cli(process.execPath, [path.join(ROOT, 'mcp/board-cli.mjs'), 'show', id]), dask: (id: string) => cli('python3', [path.join(ROOT, 'bin/dask'), 'status', id]),
    stop: () => { proc.kill(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
function mcpTask(env: Record<string, string>, id: string): Promise<any> {
  return new Promise((resolve) => {
    const p: ChildProcess = spawn(process.execPath, [path.join(ROOT, 'mcp/dasks-mcp.mjs')], { env: { ...env, DASKS_ACTOR: 'codex@laptop' }, stdio: ['pipe', 'pipe', 'inherit'] }); let buf = '';
    p.stdout!.on('data', (d) => { buf += d; if (buf.includes('\n')) { p.kill(); resolve(JSON.parse(JSON.parse(buf.slice(0, buf.indexOf('\n'))).result.content[0].text)); } });
    p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_task', arguments: { id } } }) + '\n');
  });
}
/** An ask as the board stores it, and as the user signs it (askScope). */
const ASK = { kind: 'taste', before: null, wants: 'JWT or sessions', code: null, options: [{ key: 'A', text: 'JWT', effect: 'proceed' }, { key: 'B', text: 'sessions', effect: 'proceed' }], rec: { key: 'A', why: 'simpler' } };
const pass = (n: number, head: string, more: Record<string, unknown> = {}) => ({ pass: n, head, base: 'main', merge_base: '', tier: 'normal', mode: 'simple', reviewer: 'gpt', impl: 'claude', verdict: 'clean', open: 0, noted: 0, at: '2026-12-01 10:00:00', log_sha256: sha256('ok'), answer: 'ok', ...more });

for (const store of ['git', 'sqlite'] as const) test(`live, alone, ${store} store: the card read, MCP get_task, dasks show and dask status tell the same handoff`, async () => {
  const { root, cleanup } = tempRepo([
    task({ id: 'beta.t-old', summary: 'From before.', summary_by: 'helper', summary_at: '2026-10-10T10:00:00+09:00', version: undefined }),
    task({ id: 'beta.t-dep', title: 'The dependency' }),
  ]);
  const s = await board(root, store === 'sqlite' ? { store: { mode: 'sqlite', sqlite_path: '' } } : {});
  try {
    const id = (await s.post('/api/tasks', { goal: 'beta', title: 'Handoff card', depends_on: 'beta.t-dep', lane: 'claude' }, 'helper')).id, api = `/api/tasks/${id}`;
    await s.post(`${api}/claim`, {});
    await s.post(`${api}/evidence`, { ci_sha: A, checks: [{ name: 'unit', status: 'pass' }] });
    await s.post(`${api}/review-runs`, pass(1, A), 'codex@laptop');
    await s.post(`${api}/release`, { summary: 'Parser done.\nNext: the UI.' });
    let x = await s.get(api);
    assert.equal(x.work_summary.state, 'partial', JSON.stringify(x.work_summary.stale_reasons)); assert.deepEqual(x.work_summary.absent, ['decision']);
    assert.equal(x.work_summary.covered_version, x.version); assert.equal(x.work_summary.coverage.review.status, 'current');
    assert.equal(x.handoff_delta.last_agent.actor, 'claude-code@laptop'); assert.equal(x.handoff_delta.from_version, x.version);
    assert.deepEqual(x.handoff_delta.changes_since_last_agent, []); assert.ok(x.handoff_delta.last_agent_changes.some((c: any) => c.action === 'release'));
    assert.deepEqual(x.handoff_delta.blockers.map((b: any) => [b.id, b.title]), [['beta.t-dep', 'The dependency']]);
    assert.deepEqual([x.handoff_delta.next_responsible.role, x.handoff_delta.next_responsible.code], ['none', 'blocked_dep']);
    await s.post(`${api}/messages`, { kind: 'question', text: 'Which endpoint?' });
    await s.post(`${api}/review-runs`, pass(2, B, { verdict: 'open', open: 1 }), 'codex@laptop');
    x = await s.get(`${api}?log=0`);
    assert.deepEqual(codes(x.work_summary), ['commit_changed', 'review_newer']); assert.equal(x.handoff_delta.last_agent.source, 'review');
    assert.equal(x.handoff_delta.questions[0].text, 'Which endpoint?');
    const viaMcp = await mcpTask(s.env, id);
    assert.deepEqual([viaMcp.work_summary, viaMcp.handoff_delta], [x.work_summary, x.handoff_delta]);
    const shown = await s.show(id), status = await s.dask(id);
    for (const re of [/Work summary: stale · covers v3, card at v3/, /commit +stale +a{10} +\(the summary covers a{10}; the card is at b{10}\)/, /decision +absent/, /last agent codex@laptop/, /waits on beta\.t-dep/, /#1 claude-code@laptop: Which endpoint\?/, /next: none — waiting on dependencies/]) assert.match(shown, re);
    for (const re of [/summary: stale \(covers v3, card at v3\) · commit stale, review stale, decision absent/, /stale: review pass 2 \(open\)/, /blocked: waits on beta\.t-dep/, /question: claude-code@laptop: Which endpoint\?/, /next: none — waiting on dependencies/]) assert.match(status, re);
    // an old card: v0 now, and nobody knows what its summary covered
    const old = await s.get('/api/tasks/beta.t-old');
    assert.equal(old.work_summary.covered_version, null); assert.equal(old.work_summary.current_version, 0); assert.equal(old.handoff_delta.last_agent, null);
    assert.match(await s.show('beta.t-old'), /covers unknown, card at v0/); assert.match(await s.dask('beta.t-old'), /last agent: none yet · unknown -> v0/);
  } finally { s.stop(); cleanup(); }
});

test('live, alone: a signed approval counts, a tampered ledger is unverified, an ask counts only with its signed entry', async () => {
  const { root, cleanup } = tempRepo();
  const s = await board(root);
  try {
    const id = (await s.post('/api/tasks', { goal: 'beta', title: 'Decide' }, 'helper')).id, api = `/api/tasks/${id}`;
    const key = loadKey(s.secrets, 'ledger.key'), ledger = path.join(root, 'data/decisions/ledger.jsonl');
    const sign = (file: string, head: string, choice: string, revision: number, scope = 'x') => appendDecision(file, key, { who: 'user', session: 's', card: id, revision, choice, scope, comment: '' }, new Date(), path.join(s.secrets, head));
    sign(ledger, 'ledger.head', 'approve', 1);
    await s.post(api, { summary: 'Approved, landing it.' });
    let w = (await s.get(api)).work_summary;
    assert.equal(w.coverage.decision.status, 'current'); assert.equal(w.coverage.decision.covered.choice, 'approve'); assert.equal(w.coverage.decision.covered.revision, 1);
    assert.equal(JSON.stringify(w).includes('session'), false, 'no session id leaves the ledger');
    sign(ledger, 'ledger.head', 'reject', 2);
    assert.deepEqual(codes((await s.get(api)).work_summary), ['decision_newer']);
    const good = fs.readFileSync(ledger, 'utf8');
    fs.writeFileSync(ledger, good.replace('"reject"', '"approve"'));
    w = (await s.get(api)).work_summary;
    assert.equal(w.coverage.decision.status, 'unverified'); assert.equal(w.coverage.decision.current, null);
    fs.rmSync(ledger);
    assert.equal((await s.get(api)).work_summary.coverage.decision.status, 'unverified', 'a deleted ledger whose head remains');
    fs.writeFileSync(ledger, good);
    // an answered ask in the tracked file, first without and then with a signed entry behind it
    const ask = (entry: string) => fs.writeFileSync(path.join(root, 'data/asks/beta/t-decide.json'), JSON.stringify({ v: 1, card: id, open: null, answered: [{ ...ASK, id: 'k1', answer: { choice: 'A', text: 'a', effect: 'proceed', comment: '', at: new Date(Date.now() + 5000).toISOString(), entry, auto_ok: false } }] }));
    fs.mkdirSync(path.join(root, 'data/asks/beta'), { recursive: true }); ask('d1-000000000000');
    assert.equal((await s.get(api)).work_summary.coverage.decision.status, 'unverified');
    const e = sign(path.join(root, 'data/decisions/asks.jsonl'), 'asks.head', 'A', 2, askScope({ id, version: 2, title: 'Decide' }, { ...ASK, id: 'k1' }));
    ask(`d${e.seq}-${e.hmac.slice(0, 12)}`);
    w = (await s.get(api)).work_summary;
    assert.equal(w.coverage.decision.status, 'stale'); assert.equal(w.coverage.decision.current.id, 'ask:k1'); assert.equal(w.coverage.decision.current.verified, true);
  } finally { s.stop(); cleanup(); }
});

test('live, team: people and agents by name, approvals from the team ledger, handles only on the board', async () => {
  const { root, cleanup } = tempRepo();
  const s = await board(root, { store: { mode: 'sqlite', sqlite_path: '' }, team: { mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@acme.com', name: 'Alex' }, mina: { login: 'mina@acme.com', slack_id: 'U_MINA' } } } });
  try {
    const id = (await s.post('/api/tasks', { goal: 'beta', title: 'Team card', owner: 'alex' }, 'claude--alex')).id, api = `/api/tasks/${id}`;
    await s.post(`${api}/claim`, {}, 'claude--alex');
    const key = loadKey(s.secrets, 'ledger.key'), file = path.join(root, 'data/decisions/approvals.jsonl');
    const approve = (who: string, choice: string, target_id = id) => recordTeamApproval(file, key, { who, source: 'web', session: 's', target_type: 'card_merge', target_id, revision: 3, choice, scope: 'x' }, path.join(s.secrets, 'approvals.head'));
    await s.post(`${api}/release`, {}, 'claude--alex');
    approve('alex', 'approve', 'beta.t-other'); approve('mina', 'approve');
    await s.post(api, { summary: 'Ready for the UI.' }, 'claude--alex');
    await s.post(`${api}/claim`, {}, 'codex--mina');
    let x = await s.get(api);
    assert.equal(x.work_summary.display_by, 'claude via alex'); assert.equal(x.work_summary.coverage.decision.covered.who, 'mina'); assert.deepEqual(x.work_summary.stale_reasons, []);
    assert.equal(x.handoff_delta.last_agent.display_actor, 'claude via alex'); assert.equal(x.handoff_delta.last_agent.via_member, 'alex');
    assert.deepEqual(x.handoff_delta.changes_since_last_agent.map((c: any) => c.display_actor), ['codex via mina']);
    assert.deepEqual([x.handoff_delta.next_responsible.role, x.handoff_delta.next_responsible.display_actor, x.handoff_delta.next_responsible.via_member], ['agent', 'codex via mina', 'mina']);
    assert.match(await s.show(id), /next: codex via mina — holds the card/);
    approve('alex', 'reject');
    assert.deepEqual(codes((await s.get(api)).work_summary), ['decision_newer']);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"reject"', '"approve"'));
    x = await s.get(api);
    assert.equal(x.work_summary.coverage.decision.status, 'unverified'); assert.match(await s.dask(id), /decision unverified/);
    const raw = JSON.stringify(await s.get('/api/board'));
    assert.deepEqual(JSON.parse(raw).members, ['alex', 'mina']); assert.doesNotMatch(raw, /acme\.com|U_MINA/);
  } finally { s.stop(); cleanup(); }
});

// ---------- feature 3: the card panel ----------
function loadApp(lang: 'ko' | 'en' = 'en') {
  const NOW = Date.parse(at('12:00:00'));
  const el = (): any => new Proxy({ dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, {
    get(t: any, k) { if (k in t) return t[k]; if (k === 'querySelectorAll') return () => []; if (k === 'querySelector' || k === 'closest') return () => null; return typeof k === 'string' && /^(add|remove|set|get|focus|blur|scroll|contains|matches|append)/.test(k) ? () => null : undefined; },
    set(t, k, v) { t[k] = v; return true; },
  });
  const toggles: ((e: unknown) => void)[] = [];
  const document = { documentElement: el(), body: el(), hidden: false, activeElement: null, querySelector: () => el(), querySelectorAll: () => [], addEventListener(k: string, f: (e: unknown) => void) { if (k === 'toggle') toggles.push(f); }, removeEventListener() {} };
  const ctx: any = {
    document, window: { innerWidth: 1440, scrollY: 0, scrollTo() {}, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    location: { pathname: '/', search: `?lang=${lang}`, hash: '', href: 'http://x/' }, history: { ['replace' + 'State']() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CSS: { escape: (s: string) => s }, URLSearchParams, URL, console, HTMLDetailsElement: class {}, fetch: () => new Promise(() => {}), EventSource: class { addEventListener() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, requestAnimationFrame: () => 0, getComputedStyle: () => ({ transitionDuration: '0s', transitionDelay: '0s' }),
    Date: Object.assign(function (...a: any[]) { return a.length ? new (Date as any)(...a) : new Date(NOW); }, { now: () => NOW, parse: Date.parse, UTC: Date.UTC }),
  };
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/i18n.js'), 'utf8'), ctx);
  vm.runInContext(`${appSource}\n;globalThis.__x = { S, foldActs, actsHtml, actSignal, quickPanel, taskPanel, fillActivity, HANDOFFS, ACTS, QV_ACTS };`, ctx);
  const app = ctx.__x;
  app.S.data = { team_mode: true, owners: ['alex'], members: ['alex', 'mina'], projects: [], goals: [{ id: 'atlas', title: 'Atlas', milestones: [] }], tasks: [] };
  return { ...app, ctx, DICT: vm.runInContext('DICT', ctx), toggle: (key: string, open: boolean) => toggles.forEach((f) => f({ target: { open, dataset: { fold: key } } })) };
}
const text = (h: string) => h.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

test('activity folding: a run of routine agent steps becomes one group and loses nothing', () => {
  const app = loadApp();
  const steps = [
    row('10:04:00', 'codex--mina', 'now', { note: 'wiring <b>UI</b>' }), row('10:03:00', 'claude--alex', 'edit', { note: 'priority' }), row('10:02:00', 'claude--alex', 'rename', { note: 'old title' }),
    row('10:01:00', 'claude--alex', 'note', { note: 'parser done, 0 failed' }), row('10:00:00', 'claude--alex', 'claim', { from: 'todo', to: 'doing' }),
  ];
  const groups = app.foldActs(steps);
  assert.equal(groups.length, 1); assert.deepEqual([...groups[0].items], steps, 'every entry, same order');
  const html = app.actsHtml(steps);
  const [head, body] = html.split('</summary>');
  assert.match(text(head), /^12-01 10:00–10:04 codex via mina, claude via alex 5 routine steps wiring &lt;b&gt;UI&lt;\/b&gt;$/);
  assert.equal((body.match(/<li/g) || []).length, 5);
  for (const a of steps) { assert.ok(body.includes(`title="${a.at}"`), a.at); assert.ok(body.includes(a.actor.replace('--', ' via '))); if (a.note) assert.ok(body.includes(a.note.replace(/</g, '&lt;').replace(/>/g, '&gt;')), a.note); }
  assert.match(body, /st-todo.*st-doing/s, 'the status move is kept');
  assert.ok(!html.includes('claude--alex<'), 'agents read as "claude via alex"');
  // one step alone stays a line; the same note over and over keeps its own words
  assert.ok(!app.actsHtml(steps.slice(0, 1)).includes('<details'));
  assert.match(text(app.actsHtml([1, 2, 3].map((n) => row(`10:0${n}:00`, 'runner@mac', 'note', { note: `polled ${n} times` })))), /Same news 3 times/);
  // an opened fold stays open when a newer step joins it
  app.toggle(/data-fold="([^"]+)"/.exec(html)![1], true);
  assert.match(app.actsHtml([row('10:05:00', 'codex--mina', 'now', { note: 'more' }), ...steps]), /<details data-fold="[^"]+" open>/);
});

test('activity folding: people, questions, answers, decisions, blockers and failures always keep their own line', () => {
  const app = loadApp();
  const keep: [string, Activity][] = [
    ['human', row('10:00:00', 'mina', 'note', { note: 'use v2' })], ['human', row('10:00:00', 'alex', 'edit', { note: 'priority' })], ['human', row('10:00:00', 'user', 'claim')],
    ['decision', row('10:00:00', 'mina', 'note', { note: 'approved from Today' })], ['decision', row('10:00:00', 'claude--alex', 'note', { note: '결정: JWT로 간다' })],
    ['ask', row('10:00:00', 'claude--alex', 'ask', { from: 'doing', to: 'blocked-on-user', note: 'user decision k1 (taste)' })], ['ask', row('10:00:00', 'claude--alex', 'note', { note: 'Which endpoint should it use?' })],
    ['answer', row('10:00:00', 'mina', 'answer', { from: 'blocked-on-user', to: 'todo' })], ['blocker', row('10:00:00', 'claude--alex', 'status', { from: 'doing', to: 'blocked-on-user' })],
    ['blocker', row('10:00:00', 'claude--alex', 'now', { note: 'blocked on the API key' })], ['failure', row('10:00:00', 'runner@mac', 'note', { note: 'CI failed on lint' })], ['failure', row('10:00:00', 'runner@mac', 'note', { note: '테스트 실패' })],
  ];
  const step = row('09:59:00', 'claude--alex', 'now', { note: 'coding' });
  for (const [sig, a] of keep) {
    assert.equal(app.actSignal(a), sig, `${a.actor} ${a.action} ${a.note ?? ''}`);
    const groups = app.foldActs([step, a, a, step]);
    assert.deepEqual([...groups].map((g: any) => g.items.length), [1, 1, 1, 1], 'never folded, not even with its twin');
    assert.match(app.actsHtml([a]), new RegExp(`class="act-sig" data-sig="${sig}"`));
  }
  for (const a of [row('10:00:00', 'claude--alex', 'finish', { from: 'doing', to: 'review' }), row('10:00:00', 'claude--alex', 'release', { from: 'doing', to: 'todo' }), row('10:00:00', 'runner@mac', 'outcome', { note: 'ok' })]) assert.equal(app.foldActs([a, a]).length, 2, `${a.action} stays`);
  // the quick view's few lines: a flood of steps takes one of them
  const flood = [...Array.from({ length: 30 }, () => step), keep[0][1], keep[10][1]];
  const quick = app.actsHtml(flood, app.QV_ACTS);
  assert.ok(quick.includes('use v2') && quick.includes('CI failed on lint'));
  // alone, the board's person is "user" and a member's name means nothing
  app.S.data = { team_mode: false, tasks: [], goals: [] };
  assert.equal(app.actSignal(row('10:00:00', 'user', 'note', { note: 'x' })), 'human'); assert.equal(app.actSignal(row('10:00:00', 'claude-code@laptop', 'note', { note: 'x' })), '');
});

test('card panel: summary, evidence rows and the delta, in the quick and the full view, in both languages', () => {
  const w = FULL(), anchor = anchorOf(w);
  const now: World = { ...w, task: { ...w.task, touches_sha: B, status: 'todo', depends_on: 'atlas.t-dep', version: '3' }, log: [...w.log, row('10:30:00', 'mina', 'note', { note: 'use <v2>' })], decisions: { state: 'unverified', entries: [] } };
  const handoff = (v: World, a: SummaryAnchor | null) => ({ work_summary: summary(v, a), handoff_delta: delta(v, { anchor: a, card: () => ({ closed: false, cancelled: false }), ask: { id: 'k1', wants: 'JWT or sessions', asked_by: 'claude--alex' } }) });
  for (const [lang, want] of [['en', { stale: 'Out of date', at: 'The card is now at bbbbbbbbbb', un: 'Unverified', ver: 'covers v2, card at v3', q: 'Open questions', none: 'No handoff summary yet.', unknown: 'covers unknown, card at v0' }], ['ko', { stale: '오래됨', at: '지금 카드는 bbbbbbbbbb예요', un: '검증 안 됨', ver: 'v2 기준, 지금 카드 v3', q: '답을 기다리는 질문', none: '아직 인계 요약이 없어요.', unknown: '모름 기준, 지금 카드 v0' }]] as const) {
    const app = loadApp(lang);
    app.S.data.tasks = [task({ id: 'atlas.t-dep', title: 'The dependency', status: 'doing' })];
    assert.match(app.quickPanel(now.task), /summary-text">Parser done\./, 'before the read is in, the summary shows as it did');
    app.HANDOFFS.set('atlas.t-auth', handoff(now, anchor));
    for (const html of [app.quickPanel(now.task), app.taskPanel(now.task)]) {
      const t = text(html);
      for (const s of [want.stale, want.at, want.un, want.ver, want.q, 'claude via alex', 'v2 → v3', 'JWT or sessions', 'use &lt;v2&gt;']) assert.ok(t.includes(s), `${lang}: ${s}`);
      assert.match(html, /data-cov="commit" data-status="stale"/); assert.match(html, /data-cov="decision" data-status="unverified"/);
      assert.match(html, /class="qv-dep" data-action="select" data-id="atlas\.t-dep">The dependency/); assert.match(html, /href="\/asks#atlas\.t-auth"/);
      assert.doesNotMatch(t, /\bho\.[a-z]|undefined|\bnull\b/, 'no raw key or value');
    }
    const old = world({ task: card({ version: undefined }) });
    app.HANDOFFS.set('atlas.t-auth', handoff(old, null)); assert.ok(text(app.quickPanel(old.task)).includes(want.unknown));
    assert.ok(text(app.quickPanel(old.task)).includes(app.DICT[lang]['ho.cov.absent']));
    const empty = world({ task: card({ summary: '' }) });
    app.HANDOFFS.set('atlas.t-auth', handoff(empty, null)); assert.ok(text(app.quickPanel(empty.task)).includes(want.none));
    app.HANDOFFS.set('atlas.t-auth', {}); assert.match(app.taskPanel(now.task), /summary-text/, 'a server without the fields');
  }
});

test('card panel: every handoff string exists in both languages, for every code the server sends', () => {
  const { DICT } = loadApp();
  assert.deepEqual(Object.keys(DICT.en).sort(), Object.keys(DICT.ko).sort());
  const src = ['work-summary', 'handoff-delta', 'handoff-next'].map((f) => fs.readFileSync(path.join(ROOT, `src/lib/${f}.ts`), 'utf8')).join('\n');
  const need = [
    ...[...src.matchAll(/'((?:commit|review|decision|card|evidence|summary)_[a-z]+)'/g)].map((m) => m[1]).filter((c) => !/^(review_run|review_open|decision_state|evidence_failed|card_updated_)$/.test(c)).map((c) => `ho.why.${c}`),
    ...[...src.matchAll(/(?:to|open)\((?:'[a-z]+'|[a-zA-Z]+), '([a-z_]+)'|back\('([a-z_]+)'/g)].map((m) => `ho.n.${m[1] ?? m[2]}`), ...['missing', 'cancelled', 'restricted'].map((k) => `ho.dep.${k}`),
    ...['dependency', 'spec_blocked', 'retry_cap', 'review_open', 'check_failed', 'evidence_failed', 'outcome_failed'].slice(1).map((k) => `ho.b.${k}`),
    ...['current', 'stale', 'absent', 'unlinked', 'unverified'].map((k) => `ho.cov.${k}`), ...['missing', 'current', 'partial', 'stale'].map((k) => `ho.state.${k}`),
    ...['ask', 'answer', 'decision', 'blocker', 'failure', 'human'].map((k) => `act.sig.${k}`), ...['reviewer', 'unassigned', 'none'].map((k) => `ho.role.${k}`),
  ];
  assert.ok(need.length > 30);
  assert.deepEqual([...new Set(need)].filter((k) => !DICT.en[k] || !DICT.ko[k]), []);
  for (const k of Object.keys(DICT.en).filter((x) => /^(ho|act)\./.test(x))) assert.doesNotMatch(DICT.en[k], /[가-힣]/, k);
  const css = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /\.ho-|\.act-sig/.test(m[1]));
  assert.ok(rules.length > 10); for (const r of rules) assert.doesNotMatch(r[2], /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|transition:\s*all/i, r[1]);
});

test('review rows and evidence written by the board are read as the facts the summary uses', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-smpl' })]);
  try {
    appendReviewRun(root, 'beta.t-smpl', parseReviewRun(pass(1, A)), 'codex@laptop');
    writeEvidence(root, 'beta.t-smpl', { ci_sha: B }, 'claude-code@laptop');
    const f = readCardFacts(root, 'beta.t-smpl');
    assert.equal(f.reviewRuns[0].head, A); assert.equal(f.reviewRuns[0].actor, 'codex@laptop'); assert.ok(f.reviewRuns[0].ts); assert.equal(f.evidence!.ci_sha, B); assert.deepEqual(f.answeredAsks, []);
    fs.appendFileSync(path.join(root, 'data/review-runs/beta/t-smpl.jsonl'), '{"pass":2,'); assert.equal(readCardFacts(root, 'beta.t-smpl').reviewRuns.length, 1, 'a torn line');
  } finally { cleanup(); }
});

// ---------- regressions from the independent review ----------
const nextCode = (w: World, over: Partial<HandoffDeltaInput> = {}) => delta(w, over).next_responsible.code;
const failing = (sha: string, hms: string): EvidenceFacts => ({ ...evidence(sha, hms), checks: [{ name: 'unit', status: 'fail' }] });

test('next: review routes open findings, failed checks and standing rejects back to the builder, never independently recommends land', () => {
  const w = world({ task: card({ status: 'review', touches_sha: A, claimed_by: 'claude--alex' }), log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('09:40:00', 'claude--alex', 'edit', { note: 'touches_actual, touches_sha' }), row('09:45:00', 'claude--alex', 'finish', { from: 'doing', to: 'review' }), SUMMARY], reviewRuns: [review(1, A, '09:51:00')] });
  assert.equal(nextCode(w), 'review');
  const red = { ...w, evidence: failing(B, '10:05:00') };
  assert.equal(summary(red, anchorOf(w)).state, 'stale');
  assert.deepEqual([delta(red).next_responsible.code, delta(red).next_responsible.actor], ['fix_checks', 'claude--alex']);
  const green = { ...w, evidence: evidence(B, '10:05:00') };
  assert.equal(nextCode(green), 'review'); assert.equal(nextCode(green, { anchor: anchorOf(w) }), 'review');
  assert.equal(nextCode({ ...w, evidence: failing(A, '09:52:00') }), 'fix_checks', 'red on the reviewed commit itself');
  assert.equal(nextCode(w, { items: [{ n: 1, text: 'loads fast', state: 'failed', result: '4 s' }] }), 'fix_checks');
  const said = (...d: DecisionRef[]) => nextCode({ ...w, decisions: VERIFIED(...d) });
  assert.equal(said(approval(3, '10:10:00', { choice: 'reject' })), 'revise'); assert.equal(said(approval(3, '10:10:00', { choice: 'retry' })), 'revise');
  assert.equal(said(approval(3, '10:10:00', { choice: 'reject' }), approval(3, '10:11:00', { who: 'alex' })), 'review', 'approved after all');
  assert.equal(said(approval(3, '10:10:00', { choice: 'reject' }), approval(3, '10:11:00', { source: 'ask', choice: 'A' })), 'revise', 'an answered ask approves nothing');
  assert.equal(said(approval(2, '09:30:00', { choice: 'reject' })), 'review', 'it entered review again since');
  assert.equal(delta({ ...w, task: { ...w.task, claimed_by: '' }, decisions: VERIFIED(approval(3, '10:10:00', { choice: 'reject' })) }).next_responsible.role, 'owner');
});

test('work_summary: an approval is for the text that was signed; pr, pr_summary and summary changed in one write outgrow it', () => {
  const body = '\n## Context\nWhat: a\nWhy: b\nDo: c\nRecommend: d\nAfter: e\n';
  const asked = card({ status: 'review', version: '1', pr: 'https://x/pull/1', pr_summary: 'one', needs_user: 'ok?', body, summary: '' });
  assert.deepEqual(decisionRequest(asked)!.scope.split('\n').slice(3), decisionLines(asked), 'signed scope lines match decisionLines');
  const signed = approval(1, '09:52:00', { scope: decisionRequest(asked)!.scope });
  const later = (over: Partial<Task>, last: Activity) => {
    const w = world({ task: { ...asked, version: '2', summary: 'Parser done.', ...over }, log: [row('09:00:00', 'alex', 'create', { to: 'review' }), last], decisions: VERIFIED(signed) }), a = anchorOf(w);
    assert.equal(JSON.stringify([summary(w, a), a]).includes('scope'), false, 'the signed text stays inside');
    return summary(w, a).coverage.decision.status;
  };
  const edit = (note: string) => row('10:00:00', 'claude--alex', 'edit', { note });
  assert.equal(later({}, SUMMARY), 'current');
  assert.equal(later({ pr: 'https://x/pull/2', pr_summary: 'two' }, edit('pr, pr_summary, summary')), 'stale');
  assert.equal(later({ pr: 'https://x/pull/2' }, SUMMARY), 'stale', 'changed by hand in the file: no row says so');
  // a row that does not list its fields: the signed text tells
  const release = row('10:00:00', 'claude--alex', 'release', { note: 'handing off' });
  assert.equal(later({}, release), 'current');
  for (const over of [{ pr: 'https://x/pull/2' }, { pr_summary: 'two' }, { title: 'Other' }, { needs_user: 'really?' }, { body: body.replace('Do: c', 'Do: z') }]) assert.equal(later(over, release), 'stale', JSON.stringify(over));
  // the row alone tells too, where the signed text cannot: a body change, a field set back, a status move
  for (const note of ['body, summary', 'pr, summary', 'summary, context']) assert.equal(later({}, edit(note)), 'stale', note);
  assert.equal(later({ status: 'todo' }, row('10:00:00', 'claude--alex', 'release', { from: 'review', to: 'todo' })), 'stale');
  // landing it uses the approval, and clears what the card asked for
  assert.equal(later({ status: 'done', needs_user: '' }, row('10:00:00', 'claude--alex', 'finish', { from: 'review', to: 'done' })), 'current');
});

test('handoff_delta: a person\'s write in the same second as a review is still news, with the review\'s own version', () => {
  const T = '10:00:00', log = [row(T, 'alex', 'create', { to: 'todo' }), row(T, 'mina', 'note', { note: 'use v2' })];
  const w = (r: Partial<ReviewFacts>, rows = log) => world({ task: card({ version: String(rows.length), summary: '' }), log: rows, reviewRuns: [review(1, A, T, r)] });
  const news = (d: ReturnType<typeof delta>) => [d.last_agent!.source, d.from_version, d.changes_since_last_agent.map((c) => c.note ?? c.action)];
  assert.deepEqual(news(delta(w({ card_version: 1, activity_count: 1 }))), ['review', 1, ['use v2']]);
  assert.deepEqual(news(delta(w({ card_version: 1 }))), ['review', 1, ['use v2']], 'by version alone');
  assert.deepEqual(news(delta(w({ card_version: 2, activity_count: 2 }))), ['review', 2, []], 'recorded after the note');
  // alive beats bump the version without a row: the row count still places it
  const beats = w({ card_version: 1, activity_count: 1 }); beats.task = { ...beats.task, version: '9' };
  assert.deepEqual(news(delta(beats)), ['review', 1, ['use v2']]);
  // an old row: no version is claimed, and nothing a person did is dropped
  const old = delta(w({}));
  assert.equal(old.last_agent!.source, 'review'); assert.equal(old.from_version, null); assert.ok(old.changes_since_last_agent.some((c) => c.note === 'use v2'));
  const step = row(T, 'claude--alex', 'note', { note: 'parser' });
  assert.deepEqual(news(delta(w({}, [step, log[1]]))), ['review', null, ['use v2']], 'an agent and a person in its second');
  assert.deepEqual(news(delta(w({}, [step]))), ['review', null, []], 'one write in its second, before or after it: unknown');
  const calm = delta(w({}, [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('10:30:00', 'mina', 'note', { note: 'later' })]));
  assert.deepEqual(news(calm), ['review', 1, ['later']], 'no write in its second: the version is known');
});

test('review rows: the board stamps the card version and row count itself; a client cannot send them', () => {
  const { root, cleanup } = tempRepo();
  try {
    const now = new Date('2026-12-01T01:00:00Z');
    const t = createTask(root, { goal: 'beta', title: 'Stamped' }, 'user');
    const out = appendReviewRun(root, t.id, parseReviewRun(pass(1, A)), 'codex@laptop', now);
    assert.equal(out.card_version, Number(readTask(root, t.id).version)); assert.equal(out.activity_count, readActivity(root, t.id).length);
    updateTask(root, t.id, {}, 'user', { appendNote: 'use v2', now });
    const x = readTask(root, t.id), f = readCardFacts(root, t.id);
    const d = buildHandoffDelta({ task: x, anchor: null, activity: readActivity(root, t.id), evidence: f.evidence, reviewRuns: f.reviewRuns, pr_head: f.pr_head, unsure: f.unsure, decisions: VERIFIED(), messages: [], ask: null, items: [], lastOutcome: null, card: () => null, team: SOLO });
    assert.equal(d.from_version, out.card_version); assert.deepEqual(d.changes_since_last_agent.map((c) => c.note), ['use v2']);
    for (const k of ['card_version', 'activity_count']) assert.throws(() => parseReviewRun(pass(2, A, { [k]: 1 })), /unknown field/);
  } finally { cleanup(); }
});

test('handoff_delta: an agent that takes the card again finds its own handoff, not the agent before it', () => {
  const log = [row('09:00:00', 'claude--alex', 'note', { note: 'parser' }), row('09:30:00', 'codex--mina', 'release', { from: 'doing', to: 'todo' }), row('09:40:00', 'alex', 'note', { note: 'use v2' }), row('09:50:00', 'codex--mina', 'claim', { from: 'todo', to: 'doing' })];
  const told = (rows: Activity[]) => { const d = delta(world({ task: card({ version: String(rows.length) }), log: rows })); return [d.last_agent!.actor, d.last_agent!.action, d.changes_since_last_agent.map((c) => c.action)]; };
  assert.deepEqual(told(log), ['codex--mina', 'release', ['note', 'claim']]);
  assert.deepEqual(told([...log, row('09:55:00', 'claude--alex', 'claim')]), ['codex--mina', 'release', ['note', 'claim', 'claim']], 'claims in a row');
  assert.deepEqual(told(log.slice(3)), ['codex--mina', 'claim', []], 'only a claim so far');
});

const ONE_MEMBER = { store: { mode: 'sqlite', sqlite_path: '' }, team: { mode: 'team', owners: ['alex'], members: { alex: { login: 'alex@acme.com' } } } };
test('live, team: a scoped token learns nothing about a dependency outside its scope; a full one still does', async () => {
  const deps = ['atlas.t-open', 'atlas.t-done', 'atlas.t-cut', 'atlas.t-gone', 'beta.t-near'];
  const { root, cleanup } = tempRepo([
    task({ id: 'beta.t-main', depends_on: deps.join(', ') }), task({ id: 'beta.t-near', title: 'Near' }), task({ id: 'atlas.t-open', title: 'Secret open' }),
    task({ id: 'atlas.t-done', title: 'Secret done', status: 'done', result: 'x' }), task({ id: 'atlas.t-cut', title: 'Secret cut', status: 'cancelled' }),
  ]);
  const s = await board(root, ONE_MEMBER);
  try {
    const read = async (over: { projectScope?: string; cardScope?: string }) => {
      const { token } = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read'], ...over });
      const r = await fetch(`${s.url}/api/tasks/beta.t-main`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      return ((await r.json()) as any).handoff_delta.blockers as any[];
    };
    const shape = (b: any) => JSON.stringify(b).replaceAll(b.id, '#');
    for (const [scope, outside] of [[{ projectScope: 'beta' }, deps.slice(0, 4)], [{ cardScope: 'beta.t-main' }, deps]] as const) {
      const got = await read(scope), hidden = got.filter((b) => outside.includes(b.id));
      assert.deepEqual(hidden.map((b) => b.id), outside, 'the done one is listed like the rest');
      assert.equal(new Set(hidden.map(shape)).size, 1, 'open, done, cancelled and unknown read the same'); assert.equal(hidden[0].state, 'restricted');
      assert.doesNotMatch(JSON.stringify(got), /Secret/);
    }
    assert.equal((await read({ projectScope: 'beta' })).find((b) => b.id === 'beta.t-near').title, 'Near');
    assert.deepEqual((await read({})).map((b) => [b.id, b.state]), [['atlas.t-open', 'open'], ['atlas.t-cut', 'cancelled'], ['atlas.t-gone', 'missing'], ['beta.t-near', 'open']]);
  } finally { s.stop(); cleanup(); }
});

const K1 = { ...ASK, id: 'k1' }, K2 = { ...ASK, id: 'k2', wants: 'red or blue' }, ASKS = 'beta.t-asks', FORGED = '2027-01-01T00:00:00Z';
const answered = (root: string, ...list: [typeof K1, string][]) => {
  fs.mkdirSync(path.join(root, 'data/asks/beta'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/asks/beta/t-asks.json'), JSON.stringify({ v: 1, card: ASKS, open: null, answered: list.map(([a, entry]) => ({ ...a, answer: { choice: 'A', text: 'a', effect: 'proceed', comment: '', at: FORGED, entry, auto_ok: false } })) }));
};
const signAnswer = (root: string, secrets: string, who: string, a: typeof K1) => appendDecision(path.join(root, 'data/decisions/asks.jsonl'), loadKey(secrets, 'ledger.key'),
  { who, session: 's', card: ASKS, revision: 1, choice: 'A', scope: askScope({ id: ASKS, version: 1, title: 'Asks' }, a), comment: '' }, new Date(), path.join(secrets, 'asks.head'));
const decisionsTold = (d: any) => [...d.changes_since_last_agent, ...d.last_agent_changes].filter((c: any) => c.kind === 'decision').map((c: any) => c.actor);

test('live, alone: a signed answer vouches only for the ask it was given to, at the time it was signed', async () => {
  const { root, cleanup } = tempRepo([task({ id: ASKS, title: 'Asks', version: '1' })]);
  const s = await board(root);
  try {
    const view = async () => { const x = await s.get(`/api/tasks/${ASKS}`); return { cur: x.work_summary.coverage.decision, told: x.handoff_delta }; };
    const e1 = signAnswer(root, s.secrets, 'user', K1);
    answered(root, [K1, entryId(e1)]);
    let v = await view();
    assert.deepEqual([v.cur.current.id, v.cur.current.verified, v.cur.current.at, v.cur.current.who], ['ask:k1', true, e1.at, 'user'], 'the ledger\'s time, not the file\'s');
    assert.equal(JSON.stringify(v).includes('scope'), false);
    // k1's receipt pasted onto k2, onto a k1 whose question was rewritten, and onto an ask too broken to render
    for (const a of [K2, { ...K1, wants: 'delete everything' }, { ...K1, options: [{ ...K1.options[0], effect: 'cancel' }, K1.options[1]] }, { id: 'k1' } as any]) {
      answered(root, [a, entryId(e1)]);
      v = await view(); assert.equal(v.cur.status, 'unverified', JSON.stringify(a)); assert.equal(v.cur.current.verified, false);
    }
    answered(root, [K1, entryId(e1)], [K2, entryId(signAnswer(root, s.secrets, 'user', K2))]);
    v = await view(); assert.equal(v.cur.current.id, 'ask:k2'); assert.equal(decisionsTold(v.told).length, 2);
  } finally { s.stop(); cleanup(); }
});

test('live, team: two asks answered alike at one revision are two decisions; the team ledger\'s copies add none', async () => {
  const { root, cleanup } = tempRepo([task({ id: ASKS, title: 'Asks', version: '1', owner: 'alex' })]);
  const s = await board(root, ONE_MEMBER, (secrets) => {
    const copy = (a: typeof K1) => recordTeamApproval(path.join(root, 'data/decisions/approvals.jsonl'), loadKey(secrets, 'ledger.key'), { who: 'alex', source: 'web', session: 's', target_type: 'card_ask', target_id: ASKS, revision: 1, choice: 'A', scope: askScope({ id: ASKS, version: 1, title: 'Asks' }, a) }, path.join(secrets, 'approvals.head'));
    answered(root, ...[K1, K2].map((a): [typeof K1, string] => { const e = signAnswer(root, secrets, 'alex', a); copy(a); return [a, entryId(e)]; }));
    copy({ ...K1, id: 'k3' }); // signed, but its answer never reached the ask file: a decision of its own
    execFileSync('git', ['-C', root, 'add', 'data/asks']); execFileSync('git', ['-C', root, 'commit', '-qm', 'asks']);
  });
  try {
    assert.deepEqual(decisionsTold((await s.get(`/api/tasks/${ASKS}`)).handoff_delta), ['alex', 'alex', 'alex']);
  } finally { s.stop(); cleanup(); }
});

test('card panel: quick to full view before the first read is in still fills the handoff; an old read never draws', async () => {
  const app = loadApp(), w = FULL(), id = w.task.id;
  const reply = (text: string) => ({ ...w.task, activity: [], alarms: [], work_summary: { ...summary(w, null), text }, handoff_delta: delta(w) });
  const gates: ((x: unknown) => void)[] = [];
  app.ctx.fetch = () => new Promise((res) => gates.push((x) => res({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => x })));
  const area = () => { let html = ''; return { isConnected: true, writes: 0, get innerHTML() { return html; }, set innerHTML(v: string) { html = v; this.writes++; }, querySelector: (q: string) => (q.includes('delta') && html.includes('data-qv="delta"') ? {} : null) }; };
  let acts = area(), ho = area();
  app.ctx.document.querySelector = (q: string) => (q.includes('data-activity') ? acts : q.includes('data-handoff') ? ho : null);
  const first = app.fillActivity(id, 3), quick = acts;
  quick.isConnected = false; acts = area(); ho = area(); // "Open card" drew the panel anew
  const second = app.fillActivity(id, 0);
  gates[0](reply('old')); await first;
  assert.equal(app.HANDOFFS.has(id), false, 'the read of the panel that is gone keeps out'); assert.equal(ho.innerHTML, '');
  gates[1](reply('new')); await second;
  assert.match(ho.innerHTML, /data-qv="delta"/); assert.match(ho.innerHTML, /new/);
  // the same again leaves it as drawn; the same into an area drawn empty fills it
  const again = app.fillActivity(id, 0); gates[2](reply('new')); await again; assert.equal(ho.writes, 1);
  ho = area(); const empty = app.fillActivity(id, 0); gates[3](reply('new')); await empty; assert.match(ho.innerHTML, /data-qv="delta"/);
});

test('activity folding: a failure in any wording keeps its line; good news that names one does not', () => {
  const app = loadApp(), note = (n: string) => row('10:00:00', 'runner@mac', 'note', { note: n }), step = note('coding');
  for (const n of ['2 errors', '10 errors', 'Build error', 'CI timeout', 'request timed out', '컴파일 오류', '빌드 에러', '테스트 시간 초과', '작업 중단', 'reverted the merge', 'permission denied', 'connection refused', 'uncaught exception', 'job aborted', '0 failed, 2 errors', 'no errors in lint, build failed', 'v2.0 failed', '오류 없음, 배포 실패', '오류 없애는 중']) {
    assert.equal(app.actSignal(note(n)), 'failure', n);
    assert.deepEqual([...app.foldActs([step, note(n), step])].map((g: any) => g.items.length), [1, 1, 1], n);
  }
  for (const n of ['0 errors', 'no errors', 'without errors', '0 failed', 'errors: 0', 'no timeouts', '오류 없음', '에러 없음', '실패 없음', '0건 실패', '실패 0건', '12 passed, 0 failed']) {
    assert.equal(app.actSignal(note(n)), '', n); assert.equal(app.foldActs([step, note(n), step]).length, 1, n);
  }
});

test('live, alone: dask status shows what the summary covers and what changed, or the last turn when nothing did', async () => {
  const { root, cleanup } = tempRepo();
  const s = await board(root);
  try {
    const id = (await s.post('/api/tasks', { goal: 'beta', title: 'Status card' }, 'helper')).id, api = `/api/tasks/${id}`;
    await s.post(`${api}/claim`, {});
    await s.post(`${api}/evidence`, { ci_sha: A, checks: [] });
    await s.post(`${api}/review-runs`, pass(1, A), 'codex@laptop');
    appendDecision(path.join(root, 'data/decisions/ledger.jsonl'), loadKey(s.secrets, 'ledger.key'), { who: 'user', session: 's', card: id, revision: 2, choice: 'approve', scope: 'x', comment: '' }, new Date(), path.join(s.secrets, 'ledger.head'));
    await s.post(api, { summary: 'Parser done.' });
    let out = await s.dask(id);
    for (const re of [/commit: a{10}\n/, /review: pass 1 clean at a{10}\n/, /decision: approve \(d1-[0-9a-f]{12}\) by user at v2\n/, /0 changes since\n +its last turn:\n(.*\n)* +\d\d-\d\d \d\d:\d\d claude-code@laptop edit — summary/]) assert.match(out, re);
    await s.post(`${api}/review-runs`, pass(2, B, { verdict: 'open', open: 1 }), 'codex@laptop');
    for (let i = 1; i <= 22; i++) await s.post(`${api}/messages`, { kind: 'fyi', text: `use v${i}` }, 'helper');
    out = await s.dask(id);
    for (const re of [/commit: a{10}, now b{10}\n/, /review: pass 1 clean at a{10}, now pass 2 open \(1 open\) at b{10}\n/, /22 changes since\n +\.\.\. \+2 older\n/, /\d\d-\d\d \d\d:\d\d helper fyi #22 — use v22\n/]) assert.match(out, re);
    assert.doesNotMatch(out, /use v2\n/);
    fs.appendFileSync(path.join(root, 'data/decisions/ledger.jsonl'), '{}\n');
    assert.match(await s.dask(id), /decision unverified\n(.*\n)* +decision: the decision ledger does not verify/);
  } finally { s.stop(); cleanup(); }
});

// ---------- regressions from the second and third independent reviews ----------
test('work_summary: a late review of an old commit never rewinds commit coverage; replacing a PR marks the old review stale', () => {
  const base = world({ task: card({ status: 'review' }), log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('09:45:00', 'claude--alex', 'finish', { from: 'doing', to: 'review' }), SUMMARY] });
  // the summary was written on commit B's evidence; a clean review of the old commit A comes in after it
  for (const touches_sha of ['', A, B]) {
    const b = { ...base, task: { ...base.task, touches_sha }, evidence: evidence(B, '09:50:00') }, a = anchorOf({ ...b, task: { ...b.task, touches_sha: '' } });
    assert.deepEqual(a.covered.commit, { sha: B, source: 'evidence' });
    const late = { ...b, reviewRuns: [review(1, A, '10:05:00')] };
    assert.equal(nextCode(late, { anchor: a }), 'review', `touches_sha ${touches_sha.slice(0, 1)}`); assert.equal(nextCode(late), 'review');
    if (touches_sha !== A) assert.equal(summary(late, a).coverage.commit.current!.sha, B);
  }
  // PR #1 was reviewed at A, then replaced with PR #2 while writing a summary: commit is absent (not PR #1's A) and review is stale (review_pr)
  const swapped: World = {
    ...base,
    task: card({ status: 'review', pr: 'https://x/pull/2', touches_sha: '', version: '4', summary: 'Replaced PR.', summary_by: 'claude--alex', summary_at: at('10:10:00') }),
    log: [...base.log, row('10:10:00', 'claude--alex', 'edit', { note: 'pr, summary' })],
    reviewRuns: [review(1, A, '10:05:00', { card_pr: 'https://x/pull/1', card_version: 3, activity_count: 3 })],
  };
  const ws = summary(swapped, anchorOf(swapped));
  assert.equal(ws.coverage.commit.status, 'absent');
  assert.equal(ws.coverage.review.status, 'stale');
  assert.deepEqual(codes(ws), ['review_pr']);
  assert.equal(ws.state, 'stale');
  assert.equal(nextCode(swapped), 'review');
  // an older review row stores no PR: once the card's history tells it was the first one, the same holds
  const legacySwap: World = { ...swapped, reviewRuns: [review(1, A, '10:05:00', { made_for: 'https://x/pull/1' })] };
  const lws = summary(legacySwap, anchorOf(swapped));
  assert.equal(lws.coverage.commit.status, 'absent');
  assert.deepEqual(codes(lws), ['review_pr']);
  // the log alone cannot tell a replaced PR from a first one, so an unknown PR keeps the findings
  for (const made_for of [null, undefined]) assert.equal(nextCode({ ...swapped, reviewRuns: [review(1, A, '10:05:00', { verdict: 'open', open: 1, made_for })] }), 'fix_findings');
  // first PR creation after review (normal runner flow: card_pr === '') keeps review and commit current
  const firstPr: World = {
    ...base,
    task: card({ status: 'review', pr: 'https://x/pull/1', touches_sha: A, version: '4', summary: 'Opened PR #1.', summary_by: 'claude--alex', summary_at: at('10:10:00') }),
    log: [...base.log, row('10:10:00', 'claude--alex', 'edit', { note: 'pr, touches_sha, summary' })],
    reviewRuns: [review(1, A, '10:05:00', { card_pr: '', card_version: 3, activity_count: 3 })],
  };
  const fws = summary(firstPr, anchorOf(firstPr));
  assert.equal(fws.coverage.review.status, 'current');
  assert.equal(fws.coverage.commit.status, 'current');
  assert.deepEqual(codes(fws), []);
  // legacy review without card_pr on first PR with matching touches_sha also stays current
  const legacyFirstPr: World = { ...firstPr, reviewRuns: [review(1, A, '10:05:00')] };
  assert.equal(summary(legacyFirstPr, anchorOf(legacyFirstPr)).coverage.review.status, 'current');
  // replaced PR with old PR #1 failing CI and open review ignores old PR #1 evidence/findings on PR #2
  const oldPrRed: World = {
    ...swapped,
    evidence: { ...failing(A, '09:50:00'), card_pr: 'https://x/pull/1' },
    reviewRuns: [review(1, A, '10:05:00', { verdict: 'open', open: 2, card_pr: 'https://x/pull/1', card_version: 3, activity_count: 3 })],
  };
  const ows = summary(oldPrRed, anchorOf(oldPrRed));
  assert.equal(ows.coverage.commit.status, 'absent', 'old PR CI sha does not become current commit of new PR');
  assert.equal(ows.coverage.review.status, 'stale');
  const od = delta(oldPrRed);
  assert.deepEqual(od.blockers, [], 'old PR CI failure and open review do not block the replacement PR');
  assert.equal(od.next_responsible.code, 'review', 'does not route to fix_checks or fix_findings from the old PR');
  // runner reviewed before PR #1 (card_pr: ''), linked PR #1 via finish, CI failed on PR #1, then replaced with PR #2
  const runnerReplaced: World = {
    task: card({ status: 'review', pr: 'https://x/pull/2', touches_sha: '', version: '4', summary: 'Replaced PR.', summary_by: 'claude--alex', summary_at: at('10:10:00') }),
    log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('09:10:00', 'claude--alex', 'claim', { from: 'todo', to: 'doing' }), row('09:45:00', 'claude--alex', 'finish', { from: 'doing', to: 'review' }), row('10:10:00', 'claude--alex', 'edit', { note: 'pr, summary' })],
    evidence: { ...failing(A, '09:50:00'), card_pr: 'https://x/pull/1' },
    reviewRuns: [review(1, A, '09:40:00', { verdict: 'open', open: 1, card_pr: '', made_for: 'https://x/pull/1', card_version: 2, activity_count: 2 })],
    decisions: VERIFIED(),
  };
  const rws = summary(runnerReplaced, anchorOf({ ...runnerReplaced, reviewRuns: runnerReplaced.reviewRuns.map((r) => ({ ...r, card_pr: 'https://x/pull/1' })) }));
  assert.equal(rws.coverage.commit.status, 'absent'); assert.deepEqual(codes(rws), ['review_pr']);
  assert.deepEqual(delta(runnerReplaced).blockers, []); assert.equal(delta(runnerReplaced).next_responsible.code, 'review');
  // same-second CI failure recorded on the replacement PR at v4 stays active after a later `now` bump to v5
  const newPrFail: World = {
    ...swapped,
    task: { ...swapped.task, version: '5' },
    log: [...swapped.log, row('10:11:00', 'claude--alex', 'now', { note: 'checking logs' })],
    evidence: { ...failing(B, '10:10:00'), card_version: 4 },
  };
  const nfd = delta(newPrFail);
  assert.equal(summary(newPrFail, null).coverage.commit.current!.sha, B);
  assert.equal(nfd.blockers.length, 1); assert.equal(nfd.blockers[0].kind, 'evidence_failed');
  assert.equal(nfd.next_responsible.code, 'fix_checks');
  // todo card with unmet dependency is waiting on dependencies, never "pickup"
  const depBlocked = delta(world({ task: card({ status: 'todo', lane: 'codex' as any, depends_on: 'atlas.t-dep' }) }), { card: () => ({ closed: false, cancelled: false, status: 'doing', title: 'Dep' }) });
  assert.deepEqual([depBlocked.next_responsible.role, depBlocked.next_responsible.code], ['none', 'blocked_dep']);
});

/** A card on a real board: every step goes through the board's own writers, all in one second unless told otherwise. */
function written(create: Record<string, unknown> = {}) {
  const { root, cleanup } = tempRepo();
  const now = new Date('2026-12-01T01:00:00Z'), actor = 'claude-code@laptop';
  const CTX = { what: 'a', why: 'b', do: 'c', rec: 'd', after: 'e' };
  const id = createTask(root, { goal: 'beta', title: 'Linked', ...create }, 'user').id;
  return {
    root, id, cleanup,
    edit: (patch: Record<string, string>) => updateTask(root, id, patch, actor, { now, context: CTX }),
    finish: (patch: Record<string, string> = {}) => updateTask(root, id, { status: 'review', result: 'see logs/run.log', ...patch }, actor, { now, context: CTX, action: 'finish' }),
    evidence: (sha = A) => writeEvidence(root, id, { ci_sha: sha, checks: [{ name: 'unit', status: 'fail' }] }, actor, { now }),
    review: (n: number, sha = A, more: Record<string, unknown> = { verdict: 'open', open: 1 }) => appendReviewRun(root, id, parseReviewRun(pass(n, sha, more)), 'codex@laptop', now),
    read: () => {
      const t = readTask(root, id), f = readCardFacts(root, id);
      const base = { task: t, anchor: readAnchor(root, t), activity: readActivity(root, id), evidence: f.evidence, reviewRuns: f.reviewRuns, pr_head: f.pr_head, unsure: f.unsure, decisions: VERIFIED() };
      const d = buildHandoffDelta({ ...base, messages: [], ask: null, items: [], lastOutcome: null, card: () => null, team: SOLO });
      return { blockers: d.blockers.map((b) => b.kind), next: d.next_responsible.code, summary: buildWorkSummary(base) };
    },
  };
}
const PR = (n: number) => ({ pr: `https://github.com/acme/app/pull/${n}`, pr_summary: `PR ${n}` });
const BOTH = ['review_open', 'evidence_failed'];

test('real writes: the first PR linked by an edit or a finish keeps the review and the evidence recorded before it', () => {
  for (const how of ['edit', 'finish'] as const) for (const finishedFirst of [true, false]) {
    const c = written();
    try {
      if (finishedFirst) c.finish(); // a result, no PR yet
      c.review(1); c.evidence();
      if (!finishedFirst) c.finish(); // finishing without a PR links none, so what follows is still the first one
      c[how]({ ...PR(1), summary: 'Opened the PR.' });
      const x = c.read();
      assert.deepEqual([x.blockers, x.next], [BOTH, 'fix_findings'], `${how} ${finishedFirst}`);
      assert.equal(x.summary.coverage.review.status, 'current');
      // the same PR by another address, or sent again, is no replacement
      c.edit({ pr: `${PR(1).pr}/files` }); c.finish(PR(1));
      assert.deepEqual(c.read().blockers, BOTH);
    } finally { c.cleanup(); }
  }
});

test('real writes: a PR replaced by any write leaves the old one\'s review and evidence behind, and a later clean review never brings them back', () => {
  for (const how of ['edit', 'finish'] as const) for (const reviewed of ['before any PR', 'on the first PR'] as const) for (const tested of ['before any PR', 'on the first PR'] as const) {
    const c = written(), name = `${how}, reviewed ${reviewed}, tested ${tested}`;
    try {
      if (reviewed === 'before any PR') c.review(1);
      if (tested === 'before any PR') c.evidence();
      c.finish(PR(1));
      if (reviewed !== 'before any PR') c.review(1);
      if (tested !== 'before any PR') c.evidence();
      assert.deepEqual(c.read().blockers, BOTH, name);
      c[how]({ ...PR(2), summary: 'Replaced the PR.' });
      const moved = c.read();
      assert.deepEqual([moved.blockers, moved.next], [[], 'review'], name);
      assert.deepEqual([moved.summary.coverage.review.status, codes(moved.summary), moved.summary.coverage.commit.status], ['stale', ['review_pr'], 'absent'], name);
      c.review(2, B, { verdict: 'clean', open: 0 });
      const clean = c.read();
      assert.deepEqual([clean.blockers, clean.next], [[], 'review'], name);
      assert.equal(clean.summary.coverage.commit.current!.sha, B, 'not the old evidence\'s commit');
      c.evidence(B); assert.deepEqual(c.read().blockers, ['evidence_failed'], 'the new PR\'s own failure counts');
    } finally { c.cleanup(); }
  }
});

test('real writes: a PR given at creation, one unlinked first, and a log that forgot the swap', () => {
  const c = written({ ...PR(1), pr_summary: 'PR 1' });
  try {
    c.finish(); c.review(1); c.evidence();
    c.edit({ pr: '', pr_summary: '' }); assert.deepEqual(c.read().blockers, [], 'unlinked');
    c.edit(PR(1)); assert.deepEqual(c.read().blockers, BOTH, 'the same PR linked again');
    c.edit({ pr: '', pr_summary: '' }); c.review(2); c.evidence(); // work between two PRs goes with the next one
    c.edit(PR(2)); assert.deepEqual(c.read().blockers, BOTH);
    c.edit(PR(3)); assert.deepEqual(c.read().blockers, []);
    for (let i = 0; i < MAX_ACTIVITY; i++) updateTask(c.root, c.id, { now: `step ${i}` }, 'claude-code@laptop');
    assert.ok(!readActivity(c.root, c.id).some((a) => /\bpr\b/.test(a.note ?? '')));
    assert.deepEqual(c.read().blockers, []);
  } finally { c.cleanup(); }
});

test('real writes: records stored without their PR still belong to the one they were made on', () => {
  const strip = (r: any) => { delete r.card_pr; return r; };
  const c = written();
  try {
    c.finish(PR(1)); c.review(1); c.evidence();
    const ev = path.join(c.root, 'data/evidence', ...c.id.split('.')) + '.json', rr = path.join(c.root, 'data/review-runs', ...c.id.split('.')) + '.jsonl';
    for (const f of [ev, rr]) fs.writeFileSync(f, JSON.stringify(strip(JSON.parse(fs.readFileSync(f, 'utf8')))) + '\n');
    assert.deepEqual(c.read().blockers, BOTH);
    c.finish(PR(2)); assert.deepEqual(c.read().blockers, []);
    c.review(2, B, { verdict: 'clean', open: 0 }); assert.deepEqual(c.read().blockers, []);
  } finally { c.cleanup(); }
  // nothing but the log to go by: the first row that can have linked a PR replaces none
  const first = world({ task: card({ status: 'review', pr: PR(1).pr }), log: [row('09:00:00', 'alex', 'create', { to: 'todo' }), row('10:00:00', 'claude--alex', 'edit', { note: 'pr, pr_summary, summary' })], evidence: failing(A, '09:50:00') });
  for (const more of [{}, { card_pr: '' }]) assert.deepEqual(delta({ ...first, reviewRuns: [review(1, A, '09:40:00', { verdict: 'open', open: 1, ...more })] }).blockers.map((b) => b.kind), BOTH);
});

test('the PR a record was made on stays on the board: clients cannot set it, and evidence replies leave the link out', () => {
  const c = written();
  try {
    c.finish(PR(1));
    assert.throws(() => c.edit({ pr_replaced: '9' }), /not editable/);
    for (const k of ['card_pr', 'made_for', 'pr_replaced']) assert.throws(() => parseReviewRun(pass(1, A, { [k]: '' })), /unknown field/);
    for (const e of [c.evidence(), readEvidence(c.root, c.id)]) assert.doesNotMatch(JSON.stringify(e), /pull|pr_replaced|card_pr/);
    c.finish(PR(2));
    assert.doesNotMatch(JSON.stringify([readActivity(c.root, c.id), c.read()]), /pull\/1/, 'the old link is told nowhere');
  } finally { c.cleanup(); }
});

test('activity folding: HUMAN-STEP notes in English and Korean stay visible as human requests', () => {
  const app = loadApp('en'), step = row('10:00:00', 'runner@mac', 'now', { note: 'building' });
  for (const note of [
    'HUMAN-STEP: Sign release binary -- requires Touch ID on local Mac',
    'HUMAN-STEP: 실기기에서 생체 인증 확인 -- 시뮬레이터 불가',
  ]) {
    const h = row('10:01:00', 'runner@mac', 'note', { note });
    assert.equal(app.actSignal(h), 'ask', note);
    assert.equal(app.foldActs([step, h, step]).length, 3, note);
  }
});

test('handoff_delta: real answer activity rows keep decision id, choice, verified even with long comments (>200 chars)', () => {
  const longComment = 'x'.repeat(260);
  const note1 = `user answer: A — opt (${longComment}) · d1-aaaaaaaaaaaa`.slice(0, 200);
  const note2 = `user answer: A — opt (${longComment}) · d2-bbbbbbbbbbbb`.slice(0, 200);
  const d1 = approval(2, '10:05:00', { id: 'ask:k1', source: 'ask', choice: 'A', who: 'user' });
  const d2 = approval(3, '10:05:00', { id: 'ask:k2', source: 'ask', choice: 'A', who: 'user' });
  const w = world({
    task: card({ version: '4', status: 'todo' }),
    log: [
      row('09:00:00', 'user', 'create', { to: 'todo' }),
      row('09:30:00', 'claude-code@laptop', 'ask', { from: 'doing', to: 'blocked-on-user' }),
      row('10:05:00', 'user', 'answer', { from: 'blocked-on-user', to: 'todo', note: note1 }),
      row('10:05:00', 'user', 'answer', { from: 'blocked-on-user', to: 'todo', note: note2 }),
    ],
    decisions: VERIFIED(d1, d2),
  });
  const d = delta(w, { team: SOLO });
  assert.equal(d.changes_since_last_agent.length, 2, 'told once per answer, no duplicates');
  assert.deepEqual(d.changes_since_last_agent.map((c) => [c.kind, c.action, c.id, c.choice, c.verified]), [
    ['decision', 'answer', 'ask:k1', 'A', true],
    ['decision', 'answer', 'ask:k2', 'A', true],
  ]);
  const app = loadApp('en'); app.HANDOFFS.set(w.task.id, { work_summary: summary(w, null), handoff_delta: d });
  const html = app.quickPanel(w.task);
  assert.match(html, /<code>ask:k1<\/code>/); assert.match(html, /<code>ask:k2<\/code>/);
});

test('handoff_delta: an alive beat never hides what a person did in the second of a review or an agent\'s write', () => {
  const T = '10:00:00', no = approval(2, T, { choice: 'reject' });
  const first = [row(T, 'alex', 'create', { to: 'todo' }), row(T, 'claude--alex', 'finish', { from: 'doing', to: 'review' })], after = review(1, A, T, { card_version: 2, activity_count: 2 });
  const told = (over: Partial<World>, version: string) => { const d = delta(world({ task: card({ version, summary: '', status: 'review' }), log: first, ...over })); return [d.last_agent!.source, d.from_version, d.changes_since_last_agent.map((c) => c.choice ?? c.note)]; };
  for (const v of ['2', '3', '9']) assert.deepEqual(told({ reviewRuns: [after], decisions: VERIFIED(no) }, v), ['review', 2, ['reject']], `card at v${v}`);
  const note = row(T, 'mina', 'note', { note: 'use v2' });
  for (const v of ['3', '4', '9']) assert.deepEqual(told({ reviewRuns: [after], log: [...first, note] }, v), ['review', 2, ['use v2']], `card at v${v}`);
  assert.deepEqual(told({ reviewRuns: [after], log: [...first, note], decisions: VERIFIED(no) }, '4'), ['review', 2, ['reject', 'use v2']], 'decided on the version before the note');
  assert.deepEqual(told({ decisions: VERIFIED(no) }, '3'), ['activity', null, ['reject']], 'no review: the beat came after the agent\'s write');
});

test('handoff_delta: failed CI checks are blockers by name, in the panel in both languages', () => {
  const red: EvidenceFacts = { ...evidence(A, '09:50:00'), checks: [{ name: 'unit', status: 'pass' }, { name: 'lint', status: 'fail', detail: '2 errors' }, { name: 'e2e', status: 'fail' }] };
  const w = world({ task: card({ status: 'review' }), evidence: red, reviewRuns: [review(1, A, '09:51:00')] }), d = delta(w);
  assert.equal(d.next_responsible.code, 'fix_checks');
  assert.deepEqual(d.blockers, [{ kind: 'evidence_failed', name: 'lint', note: '2 errors', detail: 'CI check "lint" failed: 2 errors' }, { kind: 'evidence_failed', name: 'e2e', detail: 'CI check "e2e" failed' }]);
  assert.deepEqual(delta({ ...w, task: { ...w.task, status: 'done' } }).blockers, []);
  for (const [lang, want] of [['en', 'CI check lint failed 2 errors'], ['ko', 'CI 검사 lint 실패 2 errors']] as const) {
    const app = loadApp(lang); app.HANDOFFS.set(w.task.id, { work_summary: summary(w, null), handoff_delta: d });
    assert.ok(text(app.quickPanel(w.task)).includes(want), lang);
  }
});

test('activity folding: a red CI, a non-zero exit and a crash keep their line; a zero exit does not', () => {
  const app = loadApp(), note = (n: string) => row('10:00:00', 'runner@mac', 'note', { note: n }), step = note('coding');
  for (const n of ['CI red', 'Process exited with code 1', 'npm ERR! code ELIFECYCLE', '빌드 종료 코드 1', 'CI is red', 'build red', 'checks are red', 'tests: red', 'red CI', 'red build', 'exit code 137', 'exit code: 2', 'exit status 10', 'exited with code -1', '종료 코드: 10', '종료코드 2',
    'fatal: not a git repository', 'unhandled rejection', 'Traceback (most recent call last)', 'segfault', 'OOM', 'killed', 'errno 13', 'AssertionError: x', 'SyntaxError', 'TypeError: x', 'ReferenceError', 'ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', '앱 크래시', '예외 발생', '화면 깨짐', 'exit code 0, 2 errors', 'lint exited with code 0, unit exited with code 1']) {
    assert.equal(app.actSignal(note(n)), 'failure', n); assert.equal(app.foldActs([step, note(n), step]).length, 3, n);
  }
  for (const n of ['Process exited with code 0', '빌드 종료 코드 0', 'exit code 0', 'exit status: 0', '종료 코드: 0', 'exited with code 0 in 12s', 'no unhandled errors', '예외 없음', '크래시 없음', 'reduced CI time', 'red button style']) {
    assert.equal(app.actSignal(note(n)), '', n); assert.equal(app.foldActs([step, note(n), step]).length, 1, n);
  }
});

test('live, alone: two asks answered alike are told apart in dask status, dasks show and the panel; failed checks are named', async () => {
  const { root, cleanup } = tempRepo([task({ id: ASKS, title: 'Asks', version: '1' })]);
  const s = await board(root);
  try {
    await s.post(`/api/tasks/${ASKS}/evidence`, { ci_sha: A, checks: [{ name: 'lint', status: 'fail', detail: '2 errors' }] });
    answered(root, ...[K1, K2].map((a): [typeof K1, string] => [a, entryId(signAnswer(root, s.secrets, 'user', a))]));
    const x = await s.get(`/api/tasks/${ASKS}`), d = x.handoff_delta;
    assert.deepEqual(d.changes_since_last_agent.filter((c: any) => c.kind === 'decision').map((c: any) => c.id), ['ask:k1', 'ask:k2']);
    for (const [name, out] of [['dask', await s.dask(ASKS)], ['dasks', await s.show(ASKS)]]) {
      for (const re of [/decided A \(ask:k1\)/, /decided A \(ask:k2\)/, /decision:? .*A \(ask:k2\) by user/, /CI check "lint" failed: 2 errors/]) assert.match(out, re, name);
    }
    const app = loadApp(); app.HANDOFFS.set(ASKS, x);
    const html = app.quickPanel(x);
    for (const id of ['ask:k1', 'ask:k2']) assert.match(html, new RegExp(`data-sig="decision">.*<code>${id}</code>`));
    assert.match(html, /data-cov="decision".*<code>ask:k2<\/code>/);
  } finally { s.stop(); cleanup(); }
});

test('live, alone: a ledger deleted together with its head is unverified while the git witness remembers it', async () => {
  const { root, cleanup } = tempRepo();
  const s = await board(root);
  try {
    const id = (await s.post('/api/tasks', { goal: 'beta', title: 'Decide' }, 'helper')).id, api = `/api/tasks/${id}`;
    const status = async () => (await s.get(api)).work_summary.coverage.decision.status;
    assert.equal(await status(), 'absent', 'nothing was ever decided');
    const ledger = path.join(root, 'data/decisions/ledger.jsonl'), head = path.join(s.secrets, 'ledger.head');
    const e = appendDecision(ledger, loadKey(s.secrets, 'ledger.key'), { who: 'user', session: 's', card: id, revision: 1, choice: 'approve', scope: 'x', comment: '' }, new Date(), head);
    fs.writeFileSync(path.join(root, WITNESS_REL), witnessContent(e.seq, JSON.stringify(e), root));
    execFileSync('git', ['-C', root, 'add', WITNESS_REL]); execFileSync('git', ['-C', root, 'commit', '-qm', 'witness']);
    await s.post(api, { summary: 'Approved, landing it.' });
    assert.equal(await status(), 'current');
    fs.rmSync(ledger); fs.rmSync(head);
    const c = (await s.get(api)).work_summary.coverage.decision;
    assert.equal(c.status, 'unverified'); assert.equal(c.current, null);
    // removing the witness file too (which moves the cache key) does not hide it: git still has it
    fs.rmSync(path.join(root, WITNESS_REL)); assert.equal(await status(), 'unverified');
  } finally { s.stop(); cleanup(); }
});

test('live, team: a scoped token is not told that a dependency outside its scope is done', async () => {
  const { root, cleanup } = tempRepo([
    task({ id: 'beta.t-main', depends_on: 'alpha.t-far' }), task({ id: 'beta.t-local', depends_on: 'beta.t-near' }), task({ id: 'beta.t-near', title: 'Near' }), task({ id: 'alpha.t-far', title: 'Far' }),
  ]);
  const s = await board(root, ONE_MEMBER);
  try {
    await s.post('/api/tasks/beta.t-main', { note: 'on it' }, 'claude--alex');
    for (const id of ['alpha.t-far', 'beta.t-near']) await s.post(`/api/tasks/${id}`, { status: 'done', result: 'see logs/run.log' }, 'codex--alex');
    const read = async (id: string, over: { projectScope?: string; cardScope?: string }, q = '') => {
      const { token } = issueTeamToken(root, { ownerMember: 'alex', agentName: 'claude', scopes: ['read'], ...over });
      const r = await fetch(`${s.url}/api/tasks/${id}${q}`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200); return r.json() as Promise<any>;
    };
    const full = await read('beta.t-main', {});
    assert.ok(full.activity.some((a: any) => a.action === 'unblocked')); assert.ok(full.handoff_delta.changes_since_last_agent.some((c: any) => c.note === 'dependencies complete: alpha.t-far'));
    for (const scope of [{ projectScope: 'beta' }, { cardScope: 'beta.t-main' }]) for (const q of ['', '?log=0']) {
      const x = await read('beta.t-main', scope, q), told = JSON.stringify([x.activity, x.work_summary, { ...x.handoff_delta, blockers: [] }]);
      assert.deepEqual(x.handoff_delta.blockers.map((b: any) => [b.id, b.state]), [['alpha.t-far', 'restricted']]);
      assert.doesNotMatch(told, /unblocked|dependencies complete|alpha|codex|hidden/); assert.deepEqual(x.handoff_delta.changes_since_last_agent, [], 'no row, so no time either');
      assert.equal(x.activity_total, full.activity_total - 1, 'nor by the count'); assert.equal(x.handoff_delta.last_agent.action, 'note');
      if (!q) assert.equal(x.activity.length, full.activity.length - 1);
    }
    const own = await read('beta.t-local', { projectScope: 'beta' });
    assert.ok(own.activity.some((a: any) => a.action === 'unblocked' && a.note === 'dependencies complete: beta.t-near'), 'inside the scope it still shows');
    assert.ok(!(await read('beta.t-local', { cardScope: 'beta.t-local' })).activity.some((a: any) => a.action === 'unblocked'));
  } finally { s.stop(); cleanup(); }
});
