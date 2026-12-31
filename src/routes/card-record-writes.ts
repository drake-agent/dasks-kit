// Writes to what a card carries beside its own file: spec, review runs, live window, check items, asks, messages.
import { askText, conflictsSection, pickAsk, validateAsk } from '../../public/user-ask.js';
import { createAsk } from '../lib/asks.ts';
import { buildStage, handsOffMove, handsOffNote, handsOffOn, personOnly } from '../lib/hands-off.ts';
import { reportItem, seedItems } from '../lib/items.ts';
import { postMessage } from '../lib/messages.ts'; // card messages (informational; no gate reads them)
import { appendReviewRun, parseReviewRun } from '../lib/review-runs.ts';
import { resolveRunnerConfig } from '../lib/runner-config.ts';
import { cardOwner, goalOf } from '../lib/schema.ts';
import { blockSpec, reviewSpec, unblockSpec } from '../lib/spec-state.ts';
import { assertSpecSize, parseSpecPut, writeSpec } from '../lib/specs.ts';
import { isHumanActor } from '../lib/team.ts';
import { readTask, updateTask, withRepoLock } from '../lib/write.ts';
import { boardCard, cardIdOf, rawActor, tokenMachine } from './access.ts';
import { publicTask } from './card-view.ts';
import { safeDecode, send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { broadcast, cfg, liveWindows, reloadAfterWrite, ROOT, specIndexGuard, TEAM_MODE } from './runtime.ts';
import { slackBridge } from './services.ts';
import { namedWriter, type WriteRequest } from './write-request.ts';

/** PUT /api/tasks/:id/spec {text, expected_spec_version, note?}: shape 400 → task 404 → size 413 → version 409 →
 *  contract 422 → a new version. */
export function putSpec({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  namedWriter(req, 'a spec write');
  const put = parseSpecPut(body);
  boardCard(id);
  assertSpecSize(put.text);
  specIndexGuard(res)();
  const out = writeSpec(ROOT, id, put, actor);
  reloadAfterWrite(); // the task's spec fields may have changed in the same commit
  return send(res, 200, out);
}
/** POST /api/tasks/:id/spec/review | block | unblock: a named writer, exact bodies, the updated task back. */
export function stepSpec({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]), op = m[2];
  namedWriter(req, `a spec ${op}`);
  const gate = specIndexGuard(res), now = new Date();
  const t = op === 'review' ? reviewSpec(ROOT, id, body, actor, cfg.families, now, gate)
    : (op === 'block' ? blockSpec : unblockSpec)(ROOT, id, body, actor, now, gate);
  reloadAfterWrite();
  return send(res, 200, pageReply('POST /api/tasks/:id/spec/unblock', publicTask(t)));
}

/** POST /api/tasks/:id/review-runs: id/actor 400 → shape 400/413 → task 404 → pass rules 409 (under the lock) → one
 *  commit appending the row. No claim check: the reviewing session may not be the claimant. */
export function addReviewRun({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  namedWriter(req, 'a review run');
  const input = parseReviewRun(body, { provenMode: resolveRunnerConfig(ROOT).proven_review_mode });
  const card = boardCard(id);
  const row = appendReviewRun(ROOT, id, input, actor, new Date(), { families: cfg.families, claimedBy: card.claimed_by, machine: tokenMachine.get(req) ?? '' });
  return send(res, 201, { card: id, row });
}

/** POST /api/tasks/:id/live: the runner's live window update (agent token, like every agent write); SSE `live` tells
 *  the open pages that may see the card to read it. Nothing is written to data/. */
export function updateLive({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  namedWriter(req, 'a live update');
  boardCard(id);
  const window = liveWindows.update(id, body, actor);
  if (!window.stale) {
    broadcast('live', { card: id }, (page) => (!page.cardScope || page.cardScope === id) && (!page.projectScope || page.projectScope === goalOf(id)));
  }
  return send(res, 200, window);
}

/** Check items: POST …/items/seed {expected_version?} and POST …/items/<n> {state, result?, evidence?, host?,
 *  expected_version?}. Shape 400 → task 404 → store 500 → item 404 → version 409. Never touches the task. */
export function writeItem({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]), which = safeDecode(m[2]);
  return send(res, 200, which === 'seed' ? seedItems(ROOT, id, body, actor) : reportItem(ROOT, id, which, body, actor));
}

/** POST /api/asks/preview {ask}: the shape rendered (and the spec's ## Conflicts section); writes nothing. */
export function previewAsk({ res, body }: WriteRequest) {
  const errs = validateAsk(body);
  if (errs.length) return send(res, 400, { error: `not the decision shape: ${errs.join('; ')}`, reasons: errs });
  const ask = pickAsk(body);
  return send(res, 200, { text: askText(ask), section: conflictsSection([ask]) });
}
/** POST /api/asks/<card> {ask}: flag one decision (agents only; the card goes to blocked-on-user). */
export function addAsk({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  if (isHumanActor(actor)) return send(res, 403, { error: 'agents ask the user; the human answers in the queue (/asks)' });
  const who = namedWriter(req, 'a decision request');
  boardCard(id);
  // Hands-off mode: a build-stage card's ask is kept as a card note unless it is a taste pick or a person-only matter.
  const ask = validateAsk(body).length ? null : pickAsk(body);
  if (ask && handsOffOn(ROOT) && ask.kind !== 'taste' && !personOnly(JSON.stringify(ask)) && buildStage(readTask(ROOT, id))) {
    return send(res, 200, noteAsk(id, ask.wants, who));
  }
  const out = createAsk(ROOT, id, body, who);
  reloadAfterWrite();
  return send(res, 201, { ask: out.ask, text: out.text, section: conflictsSection([out.ask]), task: publicTask(out.task) });
}
/** Keep an ask as a card note and hand the card back to its owner. */
function noteAsk(id: string, wants: string, who: string) {
  const { note, task } = withRepoLock(ROOT, () => {
    const cur = readTask(ROOT, id);
    const note = handsOffNote(cur, wants);
    // A routed ask never clears a question the card already carries (it may be a person-only one).
    const move = handsOffMove(cur, cardOwner(cur));
    if ((cur.needs_user ?? '').trim()) delete move.needs_user;
    return { note, task: updateTask(ROOT, id, move, who, { appendNote: note, warnings: [] }) };
  });
  reloadAfterWrite();
  return { routed: 'note', note, task: publicTask(task) };
}

export function addMessage({ req, res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  const card = boardCard(id);
  const who = isHumanActor(actor) ? actor : rawActor(req);
  const { message, duplicate } = postMessage(ROOT, id, body, who);
  if (TEAM_MODE && !duplicate) slackBridge.enqueueCardReply(id, card.goal, who, String(body.text || ''));
  return send(res, duplicate ? 200 : 201, { ...message, duplicate });
}
