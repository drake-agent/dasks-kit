// Adding milestones and projects (goals) over the API: POST /api/nodes/<goal>/milestones and POST /api/nodes
// (docs/api.md). updateNode (write.ts) only edits nodes that exist. Both writes go through commitFiles, so they work the
// same on the git store and the sqlite store (docs/storage.md), and both pass the bytes they read as `expect`: a goal
// file that changed between the read and the write (a hand edit, another writer) is refused with 409, never overwritten.
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { isValidDate } from './check.ts';
import { ACTOR_RE, GOAL_ID_RE, goalOf, isMilestoneId, MILESTONE_STATUSES, NORTHSTAR_ID } from './schema.ts';
import { boardIndex, cleanTitle, commitFiles, HttpError, isGoal, safeAbs, withRepoLock } from './write.ts';
import { milestoneCriteriaCheck, type CriteriaMode } from './milestones.ts';
import * as boardFiles from './board-files.ts';
import { getTeamConfig, isTeamMode } from './team.ts';
import { listProjects, proposerMemberOf } from './projects.ts';
import { isoLocal } from './write.ts';

const MILESTONE_NEW_FIELDS = ['id', 'title', 'title_ko', 'title_en', 'status', 'due', 'done_criteria'];
const GOAL_NEW_FIELDS = ['id', 'title', 'title_ko', 'title_en', 'why', 'owner', 'repo', 'milestone'];
const REPO_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;

/** Test-only seam (test/milestones-api.test.ts): runs between reading the goal file and committing it; inert otherwise. */
export const nodeAddTest: { afterRead?: () => void } = {};

export interface AddResult { id: string; criteria_warnings: string[] }

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function displayTitles(input: Record<string, unknown>, where: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['title_ko', 'title_en'] as const) {
    const v = input[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') throw new HttpError(400, `${where}${k} must be a string`);
    const c = cleanTitle(v, k);
    if (c) out[k] = c;
  }
  return out;
}

/** A new milestone entry from the request, checked with the board's rules (key order as in data/goals/*.yaml). */
function milestoneEntry(goalId: string, input: Record<string, unknown>, allowed: string[], defaultStatus: string, where: string): Record<string, unknown> {
  const extra = Object.keys(input).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(400, `${where}field(s) ${extra.join(', ')} are not milestone fields (${allowed.join(', ')})`);
  const { id, title, status = defaultStatus, due = '', done_criteria } = input;
  if (!isMilestoneId(id) || goalOf(id) !== goalId) throw new HttpError(400, `bad milestone id "${String(id)}" (want ${goalId}.m<slug>, e.g. ${goalId}.m2)`);
  if (typeof title !== 'string' || !title.trim()) throw new HttpError(400, `${where}title is required`);
  if (typeof status !== 'string' || !(MILESTONE_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, `bad milestone status "${String(status)}" (${MILESTONE_STATUSES.join(', ')})`);
  if (typeof due !== 'string' || (due && !isValidDate(due))) throw new HttpError(400, `bad due "${String(due)}" (a real date YYYY-MM-DD, or empty)`);
  if (done_criteria !== undefined && (!Array.isArray(done_criteria) || done_criteria.some((x) => typeof x !== 'string'))) throw new HttpError(400, 'done_criteria must be a list of strings');
  // One criterion per entry: its number is its place in the stored list, so an entry may not hold several lines.
  if ((done_criteria as string[] | undefined)?.some((x) => /[\r\n]/.test(x))) throw new HttpError(400, 'done_criteria: one line per criterion (send several entries)');
  const crit = ((done_criteria as string[] | undefined) ?? []).map((x) => x.trim()).filter(Boolean);
  return { id, title: cleanTitle(title, 'title'), done_criteria: crit, due, status, ...displayTitles(input, where) };
}

/** The goal file's milestones as the board reads them (YAML.parse, like load.ts). A missing key is an empty list only
 *  before the add (`after` false); null when the file is not a map or milestones is present but not a list. */
function readMilestones(text: string, after: boolean): unknown[] | null {
  let o: unknown;
  try { o = YAML.parse(text); } catch { return null; }
  if (!isMap(o)) return null;
  // A missing or empty `milestones:` (null) holds no milestone: before the add it is an empty list.
  if (!Object.hasOwn(o, 'milestones') || o.milestones === null) return after ? null : [];
  return Array.isArray(o.milestones) ? o.milestones : null;
}

/** Add a milestone to goal `goalId`. Written only when reading the new file back gives exactly the old milestones,
 *  unchanged and in order, plus the new one. */
export function addMilestone(root: string, goalId: string, input: unknown, actor: string, mode: CriteriaMode = 'warn'): AddResult {
  if (!isMap(input)) throw new HttpError(400, 'body must be a JSON object {id, title, done_criteria, status?, due?}');
  if (!GOAL_ID_RE.test(goalId)) throw new HttpError(400, `bad goal id "${goalId}"`);
  return withRepoLock(root, () => {
    const rel = `data/goals/${goalId}.yaml`;
    if (!isGoal(root, goalId)) {
      // A goal file that is there but does not load is a file to fix, not a missing goal.
      if (boardFiles.existsSync(safeAbs(root, rel))) throw new HttpError(409, `${rel} does not load as a goal; fix the goal file first`);
      throw new HttpError(404, `no goal "${goalId}"`);
    }
    const entry = milestoneEntry(goalId, input, MILESTONE_NEW_FIELDS, 'planned', '');
    if (boardIndex(root).milestones.has(entry.id as string)) throw new HttpError(409, `milestone "${String(entry.id)}" already exists`);
    const warnings = milestoneCriteriaCheck(mode, entry.id as string, null, entry as { status: string; done_criteria: string[] }, true);
    const text = boardFiles.readFileSync(safeAbs(root, rel), 'utf8');
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) throw new HttpError(409, `${rel} does not parse; fix the goal file first`);
    let ms = doc.get('milestones');
    // A `milestones:` that is not a plain list (an alias, a map) is never replaced: that would drop what it holds.
    if (ms !== undefined && ms !== null && !YAML.isSeq(ms)) throw new HttpError(409, `${rel}: milestones is not a plain list; fix the goal file first`);
    if (!YAML.isSeq(ms)) { ms = doc.createNode([]); doc.set('milestones', ms); }
    (ms as YAML.YAMLSeq).add(doc.createNode(entry));
    const content = doc.toString({ lineWidth: 0 });
    // Judge the result the way the board reads it: any YAML shape (alias, merge key, null) that would hide, drop or
    // change a milestone is refused here.
    const before = readMilestones(text, false);
    const after = readMilestones(content, true);
    // The file as read now may hold the id already (a hand edit since the index was read): never a second copy.
    if (before?.some((m) => isMap(m) && m.id === entry.id)) throw new HttpError(409, `milestone "${String(entry.id)}" already exists in ${rel}`);
    if (!before || !after || !isDeepStrictEqual(after, [...before, entry]))
      throw new HttpError(409, `${rel}: the milestones could not be extended safely; fix the goal file first`);
    nodeAddTest.afterRead?.();
    commitFiles(root, [{ rel, content }], `${actor}: ${String(entry.id)} milestone added`, { [rel]: text });
    return { id: entry.id as string, criteria_warnings: warnings };
  });
}

/** Add a project: goal `id` under the north star, born with its first milestone so its first card has somewhere to go.
 *  Written only if no goal file of that name exists. */
export function addGoal(root: string, input: unknown, actor: string, mode: CriteriaMode = 'warn', ownerMemberOverride?: string): AddResult {
  if (!isMap(input)) throw new HttpError(400, 'body must be a JSON object {id, title, why?, owner?, repo?, milestone: {id, title, done_criteria}}');
  const extra = Object.keys(input).filter((k) => !GOAL_NEW_FIELDS.includes(k));
  if (extra.length) throw new HttpError(400, `field(s) ${extra.join(', ')} are not goal fields (${GOAL_NEW_FIELDS.join(', ')})`);
  const { id, title, why = '', owner = 'user', repo = '', milestone } = input;
  if (typeof id !== 'string' || !GOAL_ID_RE.test(id)) throw new HttpError(400, `bad goal id "${String(id)}" (lowercase letters and digits, starting with a letter, at most 24)`);
  if (id === NORTHSTAR_ID) throw new HttpError(400, `"${NORTHSTAR_ID}" is the north star, not a goal`);
  if (typeof title !== 'string' || !title.trim()) throw new HttpError(400, 'title is required');
  for (const [k, v] of [['why', why], ['owner', owner], ['repo', repo]] as const) if (typeof v !== 'string') throw new HttpError(400, `${k} must be a string`);
  if ((owner as string).trim() && !ACTOR_RE.test((owner as string).trim())) throw new HttpError(400, 'owner must be an actor name');
  if (repo && !REPO_RE.test(repo as string)) throw new HttpError(400, 'repo must be https://github.com/<owner>/<name>');
  if (!isMap(milestone)) throw new HttpError(400, 'milestone is required: the first milestone {id, title, done_criteria}');
  const entry = milestoneEntry(id, milestone, ['id', 'title', 'title_ko', 'title_en', 'status', 'due', 'done_criteria'], 'active', 'milestone ');
  const warnings = milestoneCriteriaCheck(mode, entry.id as string, null, entry as { status: string; done_criteria: string[] }, true);
  const team = getTeamConfig();
  const proposer = proposerMemberOf(actor, ownerMemberOverride);
  const doc: Record<string, unknown> = {
    id,
    parent: NORTHSTAR_ID,
    title: cleanTitle(title, 'title'),
    ...displayTitles(input, ''),
    why: (why as string).trim(),
    owner: (owner as string).trim() || (isTeamMode(team) ? proposer : 'user'),
  };
  if (repo) doc.repo = repo;
  if (isTeamMode(team)) {
    doc.lifecycle = 'proposed';
    doc.proposed_by = proposer;
    doc.proposed_at = isoLocal();
    doc.version = 1;
  }
  doc.milestones = [entry];
  const rel = `data/goals/${id}.yaml`;
  return withRepoLock(root, () => {
    if (isGoal(root, id) || boardFiles.existsSync(safeAbs(root, rel))) throw new HttpError(409, `goal "${id}" already exists`);
    if (isTeamMode(team) && team.max_proposed_per_member > 0) {
      const openProposed = listProjects(root, team).filter((p) => p.lifecycle === 'proposed' && p.proposed_by === proposer);
      if (openProposed.length >= team.max_proposed_per_member) {
        throw new HttpError(409, `${proposer} already has ${openProposed.length} proposed projects waiting for Owner approval (max ${team.max_proposed_per_member})`, { rule: 'proposed_limit' });
      }
    }
    nodeAddTest.afterRead?.();
    // expect null: a file of that name that appears meanwhile is refused (409), not overwritten.
    commitFiles(root, [{ rel, content: YAML.stringify(doc, { lineWidth: 0 }) }], `${actor}: goal ${id} added`, { [rel]: null });
    return { id, criteria_warnings: warnings };
  });
}
