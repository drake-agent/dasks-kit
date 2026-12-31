// What is still to do of a run that nobody works any more: the runner died, or something did not answer. Its record alone decides, and
// names exactly one next step; each step may be done again, and the record goes only when the board shows the card given back.
import { type Parked } from './alarm-park.ts';
import { type FlowEnv } from './flow-env.ts';
import { isOverdue } from './run-claim.ts';
import { settle } from './run-end.ts';
import { finishPublish, resumeHandBack } from './run-publish.ts';
import { saveRecord } from './run-record.ts';
import { type Phase, type RunRecord } from './runner-state.ts';
import { endGroup, groupAlive } from './supervise.ts';
import { isSameProcess } from './write-commit.ts';

/** hand-back: its PR is known. release: it was decided to give the card back. publish: a reviewed build is on its way out. give-up: it
 *  got no further than its agents (also a record of an older runner that was pushing: it does not say what), so the card goes back. */
export type NextStep = 'hand-back' | 'release' | 'publish' | 'give-up';
export const nextStep = (r: Pick<RunRecord, 'handback' | 'pending' | 'publish'>): NextStep => (r.handback ? 'hand-back' : r.pending ? 'release' : r.publish ? 'publish' : 'give-up');

const RESTARTED = 'the runner restarted mid-run';
/** The phases an agent runs in. In any other one a stored pid is of an agent long gone, and may be anybody's by now. */
const AGENT_PHASES: readonly Phase[] = ['building', 'reviewing', 'fixing', 'speccing'];

/** End the agent that the dead runner left, only when its pid still is that very process. False: it may still be at work, as nobody can
 *  tell whether what has the pid is the agent, or it did not end. */
async function endLeftover(env: FlowEnv, card: string, { pid, pid_start = 0, dir }: RunRecord): Promise<boolean> {
  if (pid <= 0 || !groupAlive(pid)) return true;
  const isAgent = isSameProcess(pid, pid_start);
  if (isAgent === false) { env.log(`${card}: process ${pid} is left alone: it is not the agent of this run any more`); return true; }
  if (isAgent) await endGroup(pid, env.graceMs);
  if (isAgent && !groupAlive(pid)) return true;
  env.log(`${card}: process ${pid} may still be the agent of this run, at work in ${dir}: nothing is done with the card until it ends, for a day at most. If it is the agent, stop it (kill -TERM -${pid})`);
  return false;
}

/** Take that step. True: the run is over; false: its record stays, for the next look or start. */
export async function finishRun(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  const step = nextStep(r);
  if (step === 'give-up' && AGENT_PHASES.includes(r.phase) && !await endLeftover(env, card, r)) {
    if (!r.unclear_since) saveRecord(env, card, r, { unclear_since: new Date().toISOString() });
    return isOverdue(r.unclear_since!) && settle(env, card, r, RESTARTED, false, { writer: r.pid });
  }
  if (step === 'hand-back') return resumeHandBack(env, card, r);
  if (step === 'publish') return finishPublish(env, card, r);
  return settle(env, card, r, r.pending?.reason ?? RESTARTED, r.pending?.count ?? false);
}

/** A run that is both parked on an alarm and among the running ones: the runner died while it moved from one to the other. Which of the
 *  two stays? The park when it had just been made: the record then says no more than that the build ran. Else the record: the parked
 *  session was started again, or its card is being given back. */
export const staysParked = (p: Pick<Parked, 'state'>, r: RunRecord): boolean => p.state === 'parked' && nextStep(r) === 'give-up';
