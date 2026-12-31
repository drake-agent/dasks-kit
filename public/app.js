// The board page starts here (index.html loads only this module; every other one is imported). Plain ES modules, no build
// step. Board views live under /#/…; each project (goal) has a page at /p/<app> laid out by its view config.
// All server text is escaped before it touches innerHTML. Imports point one way, never in a circle
// (test/ui-modules.test.ts): text, language, state → rules and rows → screens → app-shell.js → actions, events, live.
import { bindEvents } from './app-events.js';
import { esc, must } from './app-html.js';
import { t } from './app-lang.js';
import { connect, startTimers } from './app-live.js';
import { bindPanel } from './app-panel.js';
import { leavePage, returnToPage } from './app-seen.js';
import { followLogouts, onAccessChange } from './app-session.js';
import { accessChanged, applyStatic, load, render, route } from './app-shell.js';
import { PAGE } from './app-state.js';

if (PAGE) {
  window.addEventListener('pagehide', leavePage);
  document.addEventListener('visibilitychange', () => { if (document.hidden) leavePage(); else if (returnToPage()) render(); });
}
bindPanel();
bindEvents();
onAccessChange(accessChanged);
followLogouts();
startTimers();
applyStatic();
window.addEventListener('hashchange', route);
load().then(() => { route(); connect(); }).catch((e) => { must('#main').innerHTML = `<p class="empty">${esc(t('load.fail', { e: e.message }))}</p>`; });
