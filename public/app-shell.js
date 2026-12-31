// Load, route and draw: the one place that reads the board, picks the screen for the address and paints it.
import { renderLinkPanel, viewBoard, viewConnections, viewToday } from './app-board.js';
import { needsYou } from './app-cards.js';
import { forgetForms, redraw } from './app-drafts.js';
import { viewGoals, viewHome } from './app-home.js';
import { $, every, must } from './app-html.js';
import { LANG, setLanguage, t } from './app-lang.js';
import { renderDoneTicker, renderSummary } from './app-notices.js';
import { closePanel, forgetCards, renderPanel } from './app-panel.js';
import { viewProject } from './app-project.js';
import { viewReview } from './app-review.js';
import { AUTH, api, refreshAuth, renderAuth } from './app-session.js';
import { D, PAGE, S, appOf, board } from './app-state.js';
import { store } from './app-storage.js';
import { forgetTeamTools, loadTeamToolData } from './app-team.js';
import { syncMore } from './chrome.js';
import { inOrder } from './kept.js';

/** @param {string} l */
export function setLang(l) {
  if (l !== 'ko' && l !== 'en') return;
  setLanguage(l);
  // The tap wins over a ?lang= in the address from now on.
  try { const u = new URL(location.href); if (u.searchParams.has('lang')) { u.searchParams.delete('lang'); history.replaceState(null, '', u.pathname + u.search + u.hash); } } catch { /* no URL API */ }
  applyStatic(); renderAuth(); render();
}
export function applyStatic() {
  document.documentElement.lang = LANG;
  for (const el of every('[data-i18n]')) el.textContent = t(el.dataset.i18n ?? '');
  for (const el of every('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria ?? ''));
  for (const el of every('[data-i18n-title]')) el.setAttribute('title', t(el.dataset.i18nTitle ?? ''));
  for (const b of every('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === LANG));
  for (const s of every('.nav-more span[data-base]')) delete s.dataset.base; // relabelled just above
  syncMore(); // the More button names the open page again, in the new language
}

const turn = inOrder(); // the review triage is asked for by a load and by opening its page
let loadSeq = 0;
export let loadsInFlight = 0; // timers skip a tick while any load() is running, so they never supersede a live reload
export async function load() {
  refreshAuth();
  const seq = ++loadSeq;
  const enc = PAGE ? encodeURIComponent(PAGE) : '';
  loadsInFlight++;
  let data, view, ideas;
  try {
    [data, view, ideas] = await Promise.all([
      api('/api/board'), PAGE ? api(`/api/views/${enc}`) : null, PAGE ? api(`/api/ideas/${enc}`).catch(() => null) : null,
    ]);
  } finally { loadsInFlight--; }
  if (seq !== loadSeq) return; // a newer load started meanwhile: never paint older data over it
  // The daily summary and (on its page) the review triage: a failure keeps the last copy and never stops the board.
  let sum = null, tri = null; const triTurn = turn('triage');
  if (!PAGE) {
    [sum, tri] = await Promise.all([api('/api/summary').catch(() => null), S.view === 'review' ? api('/api/review-triage').catch(() => null) : null]);
    if (seq !== loadSeq) return;
  }
  // All at once with the drawing: between the two, a button would act on a card nobody has seen.
  S.data = data; S.pview = view;
  if (ideas) S.ideas = ideas; // like the two below: a failed read keeps the last copy
  if (sum) S.summary = sum.summary;
  if (tri && triTurn()) S.triage = tri;
  render();
}

// ---------- routing ----------
export function route() {
  if (PAGE) { S.view = 'project'; render(); return; }
  // #/card/<id>: a link to one card. Opens it on Goals, like "goto".
  const card = (location.hash.match(/^#\/card\/([^?#/]+)/) || [])[1];
  if (card) {
    let id = card;
    try { id = decodeURIComponent(card); } catch { /* keep as written */ }
    S.selected = id; S.link = null; S.keepSelection = true; S.expanded.add(appOf(id));
    const x = S.data && D.task(id); if (x) S.expanded.add(x.milestone);
    location.replace('#/goals');
    return;
  }
  const v = (location.hash.match(/^#\/(\w+)/) || [])[1];
  const views = ['home', 'goals', 'today', 'board', 'connections', 'review'];
  const prev = S.view;
  S.view = v && views.includes(v) ? v : 'home';
  if (prev === 'home' && S.view !== 'home') S.drawer = false;
  if (prev && prev !== S.view && !S.keepSelection) closePanel(true);
  S.keepSelection = false;
  for (const a of every('[data-view]')) a.setAttribute('aria-current', a.dataset.view === S.view ? 'page' : 'false');
  syncMore();
  if (S.view === 'review' && prev !== 'review') { const mine = turn('triage'); api('/api/review-triage').then((x) => { if (!mine()) return; S.triage = x; if (S.view === 'review') render(); }).catch(() => {}); }
  render();
}

export function render() {
  if (!S.data) return;
  renderChrome();
  const main = must('#main');
  const y = window.scrollY;
  // A project page keeps an open panel across live reloads, like the board views.
  if (S.view === 'project') { redraw(main, viewProject()); S.shown = S.data; window.scrollTo(0, y); if (S.selected) renderPanel(); else closePanel(false); return; }
  // A live reload while a Korean syllable is being typed waits until it is done (onCompositionEnd draws then).
  if (S.composing && main.contains(document.activeElement)) { S.drawLater = true; return; }
  S.drawLater = false;
  redraw(main, S.view === 'home' ? viewHome() : S.view === 'today' ? viewToday() : S.view === 'board' ? viewBoard() : S.view === 'connections' ? viewConnections() : S.view === 'review' ? viewReview() : viewGoals());
  S.shown = S.data;
  window.scrollTo(0, y);
  if (S.selected && (S.view === 'home' || S.view === 'goals' || S.view === 'board' || S.view === 'today')) renderPanel();
  else if (S.view === 'connections' && S.link !== null) renderLinkPanel();
  else if (S.view === 'connections' && S.selected) renderPanel(); // a card opened from the done ticker stays open on reloads
  else closePanel(false);
}

/** Draw what may be seen and done here now. When the person who used the page `left`, what they typed, on the screen or in
 *  the panel, goes first, and what only they may see.
 *  @param {boolean} left */
export function accessChanged(left) {
  if (left) { forgetForms(); S.commenting = null; forgetTeamTools(); forgetCards(); }
  render();
  if (S.teamTool && AUTH.in) loadTeamToolData(S.teamTool).then(render);
}

function renderChrome() {
  const n = needsYou().length;
  // Project pages replace the nav (no badges there), so only touch the badges that exist.
  for (const b of [$('#badge-top'), $('#badge-bottom')]) if (b) { b.textContent = String(n); b.hidden = !n; }
  const ho = $('#hands-off'); if (ho) ho.hidden = board().hands_off !== true; // read-only: config.json hands_off.enabled
  // /asks draws the same top bar from this snapshot (chrome.js), so its badge matches.
  store('dasks.chrome', JSON.stringify({ at: Date.now(), n }));
  renderDoneTicker();
  renderSummary();
}
export function toggleArchive() { S.archive = !S.archive; store('dasks.archive', S.archive ? '1' : '0'); render(); }
/** Focus a control again after render() drew it anew (the old node is gone).
 *  @param {string} sel */
export const refocus = (sel) => $(`#main ${sel}`)?.focus({ preventScroll: true });
export function closeDrawer() { S.drawer = false; render(); refocus('[data-action="drawer-open"]'); }
