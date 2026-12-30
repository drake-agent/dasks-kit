// What the runner and `dask spec` read in the board's replies. The board may run another kit version, so each reply is read
// field by field: a field it lacks, or of the wrong type, reads as empty. A reply of another shape is null or an error, and a
// list with a broken row is an error too: a row left out silently would read as one that does not exist.
import { BoardError } from './flow-env.ts';
import { fieldsOf, isFields, listOf, parseJson } from './unknown.ts';

/** A board call: the parsed reply, or a throw (BoardError for a refusal). `as`: the name it is sent under. */
export type BoardCall = (method: string, route: string, body?: unknown, as?: string) => Promise<unknown>;

/** What an HTTP answer to a board call is: its JSON, or a throw. `call`: method and route, for the message. A BoardError is
 *  the board saying no: every refusal of a board is an object with its `error`. Any other answer, whatever its status (a
 *  login page, a proxy's 404 or 429), is not the board's: nobody knows whether a write was made or what a read would say, so
 *  it is a plain Error like a lost connection, never a refusal and never a success. The page itself is not repeated. */
export function answerOf(call: string, status: number, text: string): unknown {
  const notTheBoard = (said: string) => new Error(`${call} -> ${status} with ${said}, not a reply of the board: its outcome is unknown`);
  let reply: unknown;
  try { reply = parseJson(text); } catch { throw notTheBoard(/^\s*</.test(text) ? 'an HTML page' : 'text that is not JSON'); }
  if (status >= 200 && status < 300) return reply;
  const { error, reasons } = refusalOf(reply);
  if (!error) throw notTheBoard('JSON that names no error');
  throw new BoardError(status, `${call} -> ${status} ${oneLine(error, 300)}${reasons.length ? `: ${oneLine(reasons.join('; '), 500)}` : ''}`, reply);
}
/** 4xx answers that say "not now", and nothing of the card: a slow, early or rate-limited call. A proxy sends them as JSON too. */
const NOT_NOW = [408, 425, 429];
/** The board's one lasting 429: the card is full of messages (src/lib/messages.ts; the same words in every kit version). */
const CARD_FULL = /^this card already has \d+ messages;/;
/** Did the board refuse this call for good? Only then may a write be given up. Anything else (no reply of the board, a server
 *  error, "not now") leaves the outcome unknown: the card is read before the write is sent again. */
export const isRefusal = (e: unknown): e is BoardError => e instanceof BoardError && e.status >= 400 && e.status < 500
  && (!NOT_NOW.includes(e.status) || (e.status === 429 && CARD_FULL.test(refusalOf(e.body).error)));
/** Is this refusal about what was sent, which only the board can judge? Any other (401, 403, 404, 405, 407, …) is about who asks or
 *  where, and may be a proxy's: it settles nothing before the card is read. */
export const isJudged = (refusal: BoardError): boolean => [400, 409, 413, 422, 429].includes(refusal.status);
/** Is this the board's own 404 of a GET of a card, or of its spec? For a card: `not found` with the ids close to it and where to
 *  list them, as every kit since 1.3.0 answers. An older one says only `not found`, as any proxy may: that proves nothing. For a
 *  spec, in every version: `<card> has no spec yet`. */
export function saysNone(e: unknown, what: 'card' | 'spec', card: string): boolean {
  if (!(e instanceof BoardError) || e.status !== 404) return false;
  const { error, close, hint } = fieldsOf(e.body);
  return what === 'spec' ? error === `${card} has no spec yet` : error === 'not found' && Array.isArray(close) && hint === 'list ids with GET /api/tasks?fields=id';
}
/** Did the board refuse a write because the card is not at the expected_version sent with it? */
export const isVersionConflict = (e: unknown): boolean => e instanceof BoardError && e.status === 409 && refusalOf(e.body).error.startsWith('version conflict:');
/** GET a card's spec, or null when the board says that there is none: only its own 404 does. Another 404, or a reply that is no
 *  spec (JSON null, no text, no version), is no answer and throws. */
export async function readSpec(api: BoardCall, card: string): Promise<SpecReply | null> {
  let reply: unknown;
  try { reply = await api('GET', `/api/tasks/${card}/spec`); } catch (e) {
    if (saysNone(e, 'spec', card)) return null;
    throw e instanceof BoardError && e.status === 404 ? new Error(`${e.message}: this does not say that ${card} has no spec`) : e;
  }
  const spec = specReply(reply), version = fieldsOf(fieldsOf(reply).metadata).version;
  if (!spec || !Number.isInteger(version) || Number(version) < 1) throw new Error(`the board's reply is not the spec of ${card}`);
  return spec;
}
const oneLine = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length <= n ? t : t.slice(0, n - 1) + '…'; };

const textOf = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const countOf = (v: unknown): number => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };

/** A card as served by a card read, a list, a claim, a create or an edit. A list with ?fields= leaves the others empty. */
export interface CardReply {
  id: string; title: string; goal: string; status: string; lane: string; kind: string; priority: string; milestone: string;
  pr: string; result: string; body: string; depends_on: string; secrets: string; touches_actual: string;
  version: number; claimed_by: string; run_id: string; attempt: number;
  spec_state: string; block_note: string; spec_review: { spec_version: number; verdict: string; family: string } | null;
}
/** Null when the reply is no card at all (an error page, an older route). */
export function cardReply(v: unknown): CardReply | null {
  if (!isFields(v)) return null;
  const review = isFields(v.spec_review) ? v.spec_review : null;
  return {
    id: textOf(v.id), title: textOf(v.title), goal: textOf(v.goal), status: textOf(v.status), lane: textOf(v.lane), kind: textOf(v.kind),
    priority: textOf(v.priority), milestone: textOf(v.milestone), pr: textOf(v.pr), result: textOf(v.result), body: textOf(v.body),
    depends_on: textOf(v.depends_on), secrets: textOf(v.secrets), touches_actual: textOf(v.touches_actual),
    version: countOf(v.version), claimed_by: textOf(v.claimed_by), run_id: textOf(v.run_id), attempt: countOf(v.attempt),
    spec_state: textOf(v.spec_state), block_note: textOf(v.block_note),
    spec_review: review && { spec_version: countOf(review.spec_version), verdict: textOf(review.verdict), family: textOf(review.family) },
  };
}
/** The cards of GET /api/tasks. Throws when the reply is no list: that is not "no cards". */
export function cardsReply(v: unknown): CardReply[] {
  if (!Array.isArray(v)) throw new Error('the board answered no card list');
  return v.map(namedCard);
}
function namedCard(v: unknown): CardReply {
  const card = cardReply(v);
  if (!card?.id) throw new Error('the board answered a card without an id');
  return card;
}

/** The reply to a claim of `card` for `holder`, or null when it does not show that the claim stands: it must be this card,
 *  doing, held by that name, as every board has answered a claim. A board from before run ids sends no run_id (then '') and no
 *  attempt (then 0); one that is sent must be a real one. */
export function claimReply(v: unknown, card: string, holder: string): { run_id: string; attempt: number; touches_actual: string; beside: unknown } | null {
  if (!isFields(v) || v.id !== card || v.status !== 'doing' || !holder || v.claimed_by !== holder || v.run_id === '') return null;
  const { run_id = '', attempt = 0, beside } = v, count = Number(attempt);
  if (typeof run_id !== 'string' || (typeof attempt !== 'number' && typeof attempt !== 'string') || !Number.isInteger(count) || count < 0) return null;
  return { run_id, attempt: count, touches_actual: textOf(v.touches_actual), beside };
}

/** Does a card, as a write answered it or as read, show that `run` of `holder` no longer holds it? Not without a claimed_by:
 *  every board sends it, empty for none. Under the same name only another run, named as such, shows it: a run_id that is
 *  missing, empty or no text says nothing. */
export function showsReleased(v: unknown, card: string, holder: string, run: string): boolean {
  if (!isFields(v) || v.id !== card || typeof v.claimed_by !== 'string') return false;
  return v.claimed_by !== holder || (run !== '' && typeof v.run_id === 'string' && v.run_id !== '' && v.run_id !== run);
}

/** The run a read card is on: its id, '' for a card on none (an attempt reset ended it), null when the reply does not say:
 *  a card without a run counts only with its status and holder, as every board sends them. */
export function runOnCard(v: unknown, card: string): string | null {
  if (!isFields(v) || v.id !== card) return null;
  if (v.run_id === undefined || v.run_id === '') return typeof v.status === 'string' && typeof v.claimed_by === 'string' ? '' : null;
  return typeof v.run_id === 'string' ? v.run_id : null;
}

/** The rows a reply holds under `name`. Throws for anything but a list of objects: a reply without the list does not say
 *  that there are none. */
export function rowsIn(reply: unknown, name: string): Record<string, unknown>[] {
  const rows = fieldsOf(reply)[name];
  if (!Array.isArray(rows)) throw new Error(`the board's reply has no ${name} list`);
  if (!rows.every(isFields)) throw new Error(`the board's reply has a broken row in its ${name} list`);
  return rows;
}

/** A row of GET /api/ready. */
export interface ReadyReply extends Pick<CardReply, 'id' | 'title' | 'goal' | 'lane' | 'priority' | 'kind' | 'status'> {
  milestone?: string; version_target?: string; pushed: boolean; spec_state: string; spec_by: string | null;
}
export function readyReply(v: unknown): ReadyReply[] {
  return rowsIn(v, 'ready').map((r) => {
    const { id, title, goal, lane, priority, kind, status, spec_state } = namedCard(r);
    return {
      id, title, goal, lane, priority, kind, status, spec_state, spec_by: textOf(r.spec_by) || null, pushed: !!r.pushed,
      ...(typeof r.milestone === 'string' ? { milestone: r.milestone } : {}), ...(typeof r.version_target === 'string' ? { version_target: r.version_target } : {}),
    };
  });
}

/** One spec version (GET or PUT /api/tasks/<id>/spec). testsBy: who wrote its Acceptance tests; keyAuthors:
 *  them and who wrote its Oracle. */
export interface SpecReply { text: string; version: number; by: string; at: string; testsBy: string; keyAuthors: string[] }
/** What a spec reply says beside the text: version 0 and no authors when it says nothing. */
export function specHead(v: unknown): Omit<SpecReply, 'text'> {
  const reply = fieldsOf(v), meta = fieldsOf(reply.metadata), authors = fieldsOf(reply.section_authors);
  const testsBy = textOf(fieldsOf(authors.acceptance_tests).by), oracleBy = textOf(fieldsOf(authors.oracle).by);
  return { version: countOf(meta.version), by: textOf(meta.by), at: textOf(meta.at), testsBy, keyAuthors: [testsBy, oracleBy].filter(Boolean) };
}
/** Null when the reply carries no spec text (a card without a spec is a BoardError 404, not this). */
export const specReply = (v: unknown): SpecReply | null => (isFields(v) && typeof v.text === 'string' ? { text: v.text, ...specHead(v) } : null);

/** The words of a refusal: its `error`, and the reasons it lists. */
export function refusalOf(body: unknown): { error: string; rule: string; reasons: string[] } {
  const b = fieldsOf(body);
  return { error: textOf(b.error), rule: textOf(b.rule), reasons: listOf(b.reasons).map(String) };
}
