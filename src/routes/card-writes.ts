// Writes that change a card itself: create, claim, release, finish, edit, a run's outcome, a reset of its attempts.
import path from 'node:path';
import * as boardFiles from '../lib/board-files.ts';
import { type Body, type CardActionBody, parseCardAction, parseOutcomeOrFail, parseResetAttempts, parseTaskPatch } from '../lib/bodies.ts';
import { assertTouchesFree, boardCollisions, findTouchesOverlaps, repoKey } from '../lib/claim-guard.ts';
import { loadConfig } from '../lib/config.ts';
import { readEvidence } from '../lib/evidence.ts';
import { assertLeaseHeld } from '../lib/leases-store.ts';
import { cardCriterionWarning } from '../lib/milestones.ts';
import { jobEndRel, recordOutcome, resetAttempts, runOutcome } from '../lib/outcome.ts';
import { type Task } from '../lib/schema.ts';
import { isHumanActor } from '../lib/team.ts';
import { taskEvidence } from '../lib/transitions.ts';
import { type CreateOpts, createTaskOrIdea, readTask, updateTask, withRepoLock } from '../lib/write.ts';
import {
  askRuleWrite, assertCardLeaseAllowsWrite, bool, cardIdOf, needsReceipt, receiptFirst, requireBoardHuman, setWarningHeader,
  unparkWrite, whoOf, type WriteOpts, writeOpts,
} from './access.ts';
import { publicTask } from './card-view.ts';
import { safeDecode, send } from './http.ts';
import { humanDecisions } from './human-decisions.ts';
import { pageReply } from './page-reply.ts';
import { board, cfg, reloadAfterWrite, ROOT, specIndexGuard, TEAM_MODE } from './runtime.ts';
import { releasePr, slackBridge } from './services.ts';
import { sendCard, type WriteRequest } from './write-request.ts';

/** A personal board's human moves an asking card only with the signed receipt; a team board has its own approvals. */
const receiptGated = (actor: string): boolean => isHumanActor(actor) && !TEAM_MODE;

/** POST /api/tasks: a new card, or an idea of its goal when the goal is over its todo limit. */
export function createCard({ res, actor, body }: WriteRequest) {
  const { opts, rest } = writeOpts(body);
  // force: true skips the near-duplicate check (never the limit); it is not stored on the task.
  const { force, ...fields } = rest;
  if (force !== undefined && typeof force !== 'boolean') return send(res, 400, { error: 'force must be true or false' });
  const createOpts: CreateOpts = { context: opts.context, exempt: opts.exempt, warnings: opts.warnings, intake: cfg.intake, force: force === true };
  const made = createTaskOrIdea(ROOT, fields, actor, new Date(), createOpts);
  // Over the goal's todo limit: no task, the create is an idea of the goal (202).
  if ('intake' in made) {
    res.setHeader('X-Dasks-Intake', `idea:${made.idea.id}`);
    reloadAfterWrite();
    return send(res, 202, made);
  }
  // A retry of a recent identical create: 200 with the first task.
  if (createOpts.replayed) {
    res.setHeader('X-Dasks-Replayed', made.id);
    return sendCard(res, 200, made, opts.warnings);
  }
  const criterion = cardCriterionWarning(made, board.goals);
  if (criterion) opts.warnings.push(criterion);
  reloadAfterWrite();
  return sendCard(res, 201, made, opts.warnings);
}

// ---------- claim, release, finish ----------
/** What the three card actions have in common: the checked body and the options of the one updateTask they end in. */
function cardAction({ req, res, actor, body }: WriteRequest, segment: string, op: 'claim' | 'release' | 'finish') {
  const id = cardIdOf(segment);
  const { opts, rest } = writeOpts(body, req);
  const action = parseCardAction(op, rest);
  opts.action = op;
  opts.appendNote = action.note;
  opts.decisionSnapshot = () => humanDecisions(id);
  if (receiptGated(actor)) opts.statusGate = needsReceipt;
  opts.specGate = specIndexGuard(res); // updateTask calls it under the lock, after the task is read (claims only)
  return { id, opts, action };
}
/** The handoff summary (≤5 lines) rides along with a finish or a release: the next agent reads it first. */
const summaryField = ({ summary }: CardActionBody): Body => (summary === undefined ? {} : { summary });
function sendAction({ res }: WriteRequest, t: Task, { warnings }: WriteOpts, more: Record<string, unknown> = {}) {
  setWarningHeader(warnings, res);
  return send(res, 200, { ...publicTask(t), warnings, ...more });
}

/** The claimed doing cards a claim meets in its repo, read from disk under the repo lock. exclusive_touches refuses an
 *  overlap (409) and returns the others (`beside`: code map warnings); a team board only reports overlaps. */
function claimNeighbours(id: string, exclusive: boolean) {
  if (!exclusive && !TEAM_MODE) return {};
  const card = readTask(ROOT, id), key = repoKey(card.goal, cfg.projects, board.goals);
  const peers = board.tasks.filter((t) => t.id !== id && repoKey(t.goal, cfg.projects, board.goals) === key).map((t) => readTask(ROOT, t.id));
  if (exclusive) return { beside: assertTouchesFree(ROOT, card, peers, cfg.projects) };
  const overlaps = findTouchesOverlaps(ROOT, card, peers, cfg.projects, board.goals);
  return overlaps.length ? { overlaps } : {};
}
export function claimCard(w: WriteRequest, m: RegExpExecArray) {
  const { req, actor, body } = w;
  const { id, opts, action } = cardAction(w, m[1], 'claim');
  opts.claim = { op: 'claim', who: whoOf(action.who, actor, req), force: bool(action.force) };
  const { task, near } = withRepoLock(ROOT, () => {
    // Active card lease fencing applies to claim, release, and finish (even with force=true for non-human agents).
    assertCardLeaseAllowsWrite(req, id, actor, body);
    const near = claimNeighbours(id, action.exclusive_touches === true);
    for (const hit of near.overlaps ?? []) opts.warnings.push(`touches overlap with ${hit.id} (${hit.display_actor})`);
    return { task: updateTask(ROOT, id, {}, actor, opts), near };
  });
  reloadAfterWrite();
  if (near.overlaps) {
    const mine = boardCollisions(ROOT, board.tasks, cfg.projects, board.goals).filter((x) => x.a.id === id || x.b.id === id);
    for (const col of mine) slackBridge.enqueueCollisionAlert(col);
  }
  return sendAction(w, task, opts, near);
}

export async function releaseCard(w: WriteRequest, m: RegExpExecArray) {
  const { req, actor, body } = w;
  const { id, opts, action } = cardAction(w, m[1], 'release');
  const who = whoOf(action.who, actor, req);
  // A doing card with a PR link: read whether the PR is open and ready (not a draft) before the lock; updateTask
  // sends it to review only while the card still links that PR. Any doubt leaves it going to todo.
  const prReady = await releasePr(board.tasks.find((t) => t.id === id));
  if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have ended during the PR read
  opts.claim = { op: 'release', who, force: bool(action.force), ...(action.run_id ? { runId: action.run_id.trim() } : {}), prReady };
  const t = withRepoLock(ROOT, () => {
    assertCardLeaseAllowsWrite(req, id, actor, body);
    return updateTask(ROOT, id, summaryField(action), actor, opts);
  });
  reloadAfterWrite();
  return sendAction(w, t, opts);
}

/** The status of a finish that names none: a PR goes to review; a result with a log or RESULT.md path is done; anything
 *  else needs a reviewer. (gates: warn keeps done as the default, so a finish without a PR is not pushed into review and
 *  its context rule.) */
function finishStatus(pr: string | undefined, result: string): string {
  if (pr) return 'review';
  return taskEvidence({ pr: '', result }) || loadConfig(ROOT).gates !== 'enforce' ? 'done' : 'review';
}
export function finishCard(w: WriteRequest, m: RegExpExecArray) {
  const { req, actor, body } = w;
  const { id, opts, action } = cardAction(w, m[1], 'finish');
  const { note, pr, pr_summary, result = '' } = action; // parseCardAction: a finish always has a result
  const fields: Body = {
    result, status: action.status ?? finishStatus(pr, result),
    ...(pr !== undefined ? { pr } : {}), ...(pr_summary !== undefined ? { pr_summary } : {}), ...summaryField(action),
  };
  opts.holderOnly = { force: bool(action.force) };
  const leaseId = typeof body.lease_id === 'string' ? body.lease_id.trim() : '';
  const t = withRepoLock(ROOT, () => {
    assertCardLeaseAllowsWrite(req, id, actor, body);
    if (leaseId) assertLeaseHeld(ROOT, 'card', id, actor, leaseId);
    opts.appendNote = unparkWrite(id, fields, actor, note, `${result} ${note ?? ''}`, opts);
    return updateTask(ROOT, id, fields, actor, opts);
  });
  reloadAfterWrite();
  if (TEAM_MODE && (t.status === 'review' || t.status === 'blocked-on-user')) {
    slackBridge.enqueueCardAttention(t, readEvidence(ROOT, t.id));
  }
  return sendAction(w, t, opts);
}

// ---------- edit ----------
/** job_end (a runner's finish): the run's outcome is the one status change of a job end. If it is already recorded the
 *  close keeps the status (true: `fields` and `opts` lose the move); otherwise this write moves the card and leaves a
 *  marker so a late outcome for the same run does not move it again. Called under the repo lock. */
function jobEndKeepsStatus(id: string, jobEnd: string, fields: Body, actor: string, opts: WriteOpts): boolean {
  const keep = (why: string) => {
    delete fields.status;
    opts.context = undefined;
    opts.warnings.push(`status kept: ${why}`);
    return true;
  };
  const cur = readTask(ROOT, id), run = jobEnd.trim(), attempt = Number(cur.attempt);
  // An older run's close (or one for a card with no run): it must not move the current run's card. The note, result and
  // PR still land; the status and its context block do not.
  if (cur.run_id !== run) return keep('job_end is for an older run');
  const marker = jobEndRel(id, run, attempt);
  // The run's job end already moved the card (its outcome, or an earlier close): a replayed close keeps the status.
  if (runOutcome(ROOT, cur) || boardFiles.existsSync(path.join(ROOT, marker))) {
    return keep('this run\'s outcome or an earlier close already moved the card');
  }
  if (fields.status !== undefined && fields.status !== cur.status) {
    opts.extraFiles = [{ rel: marker, content: JSON.stringify({ id, run_id: run, attempt, from: cur.status, to: fields.status, actor }) + '\n' }];
  }
  return false;
}
/** The PR of a done card about to be reopened ('' when it is not done, has none, or cannot be read: updateTask says so). */
function donePr(id: string): string {
  try {
    const before = readTask(ROOT, id);
    return before.status === 'done' ? before.pr ?? '' : '';
  } catch { return ''; }
}

/** POST /api/tasks/:id: edit a card's fields, status, body or notes. */
export function patchCard({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  assertCardLeaseAllowsWrite(req, id, actor, body);
  const { opts, rest } = writeOpts(body, req);
  const { note, job_end, sweep, fields, ...patch } = parseTaskPatch(rest);
  const reopen = bool(patch.reopen);
  // status → doing takes the card like a claim: updateTask runs the same spec-index guard under the lock.
  opts.specGate = specIndexGuard(res);
  opts.decisionSnapshot = () => humanDecisions(id);
  if (receiptGated(actor)) opts.statusGate = needsReceipt;
  const { task, reopenedPr } = withRepoLock(ROOT, () => {
    const reopenedPr = TEAM_MODE && reopen ? donePr(id) : '';
    // A close whose status is kept: hands-off must not move the card either.
    const statusKept = job_end !== undefined && jobEndKeepsStatus(id, job_end, fields, actor, opts);
    const appendNote = unparkWrite(id, fields, actor, note, `${String(fields.needs_user ?? '')} ${note ?? ''}`, opts, sweep, statusKept);
    askRuleWrite(id, fields, actor, opts);
    const task = updateTask(ROOT, id, fields, actor, {
      ...opts, ifStatus: patch.if_status, body: patch.body, appendNote, appendBlock: patch.append_block,
      housekeeping: bool(patch.housekeeping), reopen, push: patch.push,
    });
    return { task, reopenedPr };
  });
  reloadAfterWrite();
  if (reopenedPr && note && /\brevert(ed|ing|s)?\b/i.test(note)) {
    slackBridge.enqueueRevertGuardrail(task.goal, reopenedPr, `${task.id}: ${note.slice(0, 160)}`);
  }
  return sendCard(res, 200, task, opts.warnings);
}

// ---------- runs ----------
/** POST /api/tasks/:id/outcome, and …/outcome-or-fail for a job that ended with no outcome of its own. */
export function recordCardOutcome({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = safeDecode(m[1]);
  assertCardLeaseAllowsWrite(req, id, actor, body);
  const missingOnly = m[2] === 'outcome-or-fail';
  const input = missingOnly ? parseOutcomeOrFail(body) : body;
  const { opts } = writeOpts(body, req);
  const t = recordOutcome(ROOT, id, input, actor, opts, missingOnly);
  reloadAfterWrite();
  return sendCard(res, 200, t, opts.warnings);
}
/** POST /api/tasks/:id/reset-attempts {reason?}. */
export function resetCardAttempts({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const { opts, rest } = writeOpts(body, req);
  const { reason } = parseResetAttempts(rest);
  const id = safeDecode(m[1]);
  if (receiptGated(actor)) opts.statusGate = receiptFirst;
  const t = withRepoLock(ROOT, () => resetAttempts(ROOT, id, reason, actor, opts));
  reloadAfterWrite();
  return send(res, 200, pageReply('POST /api/tasks/:id/reset-attempts', publicTask(t)));
}
