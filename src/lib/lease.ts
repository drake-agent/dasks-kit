// The claim lease's "last sign of life": one rule for the lazy 6 h lease in updateTask (src/lib/write.ts) and for
// GET /api/claims/dead, the report a dead claim sweep reads to release claims whose holder is gone.
import { type Task } from './schema.ts';
import { isHumanActor } from './team.ts';

/** When the holder of a claim was last seen: its claim, its last claim_seen heartbeat, or its own last write in the
 *  activity log (a rename is housekeeping, not a sign of life). Other actors' writes never count. 0 = no claim. */
export function holderSeenAt(t: Pick<Task, 'claimed_by' | 'claimed_at' | 'claim_seen'>, activity: { actor: string; action: string; at: string }[]): number {
  return t.claimed_by ? Math.max(Date.parse(t.claimed_at || '') || 0, Date.parse(t.claim_seen || '') || 0,
    ...activity.filter((a) => a.actor === t.claimed_by && a.action !== 'rename').map((a) => Date.parse(a.at) || 0)) : 0;
}

/** One interactive session writes under two names on its machine: the dask CLI's `human-<tool>@M` and its MCP name. */
const SESSION_NAMES: readonly (readonly [string, string])[] = [['human-claude', 'claude-code'], ['human-codex', 'codex']];

/** Does a write by `actor` speak for the claim holder? The holder itself; the other name of the same session on the same
 *  machine; and for a runner's claim (`runner@M`), any agent on machine M (the runner's build agent writes under its own
 *  tool name). Never `user`, and never an empty holder. Used for card alarms and the card stage, not for the lease. */
export function writesAsHolder(holder: string | undefined, actor: string): boolean {
  if (!holder || !actor || isHumanActor(actor)) return false;
  if (actor === holder) return true;
  const [hn, hm] = splitAt(holder), [an, am] = splitAt(actor);
  if (!hm || hm !== am) return false;
  if (hn === 'runner') return true;
  return SESSION_NAMES.some((pair) => pair.includes(hn) && pair.includes(an));
}
const splitAt = (name: string): [string, string] => { const i = name.lastIndexOf('@'); return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name, '']; };
