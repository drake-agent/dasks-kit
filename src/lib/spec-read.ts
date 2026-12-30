import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, isoLocal, withRepoLock } from './write-commit.ts';
import { TASK_ID_RE, isTaskId } from './schema.ts';
import * as boardFiles from './board-files.ts';
import { codeOf, isFields, parseJson } from './unknown.ts';

// Card spec store: each card's spec as versioned text next to its task file, which stays lean (8 KB cap).
//   data/specs/<goal>/<slug>.md                 current text (copy of the latest version)
//   data/specs/<goal>/<slug>/versions/<n>.md    the exact text of version n (authoritative)
//   data/specs/<goal>/<slug>/versions/<n>.json  {version, by, at, note, sha256, section_authors, warnings}
// A write commits all three under the repo lock, so a refusal or a failed commit leaves nothing behind.

export const SPEC_MAX_BYTES = 262_144;      // decoded spec text, UTF-8
export const SPEC_MAX_BODY = 2_097_152;     // raw JSON body of PUT /spec (a spec at the cap written as \uXXXX is ~1.5 MiB)
export const SPEC_NOTE_MAX_BYTES = 4_096;
/** A spec says what to build, why, and how to tell it is done; how to build it is the builder's call. */
export const SPEC_MAX_WORDS = 1_500;
/** The cap for every later version (a spec is already stored): room for a fix line (a decision, an answer) on a full spec. */
export const SPEC_MAX_LATER_WORDS = 1_600;
export const SECTIONS = { acceptance_tests: 'Acceptance tests', oracle: 'Oracle' } as const;

export type SectionAuthor = { by: string; sha256: string } | null;
export type SectionAuthors = { acceptance_tests: SectionAuthor; oracle: SectionAuthor };
export interface SpecMeta { version: number; by: string; at: string; note: string; sha256: string }
export interface SpecView { text: string; metadata: SpecMeta; section_authors: SectionAuthors; warnings?: string[] }
export interface VersionRecord extends SpecMeta { section_authors: SectionAuthors; warnings: string[] }
export interface SpecPut { text: string; expected: number; note: string }

export const sha256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Server time as ISO-8601 with this machine's offset. */
export const isoNow = (d = new Date()): string => isoLocal(d);

/** Repo-relative paths of one task's spec files. */
export function specPaths(id: string) {
  const m = TASK_ID_RE.exec(id);
  if (!m || !isTaskId(id)) throw new HttpError(400, `bad task id "${id}"`);
  const dir = path.join('data', 'specs', m[1], m[2]);
  return { current: `${dir}.md`, text: (n: number) => path.join(dir, 'versions', `${n}.md`), meta: (n: number) => path.join(dir, 'versions', `${n}.json`), versions: path.join(dir, 'versions') };
}

/** The highest stored version: 0 = no spec yet (no versions folder, or a readable one with no `<n>.json`). A folder that
 *  cannot be read (a permission error, a file in its place) is a 503, never 0: a spec may be stored there, and a write
 *  that took it as 0 would store a second version 1 over it. */
export function currentSpecVersion(root: string, id: string): number {
  let names: string[] = [];
  let dir: string;
  try { dir = path.join(root, specPaths(id).versions); } catch { return 0; }   // a bad id has no spec
  try { names = boardFiles.readdirSync(dir); } catch (e) {
    if (codeOf(e) === 'ENOENT') return 0;
    throw new HttpError(503, `the spec versions folder of ${id} cannot be read (${codeOf(e) ?? 'error'}): whether it has a spec is unknown`, { retry_after: 5 });
  }
  return names.reduce((n, f) => { const m = /^([1-9]\d{0,8})\.json$/.exec(f); return m ? Math.max(n, Number(m[1])) : n; }, 0);
}

/** A stored version that cannot be used: 503 as for an unreadable folder, never "no spec" and never written over. */
const damaged = (id: string, n: number, why: string) => new HttpError(503, `version ${n} of the spec of ${id} is damaged (${why}); restore its files in ${specPaths(id).versions} from git history`, { retry_after: 5 });

const isText = (v: unknown): v is string => typeof v === 'string';
const isHash = (v: unknown): v is string => isText(v) && /^[0-9a-f]{64}$/.test(v);
const isAuthor = (v: unknown): v is SectionAuthor => v === null || (isFields(v) && isText(v.by) && v.by !== '' && isHash(v.sha256));
/** The record of version `n` as stored, or why it is none. Its text may be another than `sha256` names: people and older kits
 *  put a text in place by hand. */
function versionRecord(v: unknown, n: number): VersionRecord | string {
  if (!isFields(v)) return 'its record is no object';
  const { version, by, at, note, sha256: hash, section_authors: authors, warnings = [] } = v;
  if (version !== n) return 'its record is of another version';
  if (!isText(by) || !by || !isText(at) || !Number.isFinite(Date.parse(at)) || !isText(note) || !isHash(hash)) return 'its record lacks who wrote it, when, the note or the hash';
  if (!isFields(authors) || !isAuthor(authors.acceptance_tests) || !isAuthor(authors.oracle)) return 'its record lacks the section authors';
  if (!Array.isArray(warnings) || !warnings.every(isText)) return 'its warnings are no list';
  return { version, by, at, note, sha256: hash, section_authors: { acceptance_tests: authors.acceptance_tests, oracle: authors.oracle }, warnings };
}

export function view(text: string, r: VersionRecord): SpecView {
  const { section_authors, warnings, ...metadata } = r;
  return { text, metadata: { version: metadata.version, by: metadata.by, at: metadata.at, note: metadata.note, sha256: metadata.sha256 }, section_authors, ...(warnings.length ? { warnings } : {}) };
}

/** GET: the current spec, or version `version`. 404 with current_spec_version when there is none. */
export function readSpec(root: string, id: string, version?: number): SpecView {
  // Under the repo lock: another process sharing the repo may be between writing versions/<n>.* and its commit (which
  // can still roll back), and that version must not be shown yet.
  return withRepoLock(root, () => readSpecUnlocked(root, id, version));
}
/** readSpec without taking the lock: for callers that hold it (or read a committed version). */
export function readSpecUnlocked(root: string, id: string, version?: number): SpecView {
  const cur = currentSpecVersion(root, id);
  if (!cur) throw new HttpError(404, `${id} has no spec yet`, { current_spec_version: 0 });
  const n = version ?? cur;
  if (n > cur) throw new HttpError(404, `${id} has no spec version ${n}`, { current_spec_version: cur });
  let raw: string;
  try { raw = boardFiles.readFileSync(path.join(root, specPaths(id).meta(n)), 'utf8'); } catch (e) {
    if (codeOf(e) === 'ENOENT') throw new HttpError(404, `${id} has no spec version ${n}`, { current_spec_version: cur });
    throw damaged(id, n, codeOf(e) ?? 'its record cannot be read');
  }
  return view(specText(root, id, n), parseSpecRecord(raw, id, n));
}
/** Both the committed card index and the detail endpoint must accept the same spec record. */
export function parseSpecRecord(raw: string, id: string, n: number): VersionRecord {
  let stored: unknown;
  try { stored = parseJson(raw); } catch { throw damaged(id, n, 'its record is not JSON'); }
  const rec = versionRecord(stored, n);
  if (typeof rec === 'string') throw damaged(id, n, rec);
  return rec;
}
/** The text of stored version `n`, whatever its record says. */
export function specText(root: string, id: string, n: number): string {
  try { return boardFiles.readFileSync(path.join(root, specPaths(id).text(n)), 'utf8'); }
  catch (e) { throw damaged(id, n, codeOf(e) === 'ENOENT' ? 'its text is missing' : codeOf(e) ?? 'its text cannot be read'); }
}
/** Refuses to store version `n` where a file of it is left, or a first one where a current text is: its record is lost, and
 *  the write would replace what remains. */
export function assertSpecSlotFree(root: string, id: string, n: number): void {
  const p = specPaths(id), left = [p.text(n), ...(n === 1 ? [p.current] : [])].find((rel) => boardFiles.existsSync(path.join(root, rel)));
  if (left) throw damaged(id, n, `its record is missing, but ${left} is there`);
}

/** `?version=`: absent → latest; else a positive integer (400 otherwise). */
export function parseVersionParam(v: string | null): number | undefined {
  if (v === null) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(v)) throw new HttpError(400, 'version must be a positive integer');
  return Number(v);
}

/** Request shape of PUT /spec (400): {text, expected_spec_version, note?}, nothing else. */
export function parseSpecPut(body: Record<string, unknown>): SpecPut {
  const extra = Object.keys(body).filter((k) => !['text', 'expected_spec_version', 'note'].includes(k));
  if (extra.length) throw new HttpError(400, `unknown field(s) for a spec write: ${extra.join(', ')} (takes text, expected_spec_version, note)`);
  const { text, expected_spec_version: ev, note = '' } = body;
  if (typeof text !== 'string') throw new HttpError(400, 'text is required (the whole spec, a string)');
  // A lone surrogate would be stored as U+FFFD: the bytes kept would not be the text sent.
  if (!text.isWellFormed()) throw new HttpError(400, 'text is not valid Unicode (lone surrogate)');
  if (typeof ev !== 'number' || !Number.isSafeInteger(ev) || ev < 0)
    throw new HttpError(400, 'expected_spec_version is required: the spec version you last read (0 for the first write)');
  if (typeof note !== 'string' || !note.isWellFormed()) throw new HttpError(400, 'note must be a string');
  if (utf8Bytes(note) > SPEC_NOTE_MAX_BYTES) throw new HttpError(400, `note is over ${SPEC_NOTE_MAX_BYTES} bytes`);
  return { text, expected: ev, note };
}

/** 413 when the decoded text is over the cap. */
export function assertSpecSize(text: string): void {
  const n = utf8Bytes(text);
  if (n > SPEC_MAX_BYTES) throw new HttpError(413, `spec is ${n} bytes; the cap is ${SPEC_MAX_BYTES}`, { bytes: n, max_bytes: SPEC_MAX_BYTES });
}

/** Words in a spec text: runs of non-whitespace. */
export function specWords(text: string): number {
  return text.split(/\s+/u).filter(Boolean).length;
}

/** A `## <name>` section: from its heading line (the first line starting with `## <name>` and no more letters) through
 *  the line before the next `## ` heading, or the end of the text, exact bytes. null when there is none. */
export function sectionOf(text: string, name: string): string | null {
  const head = new RegExp(`^## ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u');
  // Lines end at \r\n, \r or \n, as the contract check reads them (a CR-only card keeps its section authors).
  const eol = /\r\n|\r|\n/g;
  let start = -1, pos = 0;
  for (;;) {
    const m = eol.exec(text);
    const line = text.slice(pos, m ? m.index : text.length);
    if (start < 0) { if (head.test(line)) start = pos; }
    else if (line.startsWith('## ')) return text.slice(start, pos);
    if (!m) break;
    pos = m.index + m[0].length;
  }
  return start < 0 ? null : text.slice(start);
}

/** Each section's author: kept while its hash stays the same as in the previous version, else the writer of this one;
 *  null when the section is gone. An old hash coming back never hands the section back to its old author. */
export function nextSectionAuthors(prev: SectionAuthors, text: string, actor: string): SectionAuthors {
  const out = {} as SectionAuthors;
  for (const k of Object.keys(SECTIONS) as (keyof SectionAuthors)[]) {
    const s = sectionOf(text, SECTIONS[k]);
    if (s === null) { out[k] = null; continue; }
    const h = sha256(s);
    out[k] = prev[k]?.sha256 === h ? prev[k] : { by: actor, sha256: h };
  }
  return out;
}
