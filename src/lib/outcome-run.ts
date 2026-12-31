// Which run a job's outcome belongs to, and whether that run already has one. It reads and writes nothing: the caller
// (outcome.ts) passes what the ledger holds, read under the board's lock.
import { type OutcomeInput, type OutcomeRecord, runIdOf } from './outcome-history.ts';
import { isClosedStatus, type Task } from './schema.ts';
import { HttpError } from './write-commit.ts';

/** What the ledger holds: the card's outcomes by time, and the card that a job belongs to. */
export interface CardLedger { outcomes: OutcomeRecord[]; cardOfJob: (job: string) => string | undefined }
/** The run an outcome is recorded for: with the card's id, the key of its record. */
export interface OutcomeRun { job: string; run_id: string; attempt: number }

const stale = (what: string) => new HttpError(409, what, { rule: 'stale-outcome' });

/** What an outcome says, as text: two of one run are the same outcome when it is equal. */
function payload(input: OutcomeInput, job: string): string {
  return JSON.stringify({ state: input.state, note: input.note, evidence: input.evidence, job, handoff: input.handoff ?? null, cause: input.cause ?? null, decisions: input.decisions ?? [], learned: input.learned ?? [], ask: input.ask ?? null });
}

/** The open lock id in a card body (`claim: #<id> open`, the last claim line wins), or null. */
export function openClaim(body: string | undefined): string | null {
  const m = [...String(body || '').matchAll(/claim: #([\w.-]+) (open|closed)/g)];
  const last = m[m.length - 1];
  return last && last[2] === 'open' ? last[1] : null;
}

/** Refuses an outcome that is not for the card's current run. */
function assertCurrentRun(input: OutcomeInput, card: Task): void {
  const another = 'this outcome is not for the current run';
  if (input.run_id !== undefined) {
    if (input.run_id !== card.run_id || (input.attempt !== undefined && input.attempt !== Number(card.attempt))) throw stale(another);
    return;
  }
  if (Number(card.reset_epoch || 0) > 0 && !card.run_id) throw stale(another);
  // A run-less outcome binds to the current run, so it must come from the job the card's open claim names: a late write
  // from an older job would otherwise close the newer run.
  const claim = openClaim(card.body);
  if (card.run_id && input.job !== undefined && claim && claim !== input.job) throw stale(another);
}

/** The job of an outcome that names none, on a card without a run. A card that never started keys it on the version; the last such
 *  job is used again only while its outcome is still the card's latest write and the retry says the same (a lost reply). */
function implicitJob(input: OutcomeInput, card: Task, last: OutcomeRecord | undefined): string {
  if (card.started_at) return `${card.id}:${card.started_at}`;
  const isRetry = last?.version === Number(card.version || 0) && payload(last, last.job) === payload(input, last.job);
  return last && isRetry ? last.job : `${card.id}:version-${card.version || 0}`;
}

/** The stored outcome that answers outcome-or-fail on a closed card. A run-less one binds to the current run (as everywhere
 *  else); only a card that never had a run keys on the job. */
function storedOnClosed(input: OutcomeInput, card: Task, outcomes: OutcomeRecord[]): OutcomeRecord | undefined {
  if (input.run_id !== undefined) return outcomes.find((o) => o.run_id === input.run_id && (input.attempt === undefined || o.attempt === input.attempt));
  return card.run_id ? outcomes.find((o) => o.run_id === card.run_id && o.attempt === Number(card.attempt)) : outcomes.find((o) => o.job === input.job);
}

/** The run to record this outcome for, or the card to answer with when there is nothing to record: a replay, or outcome-or-fail
 *  (`missingOnly`) for a run that has an outcome. Throws 409 for an outcome of another run, another card's job, or another
 *  outcome of a run that has one. */
export function resolveRun(input: OutcomeInput, card: Task, { outcomes, cardOfJob }: CardLedger, missingOnly: boolean): { run: OutcomeRun } | { answer: Task } {
  const closed = isClosedStatus(card.status);
  // A done or cancelled card is closed: outcome-or-fail (every launcher job end calls it) never writes there, stale ids
  // included, and answers with the stored response for its key or the card as it is.
  if (closed && missingOnly) return { answer: storedOnClosed(input, card, outcomes)?.response ?? card };
  assertCurrentRun(input, card);

  const lastImplicit = card.started_at ? undefined : outcomes.findLast((o) => o.job === `${card.id}:version-${o.version - 1}`);
  const implicit = implicitJob(input, card, lastImplicit);
  const job = input.job ?? (card.run_id ? `${card.id}:${card.run_id}` : implicit);
  const sameJob = outcomes.find((o) => o.job === job);
  const run: OutcomeRun = { job, run_id: runIdOf({ job, run_id: card.run_id }), attempt: card.run_id ? Number(card.attempt) : sameJob?.attempt ?? outcomes.length + 1 };
  if ((cardOfJob(job) ?? card.id) !== card.id) throw new HttpError(409, 'job belongs to another card', { rule: 'outcome-job' });

  let previous = card.run_id ? outcomes.find((o) => o.run_id === run.run_id && o.attempt === run.attempt) : sameJob;
  // outcome-or-fail only asks whether this never-started card already has an outcome, so later edits do not matter here.
  if (missingOnly && !previous && !card.run_id) previous = outcomes.find((o) => o.job === implicit) ?? lastImplicit;
  // A needs-spec question that arrives after the launcher's outcome-or-fail recorded the run as failed (only that record carries
  // `fallback: true`) replaces it, so the question reaches the card's owner instead of a 409. An outcome an agent posted itself,
  // whatever its text, is never replaced.
  const isReplaced = previous?.fallback === true && !missingOnly && input.state === 'needs-spec' && !closed;
  if (previous && !isReplaced) {
    if (missingOnly || payload(previous, previous.job) === payload(input, job)) return { answer: previous.response ?? card };
    throw new HttpError(409, 'a different outcome for this run is already recorded', { rule: 'outcome-conflict' });
  }
  // A new outcome on a closed card is acted on only when it names the card's current run exactly (run_id and attempt; that they are
  // the current ones is checked above): then it is recorded and the status kept. Anything else is a stale message (fencing):
  // refused, nothing written. This is the outcome API's own rule, so it holds under gates "warn" too.
  if (closed && (input.run_id === undefined || input.attempt === undefined)) throw stale(`the card is already ${card.status}; only an outcome naming its current run (run_id and attempt) is recorded`);
  return { run };
}
