// The board's write routes after the team, project and delegate ones (writes.ts): one ordered table, path → handler.
import http from 'node:http';
import { alarmWrite } from '../lib/alarm-routes.ts';
import { type Body } from '../lib/bodies.ts';
import { runOf } from '../lib/run-fence.ts';
import { addAsk, addMessage, addReviewRun, previewAsk, putSpec, stepSpec, updateLive, writeItem } from './card-record-writes.ts';
import { claimCard, createCard, finishCard, patchCard, recordCardOutcome, releaseCard, resetCardAttempts } from './card-writes.ts';
import { send } from './http.ts';
import {
  createGoal, createIdea, createLesson, createMilestone, editIdea, editLesson, editNode, ideaToCard, lessonToGuardrail, putView,
} from './project-writes.ts';
import { addJobOutcome, beatFleet, checkCaptainLease, postChat, runBackup, writeCaptainLease, writeLease } from './service-writes.ts';
import { alarmCtx } from './services.ts';
import { type WriteHandler } from './write-request.ts';

/** The two routes with a larger body limit: writes.ts reads the body before it dispatches. */
export const SPEC_PATH = /^\/api\/tasks\/([^/]+)\/spec$/;
export const REVIEW_RUNS_PATH = /^\/api\/tasks\/([^/]+)\/review-runs$/;
const VIEW_PATH = /^\/api\/views\/([^/]+?)(\/structure)?$/;

/** The first row whose method and path match answers. */
const ROUTES: ReadonlyArray<readonly ['PUT' | 'POST', RegExp, WriteHandler]> = [
  ['PUT', SPEC_PATH, putSpec],
  ['PUT', VIEW_PATH, putView],
  ['PUT', /^/, ({ res }) => send(res, 405, { error: 'PUT is only for /api/views/<app> and /api/tasks/<id>/spec' })],

  ['POST', /^\/api\/leases\/(acquire|renew|release)$/, writeLease],
  ['POST', REVIEW_RUNS_PATH, addReviewRun],
  ['POST', /^\/api\/tasks\/([^/]+)\/live$/, updateLive],
  ['POST', /^\/api\/tasks\/([^/]+)\/items\/([^/]+)$/, writeItem],
  ['POST', VIEW_PATH, putView],
  ['POST', /^\/api\/ideas\/([^/]+)$/, createIdea],
  ['POST', /^\/api\/ideas\/([^/]+)\/([^/]+)$/, editIdea],
  ['POST', /^\/api\/ideas\/([^/]+)\/([^/]+)\/promote$/, ideaToCard],
  ['POST', /^\/api\/lessons\/([^/]+)$/, createLesson],
  ['POST', /^\/api\/lessons\/([^/]+)\/([^/]+)$/, editLesson],
  ['POST', /^\/api\/lessons\/([^/]+)\/([^/]+)\/promote-guardrail$/, lessonToGuardrail],
  ['POST', /^\/api\/backup\/now$/, runBackup],
  ['POST', /^\/api\/fleet\/heartbeat$/, beatFleet],
  ['POST', /^\/api\/captain\/lease\/check$/, checkCaptainLease],
  ['POST', /^\/api\/captain\/lease(\/release)?$/, writeCaptainLease],
  ['POST', /^\/api\/captain\/chat$/, postChat],
  ['POST', /^\/api\/tasks$/, createCard],
  ['POST', /^\/api\/asks\/preview$/, previewAsk], // before the card row: "preview" is no card id
  ['POST', /^\/api\/asks\/([^/]+)$/, addAsk],
  ['POST', /^\/api\/tasks\/([^/]+)\/messages$/, addMessage],
  ['POST', /^\/api\/tasks\/([^/]+)\/reset-attempts$/, resetCardAttempts],
  ['POST', /^\/api\/jobs\/([^/]+)\/outcome$/, addJobOutcome],
  ['POST', /^\/api\/tasks\/([^/]+)\/(outcome|outcome-or-fail)$/, recordCardOutcome],
  ['POST', /^\/api\/tasks\/([^/]+)\/spec\/(review|block|unblock)$/, stepSpec],
  ['POST', /^\/api\/tasks\/([^/]+)\/claim$/, claimCard],
  ['POST', /^\/api\/tasks\/([^/]+)\/release$/, releaseCard],
  ['POST', /^\/api\/tasks\/([^/]+)\/finish$/, finishCard],
  ['POST', SPEC_PATH, ({ res }) => send(res, 405, { error: 'POST is not allowed on a spec: GET reads it, PUT stores a new version' })],
  ['POST', /^\/api\/tasks\/([^/]+)$/, patchCard],
  ['POST', /^\/api\/nodes$/, createGoal],
  ['POST', /^\/api\/nodes\/([^/]+)\/milestones$/, createMilestone],
  ['POST', /^\/api\/nodes\/([^/]+)$/, editNode],
];

export async function taskWrites(req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: string, body: Body) {
  const p = url.pathname;
  for (const [method, path, handler] of ROUTES) {
    const m = method === req.method ? path.exec(p) : null;
    if (m) return handler({ req, res, actor, body }, m);
  }
  // Card alarms match their own paths (src/lib/alarm-routes.ts); no row above takes one of them.
  const alarm = alarmWrite('POST', p, body, actor, alarmCtx, runOf(req));
  if (alarm) return send(res, alarm.status, alarm.body);
  return send(res, 404, { error: 'not found' });
}
