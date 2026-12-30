// Every PUT and POST past the login and decision routes: the guards each write passes, in order, then its handler.
import http from 'node:http';
import { type Body } from '../lib/bodies.ts';
import { REVIEW_RUN_MAX_BODY } from '../lib/review-runs.ts';
import { runFence } from '../lib/run-fence.ts';
import { goalOf, isTaskId } from '../lib/schema.ts';
import { SPEC_MAX_BODY } from '../lib/specs.ts';
import { isHumanActor } from '../lib/team.ts';
import { extractTokenTarget, requireBoardHuman, tokenCardScope, tokenProjectScope } from './access.ts';
import { cancelDelegate, startDelegate } from './delegate-writes.ts';
import { MAX_BODY, originOk, readJson, send } from './http.ts';
import { board } from './runtime.ts';
import { REVIEW_RUNS_PATH, SPEC_PATH, taskWrites } from './task-writes.ts';
import { addEvidence, createProject, createTeamToken, decideProject, decideSync, requestSync, revokeToken } from './team-writes.ts';
import { type WriteRequest } from './write-request.ts';

const trimmed = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** The card and project a write goes to: named by the path, or by the exact body field its route writes to. */
function writeTarget(p: string, body: Body): { card: string; project: string } {
  if (p === '/api/projects') return { card: '', project: trimmed(body.id) };
  if (p === '/api/tasks') return { card: '', project: trimmed(body.goal) };
  // addGoal uses `id`, addMilestone uses `goal` (or `id` prefix `<goal>.m1`).
  if (p === '/api/nodes') return { card: '', project: trimmed(body.goal) || goalOf(trimmed(body.id)) };
  if (/^\/api\/leases\/(?:acquire|renew|release)$/.test(p)) {
    const card = body.kind === 'card' ? trimmed(body.key) : '';
    return { card, project: isTaskId(card) ? goalOf(card) : '' };
  }
  const { cardId = '', projectId = '' } = extractTokenTarget(p);
  return { card: cardId, project: projectId };
}
/** The scope a team token's write falls outside of, as the refusal names it; '' when it may go on. */
function outOfScope(req: http.IncomingMessage, p: string, body: Body): string {
  const card = tokenCardScope.get(req), project = tokenProjectScope.get(req);
  if (!card && !project) return '';
  const target = writeTarget(p, body);
  if (card && target.card !== card) return `card ${card}`;
  return project && target.project !== project ? `project ${project}` : '';
}

export async function writeRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: string) {
  const p = url.pathname;
  if (!originOk(req)) return send(res, 403, { error: 'cross-origin write refused' });
  // PUT /spec takes a spec up to 256 KB, which JSON escapes can blow up to ~1.5 MiB: its own raw limit, checked first.
  const specPut = req.method === 'PUT' && SPEC_PATH.test(p);
  // POST /review-runs takes an answer up to 256 KB: the same 2 MiB raw limit, for this route only.
  const reviewRun = req.method === 'POST' && REVIEW_RUNS_PATH.test(p);
  const body = await readJson(req, specPut ? SPEC_MAX_BODY : reviewRun ? REVIEW_RUN_MAX_BODY : MAX_BODY, specPut || reviewRun);
  if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have been logged out mid-body
  const outside = outOfScope(req, p, body);
  if (outside) return send(res, 403, { error: `token is scoped strictly to ${outside}`, rule: 'auth', reason: 'scope-denied' });
  // Run fencing (lib/run-fence.ts): a card write naming a run other than the card's is refused before any route runs.
  const fenced = runFence(req, p, (id) => board.tasks.find((t) => t.id === id));
  if (fenced) return send(res, 409, fenced);

  if (req.method !== 'POST') return taskWrites(req, res, url, actor, body);
  const w: WriteRequest = { req, res, actor, body };
  if (p === '/api/team/tokens') return createTeamToken(w);
  const token = /^\/api\/team\/tokens\/([0-9a-f]{8})\/revoke$/.exec(p);
  if (token) return revokeToken(w, token);
  if (p === '/api/projects') return createProject(w);
  const project = /^\/api\/projects\/([^/]+)\/(approve|archive)$/.exec(p);
  if (project) return decideProject(w, project);
  const evidence = /^\/api\/tasks\/([^/]+)\/evidence$/.exec(p);
  if (evidence) return addEvidence(w, evidence);
  if (p === '/api/slack/syncs') return requestSync(w);
  const sync = /^\/api\/slack\/syncs\/(syn_[0-9a-f]{8})\/(accept|stop)$/.exec(p);
  if (sync) return decideSync(w, sync);
  const delegate = /^\/api\/tasks\/([^/]+)\/delegate$/.exec(p);
  if (delegate) return startDelegate(w, delegate);
  const cancel = /^\/api\/delegates\/(del_[0-9a-f]{12})\/cancel$/.exec(p);
  if (cancel) return cancelDelegate(w, cancel);
  return taskWrites(req, res, url, actor, body);
}
