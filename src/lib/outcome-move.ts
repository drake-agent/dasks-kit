// Where a run's outcome takes its card: what a question to the user really is, which retry cap is reached, the status, lane and
// owner that follow, and what the card then says. It reads and writes nothing: the caller (outcome.ts) passes what it read.
import { parseContext } from './collab.ts';
import { type Config } from './config.ts';
import { handsOffNote, personOnly } from './hands-off.ts';
import { type OutcomeCause, type OutcomeInput, type OutcomeKind, type Route, type RunCounts } from './outcome-history.ts';
import { parkNote, parkRoute, type ParkRoute } from './park.ts';
import { cardOwner, isClosedStatus, type Status, type Task } from './schema.ts';

/** What the board knows when the outcome arrives. */
export interface MoveFacts {
  input: OutcomeInput;
  card: Task;
  /** The run's job end already moved the card (outcome.ts jobEndRel), to `to` when that can be read; null = it did not. */
  jobEnd: { to?: string } | null;
  /** The card's failed runs before this one. */
  runs: RunCounts;
  caps: Pick<Config, 'retry_cap' | 'quota_retry_cap' | 'infra_retry_cap'>;
  /** Hands-off mode holds for this write: a build-stage run of a machine. */
  handsOff: boolean;
  /** The card already waits on a live decision of the user. */
  hasLiveAsk: boolean;
}
/** What becomes of the card. */
export interface OutcomeMove {
  /** What the board takes the outcome for: it differs from the job's own words when no person or no further run is asked for. */
  state: OutcomeKind;
  cause?: OutcomeCause;
  status: Status;
  nextOwner: string;
  /** The lane the card goes to; absent = it keeps its own. */
  lane?: 'spec-rework' | 'failed-terminal';
  route: Route['kind'] | null;
  /** Why the status stays whatever the outcome says: the card is closed, or the run's job end moved it already. */
  kept: 'closed' | 'job-end' | null;
  /** Hands-off: the card stays in review for the captain, with its own context block. */
  staysInReview: boolean;
  /** Why the card waits, for whoever has it next. */
  reason: string;
  /** The activity note. */
  note: string;
}

interface Taken { state: OutcomeKind; cause?: OutcomeCause; rerouted?: Exclude<ParkRoute, 'park'>; /** hands-off: what was not asked of the person */ unasked?: string }
/** needs-user parks the card on the user only for a real decision (park.ts): an ask in the /api/asks shape (this outcome's, or one
 *  the card already has open) or a note about something only the user can do. An infra-shaped note is a failed run (cause infra, run
 *  again); anything else goes back to the card's owner (needs-spec). In hands-off mode (hands-off.ts) only a taste pick or a
 *  person-only matter parks it; an infra note runs again and anything else is kept as a note: a review card stays in review
 *  for the captain, any other goes back to its spec stage. */
function takeQuestion({ input, card, handsOff, hasLiveAsk }: MoveFacts): Taken {
  const said = [input.note, ...(input.decisions ?? [])].join(' ');
  let route: ParkRoute | 'unasked';
  if (!handsOff || hasLiveAsk) route = parkRoute(said, !!input.ask || hasLiveAsk);
  else if (input.ask ? input.ask.kind === 'taste' || personOnly(JSON.stringify(input.ask)) : personOnly(said)) route = 'park';
  else route = parkRoute(said, false) === 'retry' ? 'retry' : 'unasked';
  if (route === 'retry') return { state: 'failed', cause: 'infra', rerouted: route };
  if (route === 'rework') return { state: 'needs-spec', rerouted: route };
  if (route === 'unasked') return { state: card.status === 'review' ? 'needs-review' : 'needs-spec', unasked: said };
  return { state: input.state };
}

/** A late needs-spec (a build that stopped to send its question back to the card's owner) still moves the card that its run's job
 *  end left in todo, so the question is kept. Only while the card is where that job end put it: one its owner moved since stays. */
const isLateSpec = (state: OutcomeKind, card: Task, jobEnd: MoveFacts['jobEnd']) =>
  state === 'needs-spec' && jobEnd?.to === 'todo' && card.status === 'todo' && !card.claimed_by && card.lane !== 'spec-rework';

type Destination = Pick<OutcomeMove, 'status' | 'route' | 'nextOwner' | 'lane'>;
function destination(state: OutcomeKind, cause: OutcomeCause | undefined, owner: string): Destination {
  switch (state) {
    case 'done': return { status: 'done', route: null, nextOwner: '' };
    case 'needs-review': return { status: 'review', route: 'reviewer', nextOwner: 'reviewer' };
    case 'needs-user': return { status: 'blocked-on-user', route: 'needs-user', nextOwner: owner };
    case 'needs-spec': return { status: 'todo', route: 'spec-rework', nextOwner: owner, lane: 'spec-rework' };
    // A quota, rate-limit or infra failure is not the work's fault: the card simply waits to be run again.
    case 'failed': return cause ? { status: 'todo', route: 'retry', nextOwner: 'retry' } : { status: 'todo', route: 'fix', nextOwner: 'fix' };
  }
}
/** Where a card goes whose runs keep failing. It is not claimed again until its attempts are reset, wherever it is. */
function cappedDestination(owner: string, handsOff: boolean, staysInReview: boolean): Destination {
  if (staysInReview) return { status: 'review', route: 'reviewer', nextOwner: owner };
  if (handsOff) return { status: 'todo', route: 'spec-rework', nextOwner: owner, lane: 'spec-rework' };
  return { status: 'blocked-on-user', route: 'failed-terminal', nextOwner: owner, lane: 'failed-terminal' };
}

const oneNote = (text: string) => text.slice(0, 1500);
export function decideMove(facts: MoveFacts): OutcomeMove {
  const { input, card, jobEnd, runs, caps, handsOff } = facts;
  const isClosed = isClosedStatus(card.status);
  const taken: Taken = input.state === 'needs-user' && !isClosed ? takeQuestion(facts) : { state: input.state, cause: input.cause };
  // The runner's job_end write already moved the card for this run: record the outcome but keep the status. The caps are
  // not applied as a move here either (done -> blocked-on-user is not a legal move); the failed run still counts, so the
  // next claim is refused at the cap (assertRetryAllowed). A closed card keeps its status the same way.
  const kept = isClosed ? 'closed' : jobEnd && !isLateSpec(taken.state, card, jobEnd) ? 'job-end' : null;

  // This run counts toward the cap of its own cause: a quota outage must not use up retry_cap.
  const { cause } = taken, isFailed = taken.state === 'failed';
  const failed = runs.failed + (isFailed && !cause ? 1 : 0);
  const caused = runs.caused + (isFailed && cause && cause !== 'infra' ? 1 : 0);
  const infra = runs.infra + (isFailed && cause === 'infra' ? 1 : 0);
  // Infra runs that keep failing are a card for its owner to fix (lane spec-rework), never a wait on the user.
  const infraCapped = !kept && isFailed && cause === 'infra' && infra >= caps.infra_retry_cap;
  const state = infraCapped ? 'needs-spec' : taken.state;
  // Either limit caps the card, whichever this run reports: dispatch (assertRetryAllowed) checks both, so a card is
  // never sent back to todo while it can no longer be claimed (e.g. retry_cap lowered between runs).
  const isCapped = !kept && state === 'failed' && (failed >= caps.retry_cap || caused >= caps.quota_retry_cap);

  const unasked = isCapped && handsOff ? `retry cap reached: ${input.note}` : taken.unasked;
  const staysInReview = !!unasked && card.status === 'review';
  const owner = cardOwner(card);
  const to = isCapped ? cappedDestination(owner, handsOff, staysInReview) : destination(state, cause, owner);
  const count = failed >= caps.retry_cap ? `${failed} failed runs` : `${caused} quota or rate-limit failures`;
  const added = kept ? '' : unasked ? handsOffNote(card, unasked).split(' (')[0]
    : infraCapped ? `infra failed ${infra} times: back to the card's owner`
    : taken.rerouted ? parkNote(taken.rerouted, input.note).split(' (')[0] : '';
  return {
    state, cause, ...to, ...(kept ? { status: card.status } : {}), kept, staysInReview,
    reason: isCapped ? oneNote(`retry cap reached after ${count}; the card's owner to check. ${input.note}`) : input.note,
    note: added ? oneNote(`${input.note} · ${added}`) : input.note,
  };
}

const saysSomething = (text: string | undefined): boolean => /[\p{L}\p{N}]/u.test(text ?? '');

/** The card's fields after the move. `question`: the ask that opens in the same write, as the card shows it. */
export function movedFields(input: OutcomeInput, card: Task, move: OutcomeMove, question?: string): Record<string, string> {
  const result = [input.note, ...input.evidence.slice(0, 1)].join('\n');
  const fields: Record<string, string> = {};
  if (move.kept) fields.result = result;
  else if (move.staysInReview) Object.assign(fields, { next_owner: move.nextOwner, needs_user: '', result }); // no move is written
  else {
    Object.assign(fields, { status: move.status, next_owner: move.nextOwner, result });
    if (move.lane) fields.lane = move.lane;
    if (move.status === 'blocked-on-user') fields.needs_user = question ?? move.reason;
    else if (move.lane === 'spec-rework') fields.needs_user = '';
  }
  const pr = input.evidence.find((e) => e.startsWith('https://'));
  if (pr) Object.assign(fields, { pr, pr_summary: input.note });
  else if (move.kept && card.pr && !saysSomething(card.pr_summary)) fields.pr_summary = input.note;
  return fields;
}

/** The context block a card in review or on the user must have. One whose status is kept has the block its close wrote: only the
 *  fields missing there are filled (an exempt closer may have written none), so its handoff and record are never refused for it. */
export function movedContext(card: Task, move: OutcomeMove): Record<'what' | 'why' | 'do' | 'rec' | 'after', string> | undefined {
  if (move.staysInReview || (move.status !== 'review' && move.status !== 'blocked-on-user')) return undefined;
  const have: Record<string, string | undefined> = move.kept ? parseContext(card.body) ?? {} : {};
  const fill = (field: string) => (saysSomething(have[field]) ? '' : move.reason);
  return { what: fill('what'), why: fill('why'), do: fill('do'), rec: fill('rec'), after: fill('after') };
}
