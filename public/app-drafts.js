// What a person is typing outlives the page's own redraws. A form that goes off the screen unsent (another card or view, the
// card left the list, a lapsed session) is kept by name and given back when its place is drawn again. Only three things end a
// draft: the board took it (settle), the person cancelled it (resetForms), or the person left (forgetForms). Each opened form
// is a draft of its own, so a late answer to an ended one reaches nothing.

import { norm } from './write-replies.js';

const nameOf = (f) => `${f.dataset.form}|${f.dataset.id ?? ''}`;
const formsIn = (root, sel = 'form[data-form]') => [...root.querySelectorAll(sel)];
const fieldsOf = (f) => [...f.elements].filter((el) => el.name);
/** One person's stretch on this page. A draft of an earlier one is nobody's, and a write of it is not sent any more. */
export let era = 0;
const drafts = new WeakMap(); // form element -> its draft ({ sending }), handed on to the element a redraw puts in its place
/** The draft a form holds; take it before an await, as the form may be drawn anew or emptied meanwhile. */
export function draftOf(f) {
  if (!drafts.has(f)) drafts.set(f, { sending: false });
  return drafts.get(f);
}
/** The form that holds `draft`, on the screen or kept; undefined once the draft ended. */
export const formOf = (draft) => [...formsIn(document), ...kept.values()].find((f) => drafts.get(f) === draft);
/** What the person changed in a form that remembers what it showed (data-base). A field of a save nobody confirmed (inDoubt)
 *  counts as changed whatever it says now: the board may have the value that was sent. */
export function formChanges(f) {
  let base = {}; try { base = JSON.parse(f.dataset.base || '{}'); } catch { /* none */ }
  const changed = {}, doubt = (f.dataset.doubt ?? '').split(' ');
  for (const [k, v] of new FormData(f)) if (Object.hasOwn(base, k) && (doubt.includes(k) || norm(k, v) !== norm(k, base[k]))) changed[k] = String(v);
  return { base, changed };
}
/** The save of the fields `sent` in `f` may have landed or not: until the board answers for them, they are unsaved. */
export function inDoubt(f, sent) { f.dataset.doubt = Object.keys(sent).join(' '); }
const touched = (el) => (el.matches('select') ? el.selectedIndex !== Math.max(0, [...el.options].findIndex((o) => o.defaultSelected)) : el.value.trim() !== el.defaultValue.trim());
export const formDirty = (f) => (f.dataset.base ? Object.keys(formChanges(f).changed).length > 0 : fieldsOf(f).some(touched));
function showSending(f) { const b = f.querySelector('[type=submit]'); if (b) b.disabled = draftOf(f).sending; }

/** The focused control of `root` as something to find again: a form's field, or the board search. */
function focusIn(root) {
  const el = document.activeElement;
  if (!el || !root.contains(el)) return null;
  const form = el.closest('form[data-form]');
  if (!(form && el.name) && !el.matches('.board-q')) return null;
  return { form: form && nameOf(form), field: el.name, from: el.selectionStart, to: el.selectionEnd, dir: el.selectionDirection };
}
function focusAgain(root, at) {
  const form = at.form && formsIn(root).find((f) => nameOf(f) === at.form);
  const el = at.form ? form && fieldsOf(form).find((x) => x.name === at.field) : root.querySelector('.board-q');
  if (!el) return;
  el.focus({ preventScroll: true });
  if (at.from !== null && at.from !== undefined) el.setSelectionRange(Math.min(at.from, el.value.length), Math.min(at.to, el.value.length), at.dir);
}
/** Whether every choice in `values` is still offered. One that is not (a project archived meanwhile) ends the draft: text
 *  typed for one project must not end up on another. */
const offered = (f, values) => fieldsOf(f).every((el) => !el.matches('select') || !values.has(el.name) || [...el.options].some((o) => o.value === values.get(el.name)));

const kept = new Map(); // name -> the form, off the screen as it was left
const unfinished = (f) => formDirty(f) || draftOf(f).sending;
/** Keep what is unsent or on its way in `root`, which is about to be emptied. */
export function keepForms(root) { for (const f of formsIn(root)) if (unfinished(f)) kept.set(nameOf(f), f); }
/** The ids whose `form` holds an unsent text, on the screen or kept. */
export const draftIds = (form) => [...new Set([...formsIn(document), ...kept.values()].filter((f) => f.dataset.form === form && unfinished(f)).map((f) => f.dataset.id))];
/** Whether edits of the full card `id` wait off the screen. */
export const waitsInFull = (id) => ['task', 'note'].some((k) => kept.has(`${k}|${id}`));

/** Replace the HTML of `root`, keeping what is being typed in it. */
export function redraw(root, html) {
  const old = new Map(formsIn(root).map((f) => [nameOf(f), f])), at = focusIn(root);
  keepForms(root);
  root.innerHTML = html;
  for (const f of formsIn(root)) {
    const name = nameOf(f), was = old.get(name) ?? kept.get(name);
    kept.delete(name);
    const values = was && new Map(fieldsOf(was).map((el) => [el.name, el.value]));
    if (!was || !offered(f, values)) continue;
    drafts.set(f, draftOf(was));
    for (const el of fieldsOf(f)) if (values.has(el.name)) el.value = values.get(el.name);
    showSending(f);
  }
  if (at) focusAgain(root, at);
}
/** Put kept forms back, themselves (base, version, conflict note), in place of the fresh ones just drawn in `root`. */
export function giveBack(root) {
  for (const fresh of formsIn(root)) {
    const f = kept.get(nameOf(fresh)); if (!f) continue;
    kept.delete(nameOf(f));
    if (unfinished(f)) { fresh.replaceWith(f); showSending(f); }
  }
}
/** Put the kept `form` of `id` at the end of `parent`, where none was drawn for it. */
export function putBack(parent, form, id) {
  const f = kept.get(`${form}|${id}`); if (!f) return;
  kept.delete(nameOf(f)); parent.append(f); showSending(f);
}
/** Whether `f` still holds `draft`: a late answer to one that was discarded, or whose person left, changes no form. */
export const holds = (f, draft) => formOf(draft) === f;
function endDraft(f) { draftOf(f).ended = true; drafts.delete(f); }
/** End the drafts of the forms `sel` names: emptied, and answers still on their way reach nothing. In one region (`root`) only
 *  what it shows; on the whole page, what is kept off the screen too. */
export function resetForms(sel, root = document) {
  for (const f of formsIn(root, sel)) { f.reset(); delete f.dataset.doubt; endDraft(f); showSending(f); }
  if (root === document) for (const [name, f] of kept) if (f.matches(sel)) { endDraft(f); kept.delete(name); }
}
/** The person left: nothing they typed stays, in any region, waiting or on its way. */
export function forgetForms() { era++; kept.clear(); resetForms('form[data-form]'); }

/** Whether an error of sending `draft`, sent in the stretch `owner` (era), still concerns the reader: not once they discarded it, or their session ended, as it
 *  would read as if it were about what is there now. Said all the same: that a login or logout kept a change from being sent,
 *  and, to the one who sent it, that the board may have taken what they discarded since. */
export const concerns = (err, draft, owner) => !!err.left || !!err.cancelled || (owner === era && (!draft.ended || !!err.unconfirmed));

/** Run `send` with the draft's button off, on every form a redraw hands it to. */
export async function whileSending(draft, send) {
  const show = () => { const f = formOf(draft); if (f) showSending(f); };
  draft.sending = true; show();
  try { return await send(); } finally { draft.sending = false; show(); }
}

/** The board took what the draft held (`sent`, its FormData): empty the form. If anything was typed since, all of it stays,
 *  choices included, as the new text belongs to them. True when the draft is still there and now empty. */
export function settle(draft, sent) {
  const f = formOf(draft);
  if (!f || fieldsOf(f).some((el) => el.value !== sent.get(el.name))) return false;
  f.reset();
  draft.sending = false; // nothing of it is on its way: the redraw that follows need not keep it
  if (!f.isConnected) kept.delete(nameOf(f));
  return true;
}
