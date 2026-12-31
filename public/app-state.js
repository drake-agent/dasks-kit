// The app's one state object S (board data from the last load, what is open or folded), the page it runs on, and lookups
// into the board data.
import { tt } from './app-lang.js';
import { stored } from './app-storage.js';

export const STATUSES = ['todo', 'doing', 'review', 'done', 'blocked-on-user'];
export const MS_STATUSES = ['planned', 'active', 'done', 'blocked'];
const LANES = ['claude', 'codex', 'none'];
/** Lane picker: the server's allowed list (else the built-ins), plus the card's own lane so a select never drops it. */
export const laneOptions = (cur) => { const l = Array.isArray(S.data?.lanes) && S.data.lanes.length ? S.data.lanes : LANES; return l.includes(cur) ? l : [cur, ...l]; };
/** The board's projects in config order. */
const APP_ORDER = () => ((S.data && S.data.projects) || []).map((p) => p.id);
// Proper nouns stay as they are in both languages; other goals take the short part of their (translated) title.
export const PROPER = { north: 'North Star' };

/** Every key the app keeps is named here; the object is sealed, so a key set from anywhere else throws. */
export const S = Object.seal({
  data: null, shown: null, // the board as loaded, and as drawn on the screen (a redraw may wait for a syllable being typed)
  view: null, selected: null, expanded: new Set(JSON.parse(stored('dasks.expanded') || 'null') || []),
  scope: stored('dasks.scope') || 'all', mode: stored('dasks.mode') || (window.matchMedia?.('(max-width: 760px)').matches ? 'list' : 'board'), q: '',
  link: null, commenting: null,
  // read beside the board: a project page's layout and ideas, the daily summary, the review triage
  pview: null, ideas: null, summary: null, triage: null,
  // the side panel: quick or full card, what opened it (focus goes back there), and one route change that must not close it
  panelMode: 'quick', opener: null, keepSelection: false,
  more: new Set(), // lists and board columns the user expanded (keys per list; reset on reload)
  boardDone: false, boardStuck: false,
  archive: stored('dasks.archive') === '1', // show archived cards (old done, cancelled)
  // Home project progress: the one open count list ({ app, kind }), the open record folders, the phone's record drawer
  prog: null, folders: new Set(), drawer: false,
  // folded sections the reader opened (kept across redraws), the last answers given
  needOpen: new Set(), rawOpen: new Set(), todayProjOpen: false, answered: [],
  composing: false, drawLater: false, // a syllable is being typed on the screen; a redraw waits for its end
  // team tools: the open one ('propose' | 'tokens' | 'slack'), its lists, and what was just made (shown once)
  teamTool: null, teamTokens: [], teamSyncs: [], teamMintedToken: '', teamMintedPrompt: '', teamSyncCmd: '',
});
export const appOf = (id) => String(id).split('.')[0];

/** Lookups into the loaded board data. */
export const D = {
  task: (id) => S.data.tasks.find((x) => x.id === id),
  /** The card as the screen shows it: what a button on it means. */
  shown: (id) => (S.shown ?? S.data).tasks.find((x) => x.id === id),
  goal: (id) => S.data.goals.find((g) => g.id === id),
  milestone: (id) => { for (const g of S.data.goals) { const m = g.milestones.find((x) => x.id === id); if (m) return m; } return null; },
  roll: (id) => {
    for (const g of S.data.rollup.goals) { if (g.id === id) return g; const m = g.milestones.find((x) => x.id === id); if (m) return m; }
    return null;
  },
  node: (id) => {
    if (id === 'north') return { kind: 'northstar', title: tt(S.data.northstar) || PROPER.north, obj: S.data.northstar };
    const g = D.goal(id); if (g) return { kind: 'goal', title: tt(g), obj: g };
    const m = D.milestone(id); if (m) return { kind: 'milestone', title: tt(m), obj: m };
    const x = D.task(id); if (x) return { kind: 'task', title: tt(x), obj: x };
    return null;
  },
  // Configured projects first (config order), then any other goal by id — the same order the server uses.
  goals: () => [...S.data.goals].sort((a, b) => rank(APP_ORDER(), a.id) - rank(APP_ORDER(), b.id) || a.id.localeCompare(b.id)),
};
const rank = (order, id) => (order.includes(id) ? order.indexOf(id) : order.length);
/** Project pages in nav order: the configured projects, then any other goal by id. */
export const projects = () => S.data.goals.map((g) => g.id).sort((a, b) => rank(APP_ORDER(), a) - rank(APP_ORDER(), b) || a.localeCompare(b));
const shortTitle = (g) => String(tt(g)).split(/\s+—\s+/)[0];
export const tagOf = (g) => String(tt(g)).split(/\s+—\s+/).slice(1).join(' — ');
export function appName(id) {
  const named = ((S.data && S.data.projects) || []).find((p) => p.id === id);
  if (named && named.name) return named.name;
  const g = S.data && D.goal(id);
  return g ? shortTitle(g) : id;
}

// /p/<app>: a project page. Humans only look here; agents shape it through /api/views/<app> and /api/ideas/<app>.
export const PAGE = (location.pathname.match(/^\/p\/([a-z0-9-]+)\/?$/) || [])[1] || null;
