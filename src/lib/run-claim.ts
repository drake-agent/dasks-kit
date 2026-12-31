// A run's hold on its card, as the board tells it: taking the claim, asking whether the run still has it, giving it back. A reply
// that does not show the card is never taken for an answer. The run's work and records are not touched here (run-end.ts).
import { cardReply, claimReply, isJudged, isRefusal, refusalOf, rowsIn, runOnCard, saysNone, showsReleased } from './board-replies.ts';
import { type BoardError, type FlowEnv } from './flow-env.ts';
import { oneLine } from './proc.ts';
import { saveRecord } from './run-record.ts';
import { type RunRecord } from './runner-state.ts';
import { fieldsOf, messageOf } from './unknown.ts';

/** The card a board route writes to (/api/tasks/<id>, or anything under it), '' for none. */
export function routeCard(route: string): string {
  const m = /^\/api\/tasks\/([^/?#]+)(?:[/?#]|$)/.exec(route);
  try { return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; }
}

/** The environment that tells an agent (and `dask`, the MCP client) which run it works for: its card writes send
 *  X-Dasks-Run with it (docs/api.md "Run fencing"). Empty when the claim named no run. */
export const runEnv = (card: string, runId: string): Record<string, string> => (runId ? { DASKS_RUN_ID: runId, DASKS_RUN_CARD: card } : {});

export const FENCED = 'fenced: another run claimed the card';

/** Whether this run still owns the card: 'lost' when it is fenced off already, or the board names another run (or none:
 *  an attempt reset ended it); with `holder`, also when the card is no longer claimed by this runner (a release keeps the
 *  run_id). A record that names no run holds nothing. 'unknown' when the board cannot be reached. */
export const runOwner = async (env: FlowEnv, card: string, r: RunRecord, holder = false) => ownerIn(env, card, r, await readCard(env, card), holder);
/** The same, of a card that was read already. */
export function ownerIn(env: FlowEnv, card: string, r: RunRecord, now: unknown, holder: boolean): 'held' | 'lost' | 'unknown' {
  if (!r.run_id || env.fenced?.(card, r.run_id)) return 'lost';
  const run = runOnCard(now, card);
  if (run === null) return 'unknown';
  if (run !== r.run_id) return 'lost';
  if (!holder || !env.actor) return 'held';
  const by = fieldsOf(now).claimed_by;
  return typeof by !== 'string' ? 'unknown' : by !== env.actor ? 'lost' : 'held';
}

/** The board's own 404 for a card: there is none. No reply can be mistaken for it. */
export const NO_CARD = Symbol('no such card');
/** What the board says of the card now: this card, NO_CARD, or null when the read failed or its reply is not this card. */
export async function readCard(env: FlowEnv, card: string): Promise<unknown> {
  try { const now = await env.api('GET', `/api/tasks/${encodeURIComponent(card)}?log=0`); return fieldsOf(now).id === card ? now : null; }
  catch (e) { return saysNone(e, 'card', card) ? NO_CARD : null; }
}
/** Does a read say enough to send a write again: that there is no card, or its status, holder and run (none on an older board)? */
export const isTold = (now: unknown, card: string): boolean => now === NO_CARD || (runOnCard(now, card) !== null && typeof fieldsOf(now).status === 'string' && typeof fieldsOf(now).claimed_by === 'string');
/** How long a run goes on with what does not end: a push or PR nobody can tell of, a write the board refuses each time. */
const GIVE_UP_MS = 24 * 3600_000;
export const isOverdue = (since: string): boolean => !(Date.now() - Date.parse(since) < GIVE_UP_MS); // also when no time can be read

/** A 409 of the board's state and not of what was sent: a cloud delegate's lease on the card, or its file in another write. Every 409 of
 *  the board that stays true names another rule. */
const isPassing = ({ status, body }: BoardError): boolean => status === 409 && /^(?:$|lease-)/.test(refusalOf(body).rule);
/** Does a refusal of a write of this run end it? One that may pass, or is about who asks or where, does so only when the run is over. */
export const isFinal = async (env: FlowEnv, card: string, r: RunRecord, refusal: BoardError): Promise<boolean> => (isJudged(refusal) && !isPassing(refusal)) || isOver(env, card, r, refusal);
/** Is the run over, though the board refused its write? Yes when the card shows that it is no longer this run's, or the board has no such
 *  card either; and a day after the first refusal that only the board can have made: the claim then runs out by itself (stale_hours). */
async function isOver(env: FlowEnv, card: string, r: RunRecord, refusal: BoardError): Promise<boolean> {
  const now = await readCard(env, card);
  if (showsReleased(now, card, env.actor, r.run_id) || (refusal.status === 404 && now === NO_CARD)) return true;
  if (!isJudged(refusal)) return false;
  if (!r.refused_at) saveRecord(env, card, r, { refused_at: new Date().toISOString() });
  if (!isOverdue(r.refused_at!)) return false;
  env.log(`${card}: given up after a day of refusals; if the claim stands, it runs out by itself`);
  return true;
}
export const UNREAD = 'an earlier try may have landed and the card cannot be read; nothing is sent again until it can';
export const WILL_RETRY = 'the board did not confirm it; will retry';

/** Release this run's claim. True: the board shows that the run holds the card no longer, says that it is another run's, or has refused
 *  for a day (isOver). False: the record stays and the release is tried again. An answer that does not show it is checked against
 *  the card before anything is sent twice; `again`: an earlier try may have landed, so the card is read first. */
export async function releaseRun(env: FlowEnv, card: string, r: RunRecord, note: string, again: boolean): Promise<boolean> {
  const isFree = (now: unknown) => showsReleased(now, card, env.actor, r.run_id);
  if (again) {
    const now = await readCard(env, card);
    if (isFree(now)) return true;
    if (!isTold(now, card)) { env.log(`${card}: not released yet: ${UNREAD}`); return false; }
  }
  let why = WILL_RETRY;
  try {
    if (showsReleased(await env.api('POST', `/api/tasks/${card}/release`, { run_id: r.run_id, note }), card, env.actor, r.run_id)) return true;
  } catch (e) {
    // The board says so itself, or the record names no run that could be released.
    const isOthers = isRefusal(e) && isJudged(e) && (!r.run_id || ['run', 'stale-run'].includes(refusalOf(e.body).rule));
    if (isOthers || (isRefusal(e) && await isOver(env, card, r, e))) {
      env.log(isOthers ? `${card}: ${r.run_id ? 'already on another run' : 'the record names no run'}; nothing to release` : `${card}: release refused: ${messageOf(e)}`);
      return true;
    }
    why = `${messageOf(e)}; will retry`;
  }
  if (isFree(await readCard(env, card))) return true;
  env.log(`${card}: release failed (${why})`);
  return false;
}

/** Claim a card for this runner. Null: no work may start. When the board refused, that is all. When its answer was lost or
 *  is no claim of this card, the claim may stand all the same: it is given back if the card shows it (undoClaim). */
export async function claim(env: FlowEnv, card: string, job: string, body: Record<string, unknown>, as = env.actor) {
  let why = 'the reply to the claim is not a claim of this card';
  try {
    const claimed = claimReply(await env.api('POST', `/api/tasks/${card}/claim`, { who: env.actor, ...body }, as), card, env.actor);
    if (claimed) return claimed;
  } catch (e) {
    why = messageOf(e);
    if (isRefusal(e)) { env.log(`${card}: not claimed: ${why}`); return null; }
  }
  env.log(`${card}: not started: ${why}`);
  await undoClaim(env, card, job, as);
  return null;
}

/** Release a claim whose reply could not be used, only while it is certainly the current one: the newest row of the card's
 *  log is this very claim (`by`, its job), so nothing came after it, and the release names the run and the card version read
 *  with it, so the board refuses it (409) when something comes in between. An older claim of ours further up the log proves
 *  nothing: a later run may hold the card under the same name. In any doubt nothing is written: a claim nobody works runs
 *  out by itself (config stale_hours). */
async function undoClaim(env: FlowEnv, card: string, job: string, by: string): Promise<void> {
  try {
    const reply = await env.api('GET', `/api/tasks/${card}?log=1`), now = claimReply(reply, card, env.actor), last = rowsIn(reply, 'activity').at(-1);
    const isLast = last?.action === 'claim' && last.actor === by && typeof last.note === 'string' && last.note.startsWith(`claim: #${job} open `);
    const version = cardReply(reply)?.version ?? 0;
    if (!now?.run_id || !version || !isLast) { env.log(`${card}: nothing is released: the board does not show this claim as the card's current one`); return; }
    const released = showsReleased(await env.api('POST', `/api/tasks/${card}/release`, { run_id: now.run_id, expected_version: version, note: `claim: #${job} closed (runner: the board's reply to the claim could not be read; no work was started)` }), card, env.actor, now.run_id);
    env.log(released ? `${card}: the claim is given back` : `${card}: the release was sent, but the board did not confirm it`);
  } catch (e) { env.log(`${card}: could not check or give back the claim (${oneLine(messageOf(e), 200)}); if it stands, it runs out by itself`); }
}
