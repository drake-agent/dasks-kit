// Run fencing (docs/api.md "Run fencing"): a writer may name its run in the X-Dasks-Run header. A card write that names
// a run other than the card's run_id is refused (409 stale-run): nothing is written and the claim's lease is not
// renewed. No header, or an empty one, is not fenced. The server checks once per request before the route runs
// (runFence) and again under the repo lock in updateTask (assertRunCurrent), so a claim that lands in between still
// fences the older run.
import type http from 'node:http';
import { HttpError } from './write-commit.ts';

export const RUN_HEADER = 'X-Dasks-Run';
export const STALE_RUN = 'stale-run';

/** The run a request names: the X-Dasks-Run header, trimmed; '' = none (absent, empty, blank or repeated). */
export function runOf(req: Pick<http.IncomingMessage, 'headers'>): string {
  const v = req.headers[RUN_HEADER.toLowerCase()];
  return typeof v === 'string' ? v.trim().slice(0, 200) : '';
}

/** Refuse a write that names a run other than the card's current one, also on a card with no run now (an attempt reset
 *  ended the run it names). A write naming none passes. Done and cancelled cards are fenced the same way. */
export function assertRunCurrent(cur: { run_id?: string; attempt?: string }, sent: string | undefined): void {
  if (!sent || sent === cur.run_id) return;
  throw new HttpError(409, cur.run_id ? 'this run no longer owns the card: another run claimed it; nothing was written'
    : 'this run no longer owns the card: it has no current run (an attempt reset ended it); nothing was written', { rule: STALE_RUN, attempt: Number(cur.attempt || 0) });
}

/** Card write routes: /api/tasks/<id> and everything under it, and /api/asks/<id>. */
const CARD_WRITE = /^\/api\/(?:tasks|asks)\/([^/]+)(?:\/|$)/;

/** The route-level check for every card write: the 409 body, or null to go on. A card that is not on the board is left
 *  to the route (its own 400/404). */
export function runFence(req: Pick<http.IncomingMessage, 'headers'>, p: string, read: (id: string) => { run_id?: string; attempt?: string } | undefined | null): Record<string, unknown> | null {
  const sent = runOf(req), m = sent ? CARD_WRITE.exec(p) : null;
  if (!m) return null;
  let id: string;
  try { id = decodeURIComponent(m[1]); } catch { return null; }
  const cur = read(id);
  if (!cur) return null;
  try { assertRunCurrent(cur, sent); return null; }
  catch (e) { return { error: (e as Error).message, ...(e as HttpError).data }; }
}

/** True for a board refusal that says the run was fenced off (status 409, rule stale-run). */
export const isStaleRun = (status: number, body: unknown): boolean => status === 409 && (body as { rule?: unknown } | null)?.rule === STALE_RUN;
