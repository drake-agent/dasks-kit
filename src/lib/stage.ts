// Card stage: where a card's work stands, as a structured field beside the agent's free-text now line. The server sets
// `claimed` on a new holder's claim, `pr-open` on a move to review with a PR, and on any move to done `merged` when the
// PR status cache saw the card's PR merged, else it clears a pre-merge stage; todo and cancelled clear it. The holder
// moves the work stages (building, reviewing, waiting-ci, merging); anyone may say `merged` (a merger, the captain).
// stage_at moves only when the stage changes, never on a heartbeat: the holder's alive beat moves claim_seen, so "alive"
// and "progressing" stay apart, and a live session stuck in one stage shows stage_stall_min.
import { HttpError, isoLocal } from './write-commit.ts';
import { isClosedStatus, STAGES, type Stage, type Task } from './schema.ts';
import { writesAsHolder } from './lease.ts';
import { isHumanActor } from './team.ts';

/** Stages someone other than the holder may write, also on a done card. */
export const AFTER_PR_STAGES: readonly Stage[] = ['merged'];
/** The default threshold for stage_stall_min, in minutes (config stage.stall_min). */
export const STAGE_STALL_MIN = 60;

/** stage as sent: one of STAGES, or '' (only to clear a pre-merge stage left on a finished card). */
export function normStage(v: string): Stage | '' {
  if (v !== '' && !(STAGES as readonly string[]).includes(v)) throw new HttpError(400, `stage must be one of ${STAGES.join(', ')}, or '' on a finished card`, { rule: 'stage' });
  return v as Stage | '';
}

/** The stage part of a card write, after the claim and the status are settled on `next`. Refuses a stage write the card
 *  cannot take; otherwise moves the stage by the rules above and stamps stage_at/stage_by on a change. */
export function applyStage(cur: Task, next: Task, fields: Record<string, unknown>, actor: string, now?: Date, prMerged: (pr: string) => boolean = () => false): void {
  const sent = fields.stage as Stage | '' | undefined;
  const moved = next.status !== cur.status;
  if (sent === '') {
    if (!isClosedStatus(next.status) || !cur.stage || cur.stage === 'merged')
      throw new HttpError(409, "stage '' clears only a pre-merge stage on a done or cancelled card", { rule: 'stage', status: next.status });
  } else if (sent !== undefined) {
    const late = AFTER_PR_STAGES.includes(sent);
    if (isClosedStatus(next.status) && (next.status === 'cancelled' || !late))
      throw new HttpError(409, `card is ${next.status}; it takes only ${AFTER_PR_STAGES.join(', ')}`, { rule: 'stage', status: next.status });
    if (cur.claimed_by && !isHumanActor(actor) && !late && !writesAsHolder(cur.claimed_by, actor))
      throw new HttpError(409, `${sent} is the holder's (${cur.claimed_by}) to set; others set only ${AFTER_PR_STAGES.join(', ')}`, { rule: 'stage', claimed_by: cur.claimed_by });
  } else if (next.claimed_by && next.claimed_by !== cur.claimed_by) next.stage = 'claimed';
  else if (moved && next.status === 'review' && next.pr && next.stage !== 'merged') next.stage = 'pr-open';
  // Any move to done, whoever writes it: merged when the PR was seen merged, else no pre-merge stage stays.
  if (sent === undefined && moved && next.status === 'done' && next.stage !== 'merged') next.stage = next.pr && prMerged(next.pr) ? 'merged' : '';
  if (moved && (next.status === 'todo' || next.status === 'cancelled')) next.stage = '';
  if ((next.stage || '') === (cur.stage || '')) return;
  next.stage_at = next.stage ? isoLocal(now) : '';
  next.stage_by = next.stage ? actor : '';
  (next as any).__present = [...new Set([...((next as any).__present ?? []), 'stage', 'stage_at', 'stage_by'])];
}

/** Minutes a claimed doing or review card has stayed in its stage, when over `stallMin`; else null. Read only. */
export function stageStall(t: Pick<Task, 'status' | 'claimed_by' | 'stage' | 'stage_at'>, now = new Date(), stallMin = STAGE_STALL_MIN): number | null {
  if ((t.status !== 'doing' && t.status !== 'review') || !t.claimed_by || !t.stage) return null;
  const at = Date.parse(t.stage_at ?? '');
  if (!Number.isFinite(at)) return null;
  const age = now.getTime() - at;
  return age > stallMin * 60_000 ? Math.floor(age / 60_000) : null;
}
