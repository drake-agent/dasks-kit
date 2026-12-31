import { parseTouches, touchesValue } from './touches.ts';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { gitCommonDir, GIT_BOUND, gitTimeoutNamed, HttpError } from './write-commit.ts';
import { parseFrontmatter, taskFromParsed } from './load.ts';
import { familyFor, TASK_ID_RE, type Family, type SpecFields, type SpecReview, type SpecState, type Task } from './schema.ts';
import { readActivity } from './collab.ts';
import { checkCard } from './contract.ts';
import { currentSpecVersion, parseSpecRecord, readSpecUnlocked, sectionOf, SECTIONS, specPaths, type SpecView } from './spec-read.ts';
import { sameExceptAutoOk } from '../../public/user-ask.js';
import * as boardFiles from './board-files.ts';
import { isHumanActor } from './team.ts';
import { codeOf, messageOf } from './unknown.ts';

// Spec state, Spec blocks and the ready rules (docs/cards.md "Spec review"): "blocked for Spec" lives on the board, the
// implementer can't write its own answer key, and every card (any size) needs a cross-family review of the card text.
//   task frontmatter     spec_state, blocked_by, blocked_at, block_note, blocked_spec_version, spec_review
//   data/claims/<goal>/<slug>.json   {partial, who[]}: every successful claim's effective who

// ---------- families ----------

// Config `families` (exact id or `prefix*` → family) is validated at startup: lib/config.ts familiesConfigErrors.
/** The model family of an actor: configured exact → longest configured prefix → longest default prefix
 *  (schema.ts DEFAULT_FAMILY_PREFIXES) → null: an actor no rule names has no family. */
export function familyOf(actor: string, configured: Record<string, string> = {}): Family | null {
  return familyFor(actor, configured);
}

/** Who an actor is as a tool on a machine: `human-claude-s1@box`, `human-claude@box` and `claude@box` are all
 *  `claude@box` (one harness, sessions or not); any other actor is itself. The answer-key rule compares these. */
export function toolIdentity(actor: string): string {
  const m = /^(?:human-)?(claude|codex)(?:-[a-z0-9]{1,8})?@(.+)$/.exec(actor.trim());
  return m ? `${m[1]}@${m[2]}` : actor.trim();
}

// ---------- state ----------
/** The Acceptance section (the spec store's extractor) has text after its heading line. */
export function hasAcceptance(text: string): boolean {
  const s = sectionOf(text, SECTIONS.acceptance_tests);
  return s !== null && /\S/.test(s.replace(/^[^\r\n]*(\r\n|\r|\n)?/, ''));
}
export const isBlocked = (t: Pick<Task, 'spec_state' | 'blocked_by'>) => t.spec_state === 'blocked' || !!t.blocked_by;
export const reviewOf = (t: Pick<Task, 'spec_review'>): SpecReview | null => (t.spec_review && typeof t.spec_review === 'object' ? t.spec_review as SpecReview : null);

/** When not blocked: the state the spec (and its review) gives. Any size: ready only with a pass on this version. */
export function stateOf(spec: { text: string; version: number } | null, review: SpecReview | null): SpecState {
  if (!spec) return 'none';
  if (!hasAcceptance(spec.text)) return 'draft';
  return review && review.spec_version === spec.version && review.verdict === 'pass' ? 'ready' : 'draft';
}

/** The current spec record, or null (callers hold the repo lock, or accept a read between writes). */
export function currentSpec(root: string, id: string): SpecView | null {
  return currentSpecVersion(root, id) ? readSpecUnlocked(root, id) : null;
}

/** One task's current spec as some reader sees it: the working tree, or the committed tree (git HEAD). */
/** textKey: the text's identity when the reader has one (the committed blob oid): a text edited under an unchanged json
 *  derives its state again. */
interface SpecSource { version: number; meta: () => { sha256?: string; by?: string }; text: () => string; textKey?: string }
function workingSpec(root: string, id: string): SpecSource {
  const v = currentSpecVersion(root, id); const p = specPaths(id);
  return { version: v, meta: () => parseSpecRecord(boardFiles.readFileSync(path.join(root, p.meta(v)), 'utf8'), id, v), text: () => boardFiles.readFileSync(path.join(root, p.text(v)), 'utf8') };
}
const derived = new Map<string, { key: string; state: SpecState }>();
/** The stored field, else blocked, else derived from the spec (cached by the version's hash, not its number: a
 *  rolled-back v1 and the v1 written after it differ). */
function stateFrom(t: Task, src: SpecSource): SpecState {
  if (t.spec_state && t.spec_state !== '') return t.spec_state as SpecState;
  if (isBlocked(t)) return 'blocked';
  if (!src.version) return 'none';
  const key = `${src.version}:${src.meta().sha256 ?? ''}:${src.textKey ?? ''}:${JSON.stringify(t.spec_review ?? null)}`;
  const hit = derived.get(t.id);
  if (hit?.key === key) return hit.state;
  const state = stateOf({ text: src.text(), version: src.version }, reviewOf(t));
  derived.set(t.id, { key, state });
  return state;
}
/** The effective state as the working tree has it. For callers that hold the repo lock, where the working tree is
 *  what is committed; lock-free reads use committedSpecIndex. */
export function effectiveSpecState(root: string, t: Task): SpecState {
  return stateFrom(t, workingSpec(root, t.id));
}

// ---------- lock-free reads: one pinned commit ----------
/** What the read routes show of a task's spec: its state, the current spec's writer and the six task fields. */
export interface SpecFacts { spec_state: SpecState; spec_by: string | null; fields: SpecFields }
export interface SpecIndex { head: string; facts: Map<string, SpecFacts> }
const SPEC_FIELD_NAMES = ['spec_state', 'blocked_by', 'blocked_at', 'block_note', 'blocked_spec_version', 'spec_review'] as const;

const runGit = (root: string, args: string[], input?: Buffer) => {
  try { return execFileSync('git', ['-C', root, '--no-optional-locks', ...args], { input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...GIT_BOUND }); }
  catch (e) { return gitTimeoutNamed(e, args); }
};

const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** The commit HEAD points at, from the ref files (no git process): read on every request, so it must be cheap.
 *  Follows symbolic ref chains (HEAD → refs/heads/alias → refs/heads/main), loose then packed; anything it can't
 *  resolve to an object id falls back to `git rev-parse HEAD`. */
export function headSha(root: string): string {
  const store = boardFiles.storeHead(root); if (store !== null) return store; // sqlite store: its newest change
  try {
    const common = gitCommonDir(root);
    const dotgit = path.join(root, '.git');
    const own = fs.statSync(dotgit).isFile() ? path.resolve(root, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'))![1].trim()) : dotgit; // not-board: git refs
    let v = fs.readFileSync(path.join(own, 'HEAD'), 'utf8').trim(); // not-board: git refs
    for (let hop = 0; hop < 8; hop++) {
      if (OID_RE.test(v)) return v;
      const ref = /^ref:\s*(.+)$/.exec(v)?.[1];
      if (!ref) break;
      let next: string | undefined;
      try { next = fs.readFileSync(path.join(common, ref), 'utf8').trim(); } catch { /* packed */ } // not-board: git refs
      if (next === undefined) {
        let packed = ''; try { packed = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8'); } catch { /* none */ } // not-board: git refs
        next = packed.split('\n').find((l) => l.endsWith(' ' + ref))?.split(' ')[0];
      }
      if (next === undefined) break;
      v = next;
    }
  } catch { /* fall back */ }
  try { return runGit(root, ['rev-parse', '--verify', '-q', 'HEAD']).toString('utf8').trim(); } catch { return ''; }
}

/** A git object the commit names is not in the object store: the whole build fails, nothing from it is cached. */
export class MissingObjectError extends Error {}

/** Blobs by object id: one `git cat-file --batch` for many. */
function catBlobs(root: string, ids: string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (!ids.length) return out;
  // sqlite store: an id is `s<seq>:<rel>` (committedTree), read from the store as it is now
  if (boardFiles.storeHead(root) !== null) { for (const id of ids) out.set(id, boardFiles.readFileSync(path.join(root, id.slice(id.indexOf(':') + 1)))); return out; }
  const buf = runGit(root, ['cat-file', '--batch'], Buffer.from(ids.join('\n') + '\n'));
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    const [oid, type, size] = buf.subarray(i, nl).toString('utf8').split(' ');
    if (type === 'missing' || size === undefined) throw new MissingObjectError(`git object ${oid} is missing`);
    const n = Number(size);
    out.set(oid, buf.subarray(nl + 1, nl + 1 + n));
    i = nl + 1 + n + 1;
  }
  return out;
}

/** Task and spec files of commit `head` with their blob ids. sqlite store: the store's files, id `s<seq>:<rel>` (the
 *  change that last wrote the file names its bytes, as a blob id does). */
function committedTree(root: string, head: string): { oid: string; p: string }[] {
  if (boardFiles.storeHead(root) !== null) return [...boardFiles.storeList('data/tasks'), ...boardFiles.storeList('data/specs')].map((f) => ({ oid: `s${f.seq}:${f.rel}`, p: f.rel }));
  return runGit(root, ['ls-tree', '-r', '-z', '--full-tree', head, '--', 'data/tasks', 'data/specs']).toString('utf8').split('\0').flatMap((e) => {
    const tab = e.indexOf('\t'); return tab < 0 ? [] : [{ oid: e.slice(0, tab).split(' ')[2], p: e.slice(tab + 1) }];
  });
}

// Per task, keyed by the blob ids it was built from: a rebuild re-reads only tasks and specs that changed.
const factsCache = new Map<string, { key: string; facts: SpecFacts }>();
/** sqlite store: the last whole build, good for as long as only this process wrote, and no task or spec. */
let lastBuild: { root: string; mark: string; facts: Map<string, SpecFacts> } | null = null;
/** Spec facts for every task, read from one pinned commit only, never working files or loadBoard objects. A write of another process that is not committed
 *  (or rolls back) is never seen; one that commits is seen once HEAD moves. Lock-free: git reads objects, not the
 *  index or the working tree. Spec text is read only when a state must be derived and is not cached. */
export function committedSpecIndex(root: string, head = headSha(root)): SpecIndex {
  const facts = new Map<string, SpecFacts>();
  if (!head) throw new Error('HEAD does not resolve to a commit');
  const writes = boardFiles.storeWrites(root), mark = writes?.mark, since = mark && lastBuild?.root === root ? writes.since(lastBuild.mark) : null;
  if (mark && since?.isWhole && !since.rels.some((r) => /^data\/(?:tasks|specs)(?:\/|$)/.test(r))) { lastBuild!.mark = mark; return { head, facts: lastBuild!.facts }; }
  const tree = committedTree(root, head);
  const taskBlob = new Map<string, string>();                       // id → blob of data/tasks/<g>/<slug>.md
  const specs = new Map<string, { v: number; meta: string; text: string }>(); // id → current version's blobs
  for (const { oid, p } of tree) {
    let m = /^data\/tasks\/([a-z][a-z0-9]{0,23})\/(t-[a-z0-9-]+)\.md$/.exec(p);
    if (m) { taskBlob.set(`${m[1]}.${m[2]}`, oid); continue; }
    m = /^data\/specs\/([a-z][a-z0-9]{0,23})\/(t-[a-z0-9-]+)\/versions\/([1-9]\d{0,8})\.(json|md)$/.exec(p);
    if (!m) continue;
    const id = `${m[1]}.${m[2]}`; const v = Number(m[3]);
    const cur = specs.get(id) ?? { v: 0, meta: '', text: '' };
    if (v > cur.v) Object.assign(cur, { v, meta: '', text: '' });
    if (v === cur.v) cur[m[4] === 'json' ? 'meta' : 'text'] = oid;
    specs.set(id, cur);
  }
  // the text oid too: a committed edit of the current version's text with its json unchanged must be read again
  const keyOf = (id: string) => `${taskBlob.get(id)}:${specs.get(id)?.meta ?? ''}:${specs.get(id)?.text ?? ''}`;
  const todo = [...taskBlob.keys()].filter((id) => factsCache.get(id)?.key !== keyOf(id));
  const fresh = new Map<string, { key: string; facts: SpecFacts }>(); // into factsCache only when the whole build succeeds
  const blobs = catBlobs(root, [...new Set(todo.flatMap((id) => [taskBlob.get(id)!, specs.get(id)?.meta].filter((x): x is string => !!x)))]);
  // Every changed task file is parsed as YAML (no text shortcut: a key may be quoted or escaped any valid way).
  const parsed = new Map<string, Task | Error>();
  for (const id of todo) {
    const blob = blobs.get(taskBlob.get(id)!);
    if (!blob) throw new MissingObjectError(`git object ${taskBlob.get(id)} (${id}) is missing`);
    const text = blob.toString('utf8');
    try { parsed.set(id, taskFromParsed(parseFrontmatter(text), '', text.length)); } catch (e) { parsed.set(id, e instanceof Error ? e : new Error(String(e))); }
  }
  // A second batch for the spec texts a state has to be derived from (no stored state or block on the task).
  const needText = todo.filter((id) => { const t = parsed.get(id); return specs.get(id)?.text && !(t instanceof Error) && !(t!.spec_state) && !isBlocked(t!); });
  for (const [k, v] of catBlobs(root, needText.map((id) => specs.get(id)!.text))) blobs.set(k, v);
  for (const [id, oid] of taskBlob) {
    const key = keyOf(id);
    const hit = factsCache.get(id);
    if (hit?.key === key) { facts.set(id, hit.facts); continue; }
    let f: SpecFacts = { spec_state: 'none', spec_by: null, fields: {} };
    let cache = true;
    void oid;
    try {
      const p = parsed.get(id)!;
      if (p instanceof Error) throw p;
      const t = p; t.id = id;
      const sp = specs.get(id);
      const metaBlob = sp?.meta ? blobs.get(sp.meta) : undefined;
      if (sp?.meta && !metaBlob) throw new MissingObjectError(`git object ${sp.meta} (${id} spec) is missing`);
      if (sp && (!metaBlob || !sp.text)) throw new Error(`incomplete spec version ${sp.v}`);
      const meta = sp && metaBlob ? parseSpecRecord(metaBlob.toString('utf8'), id, sp.v) : undefined;
      const src: SpecSource = { version: sp?.v ?? 0, meta: () => meta ?? {}, textKey: sp?.text, text: () => (sp?.text ? (blobs.get(sp.text) ?? catBlobs(root, [sp.text]).get(sp.text)!).toString('utf8') : '') };
      const fields = Object.fromEntries(SPEC_FIELD_NAMES.map((k) => [k, t[k]]).filter(([, v]) => v !== undefined));
      f = { spec_state: stateFrom(t, src), spec_by: meta?.by ?? null, fields };
    } catch (e) {
      if (e instanceof MissingObjectError) throw e;
      // A committed card that doesn't parse shows as none (never ready) and is tried again on the next build.
      console.error(`spec index ${id}: ${messageOf(e).split('\n')[0]}`); cache = false;
    }
    if (cache) fresh.set(id, { key, facts: f });
    facts.set(id, f);
  }
  for (const [id, v] of fresh) factsCache.set(id, v);
  lastBuild = mark && fresh.size === todo.length ? { root, mark, facts } : null; // a card that did not parse is tried again
  return { head, facts };
}

// ---------- claim history ----------
export interface ClaimHistory { partial: boolean; who: string[] }
export function claimsRelPath(id: string): string {
  const m = TASK_ID_RE.exec(id);
  if (!m) throw new HttpError(400, `bad task id "${id}"`);
  return path.join('data', 'claims', m[1], `${m[2]}.json`);
}
/** The stored history; null for a task without one (its first claim seeds it). */
export function readClaimHistory(root: string, id: string): ClaimHistory | null {
  try { const h = JSON.parse(boardFiles.readFileSync(path.join(root, claimsRelPath(id)), 'utf8')); return { partial: !!h.partial, who: Array.isArray(h.who) ? h.who.map(String) : [] }; }
  catch (e) { if (codeOf(e) === 'ENOENT') return null; throw new HttpError(500, `claim history of ${id} is unreadable: ${messageOf(e)}`); }
}
const historyContent = (h: ClaimHistory) => JSON.stringify(h, null, 1) + '\n';
/** A new task's empty, complete history (in its create commit). */
export const newClaimHistory = (id: string) => ({ rel: claimsRelPath(id), content: historyContent({ partial: false, who: [] }) });
/** Is `who` an implementer the history may refuse? A partial history refuses nothing. */
export function inHistory(root: string, id: string, who: string): boolean {
  const h = readClaimHistory(root, id);
  return !!h && !h.partial && h.who.includes(who);
}
/** The history file after a successful claim by `who` (and `actor`, when it claimed for them): a task without one is
 *  seeded once (claimed_by + activity claims), as a partial history. */
export function historyAfterClaim(root: string, t: Task, who: string, actor?: string): { rel: string; content: string } {
  let h = readClaimHistory(root, t.id);
  if (!h) {
    const seed = [t.claimed_by || '', ...readActivity(root, t.id).filter((a) => a.action === 'claim').map((a) => a.actor)].filter(Boolean);
    h = { partial: true, who: [...new Set(seed)] };
  }
  for (const name of actor ? [who, actor] : [who]) if (!h.who.includes(name)) h = { ...h, who: [...h.who, name] };
  return { rel: claimsRelPath(t.id), content: historyContent(h) };
}

// ---------- claims ----------
/** Refuse a claim on a blocked card (but for the user) or by an author of the current Acceptance / Oracle. */
export function assertClaimAllowed(root: string, t: Task, who: string, actor: string): void {
  if (isBlocked(t) && !isHumanActor(actor)) throw new HttpError(409, `${t.id} is blocked for Spec: ${t.block_note || 'no note'} (blocked by ${t.blocked_by || '?'})`, { rule: 'spec-blocked', blocked_by: t.blocked_by ?? '', block_note: t.block_note ?? '' });
  const sp = currentSpec(root, t.id);
  const a = sp?.section_authors;
  // By tool identity: a session's draft (human-claude-s1@box) bars the same harness on that machine (claude@box) too.
  const me = toolIdentity(who);
  const wrote = (s: { by: string } | null | undefined) => !!s && toolIdentity(s.by) === me;
  if (a && (wrote(a.acceptance_tests) || wrote(a.oracle)))
    throw new HttpError(409, `you wrote the answer key: ${who} is the same author as the current ${wrote(a.acceptance_tests) ? `Acceptance tests (${a.acceptance_tests!.by})` : `Oracle (${a.oracle!.by})`} of ${t.id}, so it can't implement the card`, { rule: 'answer-key-author' });
}

// ---------- spec writes ----------
const sectionsDiffer = (a: string, b: string) => (Object.values(SECTIONS) as string[]).some((n) => sectionOf(a, n) !== sectionOf(b, n));
/** 403 when a history member adds, changes, removes or restores Acceptance or Oracle (after the 409 and 422 checks). */
export function assertProtectedWrite(root: string, id: string, prevText: string, text: string, actor: string): void {
  if (sectionsDiffer(prevText, text) && inHistory(root, id, actor))
    throw new HttpError(403, `${actor} has claimed ${id}: an implementer can't write its Acceptance tests or Oracle (edits elsewhere are fine)`, { rule: 'implementer-answer-key' });
}
// An auto-ok header line the carry accepts: `true` or `false`, then a comment with no control character and no line or
// paragraph separator (sameExceptAutoOk splits on CR/LF only; the runner's `m`-flag parsers also break at U+2028/2029).
const AUTO_OK_ANY = /^[ \t]*auto-ok[ \t]*:/i;
const AUTO_OK_SAFE = /^[ \t]*auto-ok[ \t]*:[ \t]*(true|false)\b[^\u0000-\u001f\u007f\u0085\u2028\u2029]*$/;
/** What the board and the runners read from a card's header, but auto-ok. */
function readFields(text: string) {
  const v = checkCard(text); const f = { ...v.fields }; delete f['auto-ok'];
  return JSON.stringify([f, v.pass_checks, cardRepo(text), cardTouches(text), cardDeps(text), cardSize(text) ?? null, field(text, 'secrets')]);
}
/** Every auto-ok line of the header (the lines before the first `## ` heading, as contract.ts reads it) is a plain
 *  one-line `auto-ok: true|false  # …` at the line start whose next non-blank line is not an indented or list line:
 *  between `pass_checks:` and its items (blank lines between too), or inside a key's continuation, it would end that
 *  list for line-based readers such as the dask CLI. After the last item it is fine.
 *  Lines after the header (a body example) are not judged: they are the same in both texts
 *  (sameExceptAutoOk). */
function headerAutoOkSafe(text: string): boolean {
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length && !lines[i].startsWith('## '); i++) {
    const l = lines[i];
    if (!AUTO_OK_ANY.test(l)) continue;
    if (!AUTO_OK_SAFE.test(l) || /^[ \t]/.test(l)) return false;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j < lines.length && /^([ \t]+\S|[ \t]*-)/.test(lines[j])) return false;
  }
  return true;
}
/** True when `b` differs from `a` only in auto-ok header line(s), each of them a plain one-line `auto-ok: true|false`, and
 *  every field the board and runners read is the same: the reviewed text is unchanged. */
export function autoOkOnlyChange(a: string, b: string): boolean {
  if (!sameExceptAutoOk(a, b)) return false;
  if (!headerAutoOkSafe(a) || !headerAutoOkSafe(b)) return false;
  return readFields(a) === readFields(b);
}
/** The task fields a new spec version leaves: review cleared, state recomputed (blocked stays blocked). One exception: a
 *  pass on the replaced version moves to the new one when the change is confined to auto-ok header lines (`prevText`, the
 *  replaced version's text; an identical re-put is still a new, unreviewed version). */
export function fieldsAfterSpecWrite(t: Task, spec: { text: string; version: number }, prevText?: string): SpecFields {
  const prev = reviewOf(t);
  if (prevText !== undefined && prev && prev.verdict === 'pass' && prev.spec_version === spec.version - 1 && prevText !== spec.text && autoOkOnlyChange(prevText, spec.text)) {
    const review: SpecReview = { ...prev, spec_version: spec.version };
    return { spec_state: isBlocked(t) ? 'blocked' : stateOf(spec, review), spec_review: review };
  }
  return { spec_state: isBlocked(t) ? 'blocked' : stateOf(spec, null), spec_review: undefined };
}

// ---------- review / block / unblock ----------
export type { SpecFields };

// Card header fields as agents and the spec state read them: the first `key:` line at a line start, up to a `#` comment.


export const field = (text: string, key: string) => (text.match(new RegExp(`^${key}[ \\t]*:[ \\t]*([^\\n#]*)`, 'm'))?.[1] ?? '').trim();
const list = (v: string) => v.split(/[,\s]+/).map((x) => x.trim()).filter((x) => x && !/^(none|-|\[\])$/i.test(x));

/** A card's `depends_on:` ids (comments after the value are ignored). */
export const cardDeps = (text: string) => list(field(text, 'depends_on')).filter((d) => TASK_ID_RE.test(d));

/** A card's `touches:` paths without the repo prefix a spec may write (`app:public/**` → `public/**`), prose dropped
 *  (docs/cards.md "touches"). None = overlaps nothing, not the whole repo; `.` or `**` hold the whole repo. */
export const cardTouches = (text: string) => parseTouches(touchesValue(text));

/** `small` or `big` from a card's `size:` line; anything else is unknown. */
export function cardSize(text: string): 'small' | 'big' | undefined {
  const v = field(text, 'size').toLowerCase().split(/\s/)[0];
  return v === 'small' || v === 'big' ? v : undefined;
}

/** `owner/name` from a card's `repo:` line (comments after the value are ignored). */
export function cardRepo(cardText: string): string {
  const m = cardText.match(/^repo:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/m);
  return m ? m[1].replace(/\.git$/, '') : '';
}
