import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, isoLocal, readTask, updateTask, withRepoLock, type UpdateOpts, atomicWrite } from './write.ts';
import { loadConfig } from './config.ts';
import { cardOwner, isClosedStatus, type Task, type Status } from './schema.ts';
import { parseContext } from './collab.ts';
import { askLive, planAsk, readAsks } from './asks.ts';
import { parkNote, parkRoute } from './park.ts';
import { buildStage, handsOffNote, handsOffOn, personOnly } from './hands-off.ts';
import * as boardFiles from './board-files.ts';
import { isHumanActor } from './team.ts';
import {
  type OutcomeKind, type OutcomeInput, type OutcomeRecord, type Route, parseOutcome, outcomeRel, runIdOf, allOutcomes, outcomesChanged, outcomesFor,
  withHandoff, countRuns, assertRetryAllowed,
} from './outcome-history.ts';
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
function payload(input: OutcomeInput, job: string): string {
  return JSON.stringify({ state: input.state, note: input.note, evidence: input.evidence, job, handoff: input.handoff ?? null, cause: input.cause ?? null, decisions: input.decisions ?? [], learned: input.learned ?? [], ask: input.ask ?? null });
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
/** The record outcome-or-fail wrote for a job that ended without a result: only it carries `fallback: true`. An outcome an
 *  agent posted itself, whatever its text, is never replaced. */
const isFallback = (o: OutcomeRecord) => o.fallback === true;
export function runOutcome(root: string, t: Task): OutcomeRecord | undefined {
  return t.run_id ? outcomesFor(root, t.id).outcomes.find((o) => o.run_id === t.run_id && o.attempt === Number(t.attempt)) : undefined;
}
export function recordOutcome(root: string, id: string, body: Record<string, unknown>, actor: string, opts: UpdateOpts = {}, missingOnly = false): Task {
  const input = parseOutcome(body);
  return withRepoLock(root, () => {
    const cur = readTask(root, id);
    const { outcomes, cardOfJob } = outcomesFor(root, id);
    const epoch = Number(cur.reset_epoch || 0);
    // A done or cancelled card is closed: outcome-or-fail (every launcher job end calls it) never writes there, stale ids
    // included, and answers with the stored response for its key or the card as it is.
    const terminal = isClosedStatus(cur.status) ? cur.status : undefined;
    if (terminal && missingOnly) {
      const stored = input.run_id !== undefined
        ? outcomes.find((o) => o.run_id === input.run_id && (input.attempt === undefined || o.attempt === input.attempt))
        // run-less binds to the current run (as everywhere else); only a card that never had a run keys on the job
        : cur.run_id ? outcomes.find((o) => o.run_id === cur.run_id && o.attempt === Number(cur.attempt)) : outcomes.find((o) => o.job === input.job);
      return stored?.response ?? cur;
    }
    if (input.run_id !== undefined ? input.run_id !== cur.run_id || input.attempt !== undefined && input.attempt !== Number(cur.attempt) : epoch > 0 && !cur.run_id)
      throw new HttpError(409, 'this outcome is not for the current run', { rule: 'stale-outcome' });
    // A run-less outcome binds to the current run, so it must come from the job the card's open claim names: a late write
    // from an older job would otherwise close the newer run.
    const claim = openClaim(cur.body);
    if (input.run_id === undefined && cur.run_id && input.job !== undefined && claim && claim !== input.job)
      throw new HttpError(409, 'this outcome is not for the current run', { rule: 'stale-outcome' });
    // A card that never started keys its outcome on the version. Reuse the last implicit job only while that outcome is still
    // the card's latest write and the retry carries the same payload (a lost reply); anything else is a new outcome.
    const anyImplicit = cur.started_at ? undefined : outcomes.findLast((o) => o.job === `${id}:version-${o.version - 1}`);
    const lastImplicit = anyImplicit && anyImplicit.version === Number(cur.version || 0) ? anyImplicit : undefined;
    const implicit = cur.started_at ? `${id}:${cur.started_at}`
      : lastImplicit && payload(lastImplicit, lastImplicit.job) === payload(input, lastImplicit.job) ? lastImplicit.job : `${id}:version-${cur.version || 0}`;
    const job = input.job ?? (cur.run_id ? `${id}:${cur.run_id}` : implicit);
    const runId = runIdOf({ job, run_id: cur.run_id });
    const attempt = cur.run_id ? Number(cur.attempt) : outcomes.find((o) => o.job === job)?.attempt ?? outcomes.length + 1;
    const rel = outcomeRel({ id, job, run_id: runId, attempt });
    let previous = outcomes.find((o) => cur.run_id ? o.run_id === runId && o.attempt === attempt : o.job === job);
    if ((cardOfJob(job) ?? id) !== id) throw new HttpError(409, 'job belongs to another card', { rule: 'outcome-job' });
    // outcome-or-fail only asks whether this never-started card already has an outcome, so later edits do not matter here.
    if (missingOnly && !previous && !cur.run_id) previous = outcomes.find((o) => o.job === implicit) ?? anyImplicit;
    // A needs-spec question that arrives after the launcher's outcome-or-fail fallback recorded the run as failed replaces
    // that fallback (same run record), so the question reaches the card's owner instead of a 409.
    if (previous && !missingOnly && input.state === 'needs-spec' && isFallback(previous) && !terminal) previous = undefined;
    if (previous) {
      if (missingOnly || payload(previous, previous.job) === payload(input, job)) return previous.response ?? cur;
      throw new HttpError(409, 'a different outcome for this run is already recorded', { rule: 'outcome-conflict' });
    }
    // A new outcome on a closed card is acted on only when it names the card's current run exactly (run_id and attempt):
    // then it is recorded and the status kept. Anything else is a stale message (fencing): refused, nothing written. This is
    // the outcome API's own rule, so it holds under gates "warn" too.
    if (terminal && (input.run_id === undefined || input.attempt === undefined || input.run_id !== cur.run_id || input.attempt !== Number(cur.attempt)))
      throw new HttpError(409, `the card is already ${terminal}; only an outcome naming its current run (run_id and attempt) is recorded`, { rule: 'stale-outcome' });
    if (cur.lane === 'failed-terminal' && !terminal) assertRetryAllowed(root, cur);
    // needs-user parks the card on the user only for a real decision (src/lib/park.ts): an ask in the /api/asks shape (this
    // outcome's, or one the card already has open) or a note about something only the user can do. An infra-shaped note
    // is a failed run (cause infra, run again); anything else goes back to the card's owner (needs-spec).
    let state: OutcomeKind = input.state, cause = input.cause, rerouted: 'retry' | 'rework' | undefined;
    // Hands-off mode (src/lib/hands-off.ts): a build-stage run puts the card on the person only for a taste pick or a
    // person-only matter; anything else goes back to the card's spec stage, and a retry cap does too.
    const handsOff = handsOffOn(root) && buildStage(cur) && !isHumanActor(actor);
    let handsOffSaid = '';
    if (input.state === 'needs-user' && !terminal) {
      const open = readAsks(root, id)?.open;
      if (input.ask && open && askLive(root, cur, open)) throw new HttpError(409, `${id} already waits on the user (${open.id}); one decision per card at a time`, { open });
      const said = [input.note, ...(input.decisions ?? [])].join(' ');
      const ask = input.ask as { kind?: string } | undefined;
      const mine = ask ? ask.kind === 'taste' || personOnly(JSON.stringify(ask)) : personOnly(said);
      const live = askLive(root, cur, open);
      // Hands-off: a person-only matter parks, an infra note runs again, anything else is kept as a note (needs-spec).
      const r = !handsOff || live ? parkRoute(said, !!input.ask || live) : mine ? 'park' : parkRoute(said, false) === 'retry' ? 'retry' : 'kept';
      // A review card stays in review for the captain; any other card goes back to its spec stage.
      if (r === 'kept') { state = cur.status === 'review' ? 'needs-review' : 'needs-spec'; handsOffSaid = said; }
      if (r === 'retry') { state = 'failed'; cause = 'infra'; rerouted = r; }
      else if (r === 'rework') { state = 'needs-spec'; rerouted = r; }
    }
    // A quota / rate-limit / infra failure is not the work's fault: it does not use up retry_cap and the card simply waits to
    // be run again (route "retry"). quota_retry_cap / infra_retry_cap still stop a card whose runs keep failing that way.
    const cfg = loadConfig(root);
    const caused = state === 'failed' && !!cause;
    const infra = caused && cause === 'infra';
    const runs = countRuns(outcomes, cur); // the rows read above: nothing is stored in between, under this lock
    const failures = runs.failed + (state === 'failed' && !caused ? 1 : 0);
    const causedCount = runs.caused + (caused && !infra ? 1 : 0);
    const infraCount = runs.infra + (infra ? 1 : 0);
    // The runner's job_end write already moved the card for this run: record the outcome but keep the status. The caps
    // are not applied as a move here either (done -> blocked-on-user is not a legal move); the failed run still counts,
    // so the next claim is refused at the cap (assertRetryAllowed).
    // A closed card keeps its status the same way (terminal), with no route, ask or cap at all.
    // Except a late needs-spec (a build that stopped to send its question back to the card's owner): when the run's job end
    // closed it first (as failed), or the outcome is replayed later, the card that run left in todo (unclaimed, not yet in
    // spec-rework) still goes to spec-rework for its owner, with the question kept.
    // Only while the card is still where that job end put it (its marker's `to`): a card its owner moved since keeps its lane.
    const endMark = cur.run_id ? jobEndMark(root, id, runId, attempt) : null;
    const lateSpec = !terminal && state === 'needs-spec' && !!endMark && endMark.to === 'todo' && cur.status === 'todo' && !cur.claimed_by && cur.lane !== 'spec-rework';
    const ended = !!terminal || !lateSpec && !!endMark;
    // Either limit caps the card, whichever this run reports: dispatch (assertRetryAllowed) checks both, so a card is
    // never sent back to todo while it can no longer be claimed (e.g. retry_cap lowered between runs).
    const capByQuota = causedCount >= cfg.quota_retry_cap;
    const capByFailures = failures >= cfg.retry_cap;
    // Infra runs that keep failing are a card for its owner to fix (lane spec-rework), never a wait on the user.
    const capByInfra = !ended && infra && infraCount >= cfg.infra_retry_cap;
    if (capByInfra) state = 'needs-spec';
    const capped = !ended && state === 'failed' && (capByFailures || capByQuota);
    // The capped run still counts as failed, so the card is not claimed again until its attempts are reset.
    if (capped && handsOff) handsOffSaid = `retry cap reached: ${input.note}`;
    const statuses: Record<OutcomeKind, Status> = { done: 'done', failed: 'todo', 'needs-review': 'review', 'needs-user': 'blocked-on-user', 'needs-spec': 'todo' };
    const stays = !!handsOffSaid && cur.status === 'review';
    const status = ended ? cur.status : capped ? (stays ? 'review' : handsOffSaid ? 'todo' : 'blocked-on-user') : statuses[state];
    const owner = cardOwner(cur);
    const nextOwner = capped || state === 'needs-spec' ? owner : caused ? 'retry' : { done: '', failed: 'fix', 'needs-review': 'reviewer', 'needs-user': owner }[state];
    const at = isoLocal();
    const kinds: Record<OutcomeKind, Route['kind'] | null> = { done: null, failed: 'fix', 'needs-review': 'reviewer', 'needs-user': 'needs-user', 'needs-spec': 'spec-rework' };
    const kind = capped ? (stays ? 'reviewer' : handsOffSaid ? 'spec-rework' : 'failed-terminal') : state === 'needs-spec' ? 'spec-rework' : caused ? 'retry' : kinds[state];
    const route: Route | undefined = kind && !terminal ? { kind, job: `${job}:${kind}`, next_owner: nextOwner, at } : undefined;
    const reason = capped
      ? (capByFailures ? `retry cap reached after ${failures} failed runs; the card's owner to check. ${input.note}` : `retry cap reached after ${causedCount} quota or rate-limit failures; the card's owner to check. ${input.note}`).slice(0, 1500)
      : input.note;
    // A review card that stays in review (hands-off) keeps its status and its context block: no move is written.
    const patch: Record<string, string> = ended ? { result: [input.note, ...input.evidence.slice(0, 1)].join('\n') }
      : stays ? { next_owner: nextOwner, needs_user: '', result: [input.note, ...input.evidence.slice(0, 1)].join('\n') }
      : { status, next_owner: nextOwner, result: [input.note, ...input.evidence.slice(0, 1)].join('\n') };
    if (capped && !stays) patch.lane = handsOffSaid ? 'spec-rework' : 'failed-terminal';
    if (capped && handsOffSaid) patch.needs_user = '';
    if (!ended && state === 'needs-spec') { patch.lane = 'spec-rework'; patch.needs_user = ''; }
    if (!ended && status === 'blocked-on-user') patch.needs_user = reason;
    // The outcome's own ask opens in this same write (one commit: a replay returns exactly this response).
    const asked = input.ask && !ended && status === 'blocked-on-user' ? planAsk(root, cur, input.ask, actor) : undefined;
    if (asked) patch.needs_user = asked.needs_user;
    const note = handsOffSaid && !ended ? `${input.note} · ${handsOffNote(cur, handsOffSaid).split(' (')[0]}`.slice(0, 1500)
      : rerouted && !ended ? `${input.note} · ${capByInfra ? `infra failed ${infraCount} times: back to the card's owner` : parkNote(rerouted, input.note).split(' (')[0]}`.slice(0, 1500)
      : capByInfra ? `${input.note} · infra failed ${infraCount} times: back to the card's owner`.slice(0, 1500) : input.note;
    const pr = input.evidence.find((e) => e.startsWith('https://')); if (pr) { patch.pr = pr; patch.pr_summary = input.note; }
    if (ended && !pr && cur.pr && !/[\p{L}\p{N}]/u.test(cur.pr_summary || '')) patch.pr_summary = input.note;
    if (terminal) opts.warnings?.push(`status kept: card is ${terminal}`);
    else if (ended) opts.warnings?.push('status kept: this run\'s job end already moved the card');
    // A late outcome keeps whatever context block the close wrote and only fills fields that are missing (an exempt closer
    // may have written none), so its handoff and ledger record are never refused for context.
    const have: Record<string, string | undefined> = ended ? (parseContext(cur.body) ?? {}) : {};
    const fill = (k: string) => (ended && have[k] && /[\p{L}\p{N}]/u.test(have[k]!) ? '' : reason);
    const context = asked ? asked.context : !stays && ['review', 'blocked-on-user'].includes(status) ? { what: fill('what'), why: fill('why'), do: fill('do'), rec: fill('rec'), after: fill('after') } : undefined;
    const as = state !== input.state || cause !== input.cause ? { as_state: state, ...(cause ? { as_cause: cause } : {}) } : {};
    let next: Task;
    try { next = updateTask(root, id, patch, actor, { ...opts, context, body: input.handoff !== undefined ? withHandoff(cur.body, input.handoff) : undefined, action: 'outcome', outcome: state, appendNote: asked ? `${asked.note} · ${note}` : note,
      extraFiles: (response) => [...(asked ? [asked.file] : []), { rel, content: JSON.stringify({ ...input, job, id, run_id: runId, attempt, reset_epoch: epoch, actor, at, version: Number(response.version), ...(route ? { route } : {}), ...as, ...(terminal ? { status_kept: terminal } : {}), ...(missingOnly ? { fallback: true as const } : {}), response } satisfies OutcomeRecord) + '\n' }] }); } finally { outcomesChanged(root, rel); }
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
  const rows = allOutcomes(root).filter((o) => o.state === 'needs-user' && !o.as_state && !o.status_kept && o.at.slice(0, 10) === day);
  const dir = loadConfig(root).decisions_dir;
  const file = path.resolve(root, dir, `${day}.jsonl`);
  atomicWrite(file, rows.map((o) => JSON.stringify(o)).join('\n') + (rows.length ? '\n' : ''));
  return rows;
}

/** The open lock id in a card body (`claim: #<id> open`, the last claim line wins), or null. */
export function openClaim(body: string | undefined): string | null {
  const m = [...String(body || '').matchAll(/claim: #([\w.-]+) (open|closed)/g)];
  const last = m[m.length - 1];
  return last && last[2] === 'open' ? last[1] : null;
}
