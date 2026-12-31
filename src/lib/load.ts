// Read the data/ tree into memory. Never throws on bad content: problems become loadErrors for `check`. A folder that cannot be listed is a
// 503: a board without its cards is no board to decide by, nor to show.
import path from 'node:path';
import YAML from 'yaml';
import { ALL_STATUSES, type Board, type Goal, type Issue, isTaskId, KINDS, type Link, type Milestone, type NorthStar, SPEC_TASK_FIELDS, type Task, TASK_ALL_FIELDS, TASK_OPTIONAL_FIELDS } from './schema.ts';
import * as boardFiles from './board-files.ts';
import { codeOf, type Fields, fieldsOf, listOf, messageOf } from './unknown.ts';
import { unread } from './write-commit.ts';

export function readYaml(file: string): unknown {
  return YAML.parse(boardFiles.readFileSync(file, 'utf8'));
}

export interface ParsedMd { fm: Record<string, unknown>; body: string }

// Fast path for the frontmatter serializeTask writes: one `key: value` per line with plain or simply quoted single-line
// values. It answers only when the answer is certain to equal YAML.parse's; anything else (indentation, a list or
// block scalar, flow syntax, an escape, a comment, a tag or anchor, a value YAML reads as null, a bool other than
// true/false, a number other than a plain integer, a duplicate key, a control character) returns null and YAML.parse
// reads the text as before. A board load parses every card, so this is most of a load's time.
const FLAT_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** A plain value YAML would read as something other than the same string (or that needs the full parser to tell). */
const NOT_PLAIN = /^[-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|^(?:true|false|null|~|\.[a-z]+|[+-]?(?:0x|0o|\d[\d._]*(?:e[+-]?\d+)?))$/i;
const PLAIN_INT = /^(?:0|[1-9]\d{0,14})$/;
/** Every plain value YAML 1.2's core schema reads as null, a bool, an int or a float (the yaml package's own tests). */
const CORE_SCALAR = /^(?:~|[Nn]ull|NULL|[Tt]rue|TRUE|[Ff]alse|FALSE|0o[0-7]+|[-+]?[0-9]+|0x[0-9a-fA-F]+|[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+|[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*))$/;
/** Characters the full parser treats specially or refuses (controls, other line breaks, a BOM). */
const ODD_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;
export function parseFlatYaml(raw: string): Record<string, unknown> | null {
  const fm: Record<string, unknown> = {};
  for (const line of raw.split('\n')) {
    if (!line.length || ODD_CHAR.test(line)) return null;
    const colon = line.indexOf(':');
    if (colon <= 0) return null;
    const key = line.slice(0, colon);
    if (!FLAT_KEY.test(key) || CORE_SCALAR.test(key) || key === '__proto__' || Object.hasOwn(fm, key)) return null;
    if (colon + 1 < line.length && line[colon + 1] !== ' ') return null;
    // Only ASCII spaces around the value are YAML's separators: any other whitespace (U+3000, U+00A0, …) at either end
    // is part of the value, and String#trim would drop it.
    let a = colon + 1, b = line.length;
    while (a < b && line.charCodeAt(a) === 32) a++;
    while (b > a && line.charCodeAt(b - 1) === 32) b--; // one pass each way: a long run of spaces costs its length
    const val = line.slice(a, b);
    if (/^\s|\s$/.test(val)) return null;
    if (!val) return null; // YAML reads it as null
    if (val === "''" || val === '""') { fm[key] = ''; continue; }
    const q = val[0];
    if ((q === '"' || q === "'") && val.length >= 2 && val[val.length - 1] === q) {
      const inner = val.slice(1, -1);
      if (inner.includes(q) || (q === '"' && inner.includes('\\')) || inner !== inner.trim()) return null;
      fm[key] = inner; continue;
    }
    if (PLAIN_INT.test(val)) { fm[key] = Number(val); continue; }
    if (val === 'true' || val === 'false') { fm[key] = val === 'true'; continue; }
    if (val.endsWith(':') || NOT_PLAIN.test(val) || CORE_SCALAR.test(val)) return null;
    fm[key] = val;
  }
  return Object.keys(fm).length ? fm : null;
}

export function parseFrontmatter(text: string): ParsedMd {
  const t = text.replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(t);
  if (!m) throw new Error('missing YAML frontmatter (--- … ---)');
  const fm = parseFlatYaml(m[1]) ?? YAML.parse(m[1]);
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) throw new Error('frontmatter is not a mapping');
  return { fm: fm as Record<string, unknown>, body: m[2] };
}

const RAW_FIELDS = SPEC_TASK_FIELDS; // spec state fields are never string-coerced
const str = (v: unknown): string => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v));

/** A task file whose frontmatter is not a Task: a load error (the card is not on the board), never a coerced object. */
export class TaskShapeError extends Error {}

const scalar = (v: unknown) => v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v instanceof Date;

/** What the Task type promises, checked before a parsed file becomes one: every string field is one value (a list or a
 *  mapping would be stringified into "[object Object]"), and the id, status and kind the code switches on are real
 *  values. Everything else (titles, references, timestamps, …) stays check()'s job: those are strings either way. */
export function taskShapeErrors(fm: Record<string, unknown>): string[] {
  const e: string[] = [];
  for (const k of TASK_ALL_FIELDS) if (!(RAW_FIELDS as readonly string[]).includes(k) && !scalar(fm[k])) e.push(`"${k}" must be one value, not a list or mapping`);
  if (!isTaskId(fm.id)) e.push(`bad id ${JSON.stringify(scalar(fm.id) ? str(fm.id) : '?').slice(0, 80)}`);
  if (!(ALL_STATUSES as readonly unknown[]).includes(fm.status)) e.push(`bad status ${JSON.stringify(scalar(fm.status) ? str(fm.status) : '?').slice(0, 40)}`);
  if (!(KINDS as readonly unknown[]).includes(fm.kind)) e.push(`bad kind ${JSON.stringify(scalar(fm.kind) ? str(fm.kind) : '?').slice(0, 40)}`);
  return e;
}

export function taskFromParsed(p: ParsedMd, file: string, bytes: number): Task {
  const fm = p.fm;
  const shape = taskShapeErrors(fm);
  if (shape.length) throw new TaskShapeError(`not a task: ${shape.join('; ')}`);
  const t: Record<string, unknown> = { body: p.body, file, bytes };
  // Every field is a string (missing → '') so validation reports problems instead of crashing on them.
  for (const k of TASK_ALL_FIELDS) t[k] = k in fm ? str(fm[k]) : (TASK_OPTIONAL_FIELDS as readonly string[]).includes(k) ? undefined : '';
  // The spec state fields stay as parsed (a mapping, a number, a string): check() judges them, nothing coerces them.
  for (const k of RAW_FIELDS) if (k in fm) t[k] = fm[k];
  // Keep unknown keys visible to check() via a marker.
  const unknown = Object.keys(fm).filter((k) => !(TASK_ALL_FIELDS as readonly string[]).includes(k));
  if (unknown.length) t.__unknown = unknown;
  t.__present = Object.keys(fm);
  return t as unknown as Task;
}

export function dataDir(root: string): string {
  return path.join(root, 'data');
}

/** Only the north star and the goal files (cheap: what writers need to check goal and milestone references). */
export function loadGoals(root: string): Pick<Board, 'northstar' | 'goals' | 'loadErrors'> {
  const b = loadBoard(root, false);
  return { northstar: b.northstar, goals: b.goals, loadErrors: b.loadErrors };
}

/** Task files parsed since start (reported on /api/health as reload.task_parses). */
export const loadStats = { task_parses: 0 };

/** Parse one task file (repo-relative path). Read and parse errors are thrown unchanged. */
export function readTaskFile(root: string, rel: string): Task {
  const buf = boardFiles.readFileSync(path.join(root, rel));
  const t = taskFromParsed(parseFrontmatter(buf.toString('utf8')), rel, buf.length);
  loadStats.task_parses++;
  return t;
}

const TASK_REL = /^data\/tasks\/[^/]+\/[^/]+\.md$/;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The board after the given repo-relative files changed, re-reading only task files: equal to loadBoard(root) while the
 *  rest of data/ is unchanged. null = a full loadBoard is needed: no files, a board file (north star, goals, links), a
 *  directory or a stray file under data/tasks, or a task file that fails to read for any reason but a missing file.
 *  Files outside the board (activity, lessons, …) are ignored. */
export function reloadTaskFiles(root: string, board: Board, rels: string[]): Board | null {
  if (!rels.length) return null;
  const changed = new Set<string>();
  for (const r of rels) {
    const f = r.split(path.sep).join('/');
    if (f === 'data' || f === 'data/northstar.yaml' || f === 'data/links.yaml' || f === 'data/goals' || f.startsWith('data/goals/')) return null;
    if (f === 'data/tasks' || f.startsWith('data/tasks/')) {
      if (!TASK_REL.test(f)) return null;
      changed.add(f);
    }
  }
  const tasks = board.tasks.filter((t) => !changed.has(t.file));
  for (const f of changed) {
    try { tasks.push(readTaskFile(root, f)); } catch (e) { if (codeOf(e) !== 'ENOENT') return null; }
  }
  // loadBoard's order: app directory, then file name (each path split once, not twice per comparison)
  const keyed = tasks.map((t) => { const x = t.file.split('/'); return { t, app: x[2], name: x[3] }; });
  keyed.sort((a, b) => cmp(a.app, b.app) || cmp(a.name, b.name));
  return { northstar: board.northstar, goals: board.goals, tasks: keyed.map((k) => k.t), links: board.links, loadErrors: board.loadErrors.filter((e) => !changed.has(e.file)) };
}

/** Optional one-value goal fields, kept only when set. */
const GOAL_TEXT = ['repo', 'lifecycle', 'proposed_by', 'proposed_at', 'approved_by', 'approved_at', 'approval_id', 'archive_reason', 'slack_channel'] as const;
/** A goal file's content as a Goal: every field reads as its own type, and what is wrong with it is check()'s to say. */
export function goalFrom(yaml: unknown, file: string): Goal {
  const g = fieldsOf(yaml);
  // In this order: GET /api/board serves the goals as they are here.
  return {
    id: str(g.id), parent: str(g.parent), title: str(g.title), ...i18nTitles(g), why: str(g.why), owner: str(g.owner),
    ...Object.fromEntries(GOAL_TEXT.filter((k) => g[k]).map((k) => [k, str(g[k])])),
    ...(Number.isInteger(g.version) ? { version: Number(g.version) } : {}),
    ...(g.version_target ? { version_target: str(g.version_target) } : {}),
    ...(g.profile != null ? { profile: g.profile } : {}),
    milestones: listOf(g.milestones).map(milestoneFrom),
    file,
  };
}
function milestoneFrom(yaml: unknown): Milestone {
  const m = fieldsOf(yaml), crit = m.done_criteria;
  return {
    id: str(m.id), title: str(m.title), ...i18nTitles(m), due: str(m.due), status: str(m.status),
    done_criteria: Array.isArray(crit) ? crit.map(str) : crit == null ? [] : null,
  };
}

export function loadBoard(root: string, withTasks = true): Board {
  const dir = dataDir(root);
  const loadErrors: Issue[] = [];
  const rel = (f: string) => path.relative(root, f);

  let northstar: NorthStar | null = null;
  const nsFile = path.join(dir, 'northstar.yaml');
  try {
    const ns = fieldsOf(readYaml(nsFile));
    northstar = { id: str(ns.id), title: str(ns.title), why: str(ns.why), horizon: str(ns.horizon), ...i18nTitles(ns) };
  } catch (e) {
    loadErrors.push({ file: rel(nsFile), message: codeOf(e) === 'ENOENT' ? 'missing' : `parse error: ${messageOf(e)}` });
  }

  const goals: Goal[] = [];
  const goalsDir = path.join(dir, 'goals');
  for (const f of namesUnder(root, rel(goalsDir)).filter((f) => f.endsWith('.yaml')).sort()) {
    const file = path.join(goalsDir, f);
    try {
      goals.push(goalFrom(readYaml(file), rel(file)));
    } catch (e) {
      loadErrors.push({ file: rel(file), message: `parse error: ${messageOf(e)}` });
    }
  }

  const tasks: Task[] = [];
  const tasksDir = path.join(dir, 'tasks');
  for (const app of withTasks ? namesUnder(root, rel(tasksDir)).sort() : []) {
    const appDir = path.join(tasksDir, app);
    if (!isDir(root, rel(appDir))) continue;
    for (const f of namesUnder(root, rel(appDir)).filter((f) => f.endsWith('.md')).sort()) {
      const file = path.join(appDir, f);
      try {
        tasks.push(readTaskFile(root, rel(file)));
      } catch (e) {
        loadErrors.push({ file: rel(file), message: e instanceof TaskShapeError ? messageOf(e) : `parse error: ${messageOf(e)}` });
      }
    }
  }

  let links: Link[] = [];
  const linksFile = path.join(dir, 'links.yaml');
  try {
    const l = readYaml(linksFile);
    if (l == null) links = [];
    else if (!Array.isArray(l)) loadErrors.push({ file: rel(linksFile), message: 'must be a YAML list' });
    else links = l.map(fieldsOf).map((x) => ({ from: str(x.from), to: str(x.to), type: str(x.type), note: str(x.note) }));
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') loadErrors.push({ file: rel(linksFile), message: `parse error: ${messageOf(e)}` });
  }

  return { northstar, goals, tasks, links, loadErrors };
}

/** Optional per-language titles of a north star, goal or milestone (omitted when empty). */
function i18nTitles(o: Fields): { title_ko?: string; title_en?: string } {
  const out: { title_ko?: string; title_en?: string } = {};
  if (o.title_ko) out.title_ko = str(o.title_ko);
  if (o.title_en) out.title_en = str(o.title_en);
  return out;
}

/** The names in a folder of the board, none when there is no such folder. */
export function namesUnder(root: string, rel: string): string[] {
  try { return boardFiles.readdirSync(path.join(root, rel)); } catch (e) { if (codeOf(e) === 'ENOENT') return []; throw unread(rel, e); }
}
function isDir(root: string, rel: string): boolean {
  try { return boardFiles.statSync(path.join(root, rel)).isDirectory(); } catch (e) { if (codeOf(e) === 'ENOENT') return false; throw unread(rel, e); }
}
