import { allOutcomes } from '../lib/outcome.ts';
import { stuckReport } from '../lib/stuck.ts';
import fs from 'node:fs';
import path from 'node:path';
import { rollup } from '../lib/rollup.ts';
import { gatesDue, makeGate } from '../lib/write.ts';
import { deadRunnerCards, Fleet, kitCommitOf } from '../lib/fleet.ts';
import { Backup, backupView } from '../lib/backup.ts';
import { buildSummary, readSummary, saveSummary, summaryDue } from '../lib/summary.ts';
import { buildTriage, type TriageReview } from '../lib/triage.ts';
import { cardPr, PrStatusCache, prReady } from '../lib/pr-status.ts';
import { machineName } from '../lib/connection.mjs';
import { execFileSync } from 'node:child_process';
import { CaptainChat, CaptainLease } from '../lib/captain.ts';
import { milestonesView } from '../lib/milestones.ts';
import { createTaskOrIdea, HttpError, readTask, updateTask, withRepoLock } from '../lib/write.ts';
import { readActivity } from '../lib/collab.ts';
import { ALARM_ACTOR, type AlarmIo, alarmTickMs, ringAlarms, startAlarmTick } from '../lib/alarms.ts'; // card alarms (docs/cards.md "Alarms")
import { type AlarmRouteCtx } from '../lib/alarm-routes.ts';
import { type Task, isClosedStatus } from '../lib/schema.ts';
import { looksSecret, postMessage } from '../lib/messages.ts'; // card messages (informational; no gate reads them)
import { releaseLease, sweepExpiredLeases } from '../lib/leases-store.ts';
import { sha256 } from '../lib/decisions.ts';
import { isOwner } from '../lib/team.ts';
import {
  approvalEntryId, commitPreparedApproval, type PreparedApproval, prepareTeamApproval, recordTeamApproval, verifyApprovalsLedger, withLedgerLock,
} from '../lib/team-approvals.ts';
import { approveProject, archiveProject, projectPromoteScope, readProject } from '../lib/projects.ts';
import { sweepExpiredDelegateRuns } from '../lib/delegate.ts';
import { SlackBridge } from '../lib/slack.ts';
import { readReviewRuns, type ReviewRow } from '../lib/review-runs.ts';
import {
  ROOT, cfg, TEAM_MODE, APPROVALS_LEDGER, approvalsHead, CODE, humanSecrets, board, disconnectTokenListeners,
  revokeTokenAndDisconnect, reloadAfterWrite, stopping, publishChange,
} from './runtime.ts';
import { lastDone } from './card-view.ts';
import { boardDecision, liveAsk, replaced } from './open-asks.ts';
import { messageOf } from '../lib/unknown.ts';

// ---------- fleet and captain (docs/fleet.md, docs/captain.md) ----------
export const fleet = new Fleet(ROOT);
export const lease = new CaptainLease(ROOT);
export const chat = new CaptainChat(ROOT);
export const leaseSweepTimer = setInterval(() => {
  if (stopping) return;
  try { sweepExpiredLeases(ROOT); } catch (e) { console.error(`leases: sweep failed (${messageOf(e)})`); }
  if (TEAM_MODE) {
    try {
      for (const stale of sweepExpiredDelegateRuns(ROOT)) {
        cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
      }
    } catch (e) { console.error(`delegates: sweep failed (${messageOf(e)})`); }
  }
}, 60_000);
leaseSweepTimer.unref();
/** The PR to send a released doing card to review with: its plain URL when gh reads it open and not a draft, else
 *  undefined (no PR link, a draft, closed, or unreadable: the card goes to todo as before). */
export async function releasePr(t: Task | undefined): Promise<string | undefined> {
  const pr = t && t.status === 'doing' && t.claimed_by ? cardPr(t.pr) : null;
  return pr && await prReady(pr, ghBin()) === 'ready' ? pr : undefined;
}

/** Cards a quiet runner holds go back to the pool, with a note, so another machine can take them. A runner that comes
 *  back finds its card on no run of its own and gives up on it (its release names the old run). */
let releasingDead = false;
async function releaseDeadRunners() {
  const quiet = new Set(fleet.list(cfg.fleet.dead_min).filter((m) => m.quiet).map((m) => m.machine));
  if (!quiet.size || releasingDead) return;
  releasingDead = true;
  let changed = false;
  // Each card's run as picked here, before any await: a later card may change hands while an earlier one's PR is read.
  const picked = deadRunnerCards(board.tasks, quiet).map((c) => ({ ...c, was: board.tasks.find((t) => t.id === c.id) }));
  try { for (const { id, machine, was } of picked) {
    try {
      const prReadyUrl = await releasePr(was);
      // Still the same holder and run as picked (the board's view after the await); else another run has it now.
      const now = board.tasks.find((t) => t.id === id);
      if (!now || now.claimed_by !== was?.claimed_by || (now.run_id ?? '') !== (was?.run_id ?? '')) continue;
      // The PR lookup awaited: the runner may have sent a heartbeat, or another run claimed the card. Release only the
      // run seen above (runId: refused under the lock once the card is on another run), and only while still quiet.
      if (!fleet.list(cfg.fleet.dead_min).some((m) => m.machine === machine && m.quiet)) continue;
      const seen = fleet.get(machine)?.last_seen ?? '';
      withRepoLock(ROOT, () => updateTask(ROOT, id, {}, 'board', { claim: { op: 'release', who: 'board', force: true, prReady: prReadyUrl, ...(was?.run_id ? { runId: was.run_id } : {}) }, action: 'release',
        appendNote: `claim: released by the board: runner@${machine} sent no heartbeat for ${cfg.fleet.dead_min} min (last seen ${seen}); the card is free for another machine`, warnings: [], staleHours: cfg.stale_hours }));
      console.error(`fleet: ${machine} is quiet; released ${id}`);
      changed = true;
    } catch (e) { console.error(`fleet: could not release ${id} of quiet ${machine}: ${messageOf(e)}`); }
  } } finally { releasingDead = false; }
  if (changed) reloadAfterWrite();
}
setInterval(() => { void releaseDeadRunners(); }, Math.max(1000, Math.min(60_000, cfg.fleet.dead_min * 60_000 / 3))).unref();
// Card alarms' due tick (src/lib/alarms.ts): a due alarm becomes a card message to its holder.
// The alarm messages are card messages from board-alarm (information only, like every message).
function alarmIoPost(card: string, to: string, request_id: string, text: string, now: Date) { postMessage(ROOT, card, { request_id, to, kind: 'fyi', text }, ALARM_ACTOR, now); }
startAlarmTick(ROOT, { post: alarmIoPost, secret: looksSecret }, () => reloadAfterWrite(), alarmTickMs(process.env.DASKS_ALARM_TICK_MS));

/** This board's kit commit, and whether a runner's kit commit is behind it (an ancestor of it): true, false, or null
 *  when this kit does not know that commit (the runner is ahead, or not on a git clone). Read once per commit. */
const kitGit = (args: string[]) => execFileSync('git', ['-C', CODE, ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
export const KIT_COMMIT = (() => { try { return kitGit(['rev-parse', 'HEAD']); } catch { return ''; } })();
const behindCache = new Map<string, boolean | null>();
export function behindOf(version: string): boolean | null {
  const c = kitCommitOf(version);
  if (!c || !KIT_COMMIT) return null;
  if (KIT_COMMIT.startsWith(c)) return false;
  if (!behindCache.has(c)) {
    let v: boolean | null = null;
    try { kitGit(['cat-file', '-e', `${c}^{commit}`]); try { kitGit(['merge-base', '--is-ancestor', c, KIT_COMMIT]); v = true; } catch { v = false; } } catch { v = null; }
    if (behindCache.size > 500) behindCache.clear();
    behindCache.set(c, v);
  }
  return behindCache.get(c)!;
}

// ---------- backup, review triage, daily summary ----------
export const backup = new Backup(ROOT, cfg.backup, machineName());
if (cfg.backup.remote) {
  const tick = () => { if (!stopping) backup.tick().catch((e) => console.error(`backup: ${e?.message ?? e}`)); };
  setTimeout(tick, 5000).unref();
  setInterval(tick, cfg.backup.every_min * 60_000).unref();
}
export const backupNow = () => backupView(cfg.backup, backup.status());

/** PR status for the triage page: gh on this Mac (DASKS_GH names another binary), cached, refreshed every 5 minutes. */
const ghBin = () => {
  if (process.env.DASKS_GH) return process.env.DASKS_GH;
  for (const d of (process.env.PATH || '').split(':')) { const f = path.join(d || '.', 'gh'); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ } }
  return null;
};
export const prStatus = new PrStatusCache(ROOT, ghBin);
export const reviewPrs = () => board.tasks.flatMap((t) => { const pr = t.status === 'review' ? cardPr(t.pr) : null; return pr ? [pr] : []; });
setInterval(() => { if (!stopping) void prStatus.refresh(reviewPrs()); }, 5 * 60_000).unref();
setTimeout(() => { if (!stopping) void prStatus.refresh(reviewPrs()); }, 2000).unref();
const textOf = (v: unknown) => (typeof v === 'string' ? v : undefined);
const triageReview = (r: ReviewRow): TriageReview => ({ head: textOf(r.head) ?? '', verdict: textOf(r.verdict) ?? '', open: Number(r.open ?? 0), at: textOf(r.at), ts: textOf(r.ts) });
export function reviewTriage() {
  return buildTriage(board.tasks.filter((t) => t.status === 'review' && !replaced(t)).map((t) => ({ id: t.id, title: t.title, goal: t.goal, priority: t.priority, updated: t.updated, pr: t.pr ?? '' })),
    (pr) => prStatus.get(pr), (id) => { try { return readReviewRuns(ROOT, id).map(triageReview); } catch { return []; } }, new Date(), cfg.review.stale_days);
}

/** Only these cards' activity is read for the summary: open cards, and done cards changed since the last one. */
const canListSkips = (t: { status: string; updated: string }, since: Date) => t.status !== 'cancelled' && (t.status !== 'done' || Date.parse(t.updated) >= since.getTime());

/** Write the daily summary when it is due (checked every minute and at start). */
function summaryTick(now = new Date()) {
  if (stopping) return; // a board shutting down writes nothing more
  try {
    const last = readSummary(ROOT);
    if (!summaryDue(now, cfg.summary.at, last?.day ?? null)) return;
    const since = last ? new Date(last.until) : new Date(now.getTime() - 24 * 3600_000);
    const damaged: string[] = [], outcomes = allOutcomes(ROOT, (why) => damaged.push(why));
    const notes = (id: string) => { try { return readActivity(ROOT, id).filter((a) => a.note).map((a) => ({ at: a.at, note: a.note })); } catch (e) { damaged.push(messageOf(e)); return []; } };
    const s = buildSummary({ now, since,
      tasks: board.tasks.map((t) => ({ id: t.id, title: t.title, goal: t.goal, status: t.status, pr: t.pr, needs_user: t.needs_user,
        done_at: t.status === 'done' && Date.parse(t.updated) >= since.getTime() ? (() => { const ms = lastDone(t.id); return ms === null ? null : new Date(ms).toISOString(); })() : null,
        live_ask: !!liveAsk(t), replaced: replaced(t), notes: canListSkips(t, since) ? notes(t.id) : [] })),
      machines: fleet.list(cfg.fleet.dead_min, now), stale: stuckReport(board, now, cfg.stuck, replaced).items.filter((i) => i.reason === 'doing-stale'),
      outcomes, warnings: [backupNow().warning, ...damaged].filter((w): w is string => !!w),
      milestones: milestonesView(board, rollup(board, now), cfg.milestones.criteria, now) });
    saveSummary(ROOT, s);
    publishChange();
  } catch (e) { console.error(`summary: not written (${messageOf(e)})`); }
}
const SUMMARY_TICK_MS = Number(process.env.DASKS_SUMMARY_TICK_MS) || 60_000;
setInterval(() => summaryTick(), SUMMARY_TICK_MS).unref(); // the first check a tick after start: a board that was off writes it then

/** A ready version gets its one gate card here, not in a runner: the board is one process and works with no runner on
 *  (docs/versions.md). A failure is logged once until its text changes, and tried again next tick. */
const gateSaid = new Map<string, string>();
function versionTick() {
  if (stopping) return;
  let changed = false;
  for (const s of gatesDue(board)) {
    try {
      const t = makeGate(ROOT, s.goal);
      if (t) { console.error(`version: ${s.milestone} is ready; made ${t.id}`); changed = true; }
      gateSaid.delete(s.goal);
    } catch (e) {
      if (gateSaid.get(s.goal) !== messageOf(e)) { gateSaid.set(s.goal, messageOf(e)); console.error(`version: no gate card for ${s.milestone}: ${messageOf(e)}`); }
    }
  }
  if (changed) reloadAfterWrite();
}
setInterval(versionTick, Number(process.env.DASKS_VERSION_TICK_MS) || 60_000).unref();

/** Card alarms post through the card messages and refuse a prompt that looks like a secret, as a message would. */
export const alarmIo: AlarmIo = { post: (card, to, requestId, text, now) => alarmIoPost(card, to, requestId, text, now), secret: looksSecret };
/** Card alarm routes (src/lib/alarm-routes.ts) read the live board. */
export const alarmCtx: AlarmRouteCtx = { root: ROOT, task: (id) => board.tasks.find((t) => t.id === id), reload: () => reloadAfterWrite(), io: alarmIo };

/** Unified project promotion used by both Web UI and Slack interactive buttons.
 *  All preconditions pass and `commitFiles` commits `data/goals/<id>.yaml` BEFORE the prepared ledger row is
 *  flushed to `approvals.jsonl` (under withRepoLock + withLedgerLock), so a failed commit never leaves an orphan row. */
export function approveProjectUnified(
  projectId: string,
  ownerHandle: string,
  source: 'web' | 'slack',
  sessionTag: string,
  opts: { expectedVersion?: number; expectedScopeHash?: string; slackChannel?: string; comment?: string } = {},
) {
  if (!isOwner(ownerHandle, cfg.team)) throw new HttpError(403, 'only an Owner of Dasks may approve a proposed project');
  const key = humanSecrets()?.ledgerKey;
  if (!key) throw new HttpError(503, 'approvals ledger unavailable (secrets dir unreadable)');
  const recorded: { entry: PreparedApproval['entry'] | null; duplicate: boolean } = { entry: null, duplicate: false };
  const project = approveProject(ROOT, projectId, ownerHandle, cfg.team, {
    expectedVersion: opts.expectedVersion,
    slackChannel: opts.slackChannel,
    canResignOfficial: (cur) => {
      // Allow re-signing legacy official projects without approval_id OR recovering if a prior ledger flush was interrupted.
      if (!cur.approval_id) return true;
      const wantHash = sha256(projectPromoteScope(cur));
      const matched = verifyApprovalsLedger(APPROVALS_LEDGER, key, approvalsHead())
        .some((e) => approvalEntryId(e) === cur.approval_id && e.target_type === 'project_promote' && e.target_id === cur.id && e.scope_hash === wantHash);
      return !matched;
    },
    withPreparedApproval: (cur, commitDoc) => {
      const scope = projectPromoteScope({ id: cur.id, title: cur.title, why: cur.why, repo: cur.repo, proposed_by: cur.proposed_by });
      if (opts.expectedScopeHash && sha256(scope) !== opts.expectedScopeHash) {
        throw new HttpError(409, `project "${cur.id}" changed since it was shown (scope mismatch); reload before approving`, {
          current_version: cur.version,
          current_scope_hash: sha256(scope),
        });
      }
      withLedgerLock(APPROVALS_LEDGER, () => {
        const prepared = prepareTeamApproval(APPROVALS_LEDGER, key, {
          who: ownerHandle,
          source,
          session: sessionTag,
          target_type: 'project_promote',
          target_id: cur.id,
          revision: cur.version,
          choice: 'approve',
          scope,
          comment: opts.comment || '',
        }, approvalsHead());
        commitDoc(approvalEntryId(prepared.entry));
        commitPreparedApproval(APPROVALS_LEDGER, prepared, approvalsHead());
        recorded.entry = prepared.entry;
        recorded.duplicate = prepared.duplicate;
      });
    },
  });
  reloadAfterWrite();
  return { project, approval: recorded.entry, duplicate: recorded.duplicate };
}

export function archiveProjectUnified(
  projectId: string,
  callerHandle: string,
  source: 'web' | 'slack',
  sessionTag: string,
  opts: { reason?: string; expectedVersion?: number } = {},
) {
  const key = humanSecrets()?.ledgerKey;
  const out = archiveProject(ROOT, projectId, callerHandle, cfg.team, {
    reason: opts.reason,
    expectedVersion: opts.expectedVersion,
    withPreparedArchive: (cur, commitDoc) => {
      if (key && TEAM_MODE) {
        withLedgerLock(APPROVALS_LEDGER, () => {
          const prepared = prepareTeamApproval(APPROVALS_LEDGER, key, {
            who: callerHandle,
            source,
            session: sessionTag,
            target_type: 'project_archive',
            target_id: cur.id,
            revision: cur.version,
            choice: 'archive',
            scope: projectPromoteScope({ id: cur.id, title: cur.title, why: cur.why, repo: cur.repo, proposed_by: cur.proposed_by }),
            comment: opts.reason || '',
          }, approvalsHead());
          commitDoc();
          commitPreparedApproval(APPROVALS_LEDGER, prepared, approvalsHead());
        });
      } else {
        commitDoc();
      }
    },
  });
  reloadAfterWrite();
  return out;
}

/** Shared cleanup for cancelled or expired cloud delegate runs: revokes token, releases only this run's lease
 *  (`force: false`), and releases the card claim ONLY if still held by this run's actor. */
export function cleanupDelegateRun(run: { id: string; card_id: string; actor: string; lease_id: string; token_id: string; requested_by: string }, note: string): void {
  try { revokeTokenAndDisconnect(run.token_id, run.requested_by, true); } catch { disconnectTokenListeners(run.token_id); }
  try { releaseLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: run.lease_id, force: false }); } catch { /* expired or replaced */ }
  try {
    const cur = readTask(ROOT, run.card_id);
    if (cur.claimed_by === run.actor && !isClosedStatus(cur.status)) {
      updateTask(ROOT, run.card_id, {}, run.actor, { claim: { op: 'release', who: run.actor }, appendNote: note });
      reloadAfterWrite();
    }
  } catch { /* ignore */ }
}

export const slackBridge = new SlackBridge(ROOT, cfg.team, {
  onProjectApprove: async (projectId, ownerHandle, expectedVersion, expectedScopeHash) => {
    const r = approveProjectUnified(projectId, ownerHandle, 'slack', `slack:${ownerHandle}`, { expectedVersion, expectedScopeHash });
    return { ok: true, message: `프로젝트 ${r.project.id} 승인 완료 (${ownerHandle})` };
  },
  onProjectArchive: async (projectId, callerHandle, expectedVersion) => {
    const r = archiveProjectUnified(projectId, callerHandle, 'slack', `slack:${callerHandle}`, { reason: 'archived from Slack', expectedVersion });
    return { ok: true, message: `프로젝트 ${r.project.id} 보관 완료` };
  },
  onCardApprove: async (cardId, memberHandle, revision, scopeHash) => {
    const key = humanSecrets()?.ledgerKey;
    if (!key) return { ok: false, message: 'ledger unavailable' };
    const want = boardDecision(readTask(ROOT, cardId), true);
    if (!want || want.revision !== revision || want.scope_hash !== scopeHash) return { ok: false, message: 'card changed; reload' };
    recordTeamApproval(APPROVALS_LEDGER, key, {
      who: memberHandle, source: 'slack', session: `slack:${memberHandle}`, target_type: 'card_review',
      target_id: cardId, revision, choice: 'approve', scope: want.scope,
    }, approvalsHead());
    ringAlarms(ROOT, cardId, `${memberHandle} approved via Slack`, alarmIo);
    return { ok: true, message: `${cardId} 승인 기록됨 (${memberHandle})` };
  },
  onThreadReply: async (cardId, memberHandle, text) => {
    withRepoLock(ROOT, () => updateTask(ROOT, cardId, {}, memberHandle, { appendNote: `[slack] ${text}` }));
    reloadAfterWrite();
  },
  onSlashCreateCard: async (projectId, memberHandle, title) => {
    const made = createTaskOrIdea(ROOT, { goal: projectId, title, owner: memberHandle }, memberHandle, new Date(), { intake: cfg.intake });
    reloadAfterWrite();
    if ('intake' in made) return { id: made.idea.id, title: made.idea.title };
    return { id: made.id, title: made.title };
  },
  isProjectOfficial: (projectId) => readProject(ROOT, projectId, cfg.team)?.lifecycle === 'official',
});
