// Reads of a project's own records: the projects themselves, their page views, ideas, lessons and milestones.
import { IDEA_STATUSES, ideaSummaries, readIdeaActivity, readIdeas } from '../lib/ideas.ts';
import { DEFAULT_RELEVANT, LESSON_STATUSES, lessonFiles, lessonSummaries, MAX_TASK_FILES, readLessons, relevantLessons } from '../lib/lessons.ts';
import { milestonesView } from '../lib/milestones.ts';
import { listProjects } from '../lib/projects.ts';
import { rollup } from '../lib/rollup.ts';
import { readView, readViewActivity, viewSummaries } from '../lib/views.ts';
import { send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { knownGoals, listParam, projectOf, type ReadRequest, statusParam } from './read-request.ts';
import { board, cfg, ROOT, TEAM_MODE } from './runtime.ts';

export const getProjects = ({ res }: ReadRequest) => send(res, 200, { team_mode: TEAM_MODE, owners: cfg.team.owners, projects: listProjects(ROOT, cfg.team) });

export const getViews = ({ res }: ReadRequest) => send(res, 200, viewSummaries(ROOT, board));
export function getView({ res }: ReadRequest, m: RegExpExecArray) {
  const app = projectOf(m[1]);
  return send(res, 200, pageReply('GET /api/views/:app', { ...readView(ROOT, app), url: `/p/${app}`, activity: readViewActivity(ROOT, app, 10) }));
}

export const getIdeaSummaries = ({ res }: ReadRequest) => send(res, 200, ideaSummaries(ROOT, board));
export function getIdeas({ res, url }: ReadRequest, m: RegExpExecArray) {
  const app = projectOf(m[1]), want = statusParam(url.searchParams, IDEA_STATUSES);
  const f = readIdeas(ROOT, app);
  return send(res, 200, pageReply('GET /api/ideas/:app', { ...f, ideas: want ? f.ideas.filter((i) => want.includes(i.status)) : f.ideas, url: `/p/${app}`, activity: readIdeaActivity(ROOT, app, 10) }));
}

export const getLessonSummaries = ({ res }: ReadRequest) => send(res, 200, lessonSummaries(ROOT, board));
/** ?files=a,b and/or ?limit=N: the relevant live lessons (closest files first), as a task read gets them. */
export function getLessons({ res, url }: ReadRequest, m: RegExpExecArray) {
  const app = projectOf(m[1]), want = statusParam(url.searchParams, LESSON_STATUSES);
  const all = readLessons(ROOT, app), files = url.searchParams.get('files'), limit = url.searchParams.get('limit');
  // status filters before ranking, so `limit` counts only lessons of the asked status
  const asked = want ? { ...all, lessons: all.lessons.filter((l) => want.includes(l.status)) } : all;
  if (files === null && limit === null) return send(res, 200, asked);
  const n = limit === null ? DEFAULT_RELEVANT : Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 50) return send(res, 400, { error: 'limit must be 1..50' });
  return send(res, 200, { ...all, lessons: relevantLessons(asked, lessonFiles(files ?? '', MAX_TASK_FILES), n) });
}

export function getMilestones({ res, url }: ReadRequest) {
  knownGoals(url.searchParams);
  const want = listParam(url.searchParams, 'goal');
  return send(res, 200, milestonesView(board, rollup(board), cfg.milestones.criteria, new Date(), want?.length ? want : undefined));
}
