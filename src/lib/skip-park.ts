// Skip parks (docs/runner.md): a card whose run ended `RESULT: skipped` waits until somebody but a runner changes it.

/** key: the card's parkKey when it was parked, '' when not read yet; why: the run's reason; at: when that run started. */
export interface Park { key: string; why: string; at: string }

/** What a parked card's spec is compared by: its spec version (a new version may leave the task file alone). Writes
 *  to the task itself are read from its activity (readParkKey). */
export function parkKey(spec: { metadata?: { version?: unknown } } | null | undefined): string {
  return `v${Number(spec?.metadata?.version ?? 0)}`;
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
export async function readParkKey(api: (method: string, route: string) => Promise<any>, card: string, since: string): Promise<string | null> {
  let task: any, spec: any = null;
  try { task = await api('GET', `/api/tasks/${card}?log=50`); } catch { return null; }
  try { spec = await api('GET', `/api/tasks/${card}/spec`); } catch (e: any) { if (e?.status !== 404) return null; }
  const t0 = Math.floor(Date.parse(since) / 1000) * 1000;
  const after = (at: unknown) => !Number.isFinite(t0) || Date.parse(String(at ?? '')) >= t0;
  if ((Array.isArray(task?.activity) ? task.activity : []).some((a: any) => after(a?.at) && !RUNNER_ACTOR.test(String(a?.actor ?? '')))) return 'changed';
  if (spec && after(spec.metadata?.at)) return 'changed';
  return parkKey(spec);
}
