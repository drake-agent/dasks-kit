import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError } from './write-commit.ts';
import { loadConfig } from './config.ts';
import { isEvidence } from './transitions.ts';
import { isTaskId, type Task } from './schema.ts';
import { isFields, parseJson } from './unknown.ts';
import { hasKeyShape } from './secret-shapes.ts';
import { validateAsk } from '../../public/user-ask.js';
import * as boardFiles from './board-files.ts';
import { fileCache } from './outcome-cache.ts';
import { type OutcomeFiles, OutcomeIndex } from './outcome-index.ts';

function isLogPath(value: string): boolean { return !!value.trim() && value.length <= 2000 && !/[\r\n\0]/.test(value); }

// needs-spec: the card itself must change (spec, scope, a review cap): todo in the spec-rework lane, for the card's owner.
export const OUTCOME_STATES = ['done', 'failed', 'needs-review', 'needs-user', 'needs-spec'] as const;
export type OutcomeKind = typeof OUTCOME_STATES[number];
/** Why a run failed, when it was not the work's fault: model quota or rate limits. Such failures are recorded but do not
 *  count toward retry_cap (a quota outage must not lock healthy cards); quota_retry_cap bounds them instead. */
export const OUTCOME_CAUSES = ['quota', 'rate-limit', 'infra'] as const;
export type OutcomeCause = typeof OUTCOME_CAUSES[number];
/** ask: a needs-user outcome's decision for the user, in the /api/asks shape (options and a recommendation). */
export interface OutcomeInput { state: OutcomeKind; note: string; evidence: string[]; job?: string; handoff?: string; run_id?: string; attempt?: number; cause?: OutcomeCause; decisions?: string[]; learned?: string[]; ask?: Record<string, unknown> }
/** as_state / as_cause: what the board did with a needs-user outcome that carried no real decision (src/lib/park.ts). The
 *  record keeps the job's own state, so a replay of the same outcome still matches it. */
/** status_kept: the card was done/cancelled when this outcome landed; it was recorded but moved nothing (no route, no ask). */
export interface OutcomeRecord extends OutcomeInput { id: string; job: string; at: string; actor: string; version: number; route?: Route; reset_epoch?: number; response?: Task; as_state?: OutcomeKind; as_cause?: OutcomeCause; status_kept?: 'done' | 'cancelled'; fallback?: true }
export interface Route { kind: 'reviewer' | 'fix' | 'retry' | 'failed-terminal' | 'needs-user' | 'spec-rework'; job: string; next_owner: string; at: string }

// `Decision:` and `Learned:` lines from a job's RESULT.md. Short single lines, capped, and never anything shaped like a
// credential: they are stored on the board and shown to other agents.
const LINES_MAX = 12, LINE_MAX = 240;
const TOKEN_LIKE: RegExp[] = [
  // the shared vendor shapes (secret-shapes.ts) are checked first; these are outcome lines' own looser rules
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:bearer|token|secret|password|passwd|api[_-]?key|access[_-]?key)\s*[:=]\s*\S{8,}/i, /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  // Opaque runs with upper, lower and digits (base64-ish keys, `+` included). Slashes, dots and hyphens split a run, so paths such as
  // data/job-outcomes/2026-10-18/RESULT.md and hyphenated ids pass; lowercase hex such as a git SHA is not one either.
  /(?=[A-Za-z0-9_+]*[A-Z])(?=[A-Za-z0-9_+]*[a-z])(?=[A-Za-z0-9_+]*\d)[A-Za-z0-9_+]{32,}/,
];
export function looksLikeToken(text: string): boolean { return hasKeyShape(text) || TOKEN_LIKE.some((re) => re.test(text)); }
export function parseLines(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > LINES_MAX) throw new HttpError(400, `${field} must be an array of at most ${LINES_MAX} lines`);
  const lines = value.map((line, i) => {
    if (typeof line !== 'string' || !line.trim() || line.length > LINE_MAX || /[\u0000-\u001f\u007f]/.test(line)) throw new HttpError(400, `${field}[${i}] must be one nonempty line of at most ${LINE_MAX} characters`);
    if (looksLikeToken(line)) throw new HttpError(400, `${field}[${i}] looks like a credential; remove it`, { rule: 'token-like' });
    return line.trim();
  });
  return lines.length ? lines : undefined;
}

export function parseOutcome(body: Record<string, unknown>): OutcomeInput {
  const allowed = ['state', 'note', 'evidence', 'job', 'handoff', 'expected_version', 'run_id', 'attempt', 'cause', 'decisions', 'learned', 'ask'];
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw new HttpError(400, 'unknown outcome field');
  const state = OUTCOME_STATES.find((x) => x === body.state);
  if (!state) throw new HttpError(400, 'state must be done, failed, needs-review, needs-user or needs-spec');
  if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > 1500 || /[\r\n]/.test(body.note)) throw new HttpError(400, 'note must be one line');
  const evidence = body.evidence ?? [];
  if (!Array.isArray(evidence) || evidence.length > 20 || !evidence.every((e) => typeof e === 'string' && (state === 'failed' || state === 'needs-spec' ? isLogPath(e) : isEvidence(e)))) throw new HttpError(400, 'evidence must contain PR URLs, log paths or RESULT.md paths');
  if (['done', 'needs-review'].includes(state) && !evidence.length) throw new HttpError(400, 'done/needs-review requires evidence');
  if (body.job !== undefined && (typeof body.job !== 'string' || !body.job.trim() || body.job.length > 240 || /[\r\n]/.test(body.job))) throw new HttpError(400, 'job must be a nonempty single-line id');
  if (body.handoff !== undefined && (typeof body.handoff !== 'string' || body.handoff.replace(/\r\n/g, '\n').trimEnd().split('\n').length > 40 || body.handoff.length > 8000 || body.handoff.includes('dasks-handoff'))) throw new HttpError(400, 'handoff must be markdown of at most 40 lines and 8000 characters');
  if (body.run_id !== undefined && (typeof body.run_id !== 'string' || !body.run_id.trim() || body.run_id.length > 240 || /[\r\n\0]/.test(body.run_id))) throw new HttpError(400, 'run_id must be a nonempty single-line id');
  if (body.attempt !== undefined && (!Number.isSafeInteger(body.attempt) || Number(body.attempt) < 1 || body.run_id === undefined)) throw new HttpError(400, 'attempt must be a positive integer paired with run_id');
  const cause = body.cause === undefined ? undefined : OUTCOME_CAUSES.find((c) => c === body.cause);
  if (body.cause !== undefined && (!cause || state !== 'failed')) throw new HttpError(400, `cause must be ${OUTCOME_CAUSES.join(' or ')}, and only on a failed outcome`);
  const decisions = parseLines(body.decisions, 'decisions'), learned = parseLines(body.learned, 'learned');
  if (body.ask !== undefined) {
    if (state !== 'needs-user') throw new HttpError(400, 'ask is only for a needs-user outcome');
    const errs = validateAsk(body.ask);
    if (errs.length) throw new HttpError(400, `ask is not the decision shape: ${errs.join('; ')}`, { reasons: errs });
  }
  return { ...(body.ask !== undefined ? { ask: body.ask as Record<string, unknown> } : {}), ...(decisions ? { decisions } : {}), ...(learned ? { learned } : {}), ...(typeof body.run_id === 'string' ? { run_id: body.run_id.trim() } : {}), ...(typeof body.attempt === 'number' ? { attempt: body.attempt } : {}), state, note: body.note.trim(), evidence: evidence.map(String), ...(typeof body.job === 'string' ? { job: body.job.trim() } : {}), ...(typeof body.handoff === 'string' ? { handoff: body.handoff.trimEnd() } : {}), ...(cause ? { cause } : {}) };
}
export const ledgerRel = (job: string) => `data/outcomes/${createHash('sha256').update(job).digest('hex')}.json`;
/** The run an outcome is of. A card that never had a run, or was imported with an empty run_id, has an implicit one per job; older
 *  writers kept the empty id in the record. */
export const runIdOf = (o: { job: string; run_id?: string }) => o.run_id || `implicit:${o.job}`;
/** Where an outcome is stored: by its job when the run is implicit, else by the card, the run and the attempt. */
export function outcomeRel(o: { id: string; job: string; run_id?: string; attempt?: unknown }): string {
  const run = runIdOf(o);
  return ledgerRel(run === runIdOf({ job: o.job }) ? o.job : JSON.stringify([o.id, run, o.attempt]));
}
const isText = (value: unknown): value is string => typeof value === 'string';
const isLines = (value: unknown) => Array.isArray(value) && value.every(isText);
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

/** Validate stored fields before counting retries or treating an outcome as a replay. Keep historical input rules. */
function isRecord(o: unknown, file: string): o is OutcomeRecord {
  if (!isFields(o) || !isTaskId(o.id) || !isText(o.job) || !o.job || !isText(o.actor) || !isText(o.at)
    || !Number.isFinite(Date.parse(o.at)) || !isCount(o.version) || !isText(o.note) || !isLines(o.evidence)
    || !OUTCOME_STATES.some((state) => o.state === state)) return false;
  if (o.as_state !== undefined && !OUTCOME_STATES.some((state) => o.as_state === state)) return false;
  if (![o.cause, o.as_cause].every((c) => c === undefined || OUTCOME_CAUSES.some((cause) => cause === c))) return false;
  if (![o.attempt, o.reset_epoch].every((v) => v === undefined || isCount(v))) return false;
  if (![o.decisions, o.learned].every((v) => v === undefined || isLines(v))) return false;
  if (o.response !== undefined && (!isFields(o.response) || o.response.id !== o.id || Number(o.response.version) !== o.version
    || !isText(o.response.status) || !isText(o.response.body))) return false;
  if (o.run_id !== undefined && !isText(o.run_id)) return false;
  return path.basename(outcomeRel({ id: o.id, job: o.job, run_id: o.run_id, attempt: o.attempt })) === file;
}

/** What decisions about another card, or about retries, need of an outcome: all but its texts and the stored answer. */
export type OutcomeFacts = Pick<OutcomeRecord, 'id' | 'job' | 'at' | 'version' | 'run_id' | 'state' | 'as_state' | 'cause' | 'as_cause' | 'reset_epoch'>;
const factsOf = ({ id, job, at, version, run_id, state, as_state, cause, as_cause, reset_epoch }: OutcomeRecord): OutcomeFacts => ({ id, job, at, version, run_id, state, as_state, cause, as_cause, reset_epoch });
const byTime = (a: OutcomeFacts, b: OutcomeFacts) => a.at.localeCompare(b.at) || a.version - b.version;
const remembered = fileCache<OutcomeFacts>();

function readOutcome(dir: string, file: string): OutcomeRecord {
  let row: unknown;
  try { row = parseJson(boardFiles.readFileSync(path.join(dir, file), 'utf8')); } catch { row = null; }
  if (!isRecord(row, file)) throw new HttpError(503, `card outcome ${file} is damaged; restore it from git history`, { retry_after: 5 });
  return row;
}
const OUTCOMES = 'data/outcomes';
/** The outcome files of a board, for an index of them: each read as it is now. */
function looksAt(root: string): OutcomeFiles<OutcomeFacts> {
  const dir = path.resolve(root, OUTCOMES);
  return { list: () => (boardFiles.existsSync(dir) ? boardFiles.readdirSync(dir).filter((f) => f.endsWith('.json')) : []), read: (file) => factsOf(readOutcome(dir, file)) };
}
/** An index of every stored outcome. A text is read only when it was written since the last time (outcome-cache.ts). */
function indexOf(root: string): OutcomeIndex<OutcomeFacts> {
  const dir = path.resolve(root, OUTCOMES), now = looksAt(root), cache = remembered(dir);
  let first = true;
  const index = new OutcomeIndex({ list: now.list, read(file) {
    const at = path.join(dir, file);
    return first ? cache.get(at) ?? factsOf(cache.load(at, () => readOutcome(dir, file), factsOf)) : now.read(file);
  } });
  first = false; cache.done();
  return index;
}
/** The facts of every stored outcome, in no order, and the whole records of the cards `whole` names, by time. Each file is looked at,
 *  so that a damaged one of any card stops the caller. The records are the caller's own. */
function readOutcomes(root: string, whole: (id: string) => boolean): { facts: OutcomeFacts[]; rows: OutcomeRecord[] } {
  const dir = path.resolve(root, OUTCOMES), facts = new Map<string, OutcomeFacts>(), rows: OutcomeRecord[] = [];
  const cache = remembered(dir);
  for (const file of boardFiles.existsSync(dir) ? boardFiles.readdirSync(dir) : []) {
    if (!file.endsWith('.json')) continue;
    const at = path.join(dir, file), hit = cache.get(at);
    if (hit && !whole(hit.id)) { facts.set(file, hit); continue; }
    let row: OutcomeRecord;
    try { row = cache.load(at, () => readOutcome(dir, file), factsOf); } catch (e) { outcomesChanged(root, null); throw e; } // this look stops half way: the served board's lookups take one of their own
    facts.set(file, factsOf(row));
    if (whole(row.id)) rows.push(row);
  }
  cache.done();
  // The served board's lookups know from now on what was found here, told or not.
  if (served?.root === path.resolve(root)) { served.index = new OutcomeIndex(looksAt(root), facts); served.changed.clear(); }
  return { facts: [...facts.values()], rows: rows.sort(byTime) };
}

// Two boards have an index: the one in the sqlite store, which says itself what was written, and the git board this process serves,
// whose server says so (serveOutcomes). Any other reader looks at every file each time.
let stored: { mark: string; index: OutcomeIndex<OutcomeFacts> } | null = null;
let served: { root: string; index: OutcomeIndex<OutcomeFacts> | null; changed: Set<string> } | null = null;
const fileOf = (rel: string) => (path.posix.dirname(rel) === OUTCOMES && rel.endsWith('.json') ? path.posix.basename(rel) : '');

/** The sqlite store's index, as current as reading every row; null in git mode, or inside a transaction. */
function storeIndex(root: string): OutcomeIndex<OutcomeFacts> | null {
  const writes = boardFiles.storeWrites(root), mark = writes?.mark;
  if (!writes || !mark) return null;
  if (stored?.mark === mark) return stored.index;
  const rels = stored && writes.since(stored.mark);
  if (stored && rels) { stored.index.refresh(new Set(rels.map(fileOf).filter(Boolean))); stored.mark = mark; }
  else stored = { mark, index: indexOf(root) }; // the mark is from before the read: a write meanwhile is read again
  return stored.index;
}
/** The served git board's index: as current as the cards the server shows, which it learns of in the same way. */
function servedIndex(root: string): OutcomeIndex<OutcomeFacts> | null {
  if (served?.root !== path.resolve(root)) return null;
  const { changed } = served, index = served.index;
  index?.refresh(changed);
  changed.clear();
  return served.index = index ?? indexOf(root);
}
/** From here on this process tells every change it hears of in the board's files (outcomesChanged): its watcher, its sweep, its timer. */
export function serveOutcomes(root: string): void { served = { root: path.resolve(root), index: null, changed: new Set() }; }
/** A board file (repo-relative) was written, deleted, or cannot be told; null = any may have been. Nothing is read before the next lookup. */
export function outcomesChanged(root: string, rel: string | null): void {
  if (served?.root !== path.resolve(root)) return;
  if (rel === null || rel === OUTCOMES || rel === 'data') { served.index = null; served.changed.clear(); } else if (fileOf(rel)) served.changed.add(fileOf(rel));
}
/** One card's whole records, by time: only its own files are read. */
function rowsIn(index: OutcomeIndex<OutcomeFacts>, root: string, id: string): OutcomeRecord[] {
  const dir = path.resolve(root, OUTCOMES), read = new Map<string, OutcomeRecord>(), other: string[] = [];
  index.check();
  for (const [file] of index.card(id)) {
    let row: OutcomeRecord | undefined;
    try { row = readOutcome(dir, file); } catch { /* the index looks again */ }
    if (row?.id === id) read.set(file, row); else other.push(file);
  }
  // Not what the index has: damaged since, which stops here, deleted, or another card's by now. Or only that read failed.
  if (other.length) { index.refresh(other); index.check(); }
  return index.card(id).map(([file]) => read.get(file) ?? readOutcome(dir, file)).sort(byTime);
}

export const allOutcomes = (root: string): OutcomeRecord[] => readOutcomes(root, () => true).rows;
/** One card's outcomes, to show. What decides on a write asks outcomesFor or retryAllowed: they never trust the server's word. */
export function taskOutcomes(root: string, id: string): OutcomeRecord[] {
  const index = storeIndex(root) ?? servedIndex(root);
  return index ? rowsIn(index, root, id) : readOutcomes(root, (x) => x === id).rows;
}
/** One card's outcomes, and which card has a job, to decide on a write: a job belongs to the card of its first outcome. */
export function outcomesFor(root: string, id: string): { outcomes: OutcomeRecord[]; cardOfJob: (job: string) => string | undefined } {
  const index = storeIndex(root);
  if (index) return { outcomes: rowsIn(index, root, id), cardOfJob: (job) => index.job(job).map(([, o]) => o).sort(byTime)[0]?.id };
  const { facts, rows } = readOutcomes(root, (x) => x === id);
  return { outcomes: rows, cardOfJob: (job) => facts.filter((o) => o.job === job).sort(byTime)[0]?.id };
}
const HANDOFF_BLOCK = /(?:^|\n)## Handoff[ \t]*\n<!-- dasks-handoff -->\n([\s\S]*?)\n<!-- \/dasks-handoff -->/;
export function handoffOf(body: string): string {
  return HANDOFF_BLOCK.exec(body)?.[1] ?? /(?:^|\n)## Handoff[ \t]*\n([\s\S]*?)(?=\n## (?!#)|$)/.exec(body)?.[1].trimEnd() ?? '';
}
export function withHandoff(body: string, handoff: string): string {
  const rest = body.replace(HANDOFF_BLOCK, '').replace(/(?:^|\n)## Handoff[ \t]*\n[\s\S]*?(?=\n## (?!#)|$)/g, '');
  return `${rest.trimEnd()}\n\n## Handoff\n<!-- dasks-handoff -->\n${handoff}\n<!-- /dasks-handoff -->\n`;
}
/** The failed runs of a card in one reset epoch, by the cap that bounds them: retry_cap, quota_retry_cap (quota and rate limits)
 *  and infra_retry_cap (rerouted needs-user outcomes included). */
export interface RunCounts { failed: number; caused: number; infra: number }
/** Counts one card's outcomes for the reset epoch `t` is in. A run counts once in each kind, however many outcomes
 *  it has. Pure: whoever has the rows of a decision counts those. */
export function countRuns(rows: readonly OutcomeFacts[], t: Pick<Task, 'reset_epoch'>): RunCounts {
  const epoch = Number(t.reset_epoch || 0);
  const runs = { failed: new Set<string>(), caused: new Set<string>(), infra: new Set<string>() };
  for (const o of rows) {
    // An infra run that hit infra_retry_cap is stored as needs-spec (as_cause infra): it still counts, so the cap holds.
    const failed = (o.as_state ?? o.state) === 'failed' || (o.as_state === 'needs-spec' && o.as_cause === 'infra');
    if (!failed || (o.reset_epoch ?? 0) !== epoch) continue;
    const cause = o.as_cause ?? o.cause;
    runs[!cause ? 'failed' : cause === 'infra' ? 'infra' : 'caused'].add(runIdOf(o));
  }
  return { failed: runs.failed.size, caused: runs.caused.size, infra: runs.infra.size };
}
/** The same of the stored outcomes, to decide on a write; on a board that did not change this reads no file's text. */
function storedRuns(root: string, t: Task): RunCounts {
  const index = storeIndex(root);
  index?.check();
  return countRuns(index ? index.card(t.id).map(([, o]) => o) : readOutcomes(root, () => false).facts.filter((o) => o.id === t.id), t);
}
/** Failed runs that count toward retry_cap in the current reset epoch: quota / rate-limit / infra failures do not. */
export const failedRuns = (root: string, t: Task): number => storedRuns(root, t).failed;
/** Quota / rate-limit failed runs in the current reset epoch (bounded by quota_retry_cap). */
export const causedRuns = (root: string, t: Task): number => storedRuns(root, t).caused;
/** Infra failed runs in the current reset epoch (bounded by infra_retry_cap), rerouted needs-user outcomes included. */
export const infraRuns = (root: string, t: Task): number => storedRuns(root, t).infra;
/** False when the card is capped in its reset epoch: the terminal lane, or retry_cap, quota_retry_cap or infra_retry_cap
 *  reached. */
export function retryAllowed(root: string, t: Task): boolean {
  const cfg = loadConfig(root);
  if (t.lane === 'failed-terminal') return false;
  const { failed, caused, infra } = storedRuns(root, t);
  return !(failed >= cfg.retry_cap || caused >= cfg.quota_retry_cap || infra >= cfg.infra_retry_cap);
}
export function assertRetryAllowed(root: string, t: Task): void {
  if (!retryAllowed(root, t))
    throw new HttpError(409, 'retry cap reached: the user or the card\'s owner must reset the attempts', { rule: 'retry-cap' });
}
