import path from 'node:path';
import { HttpError, commitFiles, readTask, updateTask, withRepoLock } from './write.ts';
import { assertProtectedWrite, autoOkOnlyChange, fieldsAfterSpecWrite, reworkDone, reworkReset } from './spec-state.ts';
import { checkCard } from './contract.ts';
import { loadConfig } from './config.ts';
import { touchesErrors, touchesValue } from './touches.ts';
import { doneLineCheck } from './done-line.ts';
import * as boardFiles from './board-files.ts';
import {
  SPEC_MAX_WORDS, SPEC_MAX_LATER_WORDS, type SectionAuthors, type SpecView, type VersionRecord, type SpecPut, sha256,
  isoNow, specPaths, currentSpecVersion, view, specWords, nextSectionAuthors,
} from './spec-read.ts';
export {
  SPEC_MAX_BYTES, SPEC_MAX_BODY, SPEC_NOTE_MAX_BYTES, SPEC_MAX_WORDS, SPEC_MAX_LATER_WORDS, SECTIONS, type SectionAuthor,
  type SectionAuthors, type SpecMeta, type SpecView, type VersionRecord, type SpecPut, isoNow, specPaths,
  currentSpecVersion, readSpec, readSpecUnlocked, parseVersionParam, parseSpecPut, assertSpecSize, specWords, sectionOf,
  nextSectionAuthors,
} from './spec-read.ts';

/** The word cap as card contract reasons ([] when the write is fine): SPEC_MAX_WORDS for a first version,
 *  SPEC_MAX_LATER_WORDS once a spec is stored. Checked on write only: a write that changes only the auto-ok header lines
 *  (the user's answer to an ask) always goes through, and a spec stored over the cap before it existed stays readable and
 *  still takes a write that does not make it longer. */
export function specWordErrors(text: string, prevText: string | undefined): string[] {
  const n = specWords(text);
  const cap = prevText === undefined ? SPEC_MAX_WORDS : SPEC_MAX_LATER_WORDS;
  if (n <= cap) return [];
  if (prevText !== undefined) {
    const before = specWords(prevText);
    if (autoOkOnlyChange(prevText, text) || (before > cap && n <= before)) return [];
  }
  return [`spec is ${n} words; the cap is ${cap}. Keep what to build, why, the done check and the tests that prove it; leave out how to build it (file-by-file plans, step lists, code to paste): the builder reads the code and decides`];
}

/** PUT /spec after the shape, task and size checks: version (409) → contract and touches (422) → protected sections (403)
 *  → commit a new version, with the task's spec fields when they change. */
export function writeSpec(root: string, id: string, put: SpecPut, actor: string, now = new Date()): SpecView {
  return withRepoLock(root, () => {
    const w = prepareSpecWrite(root, id, put, actor, now);
    // The task's spec fields (review cleared, or carried over an auto-ok-only change; state recomputed) go in the same
    // commit when they change.
    const task = readTask(root, id);
    const f = fieldsAfterSpecWrite(task, { text: w.text, version: w.rec.version }, w.prevText);
    // A spec-rework card goes back to the pool (src/lib/park.ts) only when its spec turns ready: here only the auto-ok
    // carry of a pass; a draft still waits for its review (reviewSpec / unblockSpec move it then).
    const lane = reworkDone(task, f.spec_state);
    if (lane || f.spec_state !== task.spec_state || task.spec_review != null) updateTask(root, id, lane ?? {}, actor, { specFields: f, action: 'spec', extraFiles: w.files, now, warnings: [], ...(lane ? reworkReset(root, task) : {}) });
    else commitFiles(root, w.files, `${actor}: spec ${id} v${w.rec.version}`);
    return view(w.text, w.rec);
  });
}

/** Every check of a spec write and the three files it would commit, without committing them. The caller holds the repo
 *  lock and commits `files` itself (writeSpec, or a task write that carries the spec in the same commit). */
/** Do two spec texts name the same implementer and reviewer (header impl / review lines, as checkCard reads them)? */
function samePair(a: string, b: string): boolean {
  const fa = checkCard(a).fields, fb = checkCard(b).fields;
  return (fa.impl ?? '') === (fb.impl ?? '') && (fa.review ?? '') === (fb.review ?? '');
}

export function prepareSpecWrite(root: string, id: string, put: SpecPut, actor: string, now = new Date()): { text: string; prevText: string | undefined; rec: VersionRecord; files: { rel: string; content: string }[]; view: () => SpecView } {
  const p = specPaths(id);
  const cur = currentSpecVersion(root, id);
  if (put.expected !== cur)
    throw new HttpError(409, `spec of ${id} is at version ${cur}, not ${put.expected}: re-read it (GET /api/tasks/${id}/spec) and retry`, { current_spec_version: cur });
  const text = put.text;
  const verdict = checkCard(text, loadConfig(root).families);
  const prevText = cur ? boardFiles.readFileSync(path.join(root, p.text(cur)), 'utf8') : undefined;
  // The pair rule judges a new spec, or a write that changes the impl / review lines: a stored pair this write leaves as
  // it is (an older spec's model names, say) is a warning, so a body edit or the user's auto-ok answer still goes through.
  if (prevText !== undefined && samePair(prevText, text)) {
    const pair = verdict.errors.filter((e) => e.startsWith('PAIR REFUSED'));
    verdict.errors = verdict.errors.filter((e) => !pair.includes(e));
    verdict.warnings.push(...pair.map((e) => `${e} (kept: this write does not change impl or review)`));
  }
  // Only a touches line this write changes is judged: a body edit or the user's auto-ok answer on a card whose touches line
  // is prose still goes through.
  const touches = touchesValue(text);
  if (prevText === undefined || touches !== touchesValue(prevText)) verdict.errors.push(...touchesErrors(touches));
  // The finish line (done_when / done_at): required on a first spec and once a card has one; older specs warn.
  const dl = doneLineCheck(text, prevText);
  verdict.errors.push(...dl.errors); verdict.warnings.push(...dl.warnings);
  verdict.errors.push(...specWordErrors(text, prevText));
  if (verdict.errors.length)
    throw new HttpError(422, `the spec breaks the card contract (${verdict.errors.length} reason${verdict.errors.length > 1 ? 's' : ''})`, { reasons: verdict.errors, warnings: verdict.warnings });
  const prev: SectionAuthors = cur ? (JSON.parse(boardFiles.readFileSync(path.join(root, p.meta(cur)), 'utf8')) as VersionRecord).section_authors : { acceptance_tests: null, oracle: null };
  // 403 last: a claimant of this card adding, changing, removing or restoring Acceptance / Oracle.
  assertProtectedWrite(root, id, prevText ?? '', text, actor);
  const n = cur + 1;
  const rec: VersionRecord = { version: n, by: actor, at: isoNow(now), note: put.note, sha256: sha256(text), section_authors: nextSectionAuthors(prev, text, actor), warnings: verdict.warnings };
  const files = [
    { rel: p.text(n), content: text },
    { rel: p.meta(n), content: JSON.stringify(rec, null, 1) + '\n' },
    { rel: p.current, content: text },
  ];
  return { text, prevText, rec, files, view: () => view(text, rec) };
}
