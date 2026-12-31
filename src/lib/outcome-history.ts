import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError } from './write-commit.ts';
import { loadConfig } from './config.ts';
import { isEvidence } from './transitions.ts';
import { isTaskId, type Task } from './schema.ts';
import { isFields, messageOf, parseJson } from './unknown.ts';
import { hasKeyShape } from './secret-shapes.ts';
import { validateAsk } from '../../public/user-ask.js';
import * as boardFiles from './board-files.ts';
import { type FolderSight } from './board-files.ts';
import { type StoreFiles, type Written } from './board-sqlite.ts';
import { fileMemories } from './outcome-cache.ts';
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

export const MAX_OUTCOME_NOTE = 1500;
export function parseOutcome(body: Record<string, unknown>): OutcomeInput {
  const allowed = ['state', 'note', 'evidence', 'job', 'handoff', 'expected_version', 'run_id', 'attempt', 'cause', 'decisions', 'learned', 'ask'];
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw new HttpError(400, 'unknown outcome field');
  const state = OUTCOME_STATES.find((x) => x === body.state);
  if (!state) throw new HttpError(400, 'state must be done, failed, needs-review, needs-user or needs-spec');
  if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > MAX_OUTCOME_NOTE || /[\r\n]/.test(body.note)) throw new HttpError(400, 'note must be one line');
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
const memoryOf = fileMemories<OutcomeFacts>();

/** A stored outcome that cannot be used. `of`: the card and the job it is of, when they are as sure as for a whole one: the text is JSON, and
 *  the card, job, run and attempt it names are the ones its file is named after, and the stored answer is of no other card. Of any other
 *  damage nobody can say whose it is. */
class DamagedOutcome extends HttpError {
  readonly of?: { id: string; job: string };
  constructor(file: string, row: unknown) {
    super(503, `card outcome ${file} is damaged; restore it from git history`, { retry_after: 5 });
    if (isFields(row) && isTaskId(row.id) && isText(row.job) && row.job && (row.run_id === undefined || isText(row.run_id))
      && path.basename(outcomeRel({ id: row.id, job: row.job, run_id: row.run_id, attempt: row.attempt })) === file
      && !(isFields(row.response) && row.response.id !== undefined && row.response.id !== row.id)) this.of = { id: row.id, job: row.job };
  }
}
const damageOf = (why: unknown) => (why instanceof DamagedOutcome ? why.of : undefined);
/** Is this damage of this card, or may it be? */
const touches = (id: string) => (why: unknown) => { const of = damageOf(why); return !of || of.id === id; };
/** The outcome a file's text is; throws when it is none. */
function outcomeIn(file: string, text: () => string): OutcomeRecord {
  let row: unknown;
  try { row = parseJson(text()); } catch { row = null; }
  if (!isRecord(row, file)) throw new DamagedOutcome(file, row);
  return row;
}
const readOutcome = (dir: string, file: string) => outcomeIn(file, () => boardFiles.readFileSync(path.join(dir, file), 'utf8'));
const OUTCOMES = 'data/outcomes';
/** The outcome files of a board, for an index of them: each read as it is now. */
function looksAt(root: string): OutcomeFiles<OutcomeFacts> {
  const dir = path.resolve(root, OUTCOMES), memory = memoryOf(dir), inStore = boardFiles.storeHead(root) !== null;
  return {
    list: () => (boardFiles.storeNames(root, OUTCOMES) ?? (boardFiles.existsSync(dir) ? boardFiles.readdirSync(dir) : [])).filter((f) => f.endsWith('.json')),
    read(file) {
      const at = path.join(dir, file);
      if (!inStore) return factsOf(readOutcome(dir, file)); // just written: the next look at all remembers it
      let bytes: Buffer | null = null;
      try { bytes = boardFiles.readFileSync(at); } catch { /* damaged, says the next line */ }
      return factsIn(memory, file, bytes ?? Buffer.alloc(0));
    },
  };
}
/** The facts of an outcome in the sqlite store, by its bytes. */
const factsIn = (memory: ReturnType<typeof memoryOf>, file: string, bytes: Uint8Array): OutcomeFacts => memory.ofBytes(file, bytes, () => factsOf(outcomeIn(file, () => Buffer.from(bytes).toString('utf8'))));
/** The outcome that a path under data/outcomes belongs to, '' = none: the file itself, or a folder in its place, which is damage. */
const outcomeOf = (name: string) => { const [first] = name.split('/'); return first.endsWith('.json') ? first : ''; };
const PAGE = 200;
/** One look at every outcome of the board, a step at a time: the index of them in the end. A text is read as an outcome only when it is
 *  not the one it was the last time (outcome-cache.ts). Between two steps anything can be written: the caller knows of that. `sight`: a
 *  sweep that looked at each file just now, so that only those that changed, or that it did not look at, are touched. */
function* lookAtAll(root: string, sight: FolderSight | null = null): Generator<void, OutcomeIndex<OutcomeFacts>> {
  const dir = path.resolve(root, OUTCOMES), memory = memoryOf(dir), files = looksAt(root), facts = new Map<string, OutcomeFacts>(), damaged = new Set<string>();
  const take = (file: string, read: () => OutcomeFacts) => { try { facts.set(file, read()); } catch { damaged.add(file); } };
  let page = boardFiles.storePage(root, OUTCOMES, '', PAGE);
  if (page) for (; page?.length; page = boardFiles.storePage(root, OUTCOMES, page.at(-1)!.name, PAGE)) {
    for (const { name, content } of page) {
      const file = outcomeOf(name);
      if (file === name) take(name, () => factsIn(memory, name, content)); else if (file) damaged.add(file);
    }
    yield;
  } else for (const [n, file] of (sight ? sight.names.filter((f) => f.endsWith('.json')) : files.list()).entries()) {
    const at = path.join(dir, file);
    take(file, () => memory.get(file, at, sight?.changes.get(file)) ?? factsOf(memory.load(file, at, () => readOutcome(dir, file), factsOf)));
    if (n % PAGE === PAGE - 1) yield;
  }
  memory.keepOnly(facts);
  const index = new OutcomeIndex(files, facts);
  index.refresh(damaged); // says why, or that it is gone or whole by now
  return index;
}
function indexOf(root: string, sight: FolderSight | null = null): OutcomeIndex<OutcomeFacts> {
  restoreFacts(root);
  const look = lookAtAll(root, sight);
  let step = look.next();
  while (!step.done) step = look.next();
  return step.value;
}
/** The facts of every stored outcome, in no order, and the whole records of those that `whole` picks, by time. Each file is looked at.
 *  `damage`: why others cannot be used, all that do not stop the caller (`stops`). The records are the caller's own. */
function readOutcomes(root: string, whole: (o: OutcomeFacts) => boolean, stops: (why: unknown) => boolean = () => true): { facts: OutcomeFacts[]; rows: OutcomeRecord[]; damage: unknown[] } {
  const dir = path.resolve(root, OUTCOMES), facts = new Map<string, OutcomeFacts>(), rows: OutcomeRecord[] = [], damaged = new Map<string, unknown>();
  restoreFacts(root);
  const memory = memoryOf(dir);
  for (const file of boardFiles.existsSync(dir) ? boardFiles.readdirSync(dir) : []) {
    if (!file.endsWith('.json')) continue;
    const at = path.join(dir, file), hit = memory.get(file, at);
    if (hit && !whole(hit)) { facts.set(file, hit); continue; }
    let row: OutcomeRecord;
    try { row = memory.load(file, at, () => readOutcome(dir, file), factsOf); } catch (e) {
      if (stops(e)) { outcomesChanged(root, null); throw e; } // this look stops half way: the served board's lookups take one of their own
      damaged.set(file, e); continue;
    }
    facts.set(file, factsOf(row));
    if (whole(row)) rows.push(row);
  }
  // The served board's lookups know from now on what was found here, told or not. In the sqlite store this is a look inside a
  // transaction, at what may never have been: nothing is kept of it.
  if (boardFiles.storeHead(root) === null) memory.keepOnly(facts);
  if (served?.root === path.resolve(root)) { served.index = new OutcomeIndex(looksAt(root), facts); served.index.refresh(damaged.keys()); served.changed.clear(); served.sight = null; }
  return { facts: [...facts.values()], rows: rows.sort(byTime), damage: [...damaged.values()] };
}

// Two boards have an index: the one in the sqlite store, which says itself what was written, and the git board this process serves,
// whose server says so (serveOutcomes). Any other reader looks at every file each time.
// What the running server read of them stays in run/ over a restart: only the facts, never a note or an answer.
let kept: { root: string; file: string; about: string; /** the store's files when this process began */ files: StoreFiles | null } | null = null;
/** Names the board, and every rule that made facts of a text: a kit with other rules reads each text again. */
const factsAbout = (root: string) => `${path.resolve(root)}#${createHash('sha256').update([factsOf, isRecord, outcomeRel, runIdOf, ledgerRel, isTaskId, isFields].map(String).join() + [...OUTCOME_STATES, ...OUTCOME_CAUSES].join()).digest('hex').slice(0, 16)}`;
let restored = '';
/** The stamp of the store's files that the restored facts are of, until an index is made of them; '' = none. */
let keptStamp = '';
/** Where the store stood then: when its files are no longer the same, this may still tell what was written since. */
let keptStanding = '';
function restoreFacts(root: string): void {
  if (kept?.root !== path.resolve(root) || restored === kept.root) return;
  restored = kept.root;
  [keptStamp, keptStanding = ''] = memoryOf(path.resolve(root, OUTCOMES)).restore(kept.file, kept.about).split(' ');
}
function saveFacts(root: string): void {
  if (kept?.root !== path.resolve(root)) return;
  const memory = memoryOf(path.resolve(root, OUTCOMES)), all = stored?.index.whole() ?? null;
  if (all) memory.keepOnly(all);
  // With the stamp of the store's files only when these are all the outcomes there are, read at the very state that the stamp is of.
  const files = all && memory.isJust(all) ? boardFiles.storeFiles(root) : null, stands = files && boardFiles.storeStanding(root);
  memory.save(kept.file, kept.about, files?.isSettled && files.mark === stored?.mark ? `${files.stamp} ${stands?.mark === files.mark ? stands.text : ''}` : '');
}

/** `mark`: the store's, from before the index was read. */
let stored: { mark: string; index: OutcomeIndex<OutcomeFacts> } | null = null;
/** `changed`: told since the index was made, or since `sight` was: the sweep that the first index can be made from. */
let served: { root: string; index: OutcomeIndex<OutcomeFacts> | null; changed: Set<string>; missed?: boolean; sight: FolderSight | null } | null = null;
const fileOf = (rel: string) => (rel.startsWith(`${OUTCOMES}/`) ? outcomeOf(rel.slice(OUTCOMES.length + 1)) : '');

/** Brings an index up to what was written; false = that does not say enough, every row must be read. */
function catchUp(root: string, index: OutcomeIndex<OutcomeFacts>, written: Written | null): boolean {
  if (!written || written.rels.includes(OUTCOMES)) return false;
  const files = new Set(written.rels.map(fileOf).filter(Boolean));
  if (!written.isWhole) for (const f of index.goneFrom(new Set(boardFiles.storeNames(root, OUTCOMES)))) files.add(f);
  index.refresh(files);
  return true;
}
/** The index of the last run's facts and of what was written since they were kept; null = that cannot be told, every row must be read. */
function keptIndex(root: string): typeof stored {
  restoreFacts(root);
  const files = kept?.root === path.resolve(root) ? kept.files : null, [stamp, stands] = [keptStamp, keptStanding];
  keptStamp = keptStanding = '';
  if (!files || !stamp) return null;
  const since = files.stamp === stamp ? { mark: files.mark, written: { rels: [], isWhole: true } } : boardFiles.storeWrittenSince(root, stands);
  if (!since) return null;
  const index = new OutcomeIndex(looksAt(root), memoryOf(path.resolve(root, OUTCOMES)).values());
  return catchUp(root, index, since.written) ? { mark: since.mark, index } : null;
}
/** The sqlite store's index, as current as reading every row; null in git mode, or inside a transaction. Of what others wrote, only the rows
 *  that the store's log leads to are read (board-log.ts); every row when it cannot say. */
function storeIndex(root: string): OutcomeIndex<OutcomeFacts> | null {
  const writes = boardFiles.storeWrites(root), mark = writes?.mark;
  if (!writes || !mark) return null;
  stored ??= keptIndex(root);
  if (stored?.mark === mark) return stored.index;
  if (stored && catchUp(root, stored.index, writes.since(stored.mark))) stored.mark = mark;
  else { stored = { mark, index: indexOf(root) }; saveFacts(root); } // the mark is from before the read: a write meanwhile is read again
  return stored.index;
}
/** The served git board's index: as current as the cards the server shows, which it learns of in the same way. */
function servedIndex(root: string): OutcomeIndex<OutcomeFacts> | null {
  if (served?.root !== path.resolve(root)) return null;
  if (!served.index) { served.index = indexOf(root, served.sight); served.sight = null; saveFacts(root); }
  served.index.refresh(served.changed);
  served.changed.clear();
  return served.index;
}
/** This process serves the board from here on. It tells every change it hears of in the board's files (outcomesChanged): its watcher, its
 *  sweep, its timer. What it reads of the outcomes is kept for its next start. `sight`: what the server's first sweep saw of their folder;
 *  whatever changes after that sweep must be told. */
export function serveOutcomes(root: string, sight: FolderSight | null = null): void {
  const at = path.resolve(root);
  if (boardFiles.storeHead(root) === null) served = { root: at, index: null, changed: new Set(), sight };
  kept = { root: at, file: path.join(at, 'run', 'outcome-facts.json'), about: factsAbout(root), files: boardFiles.storeFiles(root) }; restored = keptStamp = keptStanding = '';
}
/** The server stops: what it read since the last look at all is kept too. */
export function outcomesServed(root: string): void {
  if (!restored) return;
  if (stored && !isCold(root)) { storeIndex(root); boardFiles.settleStore(root); } // as current as it can be without reading them all
  saveFacts(root);
}

/** Would a lookup now have to look at every outcome first? */
function isCold(root: string): boolean {
  const writes = boardFiles.storeWrites(root);
  if (writes) return writes.mark !== null && (!stored || (stored.mark !== writes.mark && !writes.since(stored.mark)));
  return served?.root === path.resolve(root) && !served.index;
}
const STEP_MS = 8, TRIES = 3;
/** Looks at all of them without holding up the server: it goes on with other requests every few milliseconds. What was written meanwhile
 *  is looked at again; when that cannot be told, all of them are, and after a few times the next lookup does it in one go. */
async function warm(root: string): Promise<void> {
  restoreFacts(root);
  if (boardFiles.storeWrites(root)) stored ??= keptIndex(root);
  for (let i = 0; i < TRIES && isCold(root); i++) {
    const mark = boardFiles.storeWrites(root)?.mark, of = served, look = lookAtAll(root, of?.sight);
    if (of) of.missed = false;
    let step: IteratorResult<void, OutcomeIndex<OutcomeFacts>>, since = performance.now();
    while (!(step = look.next()).done) if (performance.now() - since > STEP_MS) { await new Promise((r) => setImmediate(r)); since = performance.now(); }
    if (!isCold(root)) return; // a lookup that could not wait did it
    if (mark) stored = { mark, index: step.value }; // storeIndex asks what was written since
    else if (of && of === served && !of.missed) { of.index = step.value; of.sight = null; } // servedIndex looks at what was told since
  }
  saveFacts(root);
}
let warming: { root: string; done: Promise<void> } | null = null;
/** For a request that will look an outcome up: what to wait for first, null = nothing. */
export function outcomesReady(root: string): Promise<void> | null {
  if (!isCold(root)) return null;
  if (warming?.root !== root) {
    const mine = { root, done: warm(root).catch((e: unknown) => { console.error(`outcomes: ${messageOf(e)}`); }).finally(() => { if (warming === mine) warming = null; }) };
    warming = mine;
  }
  return warming.done;
}
/** A board file (repo-relative) was written, deleted, or cannot be told; null = any may have been. Nothing is read before the next lookup. */
export function outcomesChanged(root: string, rel: string | null): void {
  if (served?.root !== path.resolve(root)) return;
  if (rel === null || rel === OUTCOMES || rel === 'data') { served.index = null; served.changed.clear(); served.missed = true; served.sight = null; } else if (fileOf(rel)) served.changed.add(fileOf(rel));
}
/** Damage that lookups go on without is said once on stderr, not with each of them. */
let told = new Set<string>();
function tell(damage: unknown[]): void {
  const now = new Set(damage.map(messageOf));
  for (const what of now) if (!told.has(what)) console.error(`outcomes: ${what} (cards are shown without it meanwhile)`);
  told = now;
}
/** One card's whole records, by time: only its own files are read. */
function rowsIn(index: OutcomeIndex<OutcomeFacts>, root: string, id: string, stops: (why: unknown) => boolean): { rows: OutcomeRecord[]; damage: unknown[] } {
  const dir = path.resolve(root, OUTCOMES), read = new Map<string, OutcomeRecord>(), other: string[] = [];
  let damage = index.check(stops);
  for (const [file] of index.card(id)) {
    let row: OutcomeRecord | undefined;
    try { row = readOutcome(dir, file); } catch { /* the index looks again */ }
    if (row?.id === id) read.set(file, row); else other.push(file);
  }
  // Not what the index has: damaged since, deleted, or another card's by now. Or only that read failed.
  if (other.length) { index.refresh(other); damage = index.check(stops); }
  return { rows: index.card(id).map(([file]) => read.get(file) ?? readOutcome(dir, file)).sort(byTime), damage };
}

/** Every outcome, by time. A damaged one stops the caller, or is told to `damaged` and left out, for one who only reports. */
export function allOutcomes(root: string, damaged?: (why: string) => void): OutcomeRecord[] {
  const { rows, damage } = readOutcomes(root, () => true, () => !damaged);
  for (const why of damage) damaged?.(messageOf(why));
  return rows;
}
/** One card's outcomes, to show: all that can be read. `isIncomplete`: a damaged one is this card's, or may be. What decides on a write asks
 *  outcomesFor or retryAllowed: they stop at such damage, and never trust the server's word. */
export function taskOutcomes(root: string, id: string): { outcomes: OutcomeRecord[]; isIncomplete: boolean } {
  const index = storeIndex(root) ?? servedIndex(root), none = () => false;
  const { rows, damage } = index ? rowsIn(index, root, id, none) : readOutcomes(root, (o) => o.id === id, none);
  tell(damage);
  return { outcomes: rows, isIncomplete: damage.some(touches(id)) };
}
/** The whole outcomes that `pick` takes by their facts, by time. A damaged one of any card stops the caller. */
export function outcomesWhere(root: string, pick: (o: OutcomeFacts) => boolean): OutcomeRecord[] {
  const index = storeIndex(root), dir = path.resolve(root, OUTCOMES);
  if (!index) return readOutcomes(root, pick).rows;
  index.check(() => true);
  // By name before by time, as a listing has them: the index holds them in the order they were read, which a restart changes.
  return [...index.whole()!].filter(([, o]) => pick(o)).map(([file]) => file).sort().map((file) => readOutcome(dir, file)).sort(byTime);
}
/** One card's outcomes, and which card has a job, to decide on a write: a job belongs to the card of its first outcome. Damage that is, or
 *  may be, this card's stops the caller; that of a job of another card stops who asks for that job. */
export function outcomesFor(root: string, id: string): { outcomes: OutcomeRecord[]; cardOfJob: (job: string) => string | undefined } {
  const index = storeIndex(root), all = index ? null : readOutcomes(root, (o) => o.id === id, touches(id));
  const { rows, damage } = all ?? rowsIn(index!, root, id, touches(id));
  const ofJob = (job: string) => (all ? all.facts.filter((o) => o.job === job) : index!.job(job).map(([, o]) => o));
  return { outcomes: rows, cardOfJob(job) {
    const why = damage.find((e) => damageOf(e)?.job === job);
    if (why) throw why;
    return ofJob(job).sort(byTime)[0]?.id;
  } };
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
  const index = storeIndex(root), stops = touches(t.id);
  index?.check(stops);
  return countRuns(index ? index.card(t.id).map(([, o]) => o) : readOutcomes(root, () => false, stops).facts.filter((o) => o.id === t.id), t);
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
