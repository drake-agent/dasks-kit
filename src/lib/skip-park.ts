// Skip parks (docs/runner.md): a card whose run ended `RESULT: skipped` waits until somebody but a runner changes it.
import { type BoardCall, rowsIn, specHead, type SpecReply } from './board-replies.ts';
import { statusOf } from './unknown.ts';

/** key: the card's parkKey when it was parked, '' when not read yet; why: the run's reason; at: when that run started. */
export interface Park { key: string; why: string; at: string }

/** What a parked card's spec is compared by: its spec version (a new version may leave the task file alone). Writes
 *  to the task itself are read from its activity (readParkKey). */
export function parkKey(spec: Pick<SpecReply, 'version'> | null): string {
  return `v${spec?.version ?? 0}`;
}
/** Runners and their build and review tools: their claims, releases and notes are no change to a parked card, so two
 *  runners that both skip a card do not unpark it for each other. */
export const RUNNER_ACTOR = /^(?:runner|claude|codex)@/;
/** none: not parked; parked: unchanged (or unreadable: key null); changed: the card changed, start it again; pending: the
 *  park's key was never read (the board was down), the caller keys it now. */
export function parkStatus(p: Park | undefined, key: string | null): 'none' | 'parked' | 'changed' | 'pending' {
  if (!p) return 'none';
  if (!p.key) return 'pending';
  if (key === null || key === p.key) return 'parked';
  return 'changed';
}
/** The card's parkKey now; 'changed' when anyone but a runner (RUNNER_ACTOR) wrote the card, or a spec version was
 *  written, since `since` (the skipped run's start: a change made during the run is what the park would wait for);
 *  null when unreadable. Board times have whole seconds, so `since` is cut to its second (a same-second write counts). */
export async function readParkKey(api: BoardCall, card: string, since: string): Promise<string | null> {
  let activity: Record<string, unknown>[], spec: Omit<SpecReply, 'text'> | null = null;
  try { activity = rowsIn(await api('GET', `/api/tasks/${card}?log=50`), 'activity'); } catch { return null; }
  try { spec = specHead(await api('GET', `/api/tasks/${card}/spec`)); } catch (e) { if (statusOf(e) !== 404) return null; }
  const t0 = Math.floor(Date.parse(since) / 1000) * 1000;
  const after = (at: unknown) => !Number.isFinite(t0) || Date.parse(String(at ?? '')) >= t0;
  if (activity.some((a) => after(a.at) && !RUNNER_ACTOR.test(String(a.actor ?? '')))) return 'changed';
  if (spec && after(spec.at)) return 'changed';
  return parkKey(spec);
}
