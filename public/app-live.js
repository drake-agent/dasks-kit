// Keeps the open page current: the event stream, reloads after a change, and the clock ticks.
import { must } from './app-html.js';
import { fillLive } from './app-panel.js';
import { AUTH } from './app-session.js';
import { load, loadsInFlight, render } from './app-shell.js';
import { D, PAGE, S } from './app-state.js';
import { loadTeamToolData } from './app-team.js';
import { EVENTS } from './contracts.js';

/** @import { Shape, ShapeOf } from './board-types.ts' */

let missed = false; // a change came while the tab was hidden
/** @type {number | undefined} */
let reloadTimer;
/** Live changes come in bursts (a write, then the file watcher): one reload per burst. */
function reloadSoon() {
  // A hidden tab does not refetch the board on every change; it catches up once when it is shown again.
  if (document.hidden) { missed = true; return; }
  clearTimeout(reloadTimer); reloadTimer = setTimeout(() => load().catch(() => {}), 300);
}

// Stuck flags depend on the clock, not only on board changes: while the board or goals page is on screen, reload the
// board once a minute (the normal load path: counts and chips redraw together). One reload at a time; nothing while the
// tab is hidden or another view is open.
let ticking = false;
async function boardTick() {
  if (PAGE || (S.view !== 'board' && S.view !== 'goals') || document.hidden || ticking || loadsInFlight > 0) return false;
  ticking = true;
  try { await load(); } catch { /* the next tick or a live event retries */ } finally { ticking = false; }
  return true;
}
/** Refresh live Listening status while the Agent tokens panel is open (only redraw when state changes, never while editing). */
async function tokensTick() {
  if (S.teamTool !== 'tokens' || !AUTH.in || document.hidden) return;
  const activeEl = document.activeElement;
  if (activeEl && activeEl.closest?.('.team-tool-form')) return;
  const prev = JSON.stringify((S.teamTokens || []).map((x) => [x.id, !!x.listening, x.revoked_at || '']));
  await loadTeamToolData('tokens');
  const next = JSON.stringify((S.teamTokens || []).map((x) => [x.id, !!x.listening, x.revoked_at || '']));
  if (prev !== next) render();
}

// live reload via SSE
/** What an event says; null when it is not what the board sends.
 *  @template T
 *  @param {Shape<T>} shape @param {string} data @returns {T | null} */
function said(shape, data) {
  /** @type {unknown} */
  let v; try { v = JSON.parse(data); } catch { return null; }
  return shape(v) ? v : null;
}
/** @type {ShapeOf<typeof EVENTS.hello> | null} */
let seen = null; // {boot, version} of the last event
export function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => {
    must('#live').classList.add('on');
    // Reconnected (board restart, laptop sleep): reload if anything may have changed while we were away.
    const d = said(EVENTS.hello, e.data);
    // First connection: compare with the board this page loaded (a write may have landed in between).
    const was = seen || (d && S.data ? { boot: d.boot, version: S.data.version } : null);
    if (!d || !was || d.boot !== was.boot || d.version !== was.version) reloadSoon();
    seen = d;
    // A live update does not move the board version: read the open card's live window again, it may have changed.
    if (S.selected && S.data && D.task(S.selected)) fillLive(S.selected);
  });
  es.addEventListener('change', (e) => { seen = said(EVENTS.change, e.data) ?? seen; reloadSoon(); });
  es.addEventListener('live', (e) => {
    const d = said(EVENTS.live, e.data);
    if (d && d.card === S.selected) fillLive(d.card);
  });
  es.onerror = () => {
    must('#live').classList.remove('on');
    // The browser retries on its own, except after an error answer (e.g. 503): then open a new stream ourselves.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10_000);
  };
}

/** Start the clock ticks and the catch-up of a tab that was hidden, once. */
export function startTimers() {
  document.addEventListener('visibilitychange', () => { if (!document.hidden && missed) { missed = false; reloadSoon(); } });
  setInterval(boardTick, 60_000);
  setInterval(tokensTick, 5_000);
  // The countdown, "ago" labels and "stalled?" flags drift: refresh project pages, home and Today once a minute
  // (render() keeps a comment being typed on Today and never redraws a side panel with unsaved edits).
  setInterval(() => { if (S.data && !document.hidden && (PAGE || S.view === 'home' || S.view === 'today')) render(); }, 60_000);
}
