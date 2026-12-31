// "New since you last looked" on a project page. The last look is kept in this browser, one key per project page; without
// storage the marks still work for this tab (the time the page was last hidden).
import { ago, esc, every } from './app-html.js';
import { t } from './app-lang.js';
import { D, PAGE, S } from './app-state.js';
import { store, stored } from './app-storage.js';

/** @import { Card } from './board-types.ts' */

const SEEN_KEY = PAGE ? `dasks.seen.${PAGE}` : '';
/** since: the viewer's last look at this page (ms; 0 = first visit, nothing is marked); opened: card id -> its
 *  `updated` (ms) when the viewer opened it, so a later write marks it again.
 *  @type {{ since: number, hiddenAt: number, opened: Map<string, number> }} */
export const SEEN = { since: (SEEN_KEY && Number(stored(SEEN_KEY))) || 0, hiddenAt: 0, opened: new Map() };
// A first visit sets the baseline now, so the next visit has one even if this tab never fires pagehide.
if (SEEN_KEY && !SEEN.since) store(SEEN_KEY, String(Date.now()));
/** The card's status, PR or log moved after the viewer last looked (every progress write bumps `updated`).
 *  @param {Card} x */
export const isNewSince = (x) => { const u = Date.parse(x.updated) || 0; return SEEN.since > 0 && u > SEEN.since && u > (SEEN.opened.get(x.id) ?? 0); };
/** @param {Card} x */
export const newMark = (x) => (PAGE && isNewSince(x) ? `<span class="newmark" data-new="${esc(x.id)}" title="${esc(t('new.title', { t: ago(x.updated) }))}">${esc(t('new'))}</span>` : '');
/** Opening a card counts as looking at it: its mark goes away now, not on the next redraw.
 *  @param {string} id */
export function seenCard(id) {
  if (!PAGE || !id) return;
  const x = S.data && D.task(id);
  SEEN.opened.set(id, x ? Date.parse(x.updated) || 0 : Infinity);
  for (const el of every(`.newmark[data-new="${CSS.escape(id)}"]`)) el.remove();
}
export function leavePage() { if (!SEEN_KEY) return; SEEN.hiddenAt = Date.now(); store(SEEN_KEY, String(SEEN.hiddenAt)); }
/** Back on the page: what moved while it was hidden is the new "new". False when it was never hidden. */
export function returnToPage() {
  if (!SEEN.hiddenAt) return false;
  SEEN.since = SEEN.hiddenAt; SEEN.opened.clear();
  return true;
}
