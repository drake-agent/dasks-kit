// Dasks UI: plain JS, no build step. All server text is escaped before it touches innerHTML.
// Board views live under /#/…; each project (goal) has a read-only page at /p/<app> laid out by its view config.
// Every word of UI copy comes from DICT (public/i18n.js) through t(); card titles through tt() (title_ko / title_en,
// falling back to the original title). Language: ?lang=ko|en, else the saved choice, else English.
'use strict';

const STATUSES = ['todo', 'doing', 'review', 'done', 'blocked-on-user'];
const MS_STATUSES = ['planned', 'active', 'done', 'blocked'];
const LANES = ['claude', 'codex', 'none'];
/** Lane picker: the server's allowed list (else the built-ins), plus the card's own lane so a select never drops it. */
const laneOptions = (cur) => { const l = Array.isArray(S.data?.lanes) && S.data.lanes.length ? S.data.lanes : LANES; return l.includes(cur) ? l : [cur, ...l]; };
/** The board's projects in config order. */
const APP_ORDER = () => ((S.data && S.data.projects) || []).map((p) => p.id);
// Proper nouns stay as they are in both languages; other goals take the short part of their (translated) title.
const PROPER = { north: 'North Star' };

// ---------- storage + language ----------
function stored(k) { try { return localStorage.getItem(k); } catch { return null; } }
function store(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: keep it for this page only */ } }
function forget(k) { try { localStorage.removeItem(k); } catch { /* no storage: nothing to remove */ } }
/** View state saved under the 1.0.0 key names (gb.*) moves to dasks.* once, so nobody loses their scope and folds. */
for (const k of ['expanded', 'scope', 'mode']) {
  const old = stored(`gb.${k}`);
  if (old === null) continue;
  if (stored(`dasks.${k}`) === null) store(`dasks.${k}`, old);
  forget(`gb.${k}`);
}
const LANG_KEY = 'dasks.lang';
let LANG = (() => {
  let q = null;
  try { q = new URLSearchParams(location.search).get('lang'); } catch { /* none */ }
  if (q === 'ko' || q === 'en') { store(LANG_KEY, q); return q; }
  const s = stored(LANG_KEY);
  return s === 'en' || s === 'ko' ? s : 'en';
})();
/** UI copy for `key` in the current language ({name} filled from vars). */
function t(key, vars) {
  const d = DICT[LANG] || DICT.en;
  let s = Object.hasOwn(d, key) ? d[key] : Object.hasOwn(DICT.en, key) ? DICT.en[key] : key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
  return s;
}
/** Markdown links show their text (a link cut off at the end too). Display only: the stored card is never changed. */
const readable = (text) => String(text ?? '').replace(/\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g, '$1').replace(/\[([^\]\n]+)\]\([^)\s]*$/, '$1');
/** A whitespace-free path that is not a URL: starts with /, ~/, ./ or ../, or has a / and ends in a file extension. */
const isPathToken = (w) => !/\s/.test(w) && !/^https?:\/\//.test(w) && (/^(?:\/|~\/|\.\.?\/)/.test(w) || (w.includes('/') && /\.[A-Za-z0-9]{1,5}$/.test(w)));
/** A line a machine wrote, not a person: "RESULT …"/"STATUS …"-style words, a lone path or "key: path", an
 *  "$ " command or a timestamp with seconds. A sentence that only mentions a path is not one. */
function isLogLine(line) {
  // a board note line ("- 2026-01-15 08:18 codex@desktop: RESULT: …") is judged by what comes after its prefix
  const s = String(line ?? '').trim().replace(/^-\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+[^:\s]{1,40}:\s*/, '');
  if (!s) return false;
  const kv = /^https?:\/\//.test(s) ? null : /^[a-z][a-z0-9_-]*:\s*(\S+)$/.exec(s); // a URL is not "key: path"
  return /^(?:RESULT|STATUS|VERDICT|ERROR|FAILED|FAIL|QUEUED|BLOCKED|NEEDS-SPEC|NEEDS-EVIDENCE)\b/.test(s)
    || (kv !== null && isPathToken(kv[1])) || isPathToken(s)
    || s.startsWith('$ ') || /^\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s);
}
/** Text without its log lines: { plain (the other lines, trimmed), hidden (how many lines were dropped) }. */
function foldLog(text) {
  const lines = String(text ?? '').split('\n');
  const kept = lines.filter((l) => !isLogLine(l));
  return { plain: kept.join('\n').trim(), hidden: lines.length - kept.length };
}
/** One line that says what a card is about: its now line (unless it is a log line), else the user's quoted words in its
 *  "## Why" section, else ''. At most 160 characters. */
function cardLead(x) {
  const now = String(x?.now ?? '').trim();
  let lead = now && x.now_lint !== 'log' && !isLogLine(now) ? now : '';
  if (!lead) {
    const lines = String(x?.body ?? '').split('\n');
    const start = lines.findIndex((l) => l.trimEnd() === '## Why');
    if (start >= 0) {
      const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
      const why = lines.slice(start + 1, end < 0 ? lines.length : end);
      const from = why.findIndex((l) => l.startsWith('>'));
      if (from >= 0) {
        const to = why.findIndex((l, i) => i > from && !l.startsWith('>'));
        lead = readable(why.slice(from, to < 0 ? why.length : to).map((l) => l.trimEnd().replace(/^> ?/, '')).join(' ')).trim();
      }
    }
  }
  return lead.length > 160 ? `${lead.slice(0, 159)}…` : lead;
}
/** The first line of a card's result once its log lines are folded, else ''. */
function resultLine(x) {
  return foldLog(x?.result).plain.split('\n')[0].trim();
}
/** A card's title in the current language, else its original title (markdown links as their text). */
const tt = (o) => readable((o && (o[`title_${LANG}`] || o.title)) || '').trim();
const stLabel = (s) => t(`st.${s}`);
/** Stored values shown as words: a known value gets its label, anything else shows as is. */
const enumLabel = (prefix, v) => (Object.hasOwn(DICT.en, `${prefix}.${v}`) ? t(`${prefix}.${v}`) : String(v ?? ''));

function setLang(l) {
  if (l !== 'ko' && l !== 'en') return;
  LANG = l; store(LANG_KEY, l);
  // The tap wins over a ?lang= in the address from now on.
  try { const u = new URL(location.href); if (u.searchParams.has('lang')) { u.searchParams.delete('lang'); history['replace' + 'State'](null, '', u.pathname + u.search + u.hash); } } catch { /* no URL API */ }
  applyStatic(); renderAuth(); render();
}
function applyStatic() {
  document.documentElement.lang = LANG;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.setAttribute('title', t(el.dataset.i18nTitle));
  for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === LANG));
  for (const s of document.querySelectorAll('.nav-more span[data-base]')) delete s.dataset.base; // relabelled just above
  window.DasksChrome?.syncMore(); // the More button names the open page again, in the new language
}

const S = {
  data: null, view: null, selected: null, expanded: new Set(JSON.parse(stored('dasks.expanded') || 'null') || []),
  scope: stored('dasks.scope') || 'all', mode: stored('dasks.mode') || (window.matchMedia?.('(max-width: 760px)').matches ? 'list' : 'board'), q: '',
  link: null, commenting: null, ideas: null,
  more: new Set(), // lists and board columns the user expanded (keys per list; reset on reload)
  boardDone: false, boardStuck: false,
  archive: stored('dasks.archive') === '1', // show archived cards (old done, cancelled)
  // Home project progress: the one open count list ({ app, kind }), the open record folders, the phone's record drawer
  prog: null, folders: new Set(), drawer: false,
};

// ---------- utils ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
const firstLine = (s) => String(s || '').split('\n').find((l) => l.trim()) || '';
/** What a your-turn card asks, the same rule on every screen. */
function turnAsk(x) {
  const row = (k) => { const c = ctxOf(x); const r = c && c.rows.find(([key]) => key === k); return r ? String(r[1]).trim() : ''; };
  if (x.status === 'review') return row('Do') || String(x.pr_summary ?? '').trim() || firstLine(x.result).trim();
  return String(x.needs_user ?? '').trim() || row('Do');
}
const appOf = (id) => String(id).split('.')[0];
const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
const pctBar = (pct, late) => `<span class="ds-progress bar${late ? ' late' : ''}" role="img" aria-label="${clamp(pct)}%"><span class="ds-progress-fill" style="--value:${clamp(pct)}%"></span></span>`;
/** Progress ring (ds-ring): the number sits inside. */
const ring = (pct, big) => `<span class="ds-ring${big ? ' ring-lg' : ''}" style="--value:${clamp(pct)}" role="img" aria-label="${clamp(pct)}%"><svg viewBox="0 0 36 36" aria-hidden="true"><circle class="ds-ring-track" cx="18" cy="18" r="15.9" pathLength="100"/><circle class="ds-ring-fill" cx="18" cy="18" r="15.9" pathLength="100"/></svg><span class="ds-ring-label">${clamp(pct)}%</span></span>`;
const PRIO = { p0: ['urgent', '!'], p1: ['high', '↑'], p2: ['medium', '·'], p3: ['low', '↓'] };
const prioIcon = (p) => { const [lv, ch] = PRIO[p] || PRIO.p3; const l = `${t(`prio.${lv}`)} (${p || 'p3'})`; return `<span class="ds-priority" data-level="${lv}" role="img" aria-label="${esc(l)}" title="${esc(l)}">${ch}</span>`; };
/** One quiet line that says what the priority marks mean, for the priorities a list shows. */
const prioLegend = (items) => {
  const used = Object.keys(PRIO).filter((p) => items.some((x) => (PRIO[x.priority] ? x.priority : 'p3') === p));
  return used.length ? `<p class="prio-legend">${used.map((p) => `<span>${prioIcon(p)}${esc(t(`prio.${PRIO[p][0]}`))}</span>`).join('')}</p>` : '';
};
/** Render internal agent ID `claude--alex` as "claude via alex" in UI chips and panels. */
const actorLabel = (a) => {
  const s = String(a || '');
  const i = s.indexOf('--');
  return i > 0 ? `${s.slice(0, i)} via ${s.slice(i + 2)}` : s;
};
const claimChip = (x) => (x.claimed_by && x.status !== 'done' && x.status !== 'cancelled'
  ? `<span class="chip claim" title="${esc(actorLabel(x.claimed_by))} · ${esc((x.claimed_at || '').slice(0, 16).replace('T', ' '))}">● ${esc(actorLabel(x.claimed_by))}${x.claimed_at ? ` · ${ago(x.claimed_at)}` : ''}</span>` : '');
const stamp = (iso) => esc(String(iso || '').slice(0, 16).replace('T', ' '));
function ago(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const m = Math.round(ms / 60000);
  if (m < 60) return t('unit.m', { n: Math.max(m, 0) });
  const h = Math.round(m / 60);
  return h < 48 ? t('unit.h', { n: h }) : t('unit.d', { n: Math.round(h / 24) });
}
const agoText = (iso) => t('ago', { t: ago(iso) });
function toast(msg, err = false) {
  const el = $('#toast');
  el.textContent = msg; el.className = 'toast' + (err ? ' err' : ''); el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, err ? 6000 : 2200);
}
// The board UI is the user, but only once logged in: every write carries the session cookie (HttpOnly, sent by the
// browser) and this session's CSRF token. A 401 asks for the passphrase, then retries once.
let CSRF = '';
async function csrfToken() {
  if (CSRF) return CSRF;
  const r = await fetch('/api/session', { credentials: 'same-origin' });
  if (r.ok) CSRF = (await r.json()).csrf || '';
  return CSRF;
}
async function api(path, body, retried = false) {
  const actorHdr = AUTH.teamMode && AUTH.member ? AUTH.member : 'user';
  const opts = body === undefined ? {} : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actorHdr, 'X-Dasks-CSRF': await csrfToken() }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (body !== undefined && !retried && data && typeof data === 'object') {
    if (r.status === 401 && data.login) { CSRF = ''; await login(); return api(path, body, true); }
    if (r.status === 403 && /CSRF/.test(data.error || '')) { CSRF = ''; return api(path, body, true); } // token of an older session
  }
  if (!r.ok) { const err = new Error((data && data.error) || `HTTP ${r.status}`); err.status = r.status; err.data = data; err.rule = data && data.rule; throw err; }
  return data;
}
// ---------- header login button ----------
// The board asks for the passphrase when something is first changed; the header button lets the human log in (or out)
// up front. Its state comes from GET /api/session (cookie only; 401 = not logged in).
let AUTH = { known: false, in: false, until: '', member: '', role: '', teamMode: false };
async function refreshAuth() {
  try {
    const r = await fetch('/api/session', { credentials: 'same-origin' });
    const d = await r.json().catch(() => ({}));
    AUTH = { known: true, in: r.ok && d.logged_in === true, until: d.expires_at || '', member: d.member || '', role: d.role || '', teamMode: d.team_mode === true };
    if (AUTH.in && d.csrf) CSRF = d.csrf;
  } catch { AUTH = { ...AUTH, known: false }; }
  renderAuth();
}
function renderAuth() {
  syncSpecButtons(); // the open card's Spec block button follows the login, in place (an unsaved form stays as typed)
  const b = document.getElementById('auth-btn');
  if (!b) return;
  b.hidden = !AUTH.known;
  b.dataset.state = AUTH.in ? 'in' : 'out';
  b.textContent = t(AUTH.in ? 'auth.logout' : 'auth.login');
  const until = AUTH.in && AUTH.until ? new Date(AUTH.until) : null;
  b.title = AUTH.in ? t('auth.in', { d: until && !Number.isNaN(until.getTime()) ? until.toLocaleDateString(LANG === 'ko' ? 'ko-KR' : 'en-US', { month: 'short', day: 'numeric' }) : '' }) : t('login.why');
}
async function authClick() {
  await refreshAuth(); // the session may be gone meanwhile (server restart, expiry): act on the real state
  if (AUTH.in) {
    // Not through api(): a 401 here means "already logged out", never "ask for the passphrase".
    let status = 0;
    try { status = (await fetch('/api/session/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'user', 'X-Dasks-CSRF': CSRF }, body: '{}' })).status; } catch { status = 0; }
    if (status === 200 || status === 401) { CSRF = ''; toast(t('auth.out')); } else toast(t('auth.outfail'), true);
  } else {
    try { await login(); toast(t('auth.ok')); } catch { /* closed */ }
  }
  await refreshAuth();
}

/** Passphrase dialog. Resolves once logged in; rejects (status 401) when closed. */
function login() {
  return new Promise((resolve, reject) => {
    const d = document.createElement('dialog');
    d.className = 'login ds-card';
    d.innerHTML = `<form><h3>${esc(t('login.title'))}</h3><p class="ds-muted">${esc(t('login.why'))}</p>
      <input class="ds-input" type="password" name="passphrase" autocomplete="current-password" required aria-label="${esc(t('login.ph'))}" placeholder="${esc(t('login.ph'))}">
      <p class="login-err" role="alert" hidden></p>
      <div class="actions"><button type="button" class="ds-button" data-variant="ghost" data-login="cancel">${esc(t('btn.cancel'))}</button><button type="submit" class="ds-button" data-variant="primary">${esc(t('login.go'))}</button></div></form>`;
    document.body.append(d);
    const form = d.querySelector('form'); const err = d.querySelector('.login-err');
    const done = (ok) => { d.close(); d.remove(); if (ok) resolve(); else reject(Object.assign(new Error(t('login.cancelled')), { status: 401 })); };
    d.querySelector('[data-login=cancel]').addEventListener('click', () => done(false));
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      let r; let data = {};
      try {
        r = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'passphrase', passphrase: form.passphrase.value }) });
        data = await r.json().catch(() => ({}));
      } catch { r = { ok: false, status: 0 }; }
      if (r.ok) { CSRF = data.csrf || ''; AUTH = { known: true, in: true, until: data.expires_at || '', member: data.member || '', role: data.role || '', teamMode: !!data.team_mode }; renderAuth(); return done(true); }
      err.textContent = r.status === 401 ? t('login.bad') : r.status === 429 ? t('login.locked') : r.status === 503 ? t('login.off') : (data.error || t('login.failed'));
      err.hidden = false; form.passphrase.value = ''; form.passphrase.focus();
    });
    d.showModal(); form.passphrase.focus();
  });
}

// ---------- data access ----------
const D = {
  task: (id) => S.data.tasks.find((x) => x.id === id),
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
const projects = () => S.data.goals.map((g) => g.id).sort((a, b) => rank(APP_ORDER(), a) - rank(APP_ORDER(), b) || a.localeCompare(b));
const shortTitle = (g) => String(tt(g)).split(/\s+—\s+/)[0];
const tagOf = (g) => String(tt(g)).split(/\s+—\s+/).slice(1).join(' — ');
function appName(id) {
  const named = ((S.data && S.data.projects) || []).find((p) => p.id === id);
  if (named && named.name) return named.name;
  const g = S.data && D.goal(id);
  return g ? shortTitle(g) : id;
}

// /p/<app>: a project page. Humans only look here; agents shape it through /api/views/<app> and /api/ideas/<app>.
const PAGE = (location.pathname.match(/^\/p\/([a-z0-9-]+)\/?$/) || [])[1] || null;

let loadSeq = 0;
let loadsInFlight = 0; // timers skip a tick while any load() is running, so they never supersede a live reload
async function load() {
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
  S.data = data; S.pview = view; S.ideas = ideas;
  // The daily summary and (on its page) the review triage: a failure keeps the last copy and never stops the board.
  if (!PAGE) {
    const [sum, tri] = await Promise.all([api('/api/summary').catch(() => null), S.view === 'review' ? api('/api/review-triage').catch(() => null) : null]);
    if (seq !== loadSeq) return;
    if (sum) S.summary = sum.summary;
    if (tri) S.triage = tri;
  }
  render();
}
/** Live changes come in bursts (a write, then the file watcher): one reload per burst. */
function reloadSoon() {
  // A hidden tab does not refetch the board on every change; it catches up once when it is shown again.
  if (document.hidden) { reloadSoon.missed = true; return; }
  clearTimeout(reloadSoon.t); reloadSoon.t = setTimeout(() => load().catch(() => {}), 300);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && reloadSoon.missed) { reloadSoon.missed = false; reloadSoon(); } });

// ---------- routing ----------
function route() {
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
  S.view = views.includes(v) ? v : 'home';
  if (prev === 'home' && S.view !== 'home') S.drawer = false;
  if (prev && prev !== S.view && !S.keepSelection) closePanel(true);
  S.keepSelection = false;
  for (const a of document.querySelectorAll('[data-view]')) a.setAttribute('aria-current', a.dataset.view === S.view ? 'page' : 'false');
  window.DasksChrome?.syncMore();
  if (S.view === 'review' && prev !== 'review') api('/api/review-triage').then((x) => { S.triage = x; if (S.view === 'review') render(); }).catch(() => {});
  render();
}

function render() {
  if (!S.data) return;
  renderChrome();
  const main = $('#main');
  const y = window.scrollY;
  // A project page keeps an open panel across live reloads, like the board views.
  if (S.view === 'project') { main.innerHTML = viewProject(); window.scrollTo(0, y); if (S.selected) renderPanel(); else closePanel(false); return; }
  // A comment being typed on Today survives the re-render (live updates arrive every few seconds).
  const ta = $('form[data-form="comment"] textarea', main);
  const typing = ta && { id: ta.closest('form').dataset.id, value: ta.value, focus: document.activeElement === ta, a: ta.selectionStart, b: ta.selectionEnd };
  const qbox = document.activeElement?.matches?.('.board-q') ? { a: document.activeElement.selectionStart, b: document.activeElement.selectionEnd } : null;
  if (qbox && S.composing) return; // a live reload while a Korean syllable is being typed waits for the next one
  main.innerHTML = S.view === 'home' ? viewHome() : S.view === 'today' ? viewToday() : S.view === 'board' ? viewBoard() : S.view === 'connections' ? viewConnections() : S.view === 'review' ? viewReview() : viewGoals();
  if (typing) {
    const again = document.querySelector(`form[data-form="comment"][data-id="${CSS.escape(typing.id)}"] textarea`);
    if (again) { again.value = typing.value; if (typing.focus) { again.focus(); again.setSelectionRange(typing.a, typing.b); } }
  }
  if (qbox) { const q = $('.board-q', main); if (q) { q.focus({ preventScroll: true }); q.setSelectionRange(qbox.a, qbox.b); } }
  window.scrollTo(0, y);
  if (S.selected && (S.view === 'home' || S.view === 'goals' || S.view === 'board' || S.view === 'today')) renderPanel();
  else if (S.view === 'connections' && S.link !== null) renderLinkPanel();
  else if (S.view === 'connections' && S.selected) renderPanel(); // a card opened from the done ticker stays open on reloads
  else closePanel(false);
}

function renderChrome() {
  const n = needsYou().length;
  // Project pages replace the nav (no badges there), so only touch the badges that exist.
  for (const b of [$('#badge-top'), $('#badge-bottom')].filter(Boolean)) { b.textContent = n; b.hidden = !n; }
  const ho = $('#hands-off'); if (ho) ho.hidden = S.data.hands_off !== true; // read-only: config.json hands_off.enabled
  // /asks draws the same top bar from this snapshot (chrome.js), so its badge matches.
  store('dasks.chrome', JSON.stringify({ at: Date.now(), n }));
  renderDoneTicker();
  renderSummary();
}

/** Daily summary: written by the board once a day (GET /api/summary); shown here until this browser dismisses that one
 *  (localStorage 'dasks.summarySeen' = the dismissed summary's time). */
const SUM_KEY = 'dasks.summarySeen';
const SUM = { open: false, seen: '' };
/** The steps unattended runs left for the human; empty when there are none. Each row opens its card. */
const sumSkipped = (xs) => (xs.length ? `<h3>${esc(t('sum.skipped', { n: xs.length }))}</h3><ul class="tick-list">${xs.map((x) => `<li><button type="button" class="tick-card sum-skip" data-action="select" data-id="${esc(x.id)}"><span class="tick-title">${esc(x.title)}</span><span class="sum-step">${esc(x.step)}${x.why ? ` · ${esc(x.why)}` : ''}</span></button></li>`).join('')}</ul>` : '');
function renderSummary() {
  const el = $('#day-summary'), s = S.summary;
  if (!el) return;
  if (!s || s.at === (stored(SUM_KEY) || SUM.seen)) { el.hidden = true; el.innerHTML = ''; return; }
  const w = s.waiting, waiting = w.asks.length + w.approve.length + w.blocked.length;
  const fails = s.failures.length + s.warnings.length, stuck = s.stuck.machines.length + s.stuck.cards.length;
  const skipped = s.skipped || [];   // a summary written before this field has none
  const nums = [['sum.done', s.finished.length], ['sum.waiting', waiting], ['sum.stuck', stuck], ['sum.failures', fails], ...(skipped.length ? [['sum.skips', skipped.length]] : [])]
    .map(([k, n]) => `<span class="sum-n${n && k !== 'sum.done' ? ' warn' : ''}">${esc(t(k, { n }))}</span>`).join('');
  const cards = (xs) => xs.map((x) => `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="tick-title">${esc(x.title)}</span>${x.hours ? `<span class="tick-ago">· ${esc(t('sum.nonews', { n: x.hours }))}</span>` : ''}</button></li>`).join('');
  const part = (k, xs) => (xs.length ? `<h3>${esc(t(k, { n: xs.length }))}</h3><ul class="tick-list">${cards(xs)}</ul>` : '');
  const more = SUM.open ? `<div class="sum-more">${part('sum.finished', s.finished)}${part('sum.asks', w.asks)}${part('sum.approve', w.approve)}${part('sum.blocked', w.blocked)}${sumSkipped(skipped)}
    ${s.stuck.machines.length ? `<h3>${esc(t('sum.machines', { n: s.stuck.machines.length }))}</h3><ul class="tick-list">${s.stuck.machines.map((m) => `<li>${esc(m.machine)} · ${esc(agoText(m.last_seen))}</li>`).join('')}</ul>` : ''}
    ${part('sum.stale', s.stuck.cards)}
    ${fails ? `<h3>${esc(t('sum.failed', { n: fails }))}</h3><ul class="tick-list">${s.failures.map((f) => `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(f.id)}"><span class="tick-title">${esc(f.id)}</span><span class="tick-ago">${esc(f.note)}</span></button></li>`).join('')}${s.warnings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>` : '';
  el.innerHTML = `<div class="sum-head"><b>${esc(t('sum.title', { day: s.day }))}</b>${nums}</div><div class="tick-acts"><button type="button" class="tick-more" data-action="sum-more" aria-expanded="${SUM.open}">${esc(t(SUM.open ? 'done.tick.less' : 'sum.open'))}</button><button type="button" class="ds-button tick-seen" data-variant="secondary" data-size="sm" data-action="sum-ok">${esc(t('done.tick.ok'))}</button></div>${more}`;
  el.hidden = false;
}

/** Review triage (More, then Review): every card in review with a PR, in the buckets a person clears in this order. The
 *  server sorts (src/lib/triage.ts, GET /api/review-triage); this only draws it. Read-only. */
function viewReview() {
  const r = S.triage;
  const head = `<div class="view-head"><h1>${esc(t('rv.title'))}</h1></div><p class="rv-note">${esc(t('rv.note', { n: r ? r.stale_days : 3 }))}</p>`;
  if (!r) return `${head}<p class="loading">${esc(t('loading'))}</p>`;
  if (!r.total) return `${head}<p class="empty">${esc(t('rv.none'))}</p>`;
  const ci = (x) => `<span class="chip rv-ci" data-ci="${esc(x.ci)}">${esc(t(`rv.ci.${x.ci}`))}</span>`;
  const row = (x) => `<li class="rv-row"><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="chip app">${esc(appName(x.goal))}</span><span class="tick-title">${esc(tt(D.task(x.id) || x))}</span></button>
    <span class="rv-meta">${ci(x)}<span class="chip">${esc(t(`rv.rev.${x.review}`))}</span><a href="${esc(x.pr)}" target="_blank" rel="noopener noreferrer">#${esc(x.pr.split('/').pop())}</a><span class="rv-why">${esc(x.why)}</span></span></li>`;
  return head + r.order.map((b) => {
    const xs = r.buckets[b];
    return `<section class="rv-bucket" data-bucket="${esc(b)}"><h2 class="sec-title">${esc(t(`rv.b.${b}`))} · ${xs.length}</h2>${xs.length ? `<ul class="plist">${xs.map(row).join('')}</ul>` : `<p class="empty">${esc(t('rv.empty'))}</p>`}</section>`;
  }).join('');
}

/** Done ticker: one line on every board page listing cards that reached done since this browser last pressed Got it (no
 *  mark yet: the last 24 h; never more than 7 days). Read from the board's own state, so every way to done counts.
 *  public/done-ticker.js (window.DoneTicker) picks the cards; the mark is localStorage 'dasks.doneSeen' (ms). */
const TICK_KEY = 'dasks.doneSeen';
/** open: the list is expanded; mark: the last Got it in this tab, so it still clears the line when storage refuses. */
const TICK = { open: false, mark: 0 };
const tickMark = () => Math.max(Number(stored(TICK_KEY)) || 0, TICK.mark);
function renderDoneTicker() {
  const el = $('#done-ticker'), DT = window.DoneTicker;
  if (!el || !DT) return;
  const items = DT.tickerItems(S.data.tasks, Date.now(), tickMark());
  if (!items.length) { el.hidden = true; el.innerHTML = ''; TICK.open = false; return; }
  const { shown, more } = DT.tickerShown(items, TICK.open);
  const line = ({ x, at }) => {
    const pr = DT.prRef(x.pr);
    return `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="tick-ok" aria-hidden="true">✓</span><span class="tick-title">${esc(tt(x))}</span>${pr ? `<span class="tick-pr">— ${esc(pr)}</span>` : ''}<span class="tick-ago">· ${esc(agoText(new Date(at).toISOString()))}</span></button></li>`;
  };
  const toggle = more > 0 ? `<button type="button" class="tick-more" data-action="tick-more" aria-expanded="false">${esc(t('done.tick.more', { n: more }))}</button>`
    : TICK.open && items.length > DT.TOP ? `<button type="button" class="tick-more" data-action="tick-more" aria-expanded="true">${esc(t('done.tick.less'))}</button>` : '';
  el.innerHTML = `<ul class="tick-list">${shown.map(line).join('')}</ul><div class="tick-acts">${toggle}<button type="button" class="ds-button tick-seen" data-variant="secondary" data-size="sm" data-action="tick-ok" title="${esc(t('done.tick.ok.title'))}">${esc(t('done.tick.ok'))}</button></div>`;
  el.hidden = false;
}
/** Got it: the mark moves to the newest done time on the line, so the line clears until another card finishes. */
function tickSeen() {
  const DT = window.DoneTicker;
  if (!DT || !S.data) return;
  TICK.mark = DT.markAfter(DT.tickerItems(S.data.tasks, Date.now(), tickMark()), tickMark());
  store(TICK_KEY, String(TICK.mark));
  TICK.open = false;
  renderDoneTicker();
}
