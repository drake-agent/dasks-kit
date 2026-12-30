import path from 'node:path';
import { type Issue, type Board, type Task } from './schema.ts';
import { HttpError, createTask, isoLocal } from './write.ts';
import { projectIds } from './views.ts';
import * as boardFiles from './board-files.ts';

import { type Idea, type IdeaFile, ideaErrors, filesFor, locked, findIdea, type IdeaOpts } from './idea-store.ts';
import { type Fields, fieldsOf, messageOf, parseJson } from './unknown.ts';
export {
  IDEA_STATUSES, type IdeaStatus, IDEA_ID_RE, MAX_IDEAS, MAX_IDEAS_BYTES, IDEA_TEXT, type Idea, type IdeaFile,
  ideasRelPath, ideaErrors, readIdeas, readIdeaActivity, ideaSummaries, ideasArchiveRelPath, type IdeaOpts, addIdea,
  updateIdea,
} from './idea-store.ts';

/** Turn an open idea into a task. The task gets the idea's titles and note, and `idea: <id>`; the idea becomes
 *  promoted with promoted_task_id. Both files, both activity logs: one commit. Returns both. */
export function promoteIdea(root: string, app: string, id: string, input: Record<string, unknown>, actor: string, opts: IdeaOpts = {}): { idea: Idea; task: Task } {
  const allowed = ['title', 'title_ko', 'title_en', 'milestone', 'kind', 'priority', 'lane', 'owner', 'body'];
  const bad = Object.keys(input).filter((k) => !allowed.includes(k));
  if (bad.length) throw new HttpError(400, `unknown field(s): ${bad.join(', ')} (promote takes ${allowed.join(', ')}, expected_version)`);
  for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== null && typeof v !== 'string') throw new HttpError(400, `${k} must be a string`);
  return locked(root, app, actor, (f) => {
    const cur = findIdea(f, id, opts.expectedVersion);
    if (cur.status !== 'open') throw new HttpError(409, `idea ${id} is ${cur.status}${cur.promoted_task_id ? ` (task ${cur.promoted_task_id})` : ''}`, { status: cur.status, promoted_task_id: cur.promoted_task_id ?? '' });
    const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
    const noteLines = [cur.note || cur.note_ko || cur.note_en, cur.source ? `Source: ${cur.source}` : '', `Idea: ${id} (added by ${cur.added_by})`].filter(Boolean);
    const at = isoLocal(opts.now);
    let promoted: Idea | undefined;
    const task = createTask(root, {
      // The idea's translations only come along when the task keeps the idea's title.
      goal: app, title: s('title') || cur.title,
      title_ko: s('title_ko') ?? (!s('title') || s('title') === cur.title ? cur.title_ko : undefined),
      title_en: s('title_en') ?? (!s('title') || s('title') === cur.title ? cur.title_en : undefined),
      milestone: s('milestone'), kind: s('kind'), priority: s('priority'), lane: s('lane'), owner: s('owner'), status: 'todo',
      body: s('body') ?? `\n## Context\n${noteLines.map((l) => `- ${l}`).join('\n')}\n`,
    }, actor, opts.now ?? new Date(), {
      idea: id, note: `from idea ${id}`,
      extraFiles: (t) => {
        promoted = { ...cur, status: 'promoted', promoted_task_id: t.id, promoted_at: at, promoted_by: actor, version: cur.version + 1, updated: at, updated_by: actor };
        const file: IdeaFile = { app, version: f.version + 1, updated: at, updated_by: actor, ideas: f.ideas.map((i) => (i.id === id ? promoted! : i)) };
        return filesFor(root, app, file, { at, actor, action: 'promote', note: `${id} -> ${t.id}` });
      },
    });
    return { idea: promoted!, task };
  });
}

/** For `dasks check`: like views, idea problems are warnings (only the API writes these files). */
export function checkIdeas(root: string, b: Board): Issue[] {
  const dir = path.join(root, 'data', 'ideas');
  const out: Issue[] = [];
  let files: string[] = [];
  try { files = boardFiles.readdirSync(dir); } catch { return out; }
  const projects = projectIds(b);
  const taskIds = new Set(b.tasks.map((t) => t.id));
  for (const f of files.sort()) {
    if (f.startsWith('.') || f === 'archive') continue;
    const file = `data/ideas/${f}`;
    const app = f.replace(/\.json$/, '');
    if (!f.endsWith('.json') || !projects.includes(app)) { out.push({ file, message: `unexpected file (want <project>.json, projects: ${projects.join(', ')})` }); continue; }
    let o: Fields;
    try { o = fieldsOf(parseJson(boardFiles.readFileSync(path.join(dir, f), 'utf8'))); } catch (e) { out.push({ file, message: `parse error: ${messageOf(e)}` }); continue; }
    if (!Array.isArray(o.ideas)) { out.push({ file, message: 'no ideas list' }); continue; }
    const seen = new Set<unknown>();
    for (const item of o.ideas) {
      for (const m of ideaErrors(item, app)) out.push({ file, message: m });
      const i = fieldsOf(item);
      if (seen.has(i.id)) out.push({ file, message: `duplicate idea id "${i.id}"` });
      seen.add(i.id);
      if (i.promoted_task_id && !taskIds.has(String(i.promoted_task_id))) out.push({ file, message: `${i.id}: promoted task ${i.promoted_task_id} does not exist` });
    }
  }
  return out;
}
