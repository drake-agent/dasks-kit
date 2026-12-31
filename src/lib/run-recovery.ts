// What is still to do of a run that nobody works any more: the runner died, or something did not answer. Its record alone decides, and
// names exactly one next step; each step may be done again, and the record goes only when the board shows the card given back.
import { type Parked } from './alarm-park.ts';
import { type FlowEnv } from './flow-env.ts';
import { handBack } from './hand-back.ts';
import { settle } from './run-end.ts';
import { finishPublish } from './run-publish.ts';
import { type Phase, type RunRecord } from './runner-state.ts';
import { endGroup } from './supervise.ts';

/** hand-back: its PR is known. release: it was decided to give the card back. publish: a reviewed build is on its way out. give-up: it
 *  got no further than its agents (also a record of an older runner that was pushing: it does not say what), so the card goes back. */
export type NextStep = 'hand-back' | 'release' | 'publish' | 'give-up';
export const nextStep = (r: Pick<RunRecord, 'handback' | 'pending' | 'publish'>): NextStep => (r.handback ? 'hand-back' : r.pending ? 'release' : r.publish ? 'publish' : 'give-up');

/** The phases an agent runs in. In any other one a stored pid is of an agent long gone, and may be anybody's by now. */
const AGENT_PHASES: readonly Phase[] = ['building', 'reviewing', 'fixing', 'speccing'];

/** Take that step. True: the run is over; false: its record stays, for the next look or start. */
export async function finishRun(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  const step = nextStep(r);
  if (step === 'give-up' && r.pid > 0 && AGENT_PHASES.includes(r.phase)) await endGroup(r.pid, env.graceMs);
  if (step === 'hand-back') return handBack(env, card, r, r.handback!);
  if (step === 'publish') return finishPublish(env, card, r);
  return settle(env, card, r, r.pending?.reason ?? 'the runner restarted mid-run', r.pending?.count ?? false);
}

/** A run that is both parked on an alarm and among the running ones: the runner died while it moved from one to the other. Which of the
 *  two stays? The park when it had just been made: the record then says no more than that the build ran. Else the record: the parked
 *  session was started again, or its card is being given back. */
export const staysParked = (p: Pick<Parked, 'state'>, r: RunRecord): boolean => p.state === 'parked' && nextStep(r) === 'give-up';
