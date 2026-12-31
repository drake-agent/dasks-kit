// A job's outcome on the board: one record per run, the card's move that follows from it, and what is read back of them.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, isoLocal, readTask, updateTask, withRepoLock, type UpdateOpts, atomicWrite } from './write.ts';
import { loadConfig } from './config.ts';
import { cardOwner, isClosedStatus, type Task } from './schema.ts';
import { askLive, planAsk, readAsks } from './asks.ts';
import { buildStage, handsOffOn } from './hands-off.ts';
import * as boardFiles from './board-files.ts';
import { isHumanActor } from './team.ts';
import {
  type OutcomeInput, type OutcomeRecord, parseOutcome, outcomeRel, outcomesChanged, outcomesFor, outcomesWhere,
  withHandoff, countRuns, assertRetryAllowed,
} from './outcome-history.ts';
import { decideMove, movedContext, movedFields } from './outcome-move.ts';
import { resolveRun } from './outcome-run.ts';
export {
  type OutcomeKind, OUTCOME_CAUSES, type OutcomeCause, type OutcomeInput, type OutcomeRecord, looksLikeToken, parseLines,
  parseOutcome, allOutcomes, taskOutcomes, handoffOf, failedRuns, causedRuns, infraRuns, retryAllowed, assertRetryAllowed,
} from './outcome-history.ts';

export function resetAttempts(root: string, id: string, reason: unknown, actor: string, opts: UpdateOpts = {}): Task {
  return withRepoLock(root, () => {
    const cur = readTask(root, id);
    if (!isHumanActor(actor) && actor !== cardOwner(cur)) throw new HttpError(403, 'only the user or the card\'s owner can reset attempts');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1500 || /[\r\n]/.test(reason)) throw new HttpError(400, 'reason must be one line');
    return updateTask(root, id, { status: 'todo', lane: cur.lane === 'failed-terminal' || cur.lane === 'spec-rework' ? 'none' : cur.lane, next_owner: '', needs_user: '' }, actor,
      { ...opts, reopen: true, resetAttempts: { reason }, action: 'reset-attempts', appendNote: reason.trim() });
  });
}
// One status change per job end: the run's outcome is the mover. A launcher close (`job_end: <run_id>` on a status write)
// that lands first leaves this marker, and a later outcome for that run then keeps the status.
export const jobEndRel = (id: string, runId: string, attempt: number) => `data/job-ends/${createHash('sha256').update(JSON.stringify([id, runId, attempt])).digest('hex')}.json`;
/** The job-end marker of a run: undefined `to` when it cannot be read (it still counts as ended); null when there is none. */
function jobEndMark(root: string, id: string, runId: string, attempt: number): { to?: string } | null {
  const f = path.join(root, jobEndRel(id, runId, attempt));
  if (!boardFiles.existsSync(f)) return null;
  try { const j = JSON.parse(boardFiles.readFileSync(f, 'utf8')); return { to: typeof j?.to === 'string' ? j.to : undefined }; } catch { return {}; }
}
export function runOutcome(root: string, t: Task): OutcomeRecord | undefined {
  return t.run_id ? outcomesFor(root, t.id).outcomes.find((o) => o.run_id === t.run_id && o.attempt === Number(t.attempt)) : undefined;
}
/** The open ask the card already waits on, still live. Another outcome's own ask is refused then: one decision per card at a time. */
function hasLiveAsk(root: string, card: Task, input: OutcomeInput): boolean {
  const open = readAsks(root, card.id)?.open, isLive = askLive(root, card, open);
  if (input.ask && open && isLive) throw new HttpError(409, `${card.id} already waits on the user (${open.id}); one decision per card at a time`, { open });
  return isLive;
}

/** Record a run's outcome and move its card, in one commit under the board's lock: resolve the run (outcome-run.ts), decide the move
 *  (outcome-move.ts), write both. `missingOnly` (outcome-or-fail): only when the run has no outcome yet. */
export function recordOutcome(root: string, id: string, body: Record<string, unknown>, actor: string, opts: UpdateOpts = {}, missingOnly = false): Task {
  const input = parseOutcome(body);
  return withRepoLock(root, () => {
    const card = readTask(root, id), ledger = outcomesFor(root, id), { outcomes } = ledger;
    const resolved = resolveRun(input, card, ledger, missingOnly);
    if ('answer' in resolved) return resolved.answer;
    const { run } = resolved, closed = isClosedStatus(card.status) ? card.status : undefined;
    if (card.lane === 'failed-terminal' && !closed) assertRetryAllowed(root, card);

    const move = decideMove({
      input, card,
      handsOff: handsOffOn(root) && buildStage(card) && !isHumanActor(actor),
      hasLiveAsk: input.state === 'needs-user' && !closed && hasLiveAsk(root, card, input),
      caps: loadConfig(root),
      runs: countRuns(outcomes, card), // the rows read above: nothing is stored in between, under this lock
      jobEnd: card.run_id ? jobEndMark(root, id, run.run_id, run.attempt) : null,
    });
    const at = isoLocal();
    // The outcome's own ask opens in this same write (one commit: a replay returns exactly this response).
    const asked = input.ask && !move.kept && move.status === 'blocked-on-user' ? planAsk(root, card, input.ask, actor) : undefined;
    if (move.kept) opts.warnings?.push(closed ? `status kept: card is ${closed}` : 'status kept: this run\'s job end already moved the card');

    const rel = outcomeRel({ id, ...run });
    /** The stored outcome. `response`: the card as this write leaves it, which every replay is answered with. */
    const record = (response: Task): OutcomeRecord => ({
      ...input, job: run.job, id, run_id: run.run_id, attempt: run.attempt, reset_epoch: Number(card.reset_epoch || 0), actor, at, version: Number(response.version),
      ...(move.route && !closed ? { route: { kind: move.route, job: `${run.job}:${move.route}`, next_owner: move.nextOwner, at } } : {}),
      ...(move.state !== input.state || move.cause !== input.cause ? { as_state: move.state, ...(move.cause ? { as_cause: move.cause } : {}) } : {}),
      ...(closed ? { status_kept: closed } : {}), ...(missingOnly ? { fallback: true as const } : {}), response,
    });
    let next: Task;
    try {
      next = updateTask(root, id, movedFields(input, card, move, asked?.needs_user), actor, {
        ...opts, action: 'outcome', outcome: move.state,
        context: asked ? asked.context : movedContext(card, move),
        body: input.handoff !== undefined ? withHandoff(card.body, input.handoff) : undefined,
        appendNote: asked ? `${asked.note} · ${move.note}` : move.note,
        extraFiles: (response) => [...(asked ? [asked.file] : []), { rel, content: JSON.stringify(record(response)) + '\n' }],
      });
    } finally { outcomesChanged(root, rel); }
    if (input.state === 'needs-user') {
      try { decisionsToday(root, at.slice(0, 10)); } catch { /* GET rebuilds the projection from the committed ledger */ }
    }
    return next;
  });
}
export function recordRunEnd(root: string, run: { id: string; run_id: string; attempt: number }, reason: 'expired', actor = 'server'): Task {
  return recordOutcome(root, run.id, { state: 'failed', note: 'run expired', evidence: [], run_id: run.run_id, attempt: run.attempt, job: `${run.run_id}:${reason}` }, actor);
}
export function decisionsToday(root: string, day = isoLocal().slice(0, 10)) {
  const rows = outcomesWhere(root, (o) => o.state === 'needs-user' && !o.as_state && o.at.slice(0, 10) === day).filter((o) => !o.status_kept);
  const dir = loadConfig(root).decisions_dir;
  const file = path.resolve(root, dir, `${day}.jsonl`);
  atomicWrite(file, rows.map((o) => JSON.stringify(o)).join('\n') + (rows.length ? '\n' : ''));
  return rows;
}
