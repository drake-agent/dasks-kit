// A card as the API serves it: its own fields, the committed spec facts, what it asks the person and a stage held too
// long, kept per read key by served-cards.ts.
import { readActivity } from '../lib/collab.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import { holderSeenAt } from '../lib/lease.ts';
import { type Task } from '../lib/schema.ts';
import { stageStall } from '../lib/stage.ts'; // card stage (docs/cards.md "Stage")
import { askOf, liveAsk } from './open-asks.ts';
import { board, BOOT, cfg, publishChange, ROOT, specIndex, specIndexFailed, STORE_MODE, version } from './runtime.ts';
import { servedCardCache } from './served-cards.ts';

/** When the card last moved to done (its activity log), or null. */
export function lastDone(id: string): number | null {
  const acts = readActivity(ROOT, id);
  for (let i = acts.length - 1; i >= 0; i--) if (acts[i].to === 'done') { const ms = Date.parse(acts[i].at); return Number.isFinite(ms) ? ms : null; }
  return null;
}

const SPEC_FIELDS = ['spec_state', 'blocked_by', 'blocked_at', 'block_note', 'blocked_spec_version', 'spec_review'];
/** Keys a served card leaves out: the file name and size, the loader's markers, the stored spec fields. */
const PUBLIC_SKIP = new Set(['file', 'bytes', '__present', '__unknown', ...SPEC_FIELDS]);
/** A card as served: its fields by name, the ones the board works out typed. */
export interface PublicTask { [field: string]: unknown; spec_state?: string; blocked_by?: string; block_note?: string }
export function publicTask(t: Task) {
  // The card's own fields in their order (one plain copy: a rest spread plus deletes made every served card a slow
  // dictionary object), then the spec fields as committed (specIndex), never a value another process wrote and may still
  // roll back.
  const out: PublicTask = {};
  for (const [k, v] of Object.entries(t)) if (!PUBLIC_SKIP.has(k)) out[k] = v;
  const facts = specIndex.facts.get(t.id);
  Object.assign(out, facts?.fields ?? {});
  // A card that asks the human carries its question (revision + exact scope text): the board UI signs this snapshot,
  // the one it displays, never a newer one fetched at tap time (the server then refuses a scope that moved on).
  // A card waiting on a user decision (an open ask) is answered only in the decision queue (/asks): no approve/reject.
  const live = liveAsk(t);
  const asks = live ? null : askOf(t);
  // Assigned in the order a spread would put them: a key the card already has keeps its place.
  out.version = Number(t.version || 0); out.claimed_by = t.claimed_by || ''; out.claimed_at = t.claimed_at || '';
  out.spec_state = facts?.spec_state ?? 'none'; out.file = t.file;
  if (asks) out.decision_request = asks;
  if (live) out.user_ask = { id: live.id, kind: live.kind };
  // The card stage held too long (src/lib/stage.ts), computed at read, with the holder's last sign of life. Its minutes
  // are part of readKey (stallTag), so the shared build and every reply keyed on it move with the clock.
  const stall = stageStall(t, new Date(), cfg.stage.stall_min);
  if (stall !== null) { out.stage_stall_min = stall; out.holder_seen = new Date(holderSeenAt(t, readActivity(ROOT, t.id)) || Date.parse(t.claimed_at || '') || 0).toISOString(); }
  return out;
}

// ---------- the served cards, kept per read key (src/routes/served-cards.ts) ----------
const served = servedCardCache<PublicTask>({
  boot: BOOT, store: STORE_MODE, version: () => version, tasks: () => board.tasks, handsOff: () => handsOffOn(ROOT), specFailed: () => !!specIndexFailed,
  stall: (t, now) => stageStall(t, now, cfg.stage.stall_min), serve: publicTask, lastDone,
});
export const { readKey, stallKey, all: servedCards, warm: warmCards, lastDone: lastDoneCached } = served;
/** Top of every request: a read input that changed without a board write moves `version` too (and tells the pages), so
 *  the list ETag and every cache keyed on the version see it. */
export const noteReadInputs = () => served.noteInputs(publishChange);
/** publicTask(t) from the shared build when t is a card of the current board. */
export const servedCard = (t: Task, cards = servedCards()) => cards.get(t) ?? publicTask(t);
