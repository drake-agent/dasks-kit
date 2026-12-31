// A card as the API serves it: its own fields, the committed spec facts, what it asks the person and a stage held too
// long, kept per read key by served-cards.ts.
import { type Activity, readActivity } from '../lib/collab.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import { holderSeenAt } from '../lib/lease.ts';
import type { Card } from '../../public/board-types.ts';
import { SPEC_STATES, type SpecFields, type SpecState, type Task } from '../lib/schema.ts';
import { stageStall } from '../lib/stage.ts'; // card stage (docs/cards.md "Stage")
import { askOf, isUnread, liveAsk } from './open-asks.ts';
import { board, BOOT, cfg, publishChange, ROOT, specIndex, specIndexFailed, STORE_MODE, version } from './runtime.ts';
import { servedCardCache } from './served-cards.ts';

/** The card's log for a list of many cards, null while it cannot be read: the others are still served. */
function activityOf(id: string): Activity[] | null { try { return readActivity(ROOT, id); } catch (e) { if (!isUnread(e)) throw e; return null; } }
/** When the card last moved to done (its activity log), or null when that is not known. */
export function lastDone(id: string): number | null {
  const acts = activityOf(id) ?? [];
  for (let i = acts.length - 1; i >= 0; i--) if (acts[i].to === 'done') { const ms = Date.parse(acts[i].at); return Number.isFinite(ms) ? ms : null; }
  return null;
}

/** A card as served: what the pages read (public/contracts.js), and the fields only agents do. */
export interface PublicTask extends Card { touches_actual?: string; touches_sha?: string; pr_replaced?: string; spec_review?: unknown }
/** The card's own fields as served, each one named, so that a new field of a card is served or left out on purpose. Not the
 *  file size, the loader's markers and the spec fields as this file has them. */
type OwnFields = { [K in Exclude<keyof Required<Task>, keyof SpecFields | 'file' | 'bytes' | '__present' | '__unknown'>]: unknown };
/** One value a person may have typed into a card file, as text; undefined for none, a list or a mapping (`dasks check` reports it). */
const oneText = (v: unknown): string | undefined => (v === null || v === undefined || typeof v === 'object' ? undefined : String(v));
/** A version as a whole number; 0 for a card without one, or with something else there (`dasks check` reports it). */
const wholeOf = (v: unknown): number => { const n = Number(v || 0); return Number.isSafeInteger(n) && n >= 0 ? n : 0; };
/** The card's spec state as committed, for the reads. A card file may hold anything there: what is no state shows as `blocked`
 *  while someone is named as blocking it, else as `none`, which is never ready (`dasks check` reports the file). */
export function shownSpecState(id: string): SpecState {
  const facts = specIndex.facts.get(id), state = SPEC_STATES.find((s) => s === facts?.spec_state);
  return state ?? (facts?.fields.blocked_by ? 'blocked' : 'none');
}

export function publicTask(t: Task): PublicTask {
  // The spec fields as committed (specIndex), never a value another process wrote and may still roll back.
  const facts = specIndex.facts.get(t.id), spec = facts?.fields ?? {};
  const version = wholeOf(t.version);
  const own = {
    body: t.body, id: t.id, title: t.title, goal: t.goal, milestone: t.milestone, owner: t.owner, lane: t.lane, kind: t.kind, status: t.status, priority: t.priority,
    pr: t.pr, pr_summary: t.pr_summary, result: t.result, needs_user: t.needs_user, approvals: t.approvals, created: t.created, updated: t.updated, started_by: t.started_by,
    started_at: t.started_at, version, claimed_by: t.claimed_by || '', claimed_at: t.claimed_at || '', claim_seen: t.claim_seen, title_ko: t.title_ko, title_en: t.title_en,
    idea: t.idea, depends_on: t.depends_on, next_owner: t.next_owner, run_id: t.run_id, attempt: t.attempt, reset_epoch: t.reset_epoch, pushed: t.pushed, secrets: t.secrets,
    summary: t.summary, summary_by: t.summary_by, summary_at: t.summary_at, now: t.now, now_by: t.now_by, now_at: t.now_at, now_lint: t.now_lint,
    touches_actual: t.touches_actual, touches_sha: t.touches_sha, pr_replaced: t.pr_replaced, project: t.project, stage: t.stage, stage_at: t.stage_at, stage_by: t.stage_by,
  } satisfies OwnFields;
  const out: PublicTask = {
    ...own, spec_state: shownSpecState(t.id), blocked_by: oneText(spec.blocked_by), blocked_at: oneText(spec.blocked_at), block_note: oneText(spec.block_note),
    ...(spec.blocked_spec_version === undefined || spec.blocked_spec_version === null ? {} : { blocked_spec_version: wholeOf(spec.blocked_spec_version) }),
    spec_review: spec.spec_review, file: t.file,
  };
  // A card that asks the human carries its question (revision + exact scope text): the board UI signs this snapshot,
  // the one it displays, never a newer one fetched at tap time (the server then refuses a scope that moved on).
  // A card waiting on a user decision (an open ask) is answered only in the decision queue (/asks): no approve/reject.
  const live = liveAsk(t);
  const asks = live ? null : askOf(t);
  if (asks) out.decision_request = { ...asks, revision: version };
  if (live) out.user_ask = { id: live.id, kind: live.kind };
  // The card stage held too long (src/lib/stage.ts), computed at read, with the holder's last sign of life. Its minutes
  // are part of readKey (stallTag), so the shared build and every reply keyed on it move with the clock.
  const stall = stageStall(t, new Date(), cfg.stage.stall_min);
  if (stall !== null) {
    const acts = activityOf(t.id);
    out.stage_stall_min = stall; if (acts) out.holder_seen = new Date(holderSeenAt(t, acts) || Date.parse(t.claimed_at || '') || 0).toISOString();
  }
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
