// What a card asks the person now: its open user decision or its approve/reject question, and the /api/asks list. Lists
// read the asks kept per board version; a write check passes `fresh` and reads them from disk.
import { askLines, askText, askTitle } from '../../public/user-ask.js';
import { type Ask, askLive, askRequest, openAsks, readAsks } from '../lib/asks.ts';
import { decisionRequest } from '../lib/decisions.ts';
import { handsOffOn, personOnly } from '../lib/hands-off.ts';
import { openRethinkTargets, replacedByRethink } from '../lib/rethink.ts';
import { type Task } from '../lib/schema.ts';
import { messageOf } from '../lib/unknown.ts';
import { HttpError } from '../lib/write-commit.ts';
import { pageReply } from './page-reply.ts';
import { board, ROOT, specIndex, specIndexFailed, version } from './runtime.ts';

let askCache: { key: number; map: Map<string, Ask> } | null = null;
/** The open asks as committed now (cached per board version; every ask write is a board write). */
const askMap = () => { if (askCache?.key !== version) askCache = { key: version, map: openAsks(ROOT) }; return askCache.map; };
/** The card's live ask (open, and the card still waits on the user), or null. fresh = from disk, not the cache. While the card's
 *  activity cannot be read nobody knows: a list goes on showing the ask, a write check (fresh) throws. */
export function liveAsk(t: Task, fresh = false): Ask | null {
  const a = fresh ? readAsks(ROOT, t.id)?.open ?? null : askMap().get(t.id) ?? null;
  try { return askLive(ROOT, t, a) ? a : null; } catch (e) { if (fresh || !isUnread(e)) throw e; return a; }
}
/** A board file that cannot be read right now. */
export const isUnread = (e: unknown): boolean => e instanceof HttpError && e.status === 503;
let rethinkCache: { key: number; tasks: Task[]; targets: Set<string> | null } | null = null;
/** An open rethink card replaces the card (src/lib/rethink.ts replacedByRethink), so it asks the user nothing. Spec facts
 *  as committed; a spec index that failed to rebuild, or any error, keeps the card asking. */
export function replaced(t: Task): boolean {
  if (specIndexFailed) return false;
  try {
    if (rethinkCache?.key !== version || rethinkCache.tasks !== board.tasks) rethinkCache = { key: version, tasks: board.tasks, targets: openRethinkTargets(board.tasks) };
    return replacedByRethink(t, specIndex.facts.get(t.id), rethinkCache.targets);
  } catch { return false; }
}
/** The approve/reject question a card asks (decisions.ts), unless an open rethink card replaces it. */
export const askOf = (t: Task) => (replaced(t) || quietReview(t) ? null : decisionRequest(t));
/** Hands-off mode: a review card asks the person nothing (no approve/reject) unless its question is person-only. */
const quietReview = (t: Task) => t.status === 'review' && handsOffOn(ROOT) && !personOnly(t.needs_user ?? '');
/** The approve/reject question a card asks on the board, unless it waits on a user decision instead. fresh (the write
 *  checks and POST /api/decisions, read from disk): the rethink card's state is only cached, so a replaced card still
 *  asks there; it is left out of the lists only. */
export const boardDecision = (t: Task, fresh = false) => (liveAsk(t, fresh) || quietReview(t) ? null : fresh ? decisionRequest(t) : askOf(t));

/** GET /api/asks: the open user decisions, newest first. */
export function asksDoc() {
  const tasks = new Map(board.tasks.map((t) => [t.id, t]));
  // A card whose facts cannot be read right now (an unreadable spec folder: 503) is listed under `unavailable` with the
  // reason; every other card's decision is still served.
  const unavailable: { card: string; error: string }[] = [];
  const items = [...askMap()].flatMap(([card, a]) => {
    const t = tasks.get(card);
    try {
      if (!t || !askLive(ROOT, t, a)) return [];
      return [{ card, title: askTitle(t), app: t.goal, kind: a.kind, asked_at: a.asked_at, asked_by: a.asked_by, text: askText(a), lines: askLines(a),
        options: a.options, rec: a.rec, request: askRequest(ROOT, t, a) }];
    } catch (e) {
      if (!isUnread(e)) throw e;
      unavailable.push({ card, error: messageOf(e) });
      return [];
    }
  }).sort((x, y) => (x.asked_at < y.asked_at ? 1 : x.asked_at > y.asked_at ? -1 : x.card.localeCompare(y.card)));
  return pageReply('GET /api/asks', { format: 'dasks-asks/1', now: new Date().toISOString(), count: items.length, items, ...(unavailable.length ? { unavailable } : {}) });
}
export function asksMarkdown(d: ReturnType<typeof asksDoc>): string {
  const out = ['# Decisions', `now: ${d.now}`, `count: ${d.count}`, ''];
  if (!d.items.length) out.push('_none_', '');
  for (const i of d.items) out.push(`## ${i.card}`, `- title: ${i.title}`, `- kind: ${i.kind}`, `- asked: ${i.asked_at} by ${i.asked_by}`, '', i.text, `choices: ${i.request.choices.join(' / ')}`, '');
  for (const u of d.unavailable ?? []) out.push(`## ${u.card}`, `- unavailable: ${u.error}`, '');
  return out.join('\n');
}
