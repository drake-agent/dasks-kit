import path from 'node:path';
import YAML from 'yaml';
import { loadGoals, parseFrontmatter, taskFromParsed } from './load.ts';
import { checkTask } from './check.ts';
import {
  goalIdsOf, normProject, MAX_TITLE_LEN, isTaskId, MAX_TASK_BYTES, MAX_SUMMARY_LINES, MAX_SUMMARY_LINE, MAX_SUMMARY_CHARS,
  type Board, type SpecFields, type Task, TASK_ALL_FIELDS, TASK_ID_RE, TASK_OPTIONAL_FIELDS,
} from './schema.ts';
import { normNow } from './now-line.ts';
import { type Context } from './collab.ts';
import { normStage } from './stage.ts';
import { normTouchesValue, SHA_RE } from './touches-actual.ts';
import { launchGateOf } from './version-mode.ts';
import * as boardFiles from './board-files.ts';
import { isHumanActor } from './team.ts';
import { type HumanDecisions } from './card-handoff.ts';
import { codeOf } from './unknown.ts';
import { boardText, HttpError, unread } from './write-commit.ts';

// ---------- tasks ----------
export function taskRelPath(id: string): string {
  const m = TASK_ID_RE.exec(id);
  if (!m || !isTaskId(id)) throw new HttpError(400, `bad task id "${id}"`);
  return path.join('data', 'tasks', m[1], `${m[2]}.md`);
}

export function serializeTask(t: Partial<Task>): string {
  const fm: Record<string, unknown> = {};
  for (const k of TASK_ALL_FIELDS) {
    const v = t[k];
    // blocked_spec_version 0 is a real baseline (a block set before any spec); empty = no block.
    if (k === 'blocked_spec_version' ? v === undefined || v === null || v === '' : (TASK_OPTIONAL_FIELDS as readonly string[]).includes(k) && !v) continue;
    fm[k] = k === 'version' ? Number(v) : v ?? '';
  }
  const y = YAML.stringify(fm, { lineWidth: 0, blockQuote: 'literal' });
  let body = t.body ?? '';
  if (body && !body.startsWith('\n')) body = '\n' + body;
  if (body && !body.endsWith('\n')) body += '\n';
  return `---\n${y}---\n${body}`;
}

const EDITABLE = ['title', 'title_ko', 'title_en', 'milestone', 'owner', 'lane', 'kind', 'status', 'priority', 'pr', 'pr_summary', 'result', 'needs_user', 'approvals', 'started_at', 'depends_on', 'next_owner', 'secrets', 'summary', 'now', 'touches_actual', 'touches_sha', 'project', 'stage'] as const;
/** The card fields a write sets, normalized (strPatch). */
export type TaskFields = Partial<Pick<Task, typeof EDITABLE[number]>>;

export interface TaskPatch { [k: string]: unknown }

export interface UpdateOpts {
  reopen?: boolean;
  outcome?: string;
  extraFiles?: { rel: string; content: string }[] | ((next: Task) => { rel: string; content: string }[]);
  /** A new reset epoch. keepClaim: a live claim and its run stay (the spec-rework reset of src/lib/spec-state.ts). */
  resetAttempts?: { reason: string; keepClaim?: boolean };
  ifStatus?: string | string[]; body?: string; appendNote?: string; appendBlock?: { heading: string; lines: string[] }; now?: Date;
  /** Optimistic lock: refuse with 409 unless the task is still at this version. Omitted = unconditional. */
  expectedVersion?: number;
  /** Context fields what/why/do/rec/after, written into the body's ## Context block. */
  context?: Context;
  /** The run the writer names (X-Dasks-Run, lib/run-fence.ts): refused (409 stale-run, nothing written) when the card's
   *  run_id is another one. A claim or a move to doing that names the card's current run continues it (same run_id
   *  and attempt). Unset = not fenced. */
  run?: string;
  /** claim: take the lock (409 if someone else holds it, unless force). release: drop it. */
  claim?: { op: 'claim' | 'release'; who: string; force?: boolean; /** release: only while the card is still on this run. */ runId?: string;
    /** release: the card's PR (its plain URL, cardPr) read as open and not a draft just before this write. A doing card
     *  whose PR link is still that PR goes to review, PR kept, instead of todo (docs/cards.md "Release"). */
    prReady?: string };
  /** Activity action name (default derived: create/status/note/edit). */
  action?: string;
  /** Extra actors exempt from the context rule (config). */
  exempt?: string[];
  /** Filled with human-readable warnings (e.g. "claimed by X"). */
  warnings?: string[];
  /** Claim lease: a claim with no sign of life from its holder for this many hours can be taken without force
   *  (default 6, config stale_hours). */
  staleHours?: number;
  /** finish: refuse (409) when someone else holds a live claim, unless force. */
  holderOnly?: { force?: boolean };
  /** A housekeeping rename (title fields, optionally with a note saying why): not progress, so it keeps `updated` like a
   *  translation does. Refused (400) with any other field, a status change or a claim. */
  housekeeping?: boolean;
  /** Called under the repo lock when the write changes the status (cur = the task on disk, next = the task as this write
   *  would leave it: fields, body and context applied); throw to refuse. */
  statusGate?: (cur: Task, next: Task) => void;
  /** Server-only spec fields (lib/spec-state.ts: review, block, unblock, a spec write): set as given (undefined = remove). */
  specFields?: SpecFields;
  /** Called under the repo lock, after the field checks and once the task file is read from disk, when this write takes
   *  the card (a claim, or status → doing): the server's spec-index guard (503 while it can't be rebuilt). */
  specGate?: () => void;
  /** The user's push (lib/push.ts): record it for the card's lane as this write leaves it. Only the user; the card must
   *  stay todo, unclaimed, on a lane. */
  push?: boolean;
  /** A sign of life of the claim holder without progress: claim_seen moves to now. Alone (no field, note, body or claim)
   *  it is the holder's alive beat: the task file only, no activity row, `updated` and stage_at stay. */
  beat?: boolean;
  /** Was this PR seen merged (the PR status cache)? On a move to done the card stage becomes merged (lib/stage.ts). */
  prMerged?: (pr: string) => boolean;
  /** The card's human decisions, checked against the signed ledgers; read only when the write carries a summary, for its
   *  anchor (lib/card-handoff.ts). The server passes it; without it the answered asks stand in, unverified. */
  decisionSnapshot?: () => HumanDecisions;
}

/** Milestone -> goal and the known goal ids, read from disk (callers hold the repo lock). */
export function boardIndex(root: string): { milestones: Map<string, string>; goals: Set<string> } {
  const b = loadGoals(root);
  const milestones = new Map<string, string>();
  for (const g of b.goals) for (const m of g.milestones) milestones.set(m.id, g.id);
  return { milestones, goals: new Set(goalIdsOf(b)) };
}

/** Is `id` a goal right now (data/goals/<id>.yaml under the north star)? */
export function isGoal(root: string, id: string): boolean {
  return goalIdsOf(loadGoals(root)).includes(id);
}

/** Display titles must be one short line. Empty string = remove. */
export function cleanTitle(v: string, k: string): string {
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length > MAX_TITLE_LEN) throw new HttpError(400, `${k} is over ${MAX_TITLE_LEN} characters`);
  return s;
}
/** Title rule: one short plain line per language (title_ko, title_en). Job slugs (#site-v2), PR numbers (#17, PR 10),
 *  timestamps (18:03, 10/11, 2026-10-11) and approval stamps ("user OK …") belong in the card's notes, not its title.
 *  A soft check: it only returns warnings (shown to the writer), it never rejects a write. */
export const TITLE_SOFT_MAX = 60;
const TITLE_SMELLS: [RegExp, string][] = [
  [/(^|[\s(])#[A-Za-z][\w-]*/, 'a #slug'],
  // "PR 4개", "PR 4건의" (a count, with or without a particle) is not a PR number; "PR 14 개선" is
  [/(^|[\s(])#\d+|\bPR\s*#?\d+(?!\d|\s*(개|건|장|가지)(으로|[을를이가의은는와과도만로])?(?![가-힣]))/i, 'a PR number'],
  // a slug up front ("fix-login: …", "add-form fixes"); a number first ("3-step signup") is a word
  [/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+:?\s/, 'a job slug'],
  [/\b\d{1,2}:\d{2}\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\b/, 'a time or date'],
  // no \b around Hangul: JavaScript word boundaries only know ASCII letters
  [/(?<![A-Za-z])user\s*OK|사용자\s*(OK|승인)|\(\s*(user(?![\w-])|사용자(?![가-힣]))/i, 'an approval stamp'],
  [/[\r\n]/, 'more than one line'],
];
/** Soft warnings about a card's titles (title, title_ko, title_en): slugs, PR numbers, times, approval stamps, length. */
export function titleWarnings(fields: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['title', 'title_ko', 'title_en']) {
    const v = fields[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    const smells = TITLE_SMELLS.filter(([re]) => re.test(v)).map(([, what]) => what);
    if (v.trim().length > TITLE_SOFT_MAX) smells.push(`over ${TITLE_SOFT_MAX} characters`);
    if (smells.length) out.push(`${k} has ${smells.join(', ')}: keep titles one short plain line and put ids, PR numbers, times and approvals in a note`);
  }
  return out;
}

/** Upper bounds per free-text field: every /api/board response carries them. */
export const FIELD_CAPS: Record<string, number> = { title: MAX_TITLE_LEN, owner: 80, result: 4000, needs_user: 1500, pr_summary: 1500, pr: 500, depends_on: 1700, secrets: 800 };
export function capField(k: string, v: string): void {
  if (Object.hasOwn(FIELD_CAPS, k) && v.length > FIELD_CAPS[k]) throw new HttpError(400, `${k} is over ${FIELD_CAPS[k]} characters`);
}

/** Fields that only change how a title reads in one language: such an edit keeps `updated` (it is not progress). */
export const I18N_ONLY = ['title_ko', 'title_en'] as const;

export function readTask(root: string, id: string): Task {
  return readTaskRaw(root, id).task;
}
/** The task and the exact bytes it was parsed from (the hand-commit guard compares against these). */
export function readTaskRaw(root: string, id: string): { task: Task; raw: Buffer } {
  const rel = taskRelPath(id);
  const abs = path.join(root, rel);
  let buf: Buffer;
  try { buf = boardFiles.readFileSync(abs); } catch (e) { if (codeOf(e) !== 'ENOENT') throw unread(rel, e); throw new HttpError(404, `no task "${id}"`); }
  try { return { task: taskFromParsed(parseFrontmatter(buf.toString('utf8')), rel, buf.length), raw: buf }; }
  catch (e) { throw new HttpError(409, `task file is unparseable: ${(e as Error).message}`); }
}

export const TOUCHES_FIELDS = ['touches_actual', 'touches_sha'] as const;
/** A task's size as the write limit judges it: the PR file list is left out (TOUCHES_CAP bounds it), so storing it never
 *  makes a write fail. */
export const sizeOf = (t: Task) => Buffer.byteLength(serializeTask({ ...t, touches_actual: '', touches_sha: '' }));

export function validateOrThrow(t: Task, root: string, prevSize = 0, bodyReplace = true): void {
  const errs = checkTask(t, boardIndex(root));
  if (errs.length) throw new HttpError(400, errs.join('; '));
  const size = sizeOf(t);
  // Refuse growth past the limit, but never block a write that does not make an oversized file bigger. Field writes
  // (status, claim, result, …; notes are compacted first) get 50% slack: every field is capped, so files stay bounded.
  const limit = bodyReplace ? WRITE_LIMIT : WRITE_LIMIT * 1.5;
  if (size > limit && size > prevSize) throw new HttpError(413, `task would be ${size} B; keep files small (<${MAX_TASK_BYTES} B)`);
}

const CLAIM_LOCK = /claim: #[\w.-]+ (open|closed)/;

/** Notes that no longer fit in a task file move here (oldest first), in the same commit: data/notes/<app>/<t-…>.md. */
export function notesArchiveRelPath(id: string): string {
  const m = TASK_ID_RE.exec(id);
  if (!m) throw new HttpError(400, `bad task id "${id}"`);
  return path.join('data', 'notes', m[1], `${m[2]}.md`);
}

/** If the task would pass the write limit, move its oldest "## Notes" lines to the archive file (keeping the newest 3).
 *  Returns the archive file to commit with the task, or null when nothing had to move. */
export function compactNotes(root: string, t: Task, keepTail = 0): { rel: string; content: string } | null {
  const size = () => sizeOf(t);
  if (size() <= WRITE_LIMIT) return null;
  // keepTail: the last characters of the body (an appended block) are never read as notes, nor changed.
  const cut = t.body.length - keepTail, region = t.body.slice(0, cut), kept = t.body.slice(cut);
  const m = /(^|\r?\n)## Notes[ \t]*\r?\n([\s\S]*?)(?=\r?\n## |$)/.exec(region); // CRLF bodies too
  if (!m) return null;
  const rel = notesArchiveRelPath(t.id);
  const marker = /^- \((\d+) older notes: /;
  const lines = m[2].split('\n');
  const earlier = Number(lines.map((l) => marker.exec(l)?.[1]).find(Boolean) ?? 0);
  // A launch_gate note stays: it is read from the card's body (docs/versions.md). So does the newest claim lock line
  // (`claim: #<job> open|closed`): the last one says who holds the card (outcome.ts, `dask`), and an older one moved
  // with it gone would not say the same.
  const lock = lines.findLastIndex((l) => /^- /.test(l) && CLAIM_LOCK.test(l));
  const notes = lines.map((l, i) => (/^- /.test(l) && !marker.test(l) && !launchGateOf(l) && i !== lock ? i : -1)).filter((i) => i >= 0);
  const head = t.body.slice(0, m.index + m[1].length);
  const tail = region.slice(m.index + m[0].length) + kept;
  const orig = t.body;
  const build = (k: number) => {
    const gone = new Set(notes.slice(0, k));
    const rest = lines.filter((l, i) => !gone.has(i) && !marker.test(l));
    return `${head}## Notes\n- (${earlier + k} older notes: ${rel})\n${rest.join('\n')}${tail}`;
  };
  const max = Math.max(0, notes.length - 3); // the newest 3 notes always stay
  let k = 0;
  while (k < max) { k++; t.body = build(k); if (size() <= WRITE_LIMIT) break; }
  if (!k) { t.body = orig; return null; }
  const prev = boardText(root, rel) || `# ${t.id}: older notes\n`;
  return { rel, content: prev.replace(/\s*$/, '\n') + notes.slice(0, k).map((i) => lines[i]).join('\n') + '\n' };
}

/** normProject, refusing a bad value as a 400. */
export function projectField(v: unknown): string {
  try { return normProject(v); } catch (e) { throw new HttpError(400, (e as Error).message, { rule: 'project' }); }
}

/** The fields of a request, each a known one and normalized. Whether a status, lane or kind exists is judged on the whole
 *  card, before it is written (validateOrThrow). */
export function strPatch(patch: TaskPatch): TaskFields {
  const out: Record<string, string> = {};
  for (let [k, v] of Object.entries(patch)) {
    if (!(EDITABLE as readonly string[]).includes(k)) throw new HttpError(400, `field "${k}" is not editable`);
    if (k === 'depends_on') v = normDeps(v);
    if (k === 'secrets') v = normDeps(v);
    if (k === 'project') v = projectField(v);
    if (k === 'touches_actual') { const n = normTouchesValue(v); if (n === null) throw new HttpError(400, 'touches_actual must be a string or a list of paths'); v = n; }
    if (k === 'touches_sha' && typeof v === 'string') { v = v.trim().toLowerCase(); if (v && !SHA_RE.test(v as string)) throw new HttpError(400, 'touches_sha must be a 40-hex commit or empty'); }
    if (v !== null && typeof v !== 'string') throw new HttpError(400, `field "${k}" must be a string`);
    out[k] = (v ?? '') as string;
    if (k === 'title_ko' || k === 'title_en') out[k] = cleanTitle(out[k], k);
    if (k === 'summary') out[k] = normSummary(out[k]);
    if (k === 'now') out[k] = normNow(out[k]);
    if (k === 'stage') out[k] = normStage(out[k]);
    capField(k, out[k]);
  }
  // A cleared file list clears its commit too: it no longer describes any head.
  if (out.touches_actual === '' && out.touches_sha === undefined) out.touches_sha = '';
  return out as TaskFields;
}

/** The handoff summary: lines trimmed, blank lines dropped, at most 5 lines of ≤200 characters (≤1000 in all).
 *  Too long is refused, never cut: the writer decides what the next agent reads. '' clears it. */
export function normSummary(v: string): string {
  const lines = v.split(/\r\n?|\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (lines.length > MAX_SUMMARY_LINES) throw new HttpError(400, `summary is ${lines.length} lines; keep it to ${MAX_SUMMARY_LINES}`, { rule: 'summary' });
  const long = lines.findIndex((l) => l.length > MAX_SUMMARY_LINE);
  if (long >= 0) throw new HttpError(400, `summary line ${long + 1} is over ${MAX_SUMMARY_LINE} characters`, { rule: 'summary' });
  const out = lines.join('\n');
  if (out.length > MAX_SUMMARY_CHARS) throw new HttpError(400, `summary is over ${MAX_SUMMARY_CHARS} characters`, { rule: 'summary' });
  return out;
}

/** depends_on and secrets arrive as "a, b" or ["a","b"]; stored as "a, b" (deduped). */
export function normDeps(v: unknown): string {
  const arr = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,]+/) : v == null ? [] : [String(v)];
  return [...new Set(arr.map((s) => s.trim()).filter(Boolean))].join(', ');
}

export const TITLE_FIELDS: readonly string[] = ['title', ...I18N_ONLY];

const WRITE_LIMIT = MAX_TASK_BYTES * 2;

/** Append a fenced diagnostic block to the CURRENT body, dropping oldest lines so the task stays writable. */
interface Block { heading: string; lines: string[] }
export function blockOf(block: Block): Block {
  return { heading: String(block.heading).replace(/[\r\n]+/g, ' ').slice(0, 120),
    lines: (Array.isArray(block.lines) ? block.lines : []).map((l) => String(l).replace(/```/g, "'''").slice(0, 300)).slice(-40) };
}
export const blockText = (b: Block, lines: string[]) => `\n\n## ${b.heading}\n\`\`\`\n${lines.join('\n') || '(no log output)'}\n\`\`\`\n`;
export const withBlock = (body: string, b: Block, lines: string[]) => `${body.replace(/\s+$/, '')}${blockText(b, lines)}`;
/** Fit an appended block (already in t.body, whole, at its end) into the write limit, after older notes moved to the
 *  archive: its oldest lines go first. When not one line fits, a write that is only the block is refused (413, with the
 *  reason); any other write lands without the block, with a warning. */
export function fitBlock(t: Task, b: Block, blockOnly: boolean, warnings?: string[]): void {
  if (sizeOf(t) <= WRITE_LIMIT) return;
  const base = t.body.slice(0, t.body.length - blockText(b, b.lines).length);
  let lines = b.lines;
  while (lines.length && sizeOf({ ...t, body: withBlock(base, b, lines) }) > WRITE_LIMIT) lines = lines.slice(1);
  const fits = sizeOf({ ...t, body: withBlock(base, b, lines) }) <= WRITE_LIMIT;
  if (fits && (lines.length || !b.lines.length)) { t.body = withBlock(base, b, lines); return; }
  const why = `the card is ${sizeOf({ ...t, body: base })} bytes with its older notes archived; the limit is ${WRITE_LIMIT}`;
  if (blockOnly) throw new HttpError(413, `no room for the block "${b.heading}" on the card: ${why}`, { rule: 'block-fit' });
  t.body = base;
  warnings?.push(`block "${b.heading}" not added: ${why}`);
}

/** Note lines written as the human ("- YYYY-MM-DD HH:MM user: …"): a reader takes them as the user's own words, so only
 *  the logged-in human (actor "user") may add one; any other writer can only keep or drop them. */
// Any bullet a reader would take as the human's: "- " or "* ", an optional date/time-like prefix (any digits and
// separators: "2026-10-17 9:05", seconds, extra spaces), then "user:" in any case/spacing.
const USER_LINE_RE = /^\s*[-*]\s+(?:[\d\-:./T]+\s+)*user\s*:/i;
const userLines = (body: string) => body.split(/\r?\n|\r/).filter((l) => USER_LINE_RE.test(l)).map((l) => l.trim());
export const userNoteCount = (body: string) => userLines(body).length;
/** A writer other than the human may keep or drop "user:" lines but never add one or change its text (each line of the
 *  result must already be in the card, as often as it is used). */
export function assertNoForgedUserNote(actor: string, before: string, after: string): void {
  if (isHumanActor(actor)) return;
  const had = new Map<string, number>();
  for (const l of userLines(before)) had.set(l, (had.get(l) ?? 0) + 1);
  for (const l of userLines(after)) {
    const n = had.get(l) ?? 0;
    if (!n) throw new HttpError(403, 'only the human in the board UI writes "user:" notes (adding or editing one); write your note under your own name', { rule: 'user-note' });
    had.set(l, n - 1);
  }
}
/** Add a note at the end of the "## Notes" section (not at the end of the body: a later section, e.g. a job failure
 *  block, must not swallow it, or the digest, the threads view and note compaction would never see it). */
export function appendNote(body: string, line: string): string {
  const b = body.replace(/\s+$/, '');
  const clean = line.replace(/\r?\n/g, ' ').slice(0, 500);
  // A CRLF body (a whole-body write may bring one) has the same one Notes section: never a second one at the end.
  const m = /(^|\r?\n)## Notes[ \t]*\r?\n([\s\S]*?)(?=\r?\n## |$)/.exec(b);
  if (!m) return `${b}\n\n## Notes\n- ${clean}\n`;
  const end = m.index + m[0].length;
  const section = b.slice(0, end).replace(/\s+$/, '');
  const rest = b.slice(end);
  return `${section}\n- ${clean}${rest ? `\n${rest.replace(/^[\r\n]+/, '\n')}` : ''}\n`;
}

/** The title's own slug (cut to 40 characters; cut=false: whole), '' when it has no a-z0-9 (a title in another script). */
export const titleSlug = (s: string, cut = true): string => {
  const f = s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cut ? f.slice(0, 40).replace(/-+$/, '') : f;
};

export function slugify(s: string): string {
  return titleSlug(s) || 'task';
}

export function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, 'all task fields must be strings');
  return v;
}


// Todo intake report: who and what fills the todo column. Read-only,
// over status todo tasks: counts by goal, creator (the task's owner), id family (first two slug tokens) and spec state,
// plus how many were created in the last 24 hours. GET /api/intake, `dasks intake`.

export interface IntakeReport {
  total: number;
  by_goal: Record<string, number>;
  by_creator: Record<string, number>;
  by_id_family: Record<string, number>;
  by_spec_state: Record<string, number>;
  created_last_24h: number;
}

/** `demo.t-ui-a` → `ui-a`; a one-token slug → that token; no `.t-` → `(other)`. */
export function idFamily(id: string): string {
  const k = id.indexOf('.t-');
  if (k < 0) return '(other)';
  return id.slice(k + 3).split('-').filter(Boolean).slice(0, 2).join('-') || '(other)';
}

/** Counts as an object sorted by count, highest first (then name). */
function counted(names: string[]): Record<string, number> {
  const m = new Map<string, number>();
  for (const n of names) m.set(n, (m.get(n) ?? 0) + 1);
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

export function intakeReport(board: Pick<Board, 'tasks'>, specFacts: ReadonlyMap<string, { spec_state?: string }>, now: Date): IntakeReport {
  const todo: Task[] = board.tasks.filter((t) => t.status === 'todo');
  const since = now.getTime() - 24 * 3600_000;
  return {
    total: todo.length,
    by_goal: counted(todo.map((t) => t.goal)),
    by_creator: counted(todo.map((t) => String(t.owner ?? '').trim() || '(none)')),
    by_id_family: counted(todo.map((t) => idFamily(t.id))),
    by_spec_state: counted(todo.map((t) => specFacts.get(t.id)?.spec_state || 'none')),
    created_last_24h: todo.filter((t) => { const at = Date.parse(t.created); return Number.isFinite(at) && at >= since && at <= now.getTime(); }).length,
  };
}
