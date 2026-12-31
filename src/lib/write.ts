// Creates cards and edits goals, milestones and the north star; also the one import of every board write: an existing card's
// update (card-update.ts), the lock and the commit (write-commit.ts), the card's fields (task-fields.ts).
import path from 'node:path';
import YAML from 'yaml';
import * as boardFiles from './board-files.ts';
import { unblockedFiles } from './card-update.ts';
import { isValidDate } from './check.ts';
import { type Activity, activityContent, activityRelPath, applyContext, type Context, contextErrors, contextExempt } from './collab.ts';
import { type IntakeConfig } from './config.ts';
import { addIdea, type Idea, readIdeas } from './idea-store.ts';
import { loadBoard, loadGoals, namesUnder } from './load.ts';
import { newPrLog } from './pr-links.ts';
import { cleanProfileInput } from './profile.ts';
import {
  ALL_STATUSES, goalIdsOf, goalOf, isClosedStatus, isMilestoneId, isTaskId, MILESTONE_STATUSES, NORTHSTAR_ID,
  SPEC_TASK_FIELDS, type Task, TASK_ALL_FIELDS,
} from './schema.ts';
import { newClaimHistory } from './spec-facts.ts';
import {
  assertNoForgedUserNote, capField, cleanTitle, FIELD_CAPS, isGoal, normDeps, projectField, readTask, serializeTask, slugify,
  str, taskRelPath, titleSlug, titleWarnings, validateOrThrow,
} from './task-fields.ts';
import { isHumanActor, isTeamMode } from './team.ts';
import { assertTransition } from './transitions.ts';
import { gateCard, versionRows, type VersionStatus, versionStatus, versionTarget } from './version-mode.ts';
import { commitFiles, gate, HttpError, isoLocal, oneLine, safeAbs, withRepoLock } from './write-commit.ts';
import { fieldsOf, messageOf, statusOf } from './unknown.ts';
export { updateTask } from './card-update.ts';
export {
  HttpError, isoLocal, sanitizeActor, breakIfOwner, pidAlive, gate, withRepoLock, clearStaleIndexLock, gitCommonDir,
  withDirLock, recoverJournal, corruptJournals, corruptJournalHelp, recoverRepo, GIT_TIMEOUT_MS, GIT_BOUND,
  gitTimeoutNamed, git, lastCommitted, committedSinceReload, isOwnEcho, journalPath, commitFiles, safeAbs, atomicWrite,
  fsyncDir,
} from './write-commit.ts';
export {
  taskRelPath, serializeTask, type TaskPatch, type UpdateOpts, boardIndex, isGoal, cleanTitle, TITLE_SOFT_MAX,
  titleWarnings, I18N_ONLY, readTask, notesArchiveRelPath, normSummary, normDeps, userNoteCount, appendNote, slugify,
} from './task-fields.ts';

export interface NewTask { [k: string]: unknown }

export interface CreateOpts {
  context?: Context; exempt?: string[];
  /** Filled with human-readable warnings (title rule). */
  warnings?: string[];
  /** The idea this task is promoted from (stored as `idea`), and more files to commit in the same commit (the ideas file). */
  idea?: string;
  extraFiles?: (t: Task) => { rel: string; content: string }[];
  /** Extra words for the commit message. */
  note?: string;
  /** Out: set true when the create was a retry of a recent identical create and the stored task came back. */
  replayed?: boolean;
  /** The intake brake (config `intake`; the server passes it). Without it nothing is limited. */
  intake?: IntakeConfig;
  /** Skip the near-duplicate check (never the limit). */
  force?: boolean;
}

/** A create the intake limit turned into an idea (202): nothing but the idea was written. */
export interface IntakeIdea { intake: 'idea'; goal: string; open_todo: number; limit: number; idea: Idea }

/** Title as compared for a near-duplicate: NFKC, lowercase, each run of non-letters/digits one space, trimmed. */
export const normTitle = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The oldest open task of the goal that this title repeats (same normTitle, or id <goal>.t-<slug> / <slug>-N), or null.
 *  The id rule is off for a title with no slug of its own (no a-z0-9: every such title shares the `task` fallback). An id
 *  made from its card's own title slug counts only when the whole slugs match: 'Phase' does not repeat 'Phase 2'
 *  (t-phase-2), and two long titles that share their first 40 slug characters are two cards. */
export function nearDuplicate(tasks: Pick<Task, 'id' | 'goal' | 'status' | 'title' | 'created'>[], goal: string, title: string): string | null {
  const key = normTitle(title), slug = titleSlug(title), whole = titleSlug(title, false), base = `${goal}.t-${slug}`;
  const slugRe = new RegExp(`^${base.replace(/\./g, '\\.')}(?:-\\d+)?$`); // ids are [a-z0-9.-] only
  const idRepeats = (t: Pick<Task, 'id' | 'title'>) => {
    if (slug === '' || !slugRe.test(t.id)) return false;
    const tt = String(t.title ?? ''), own = titleSlug(tt);
    // The id is the open card's own title slug (with -N): then the whole slugs decide; else the id alone does.
    const ownId = own !== '' && new RegExp(`^${own}(?:-\\d+)?$`).test(t.id.slice(goal.length + 3));
    return !ownId || titleSlug(tt, false) === whole;
  };
  // A title with no letters or digits at all ("🔔") has no normalized form: only the same title, exactly, repeats it.
  const exact = key === '' ? title.normalize('NFKC').trim() : '';
  const hits = tasks.filter((t) => t.goal === goal && !isClosedStatus(t.status)
    && ((key !== '' && normTitle(String(t.title ?? '')) === key) || (exact !== '' && String(t.title ?? '').normalize('NFKC').trim() === exact) || idRepeats(t)));
  hits.sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')) || a.id.localeCompare(b.id));
  return hits[0]?.id ?? null;
}

/** The goal's todo limit (goal_limits wins over todo_limit); 0 = off. */
export const intakeLimit = (cfg: IntakeConfig, goal: string): number => (Object.hasOwn(cfg.goal_limits, goal) ? cfg.goal_limits[goal] : cfg.todo_limit);

/** Every task of one goal as its files are now (under the lock); unparseable files are skipped, one that cannot be read is a 503. */
function goalTasks(root: string, goal: string): Task[] {
  const names = namesUnder(root, path.join('data', 'tasks', goal));
  const out: Task[] = [];
  for (const n of names) {
    if (!n.endsWith('.md')) continue;
    try { out.push(readTask(root, `${goal}.${n.slice(0, -3)}`)); } catch (e) { if (statusOf(e) === 503) throw e; /* not a task: never counted */ }
  }
  return out;
}

const stamp = (d: Date) => isoLocal(d).slice(0, 16).replace('T', ' ');

/** Over the limit: the create lands as an idea of the goal (a retry within CREATE_REPLAY_MS gets the same idea back). */
function intakeIdea(root: string, input: NewTask, actor: string, goal: string, n: number, limit: number, now: Date): IntakeIdea {
  const full = oneLine(String(input.title ?? '') || str(input.title_ko), Infinity);
  const title = oneLine(full, 120);
  const source = `intake-limit: ${actor}`;
  const body = typeof input.body === 'string' ? input.body : '';
  const ROOM = 'promote it when there is room';
  const note = oneLine(`intake limit: ${goal} has ${n} todo (limit ${limit}); created by ${actor} ${stamp(now)}; ${ROOM} ${body.slice(0, 500)}`, 600);
  const tail = (s: string) => { const k = s.indexOf(ROOM); return k < 0 ? null : s.slice(k + ROOM.length); };
  // A retry: same source, the same whole title (a title cut to 120 never matches, so two long titles that share
  // their first 120 characters both land) and the same body excerpt, within the replay window.
  const prev = full === title ? readIdeas(root, goal).ideas.find((i) => {
    const age = now.getTime() - Date.parse(i.added_at);
    return i.status === 'open' && i.source === source && i.title === title && tail(i.note) === tail(note) && age >= 0 && age <= CREATE_REPLAY_MS;
  }) : undefined;
  // The English title too (the idea id is made from it; a Korean-only title would give `<goal>.i-task`).
  const en = oneLine(str(input.title_en) || (str(input.title_ko) ? String(input.title ?? '') : ''), 120);
  const idea = prev ?? addIdea(root, goal, { title, ...(en && en !== title ? { title_en: en } : {}), note, source }, actor, { now });
  return { intake: 'idea', goal, open_todo: n, limit, idea };
}

/** A create equal to one made this recently (goal, title, body) returns that task: a client retry after a timeout. */
export const CREATE_REPLAY_MS = 15 * 60_000;

/** The body as compared for a replay: the file stores it as "\n" + body + "\n" (serializeTask). */
const bodyKey = (b: string) => b.replace(/^[\r\n]+|[\r\n]+$/g, '');

/** Under the repo lock: the task this create repeats, if any. Explicit id: that id
 *  only; else the base id and each existing `<base>-N`, lowest first. */
function findReplay(root: string, base: string, explicit: boolean, goal: string, title: string, body: string, now: Date, project = ''): Task | null {
  const key = bodyKey(body);
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!boardFiles.existsSync(path.join(root, taskRelPath(id)))) return null;
    let t: Task | null = null;
    try { t = readTask(root, id); } catch (e) { if (statusOf(e) === 503) throw e; /* unparseable: never a replay target */ }
    // A finished card is not the create the client is retrying: cancelling a card and filing it again makes a new one.
    if (t && !isClosedStatus(t.status) && t.goal === goal && t.title === title && bodyKey(t.body ?? '') === key && (t.project ?? '') === project) {
      const age = now.getTime() - Date.parse(t.created);
      if (age >= 0 && age <= CREATE_REPLAY_MS) return t;
    }
    if (explicit) return null;
  }
}

/** The default when a client does not pick a milestone: the goal's version target, else its first active milestone, else its first. */
function defaultMilestone(root: string, goal: string): string {
  const g = loadGoals(root).goals.find((g) => g.id === goal);
  return (g && versionTarget(g)) || (g?.milestones.find((m) => m.status === 'active') ?? g?.milestones[0])?.id || '';
}

export function createTask(root: string, input: NewTask, actor: string, now = new Date(), copts: CreateOpts = {}): Task {
  const out = createTaskOrIdea(root, input, actor, now, copts);
  if ('intake' in out) throw new HttpError(500, 'create was turned into an idea where a task was expected');
  return out;
}

/** createTask with the intake brake: a task, or (with copts.intake, over the goal's limit) the idea it became. */
export function createTaskOrIdea(root: string, input: NewTask, actor: string, now = new Date(), copts: CreateOpts = {}): Task | IntakeIdea {
  if (input.lane === 'failed-terminal') throw new HttpError(409, 'only the retry cap moves a card to the failed-terminal lane', { rule: 'retry-cap' });
  const goal = String(input.goal ?? '');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new HttpError(400, 'title is required');
  for (const k of Object.keys(FIELD_CAPS)) if (typeof input[k] === 'string') capField(k, k === 'title' ? title : input[k] as string);
  copts.warnings?.push(...titleWarnings(input));
  const project = projectField(input.project);
  const serverOnly = (SPEC_TASK_FIELDS as readonly string[]).filter((k) => Object.hasOwn(input, k));
  if (serverOnly.length) throw new HttpError(400, `field(s) ${serverOnly.join(', ')} are set by the board (spec routes), not on create`);
  return withRepoLock(root, () => {
    // Goals are data-driven (data/goals/*.yaml): checked against the files as they are now, under the lock.
    if (!isGoal(root, goal)) throw new HttpError(400, `unknown goal "${goal}" (goals: ${goalIdsOf(loadGoals(root)).join(', ')})`);
    const explicit = typeof input.id === 'string' && input.id ? input.id : '';
    let id = explicit || `${goal}.t-${slugify(title)}`;
    if (!isTaskId(id) || goalOf(id) !== goal) throw new HttpError(400, `bad task id "${id}" (want ${goal}.t-<slug>)`);
    // A retry of a create seen moments ago (the client timed out) gets the first task back: no write or commit. Idea promotion never replays (its idea file must still be written).
    if (!copts.idea && !copts.extraFiles) {
      let body = typeof input.body === 'string' ? input.body : '';
      if (copts.context) body = applyContext(body, copts.context, str(input.pr_summary));
      const hit = findReplay(root, id, !!explicit, goal, title, body, now, project);
      if (hit) { copts.replayed = true; return hit; }
    }
    if (!explicit) { let n = 2; const base = id; while (boardFiles.existsSync(path.join(root, taskRelPath(id)))) id = `${base}-${n++}`; }
    else if (boardFiles.existsSync(path.join(root, taskRelPath(id)))) throw new HttpError(409, `task "${id}" already exists`);
    const ts = isoLocal(now);
    const t: Task = {
      id, title, goal,
      milestone: str(input.milestone) || defaultMilestone(root, goal), owner: str(input.owner) || actor, lane: (str(input.lane) || 'none') as Task['lane'],
      kind: (str(input.kind) || 'impl') as Task['kind'], status: (str(input.status) || 'todo') as Task['status'], priority: str(input.priority) || 'p2',
      pr: str(input.pr), pr_summary: str(input.pr_summary), result: str(input.result), needs_user: str(input.needs_user),
      approvals: str(input.approvals) || 'none', created: ts, updated: ts,
      title_ko: cleanTitle(str(input.title_ko), 'title_ko'), title_en: cleanTitle(str(input.title_en), 'title_en'), idea: copts.idea ?? '', depends_on: normDeps(input.depends_on), secrets: normDeps(input.secrets), project,
      started_by: str(input.started_by) || (isHumanActor(actor) ? 'user' : 'bot'),
      body: typeof input.body === 'string' ? input.body : '',
      file: taskRelPath(id), bytes: 0, __present: [...TASK_ALL_FIELDS],
    };
    if (t.status === 'doing') t.started_at = ts;
    if (copts.context) t.body = applyContext(t.body, copts.context, t.pr_summary);
    if (t.status === 'blocked-on-user' && !t.needs_user.trim() && copts.context?.do) t.needs_user = copts.context.do;
    t.version = '1';
    gate(root, id, actor, copts.warnings, () => assertTransition(null, t, { humanDone: isHumanActor(actor) }));
    assertNoForgedUserNote(actor, '', t.body);
    validateOrThrow(t, root);
    if (copts.context || !contextExempt(actor, copts.exempt)) {
      const ce = contextErrors(t);
      if (ce.length) throw new HttpError(400, ce.join('; '), { rule: 'context' });
    }
    // Intake brake, after the replay check: near-duplicate (409), then the goal's todo
    // limit (the create becomes an idea). Exempt actors and idea promotion (a deliberate create) skip both. The limit
    // counts todo cards, so it holds only a create that lands in todo (a card filed straight into review is written).
    const ik = copts.intake;
    const exemptHuman = ik?.exempt_actors.includes('user') && isHumanActor(actor);
    if (ik && !copts.idea && !copts.extraFiles && !ik.exempt_actors.includes(actor) && !exemptHuman) {
      const mine = goalTasks(root, goal);
      if (ik.dup_check && !copts.force) {
        const dup = nearDuplicate(mine, goal, title);
        if (dup) throw new HttpError(409, `near-duplicate of ${dup}`, { rule: 'near-duplicate', existing: dup });
      }
      const limit = intakeLimit(ik, goal), n = mine.filter((x) => x.status === 'todo').length;
      // A rethink card (first body line `rethink: <card>`, naming a card of this goal) takes over a card blocked at the
      // review limit, so it adds no work; as an idea it would leave that card's PR waiting while PR-first holds the todo.
      const replaces = /^rethink:[ \t]*(\S+)[ \t]*(?:\n|$)/.exec(String(t.body ?? '').trimStart())?.[1];
      const isRethink = !!replaces && mine.some((x) => x.id === replaces);
      if (t.status === 'todo' && limit > 0 && n >= limit && !isRethink) return intakeIdea(root, input, actor, goal, n, limit, now);
    }
    const entry: Activity = { at: ts, actor, action: 'create', to: t.status, ...(copts.idea ? { note: `from idea ${copts.idea}` } : {}) };
    commitFiles(root, [
      { rel: t.file, content: serializeTask(t) },
      { rel: activityRelPath(id), content: activityContent(root, id, entry) },
      ...(copts.extraFiles ? copts.extraFiles(t) : []),
      newPrLog(t),
      newClaimHistory(id), // a complete, empty claim history (lib/spec-state.ts)
      ...unblockedFiles(root, null, t, actor, now),
    ], `${actor}: create ${id} (${t.status})${copts.note ? ` ${copts.note}` : ''}`);
    return readTask(root, id);
  });
}

// ---------- goals / milestones / north star ----------
const NODE_EDITABLE: Record<string, string[]> = {
  northstar: ['title', 'title_ko', 'title_en', 'why', 'horizon'],
  goal: ['title', 'title_ko', 'title_en', 'why', 'owner', 'repo', 'profile', 'version_target'],
  milestone: ['title', 'title_ko', 'title_en', 'status', 'due', 'done_criteria'],
};

export interface NodeOpts {
  /** Refuse (409) unless the node's title is still this one (a translation of an older title must not land). */
  expectedTitle?: string;
  /** Refuse (409) a title_ko / title_en that is already set (fill only what is missing). */
  ifMissing?: boolean;
  /** field -> the value the writer last saw (done_criteria: lines joined by "\n"); 409 if any changed meanwhile. */
  expected?: Record<string, string>;
  /** A milestone edit, before it is committed: the milestone as stored and as it will be, and whether done_criteria was
   *  sent. Throwing refuses the write (the server's milestone criteria check, src/lib/milestones.ts). */
  onMilestone?: (before: { status: string; done_criteria: unknown[] }, after: { status: string; done_criteria: unknown[] }, criteriaSent: boolean) => void;
}

/** The milestones of a goal file as its editable nodes. */
function milestoneNodes(doc: YAML.Document): YAML.YAMLMap[] {
  const list = doc.get('milestones');
  return YAML.isSeq(list) ? list.items.filter((it): it is YAML.YAMLMap => YAML.isMap(it)) : [];
}

export function updateNode(root: string, id: string, patch: Record<string, unknown>, actor: string, nopts: NodeOpts = {}): void {
  return withRepoLock(root, () => {
    let rel: string; let kind: 'northstar' | 'goal' | 'milestone';
    if (id === NORTHSTAR_ID) { rel = 'data/northstar.yaml'; kind = 'northstar'; }
    else if (isGoal(root, id)) { rel = `data/goals/${id}.yaml`; kind = 'goal'; }
    else if (isMilestoneId(id) && isGoal(root, goalOf(id))) { rel = `data/goals/${goalOf(id)}.yaml`; kind = 'milestone'; }
    else throw new HttpError(400, `bad node id "${id}" (tasks use /api/tasks/:id)`);
    const abs = safeAbs(root, rel);
    let doc: YAML.Document;
    try { doc = YAML.parseDocument(boardFiles.readFileSync(abs, 'utf8')); } catch { throw new HttpError(404, `no node "${id}"`); }
    let target: YAML.YAMLMap;
    if (kind === 'milestone') {
      const node = milestoneNodes(doc).find((it) => it.get('id') === id);
      if (!node) throw new HttpError(404, `no milestone "${id}"`);
      target = node;
    } else target = doc.contents as YAML.YAMLMap;
    const changed: string[] = [];
    const curTitle = String(target.get('title') ?? '');
    if (nopts.expectedTitle !== undefined && nopts.expectedTitle !== curTitle)
      throw new HttpError(409, `title of ${id} changed since (now "${curTitle}")`, { title: curTitle });
    for (const [k, want] of Object.entries(nopts.expected ?? {})) {
      const v = target.get(k);
      const now = v === undefined || v === null ? '' : YAML.isSeq(v) ? (v as YAML.YAMLSeq).toJSON().map(String).join('\n') : String(v);
      if (now !== String(want)) throw new HttpError(409, `${id}: ${k} changed since you read it`, { field: k, current: now });
    }
    const was = kind === 'milestone' ? fieldsOf(target.toJSON()) : null;
    if (nopts.ifMissing) for (const k of ['title_ko', 'title_en']) if (patch[k] !== undefined && target.get(k)) throw new HttpError(409, `${id} already has ${k}`, { [k]: String(target.get(k)) });
    for (const [k, v] of Object.entries(patch)) {
      if (!NODE_EDITABLE[kind].includes(k)) throw new HttpError(400, `field "${k}" is not editable on a ${kind}`);
      if (k === 'profile') {
        // The whole block is replaced; null removes it. as_of and by are the server's (lib/profile.ts).
        if (v === null) { if (target.has('profile')) { target.delete('profile'); changed.push('profile removed'); } continue; }
        let p;
        try { p = cleanProfileInput(v); } catch (e) { throw new HttpError(400, messageOf(e)); }
        target.set('profile', doc.createNode({ as_of: isoLocal(), by: actor, ...p }));
        changed.push('profile');
        continue;
      }
      if (k === 'version_target') {
        // Empty turns version mode off. Checked against the file under the lock.
        if (typeof v !== 'string') throw new HttpError(400, 'field "version_target" must be a string');
        const own = milestoneNodes(doc).some((it) => it.get('id') === v);
        if (v && !own) throw new HttpError(400, `version_target "${v}" is not a milestone of ${id}`);
        if (v) target.set(k, v); else target.delete(k);
        changed.push(`version_target -> ${v || 'none'}`);
        continue;
      }
      if (k === 'done_criteria') {
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new HttpError(400, 'done_criteria must be a list of strings');
        target.set(k, doc.createNode((v as string[]).map((x) => x.trim()).filter(Boolean)));
      } else {
        if (typeof v !== 'string') throw new HttpError(400, `field "${k}" must be a string`);
        if (k === 'status' && !(MILESTONE_STATUSES as readonly string[]).includes(v)) throw new HttpError(400, `bad milestone status "${v}"`);
        if (k === 'due' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, 'due must be YYYY-MM-DD or empty');
        if (k === 'title' && !v.trim()) throw new HttpError(400, 'title cannot be empty');
        if (k === 'title_ko' || k === 'title_en') {
          // Per-language display title: one line; empty removes it. The original `title` is never touched by these.
          const c = cleanTitle(v, k);
          if (c) target.set(k, c); else target.delete(k);
          changed.push(k);
          continue;
        }
        if (k === 'title' && v !== curTitle) for (const tk of ['title_ko', 'title_en']) if (patch[tk] === undefined) target.delete(tk); // stale translations go
        target.set(k, v);
      }
      changed.push(k === 'status' ? `status -> ${v}` : k);
    }
    // The commit skips the whole-board hook, so check the edited node against the same rules `dasks check` uses.
    const o = target.toJSON() as Record<string, unknown>;
    const bad = (m: string) => { throw new HttpError(400, `${id}: ${m}`); };
    const strOf = (k: string) => (o[k] === undefined || o[k] === null ? '' : String(o[k]));
    if (!strOf('title').trim()) bad('title is empty');
    if (kind === 'northstar') { for (const k of ['why', 'horizon']) if (!strOf(k).trim()) bad(`${k} is empty`); }
    if (kind === 'goal' && !strOf('owner').trim()) bad('owner is empty');
    if (kind === 'milestone') {
      if (!(MILESTONE_STATUSES as readonly string[]).includes(strOf('status'))) bad(`bad status "${strOf('status')}"`);
      if (strOf('due') && !isValidDate(strOf('due'))) bad(`bad due "${strOf('due')}" (a real date YYYY-MM-DD, or empty)`);
      if (o.done_criteria !== undefined && o.done_criteria !== null && !Array.isArray(o.done_criteria)) bad('done_criteria must be a list');
    }
    if (was && nopts.onMilestone) nopts.onMilestone({ status: String(was.status ?? ''), done_criteria: Array.isArray(was.done_criteria) ? was.done_criteria : [] },
      { status: strOf('status'), done_criteria: Array.isArray(o.done_criteria) ? o.done_criteria : [] }, Object.hasOwn(patch, 'done_criteria'));
    // Team mode: editing any approval-scoped field (`title`, `why`, `repo`) on a goal bumps version and demotes
    // an `official` project back to `proposed` so the Owner can re-approve the updated scope cleanly.
    if (kind === 'goal' && isTeamMode()) {
      const approvalScopedChanged = changed.some((c) => c === 'title' || c === 'why' || c === 'repo');
      if (approvalScopedChanged) {
        const curVer = Number(target.get('version') ?? 1);
        target.set('version', (Number.isInteger(curVer) && curVer >= 1 ? curVer : 1) + 1);
        if (String(target.get('lifecycle') ?? 'official') === 'official') {
          target.set('lifecycle', 'proposed');
          target.delete('approved_by');
          target.delete('approved_at');
          target.delete('approval_id');
          changed.push('lifecycle -> proposed (scope changed)');
        }
      }
    }
    const content = doc.toString({ lineWidth: 0 });
    // Nothing really changed (same values sent again): no empty commit.
    if (!changed.length || content === boardFiles.readFileSync(abs, 'utf8')) return;
    commitFiles(root, [{ rel, content }], `${actor}: ${id} ${oneLine(changed.join(', '), 100)}`);
  });
}

export const STATUS_LIST = ALL_STATUSES;

// Makes the gate card of a ready version (docs/versions.md). The server's tick calls this; it holds the board's write
// lock, reads the files as they are now and uses a fixed card id, so any number of callers make the card once.

/** Goals whose version is ready and has no gate card yet: a cheap read of the loaded board, before any lock. */
export const gatesDue = (b: Parameters<typeof versionRows>[0]): VersionStatus[] => versionRows(b).filter((s) => s.ready && !s.gate_card);

/** The new gate card, or null when none was due. Without intake options, so the limit never turns it into an idea. */
export function makeGate(root: string, goal: string, now = new Date()): Task | null {
  return withRepoLock(root, () => {
    const b = loadBoard(root);
    const g = b.goals.find((x) => x.id === goal);
    const s = g ? versionStatus(g, b.tasks) : null;
    // A card file that did not load may be an open card of the version: it is not ready before that is known.
    if (!g || !s?.ready || s.gate_card || b.loadErrors.some((e) => e.file.startsWith(`data/tasks/${goal}/`))) return null;
    const opts: CreateOpts = {};
    const t = createTask(root, gateCard(s, g.owner), 'board', now, opts);
    return opts.replayed ? null : t;
  });
}
