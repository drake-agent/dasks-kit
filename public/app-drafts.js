// What a person is typing outlives a redraw. redraw() replaces a screen's HTML and gives each form that is still there its
// values, focus and selection back. Each opened form is a draft of its own: closed and opened again, or emptied for another
// person, it is a new one, so neither old text nor a late answer to the old one reaches it.

const nameOf = (f) => `${f.dataset.form}|${f.dataset.id ?? ''}`;
const formsIn = (root, sel = 'form[data-form]') => [...root.querySelectorAll(sel)];
const fieldsOf = (f) => [...f.elements].filter((el) => el.name);
/** One person's stretch on this page. A draft of an earlier one is nobody's, and a write of it is not sent any more. */
export let era = 0;
const drafts = new WeakMap(); // form element -> its draft ({ sending, era }), handed on to the element a redraw puts in its place
/** The draft a form holds; take it before an await, as the form may be drawn anew or emptied meanwhile. */
export function draftOf(f) {
  if (!drafts.has(f)) drafts.set(f, { sending: false, era });
  return drafts.get(f);
}
/** The form on screen that holds `draft`; undefined once it was closed or emptied. */
export const formOf = (draft) => formsIn(document).find((f) => drafts.get(f) === draft);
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

let parked = new WeakMap(); // root -> its drafts whose forms are off the screen only until the same person logs in again
/** Replace the HTML of `root`, keeping what is being typed in it. `park`: a form that goes now may come back, so its draft
 *  waits; the first redraw without it gives the draft back or lets it go. */
export function redraw(root, html, park = false) {
  const old = new Map(formsIn(root).map((f) => [nameOf(f), { draft: draftOf(f), values: new Map(fieldsOf(f).map((el) => [el.name, el.value])) }]));
  const at = focusIn(root), waiting = parked.get(root) ?? new Map();
  root.innerHTML = html;
  for (const f of formsIn(root)) {
    const name = nameOf(f), was = old.get(name) ?? waiting.get(name);
    old.delete(name); waiting.delete(name);
    if (!was || !offered(f, was.values)) continue;
    drafts.set(f, was.draft);
    for (const el of fieldsOf(f)) if (was.values.has(el.name)) el.value = was.values.get(el.name);
    showSending(f);
  }
  if (park) parked.set(root, new Map([...waiting, ...old])); else parked.delete(root);
  if (at) focusAgain(root, at);
}

const held = new Map(); // forms the board refused after they had left the screen, by name
/** Keep form `f` (off the screen, as it was left) until its place is drawn again; not when its person is gone. */
export function holdForm(f, draft) { if (draft.era === era) held.set(nameOf(f), f); }
export const isOver = (draft) => draft.era !== era;
/** Put the held forms back in place of the fresh ones just drawn in `root`. */
export function giveBack(root) {
  for (const fresh of formsIn(root)) {
    const f = held.get(nameOf(fresh)); if (!f) continue;
    held.delete(nameOf(f)); fresh.replaceWith(f); showSending(f);
  }
}

/** Empty the forms `sel` names in `root`; what they held is over, answers still on their way included. */
export function resetForms(root, sel) {
  parked.delete(root);
  for (const f of formsIn(root, sel)) { f.reset(); drafts.delete(f); showSending(f); }
}
/** The person left: nothing they typed stays, in any region, waiting or on its way. */
export function forgetForms() { era++; parked = new WeakMap(); held.clear(); resetForms(document, 'form[data-form]'); }

/** Run `send` with the draft's button off, on every form a redraw hands it to. */
export async function whileSending(draft, send) {
  const show = () => { const f = formOf(draft); if (f) showSending(f); };
  draft.sending = true; show();
  try { return await send(); } finally { draft.sending = false; show(); }
}

/** The board took what the draft held (`sent`, its FormData): empty the form. If anything was typed since, all of it stays,
 *  choices included, as the new text belongs to them. True when the form is on screen and now empty. */
export function settle(draft, sent) {
  const f = formOf(draft);
  if (!f || fieldsOf(f).some((el) => el.value !== sent.get(el.name))) return false;
  f.reset();
  return true;
}
