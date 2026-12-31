// What a person is typing outlives the page's own redraws. A form that goes off the screen unsent (another card or view, the
// card left the list, a lapsed session) is kept by name and given back when its place is drawn again. Only three things end a
// draft: the board took it (settle), the person cancelled it (resetForms), or the person left (forgetForms). Each opened form
// is a draft of its own, so a late answer to an ended one reaches nothing.

import { norm } from './write-replies.js';

/** @import { BoardError } from './board-types.ts' */
/** @typedef {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement} Field */
/** @typedef {{ sending: boolean, ended?: boolean }} Draft */

/** @param {HTMLFormElement} f */
const nameOf = (f) => `${f.dataset.form}|${f.dataset.id ?? ''}`;
/** @type {(root: ParentNode, sel?: string) => HTMLFormElement[]} */
const formsIn = (root, sel = 'form[data-form]') => Array.from(root.querySelectorAll(sel));
/** The controls of `f` that have a name; the pages give one only to inputs, text areas and selects.
 *  @param {HTMLFormElement} f */
export const fieldsOf = (f) => /** @type {Field[]} */ ([...f.elements]).filter((el) => el.name);
/** @type {(el: Field) => el is HTMLSelectElement} */
export const isSelect = (el) => el.matches('select');
/** One person's stretch on this page. A draft of an earlier one is nobody's, and a write of it is not sent any more. */
export let era = 0;
/** @type {WeakMap<HTMLFormElement, Draft>} */
const drafts = new WeakMap(); // form element -> its draft ({ sending }), handed on to the element a redraw puts in its place
/** The draft a form holds; take it before an await, as the form may be drawn anew or emptied meanwhile.
 *  @param {HTMLFormElement} f */
export function draftOf(f) {
  let draft = drafts.get(f);
  if (!draft) drafts.set(f, draft = { sending: false });
  return draft;
}
/** The form that holds `draft`, on the screen or kept; undefined once the draft ended.
 *  @param {Draft} draft */
export const formOf = (draft) => [...formsIn(document), ...kept.values()].find((f) => drafts.get(f) === draft);
/** What the person changed in a form that remembers what it showed (data-base). A field of a save nobody confirmed (inDoubt)
 *  counts as changed whatever it says now: the board may have the value that was sent.
 *  @param {HTMLFormElement} f */
export function formChanges(f) {
  /** @type {Record<string, string>} */
  let base = {}; try { base = JSON.parse(f.dataset.base || '{}'); } catch { /* none */ }
  /** @type {Record<string, string>} */
  const changed = {}, doubt = (f.dataset.doubt ?? '').split(' ');
  for (const [k, v] of new FormData(f)) if (Object.hasOwn(base, k) && (doubt.includes(k) || norm(k, v) !== norm(k, base[k]))) changed[k] = String(v);
  return { base, changed };
}
/** The save of the fields `sent` in `f` may have landed or not: until the board answers for them, they are unsaved.
 *  @param {HTMLFormElement} f @param {Record<string, string>} sent */
export function inDoubt(f, sent) { f.dataset.doubt = Object.keys(sent).join(' '); }
/** @param {Field} el */
const touched = (el) => (isSelect(el) ? el.selectedIndex !== Math.max(0, [...el.options].findIndex((o) => o.defaultSelected)) : el.value.trim() !== el.defaultValue.trim());
/** @param {HTMLFormElement} f */
export const formDirty = (f) => (f.dataset.base ? Object.keys(formChanges(f).changed).length > 0 : fieldsOf(f).some(touched));
/** @param {HTMLFormElement} f */
function showSending(f) {
  /** @type {HTMLButtonElement | null} */
  const b = f.querySelector('[type=submit]');
  if (b) b.disabled = draftOf(f).sending;
}

/** The focused control of `root` as something to find again: a form's field, or the board search.
 *  @param {HTMLElement} root */
function focusIn(root) {
  const el = /** @type {Field | null} */ (document.activeElement);
  if (!el || !root.contains(el)) return null;
  /** @type {HTMLFormElement | null} */
  const form = el.closest('form[data-form]');
  if (!(form && el.name) && !el.matches('.board-q')) return null;
  const typed = isSelect(el) ? null : el; // only text has a caret to put back
  return { form: form && nameOf(form), field: el.name, from: typed?.selectionStart, to: typed?.selectionEnd, dir: typed?.selectionDirection };
}
/** @param {HTMLElement} root @param {NonNullable<ReturnType<typeof focusIn>>} at */
function focusAgain(root, at) {
  const form = at.form && formsIn(root).find((f) => nameOf(f) === at.form);
  /** @type {HTMLInputElement | null} */
  const search = root.querySelector('.board-q');
  const el = at.form ? form && fieldsOf(form).find((x) => x.name === at.field) : search;
  if (!el) return;
  el.focus({ preventScroll: true });
  if (at.from === null || at.from === undefined || isSelect(el)) return;
  el.setSelectionRange(Math.min(at.from, el.value.length), Math.min(at.to ?? at.from, el.value.length), at.dir ?? undefined);
}
/** Whether every choice in `values` is still offered. One that is not (a project archived meanwhile) ends the draft: text
 *  typed for one project must not end up on another.
 *  @param {HTMLFormElement} f @param {Map<string, string>} values */
const offered = (f, values) => fieldsOf(f).every((el) => !isSelect(el) || !values.has(el.name) || [...el.options].some((o) => o.value === values.get(el.name)));

/** @type {Map<string, HTMLFormElement>} */
const kept = new Map(); // name -> the form, off the screen as it was left
/** @param {HTMLFormElement} f */
const unfinished = (f) => formDirty(f) || draftOf(f).sending;
/** Keep what is unsent or on its way in `root`, which is about to be emptied.
 *  @param {HTMLElement} root */
export function keepForms(root) { for (const f of formsIn(root)) if (unfinished(f)) kept.set(nameOf(f), f); }
/** The ids whose `form` holds an unsent text, on the screen or kept.
 *  @param {string} form */
export const draftIds = (form) => [...new Set([...formsIn(document), ...kept.values()].filter((f) => f.dataset.form === form && unfinished(f)).map((f) => f.dataset.id))];
/** Whether edits of the full card `id` wait off the screen.
 *  @param {string} id */
export const waitsInFull = (id) => ['task', 'note'].some((k) => kept.has(`${k}|${id}`));

/** Replace the HTML of `root`, keeping what is being typed in it.
 *  @param {HTMLElement} root @param {string} html */
export function redraw(root, html) {
  const old = new Map(formsIn(root).map((f) => [nameOf(f), f])), at = focusIn(root);
  keepForms(root);
  root.innerHTML = html;
  for (const f of formsIn(root)) {
    const name = nameOf(f), was = old.get(name) ?? kept.get(name);
    kept.delete(name);
    const values = was && new Map(fieldsOf(was).map((el) => [el.name, el.value]));
    if (!was || !values || !offered(f, values)) continue;
    drafts.set(f, draftOf(was));
    for (const el of fieldsOf(f)) { const v = values.get(el.name); if (v !== undefined) el.value = v; }
    showSending(f);
  }
  if (at) focusAgain(root, at);
}
/** Put kept forms back, themselves (base, version, conflict note), in place of the fresh ones just drawn in `root`.
 *  @param {HTMLElement} root */
export function giveBack(root) {
  for (const fresh of formsIn(root)) {
    const f = kept.get(nameOf(fresh)); if (!f) continue;
    kept.delete(nameOf(f));
    if (unfinished(f)) { fresh.replaceWith(f); showSending(f); }
  }
}
/** Put the kept `form` of `id` at the end of `parent`, where none was drawn for it.
 *  @param {Element} parent @param {string} form @param {string} id */
export function putBack(parent, form, id) {
  const f = kept.get(`${form}|${id}`); if (!f) return;
  kept.delete(nameOf(f)); parent.append(f); showSending(f);
}
/** Whether `f` still holds `draft`: a late answer to one that was discarded, or whose person left, changes no form.
 *  @param {HTMLFormElement} f @param {Draft} draft */
export const holds = (f, draft) => formOf(draft) === f;
/** @param {HTMLFormElement} f */
function endDraft(f) { draftOf(f).ended = true; drafts.delete(f); }
/** End the drafts of the forms `sel` names: emptied, and answers still on their way reach nothing. In one region (`root`) only
 *  what it shows; on the whole page, what is kept off the screen too.
 *  @param {string} sel @param {ParentNode} root */
export function resetForms(sel, root = document) {
  for (const f of formsIn(root, sel)) { f.reset(); delete f.dataset.doubt; endDraft(f); showSending(f); }
  if (root === document) for (const [name, f] of kept) if (f.matches(sel)) { endDraft(f); kept.delete(name); }
}
/** The person left: nothing they typed stays, in any region, waiting or on its way. */
export function forgetForms() { era++; kept.clear(); resetForms('form[data-form]'); }

/** Whether an error of sending `draft`, sent in the stretch `owner` (era), still concerns the reader: not once they discarded it, or their session ended, as it
 *  would read as if it were about what is there now. Said all the same: that a login or logout kept a change from being sent,
 *  and, to the one who sent it, that the board may have taken what they discarded since.
 *  @param {BoardError} err @param {Draft} draft @param {number} owner */
export const concerns = (err, draft, owner) => !!err.left || !!err.cancelled || (owner === era && (!draft.ended || !!err.unconfirmed));

/** Run `send` with the draft's button off, on every form a redraw hands it to.
 *  @template T
 *  @param {Draft} draft @param {() => Promise<T>} send */
export async function whileSending(draft, send) {
  const show = () => { const f = formOf(draft); if (f) showSending(f); };
  draft.sending = true; show();
  try { return await send(); } finally { draft.sending = false; show(); }
}

/** The board took what the draft held (`sent`, its FormData): empty the form. If anything was typed since, all of it stays,
 *  choices included, as the new text belongs to them. True when the draft is still there and now empty.
 *  @param {Draft} draft @param {FormData} sent */
export function settle(draft, sent) {
  const f = formOf(draft);
  if (!f || fieldsOf(f).some((el) => el.value !== sent.get(el.name))) return false;
  f.reset();
  draft.sending = false; // nothing of it is on its way: the redraw that follows need not keep it
  if (!f.isConnected) kept.delete(nameOf(f));
  return true;
}
