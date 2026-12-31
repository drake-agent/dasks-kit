// Writes to a project's own pages and tree: its view, ideas, lessons, goals and milestones.
import { parseNodePatch } from '../lib/bodies.ts';
import { addIdea, promoteIdea, updateIdea } from '../lib/ideas.ts';
import { addLesson, promoteLessonToGuardrail, updateLesson } from '../lib/lessons.ts';
import { milestoneCriteriaCheck } from '../lib/milestones.ts';
import { addGoal, addMilestone } from '../lib/node-add.ts';
import { writeView } from '../lib/views.ts';
import { updateNode } from '../lib/write.ts';
import { bool } from './access.ts';
import { publicTask } from './card-view.ts';
import { safeDecode, send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { cfg, reloadAfterWrite, ROOT, tokenOwnerMember } from './runtime.ts';
import { versioned, type WriteRequest } from './write-request.ts';

/** PUT (or POST, for clients that only POST) /api/views/<app>: the whole view {title?, tagline?, structure?, widgets},
 *  optional expected_version. /api/views/<app>/structure {structure, expected_version?} changes only the structure. */
export function putView({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]), structureOnly = !!m[2];
  const { expectedVersion, fields } = versioned(body);
  if (structureOnly && Object.keys(fields).some((k) => k !== 'structure')) return send(res, 400, { error: 'structure takes {structure, expected_version?}' });
  const out = writeView(ROOT, app, fields, actor, { expectedVersion, structureOnly });
  reloadAfterWrite();
  return send(res, 200, { ...out, url: `/p/${app}` });
}

// ---------- ideas ----------
export function createIdea({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  const { expectedVersion, fields } = versioned(body);
  if (expectedVersion !== undefined) return send(res, 400, { error: 'adding an idea takes no expected_version' });
  const idea = addIdea(ROOT, app, fields, actor);
  reloadAfterWrite();
  return send(res, 201, idea);
}
export function editIdea({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  const { expectedVersion, fields } = versioned(body);
  const idea = updateIdea(ROOT, app, safeDecode(m[2]), fields, actor, { expectedVersion });
  reloadAfterWrite();
  return send(res, 200, idea);
}
/** POST /api/ideas/<app>/<id>/promote: the idea becomes a card. */
export function ideaToCard({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  const { expectedVersion, fields } = versioned(body);
  const out = promoteIdea(ROOT, app, safeDecode(m[2]), fields, actor, { expectedVersion });
  reloadAfterWrite();
  return send(res, 201, { ...out, task: publicTask(out.task) });
}

// ---------- lessons ----------
export function createLesson({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  const { expectedVersion, fields } = versioned(body);
  if (expectedVersion !== undefined) return send(res, 400, { error: 'adding a lesson takes no expected_version' });
  const lesson = addLesson(ROOT, app, fields, actor);
  reloadAfterWrite();
  return send(res, 201, lesson);
}
export function editLesson({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  const { expectedVersion, fields } = versioned(body);
  const lesson = updateLesson(ROOT, app, safeDecode(m[2]), fields, actor, { expectedVersion });
  reloadAfterWrite();
  return send(res, 200, lesson);
}
/** POST /api/lessons/<app>/<id>/promote-guardrail: a deterministic lint/CI guardrail card made from the lesson. */
export function lessonToGuardrail({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const app = safeDecode(m[1]);
  versioned(body); // a malformed expected_version is refused here too; a good one is not compared
  const task = promoteLessonToGuardrail(ROOT, app, safeDecode(m[2]), actor, { owner: body.owner ? String(body.owner) : undefined });
  reloadAfterWrite();
  return send(res, 201, { task: publicTask(task) });
}

// ---------- goals and milestones (docs/api.md) ----------
/** POST /api/nodes: a new project (goal) with its first milestone. */
export function createGoal({ req, res, actor, body }: WriteRequest) {
  const out = addGoal(ROOT, body, actor, cfg.milestones.criteria, tokenOwnerMember.get(req));
  reloadAfterWrite();
  return send(res, 201, { ok: true, ...out });
}
export function createMilestone({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const out = addMilestone(ROOT, safeDecode(m[1]), body, actor, cfg.milestones.criteria);
  reloadAfterWrite();
  return send(res, 201, { ok: true, ...out });
}
export function editNode({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = safeDecode(m[1]);
  const { expected_title, if_missing, expected, patch } = parseNodePatch(body);
  let criteria_warnings: string[] = [];
  updateNode(ROOT, id, patch, actor, { expectedTitle: expected_title, ifMissing: bool(if_missing), expected,
    onMilestone: (before, after, sent) => { criteria_warnings = milestoneCriteriaCheck(cfg.milestones.criteria, id, before, after, sent); } });
  reloadAfterWrite();
  return send(res, 200, pageReply('POST /api/nodes/:id', { ok: true, ...(criteria_warnings.length ? { criteria_warnings } : {}) }));
}
