// An edit form against the board: what it showed when drawn, and a save refused because the board had moved on. It changes that
// one form; drawing the panel again is the caller's.
import { formChanges, holds } from './app-drafts.js';
import { $, esc, toast } from './app-html.js';
import { t, tt } from './app-lang.js';
import { api } from './app-session.js';
import { norm, showsNode } from './write-replies.js';

/** A form remembers what it showed (data-base) and the version it was rendered from (data-version): a save sends only the
 *  fields the user changed, measured against that, never against data a live reload brought in meanwhile. */
const valueOf = (o, k) => (k === 'done_criteria' ? (o[k] || []).join('\n') : String(o[k] ?? ''));
export const baseAttrs = (o, keys, version) => `data-base="${esc(JSON.stringify(Object.fromEntries(keys.map((k) => [k, valueOf(o, k)]))))}"${version !== undefined ? ` data-version="${esc(version)}"` : ''}`;
/** After a successful save the baseline becomes what was sent (normalized like the server stores it): anything typed
 *  while the request was on its way still differs from it, so it stays an unsaved edit. */
export function rebase(f, sent, version) {
  const { base } = formChanges(f);
  for (const [k, v] of Object.entries(sent)) if (Object.hasOwn(base, k)) base[k] = norm(k, v);
  setBase(f, base, version);
}
/** Measure the form against `base` from now on; the values in it stay. */
function setBase(f, base, version) {
  f.dataset.base = JSON.stringify(base); delete f.dataset.doubt;
  if (version !== undefined) f.dataset.version = String(version);
  for (const el of f.elements) if (Object.hasOwn(base, el.name)) { // what a reset goes back to, too
    const v = el.value;
    if (el.matches('select')) for (const o of el.options) o.defaultSelected = o.value === base[el.name]; else el.defaultValue = base[el.name];
    el.value = v;
  }
}

// ---------- a save refused because the board had moved on ----------
const nodeIn = (b, id) => (id === 'north' ? b.northstar : b.goals.flatMap((g) => [g, ...g.milestones]).find((x) => x.id === id));
/** The card, goal or milestone as the board has it now. */
async function currentOf(form, id) {
  if (form === 'task') return api(`/api/tasks/${encodeURIComponent(id)}`);
  return nodeIn(await api('/api/board'), id);
}
/** Whether the board, read again now, has the fields `sent` on this goal, milestone or north star (showsNode); no when it cannot be read. */
export async function nodeHas(id, sent, since) {
  try { const b = await api('/api/board'); return showsNode(b, nodeIn(b, id), sent, since); } catch { return false; }
}
/** A save of `f` got a 409: nothing was written. The form keeps every edit, later ones too, and shows what the board says
 *  now; nothing else on the page is touched. A form that left the screen waits (keepForms) until its panel is drawn again;
 *  one whose edits were discarded meanwhile, also while the board is asked here, gets nothing. */
export async function saveRefused(f, draft, err) {
  const { id, form, version } = f.dataset, { base } = formChanges(f);
  const o = await currentOf(form, id);
  if (!holds(f, draft)) return;
  const now = o && Object.fromEntries(Object.keys(base).map((k) => [k, valueOf(o, k)]));
  const moved = now ? Object.keys(base).filter((k) => norm(k, now[k]) !== norm(k, base[k])) : [];
  if (!moved.length && (!o || String(o.version ?? 0) === String(version ?? 0))) { toast(err.message, true); return; } // refused for another reason
  const shown = (k) => { const el = f.elements.namedItem(k); return (el.matches('select') && [...el.options].find((x) => x.value === now[k])?.textContent) || now[k] || '—'; };
  f.querySelector('.form-conflict')?.remove();
  f.querySelector('.actions').insertAdjacentHTML('beforebegin', `<div class="ds-banner form-conflict" data-tone="warning" role="alert" data-now="${esc(JSON.stringify({ now, version: o.version }))}"><div class="ds-banner-body"><div class="ds-banner-title">${esc(t(moved.length ? 'conflict.fields' : 'conflict.other'))}</div>
    <dl>${moved.map((k) => `<dt>${esc(t(`f.${{ needs_user: 'needs', done_criteria: 'criteria' }[k] ?? k}`))}</dt><dd>${esc(shown(k))}</dd>`).join('')}</dl>
    <div class="actions"><button type="button" class="ds-button" data-variant="secondary" data-size="sm" data-action="conflict-mine">${esc(t('conflict.mine'))}</button><button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="conflict-theirs">${esc(t('conflict.theirs'))}</button></div></div></div>`);
  if (f.isConnected) {
    // A previous sign-in or save notice can still cover the choice on a phone.
    $('#toast').hidden = true;
    f.querySelector('.form-conflict').scrollIntoView({ block: 'nearest' });
    return;
  }
  toast(t('conflict.waiting', { title: tt(o) }), true);
}
/** The reader chose, having seen the board's values. `mine`: their edits stay and every other field takes the board's value;
 *  else all fields do. Either way the next save names the version they saw, so a change after it is refused again. */
export function resolveConflict(f, mine) {
  const note = f.querySelector('.form-conflict'), { now, version } = JSON.parse(note.dataset.now), { changed } = formChanges(f);
  for (const el of f.elements) if (Object.hasOwn(now, el.name) && !(mine && Object.hasOwn(changed, el.name))) {
    if (el.matches('select') && ![...el.options].some((o) => o.value === now[el.name])) el.add(new Option(now[el.name], now[el.name]));
    el.value = now[el.name];
  }
  setBase(f, now, version); note.remove();
  f.querySelector('[type=submit]').focus({ preventScroll: true });
}
