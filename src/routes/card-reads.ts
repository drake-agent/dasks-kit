// Reads of one card: the card with its handoff, its messages, spec, review runs, evidence, check items and live window.
import http from 'node:http';
import { cardAlarms } from '../lib/alarms.ts';
import { buildHandoffDelta, buildWorkSummary, dependencies, HIDDEN_ROW, readAnchor, readCardFacts } from '../lib/card-handoff.ts';
import { type Activity, readActivity } from '../lib/collab.ts';
import { readEvidence } from '../lib/evidence.ts';
import { itemsProgress, itemsView } from '../lib/items.ts';
import { readLessons, relevantLessons, taskFiles } from '../lib/lessons.ts';
import { filterMessages, parseFilter, participants, readMessages, touch } from '../lib/messages.ts';
import { handoffOf, taskOutcomes } from '../lib/outcome.ts';
import { readReviewRuns } from '../lib/review-runs.ts';
import { goalOf, isClosedStatus, isTaskId, type Task } from '../lib/schema.ts';
import { parseVersionParam, readSpec } from '../lib/specs.ts';
import { closeIds } from '../lib/task-reads.ts';
import { HttpError } from '../lib/write-commit.ts';
import { boardCard, cardIdOf, rawActor, tokenCardScope, tokenProjectScope } from './access.ts';
import { publicTask } from './card-view.ts';
import { safeDecode, send } from './http.ts';
import { humanDecisions } from './human-decisions.ts';
import { liveAsk } from './open-asks.ts';
import { pageReply } from './page-reply.ts';
import { cardOf, flagParam, type ReadRequest } from './read-request.ts';
import { board, liveWindows, ROOT } from './runtime.ts';

/** May this token read that card? Asked before the board is: a scoped token must not learn even whether a card outside its
 *  scope exists. */
function mayRead(req: http.IncomingMessage, id: string): boolean {
  const project = tokenProjectScope.get(req), only = tokenCardScope.get(req);
  return (!project || goalOf(id) === project) && (!only || id === only);
}
/** The card's activity log as this caller may see it. An `unblocked` row says that every dependency is done and which one
 *  was last, so it is hidden when any of them is outside the token's scope. */
function visibleActivity(req: http.IncomingMessage, t: Task): Activity[] {
  const blind = dependencies(t).some((id) => !mayRead(req, id));
  const hidden = (a: Activity) => a.action === 'unblocked' && (blind || (String(a.note ?? '').match(/[a-z0-9]+\.t-[a-z0-9-]+/g) ?? []).some((id) => !mayRead(req, id)));
  return readActivity(ROOT, t.id).map((a) => (hidden(a) ? HIDDEN_ROW : a));
}
/** The lessons a task read carries: its project's live lessons, the ones on the Handoff `files:` first.
 *  A broken lessons file must not break task reads: it reads as none (`dasks check` reports the file). */
function lessonsForTask(app: string, handoff: string) {
  try { return relevantLessons(readLessons(ROOT, app), taskFiles(handoff)); } catch { return []; }
}
/** The items a card read carries, when available. */
const itemsOf = (id: string) => { try { return itemsView(ROOT, id).items; } catch { return []; } };
/** Keep the card readable and its alarms array compatible, but distinguish an unavailable store from no alarms. */
function alarmFields(id: string) {
  try { return { alarms: cardAlarms(ROOT, id) }; }
  catch (e) {
    if (!(e instanceof HttpError && e.status === 503)) throw e;
    return { alarms: [], alarms_unavailable: true };
  }
}

/** What the next one on the card needs (src/lib/card-handoff.ts): the summary against its evidence, and the delta since
 *  the last agent. `t` carries the spec fields as committed. Messages are read here and passed in as information only. */
function cardHandoff(req: http.IncomingMessage, t: Task, activity: Activity[], lastOutcome: ReturnType<typeof taskOutcomes>['outcomes'][number] | null) {
  const base = { task: t, anchor: readAnchor(ROOT, t), activity, ...readCardFacts(ROOT, t.id), decisions: humanDecisions(t.id) };
  return {
    work_summary: buildWorkSummary(base),
    handoff_delta: buildHandoffDelta({ ...base, messages: readMessages(ROOT, t.id), ask: liveAsk(t), lastOutcome,
      items: itemsOf(t.id),
      card: (id) => {
        if (!mayRead(req, id)) return { restricted: true };
        const d = board.tasks.find((x) => x.id === id);
        return d ? { closed: isClosedStatus(d.status), cancelled: d.status === 'cancelled', status: d.status, title: d.title } : null;
      } }),
  };
}

/** ?log=N: only the newest N activity entries (agents read the summary plus these; MCP get_task asks for 8). */
function logLimit(q: URLSearchParams): number {
  const v = q.get('log');
  if (v !== null && !/^\d{1,2}$/.test(v)) throw new HttpError(400, 'log must be 0..50');
  return v === null ? 50 : Math.min(Number(v), 50);
}

/** GET /api/tasks/:id. */
export function getCard({ req, res, url }: ReadRequest, m: RegExpExecArray) {
  const id = safeDecode(m[1]), hint = 'list ids with GET /api/tasks?fields=id';
  if (!isTaskId(id)) return send(res, 400, { error: 'bad task id', expected: '<goal>.t-<slug>, e.g. demo.t-hello', hint });
  const t = board.tasks.find((x) => x.id === id);
  if (!t) return send(res, 404, { error: 'not found', close: closeIds(id, board.tasks.map((x) => x.id)), hint });
  const limit = logLimit(url.searchParams), handoff = handoffOf(t.body);
  const log = visibleActivity(req, t), all = log.filter((a) => a !== HIDDEN_ROW);
  const activity = limit ? all.slice(-limit) : [];
  const progress = itemsProgress(ROOT, id); // only when the card has items
  const card = publicTask(t), { outcomes, isIncomplete } = taskOutcomes(ROOT, id);
  const committed = { ...t, spec_state: card.spec_state, blocked_by: card.blocked_by, block_note: card.block_note };
  return send(res, 200, pageReply('GET /api/tasks/:id', {
    ...card, ...cardHandoff(req, committed, log, outcomes.at(-1) ?? null),
    activity, activity_total: all.length, activity_omitted: all.length - activity.length,
    outcomes, ...(isIncomplete ? { outcomes_incomplete: true } : {}), routes: outcomes.flatMap((o) => (o.route ? [o.route] : [])), handoff, lessons: lessonsForTask(t.goal, handoff),
    ...(progress ? { items_progress: progress } : {}), ...alarmFields(id),
  }));
}

// ---------- messages (information only; no gate reads them) ----------
export function getMessages({ req, res, url }: ReadRequest, m: RegExpExecArray) {
  const { id } = cardOf(m[1]), filter = parseFilter(url.searchParams), who = rawActor(req);
  if (who) touch(id, who);
  const all = readMessages(ROOT, id);
  return send(res, 200, { card: id, last_seq: all.at(-1)?.seq ?? 0, messages: filterMessages(all, filter) });
}
export function getParticipants({ res }: ReadRequest, m: RegExpExecArray) {
  const card = cardOf(m[1]);
  return send(res, 200, { card: card.id, note: 'names are labels, not identities', participants: participants(card.id, card, readMessages(ROOT, card.id)) });
}

// ---------- the card's other records ----------
/** The current spec, or ?version=N. */
export function getSpec({ res, url }: ReadRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]), version = parseVersionParam(url.searchParams.get('version'));
  boardCard(id);
  return send(res, 200, pageReply('GET /api/tasks/:id/spec', readSpec(ROOT, id, version)));
}
/** The running agent's latest steps and worktree diff (memory only, src/lib/live-window.ts). */
export const getLive = ({ res }: ReadRequest, m: RegExpExecArray) => send(res, 200, pageReply('GET /api/tasks/:id/live', liveWindows.get(cardOf(m[1]).id)));
/** Every stored review pass in append order, answers included. */
export function getReviewRuns({ res }: ReadRequest, m: RegExpExecArray) {
  const { id } = cardOf(m[1]);
  return send(res, 200, { card: id, passes: readReviewRuns(ROOT, id) });
}
export function getEvidence({ res }: ReadRequest, m: RegExpExecArray) {
  const { id } = cardOf(m[1]);
  return send(res, 200, pageReply('GET /api/tasks/:id/evidence', { card: id, evidence: readEvidence(ROOT, id) }));
}
/** The card's check items; ?history=1 adds the append-only events. */
export function getItems({ res, url }: ReadRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]), history = flagParam(url.searchParams, 'history') === true;
  boardCard(id);
  return send(res, 200, itemsView(ROOT, id, { history }));
}
