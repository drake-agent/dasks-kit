// Login state and the board API. AUTH and the CSRF token change only here; onAuthChange tells whoever draws from them.
import { era } from './app-drafts.js';
import { esc, must, toast } from './app-html.js';
import { LANG, t } from './app-lang.js';
import { store } from './app-storage.js';
import { answers, loggedOutReply, refusal } from './contracts.js';

/** @import { BoardError, Reply } from './board-types.ts' */

// The board UI is the user, but only once logged in: every write carries the session cookie (HttpOnly, sent by the
// browser) and this session's CSRF token. A 401 asks for the passphrase, then retries once.
let CSRF = '';
async function csrfToken() {
  if (!CSRF) await refreshAuth(); // tells who is logged in now, too: it may be another person
  return CSRF;
}
/** A read whose answer is not what the board sends for it (contracts.js), named by its place: nothing of it is used, so what
 *  is on the page stays.
 *  @param {string} path @param {string[]} at */
const unreadable = (path, at) => new Error(t('read.unknown', { at: `${path} ${at.join('')}`.trim() }));
/** A write whose answer does not say it was made: a login page, a proxy, a cut reply. It may have landed, so nobody reports
 *  it done, drops what was typed or sends it again unasked; the answer itself is never shown. */
const unconfirmed = () => Object.assign(new Error(t('write.unknown')), { unconfirmed: true });
/** What a failed request or its handling threw, as one shape for every `catch`.
 *  @param {unknown} e @returns {BoardError} */
export const failure = (e) => (e instanceof Error ? e : new Error(String(e)));
/** Change something on the board. `shows` tells from the board's answer that this very change was made; where the answer does
 *  not say, it asks the board (a promise). `owner`: whose change
 *  it is, taken before the first await of a change made in steps.
 *  @template {string} P
 *  @param {P} path @param {object} body @param {(r: Reply<`POST ${P}`>) => boolean | Promise<boolean>} shows */
export async function write(path, body, shows, owner = era) {
  const r = await api(path, body, owner);
  if (!await shows(r)) throw unconfirmed();
  return r;
}
/** A name for one request, which its answer repeats. Not randomUUID: a board on plain http has none. */
export const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
/** One request to the board; with a `body` it is a write, sent through write(). What comes back is what contracts.js says
 *  the board answers to it: any other answer throws.
 *  @template {string} P
 *  @overload
 *  @param {P} path
 *  @returns {Promise<Reply<`GET ${P}`>>} */
/** @template {string} P
 *  @overload
 *  @param {P} path @param {object} body @param {number} [owner] @param {boolean} [retried]
 *  @returns {Promise<Reply<`POST ${P}`>>} */
/** @param {string} path @param {object} [body] @returns {Promise<unknown>} */
export async function api(path, body, owner = era, retried = false) {
  // A write goes out, the first time and again, only while its person has the page: never under the next login.
  const stillTheirs = () => { if (body !== undefined && owner !== era) throw Object.assign(new Error(t('write.left')), { left: true }); };
  const token = body === undefined ? '' : await csrfToken();
  stillTheirs();
  const actorHdr = AUTH.teamMode && AUTH.member ? AUTH.member : 'user';
  /** @type {RequestInit} */
  const opts = body === undefined ? {} : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actorHdr, 'X-Dasks-CSRF': token }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  const ct = r.headers.get('content-type') || '';
  /** @type {unknown} */
  let answer = null;
  try { answer = ct.includes('json') ? await r.json() : await r.text(); } catch (e) { if (body === undefined) throw e; }
  if (r.ok) {
    /** @type {string[]} */
    const at = [];
    if (answers(`${body === undefined ? 'GET' : 'POST'} ${path}`, answer, at)) return answer;
    throw body === undefined ? unreadable(path, at) : unconfirmed();
  }
  const data = refusal(answer) ? answer : null;
  if (body !== undefined && !data && r.status >= 500) throw unconfirmed();
  if (body !== undefined && !retried && data) {
    if (r.status === 401 && data.login) { stillTheirs(); CSRF = ''; await login(); return api(path, body, owner, true); }
    if (r.status === 403 && /CSRF/.test(data.error || '')) { stillTheirs(); CSRF = ''; return api(path, body, owner, true); } // token of an older session
  }
  const err = failure(new Error(data?.error || `HTTP ${r.status}`));
  err.status = r.status; err.data = data; err.rule = data && data.rule;
  throw err;
}
// ---------- header login button ----------
// The board asks for the passphrase when something is first changed; the header button lets the human log in (or out)
// up front. Its state comes from GET /api/session (cookie only; 401 = not logged in).
export let AUTH = { known: false, in: false, until: '', member: '', role: '', teamMode: false };
/** @type {(() => void)[]} */
const authListeners = [];
/** Run `fn` each time the login state was read or changed.
 *  @param {() => void} fn */
export function onAuthChange(fn) { authListeners.push(fn); }
/** Whose page this is: the last person seen logged in. A session that only lapsed (every board restart ends them all) leaves
 *  it, so the same person logs in again and goes on; logging out, here or in another tab, or another person ends it. */
export let USER = '';
const LEFT_KEY = 'dasks.loggedOut'; // written at each logout: the other tabs of this browser hear of it
/** @type {((left: boolean) => void)[]} */
const accessListeners = [];
/** Run `fn(left)` when what may be seen or done here changed: a login, a lapse, another role or person. `left`: the person
 *  who used the page is gone, and nothing of theirs may stay on it.
 *  @param {(left: boolean) => void} fn */
export function onAccessChange(fn) { accessListeners.push(fn); }
/** @param {typeof AUTH} a */
const accessOf = (a) => (a.in ? JSON.stringify([a.member, a.role, a.teamMode]) : '');
/** The one place the login state changes. `user`: whose page it is from now on; a lapse leaves it. `left`: a logout ends what
 *  is on the page even when nobody was seen logged in here, as a write may be waiting for its first login.
 *  @param {typeof AUTH} next */
function setAuth(next, user = next.in ? next.member || 'user' : USER, left = USER !== '' && user !== USER) {
  const changed = accessOf(next) !== accessOf(AUTH);
  AUTH = next; USER = user;
  if (left || changed) for (const fn of accessListeners) fn(left);
  renderAuth();
}
// Reads of the session are numbered: one that was overtaken by a later read, a login or a logout says nothing any more.
let asked = 0, settled = 0;
function loggedOut() {
  settled = asked; CSRF = '';
  setAuth({ known: true, in: false, until: '', member: '', role: '', teamMode: AUTH.teamMode }, '', true);
}
/** Follow a logout made in another tab. */
export function followLogouts() { window.addEventListener('storage', (e) => { if (e.key === LEFT_KEY) loggedOut(); }); }
export async function refreshAuth() {
  const mine = ++asked;
  let next, csrf = '';
  try {
    const r = await fetch('/api/session', { credentials: 'same-origin' });
    /** @type {unknown} */
    const d = await r.json().catch(() => null);
    if (r.ok) {
      if (!answers('GET /api/session', d)) throw new Error('not an answer of the board'); // says nothing: what was known stays
      next = { known: true, in: true, until: d.expires_at || '', member: d.member, role: d.role, teamMode: d.team_mode };
      csrf = d.csrf;
    } else {
      if (r.status !== 401 || !loggedOutReply(d)) throw new Error('not an answer of the board');
      next = { known: true, in: false, until: '', member: '', role: '', teamMode: d.team_mode === true };
    }
  } catch { next = { ...AUTH, known: false }; }
  if (mine <= settled) return;
  settled = mine;
  if (next.in && csrf) CSRF = csrf;
  setAuth(next);
}
export function renderAuth() {
  for (const fn of authListeners) fn();
  const b = document.getElementById('auth-btn');
  if (!b) return;
  b.hidden = !AUTH.known;
  b.dataset.state = AUTH.in ? 'in' : 'out';
  b.textContent = t(AUTH.in ? 'auth.logout' : 'auth.login');
  const until = AUTH.in && AUTH.until ? new Date(AUTH.until) : null;
  b.title = AUTH.in ? t('auth.in', { d: until && !Number.isNaN(until.getTime()) ? until.toLocaleDateString(LANG === 'ko' ? 'ko-KR' : 'en-US', { month: 'short', day: 'numeric' }) : '' }) : t('login.why');
}
export async function authClick() {
  await refreshAuth(); // the session may be gone meanwhile (server restart, expiry): act on the real state
  if (AUTH.in) {
    // Not through api(): the board's 401 here means "already logged out", never "ask for the passphrase". Anybody else's says
    // nothing: the login may go on, so the page and what was typed stay.
    let out = false;
    try {
      const r = await fetch('/api/session/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'user', 'X-Dasks-CSRF': CSRF }, body: '{}' });
      /** @type {unknown} */
      const d = await r.json();
      out = r.ok ? answers('POST /api/session/logout', d) : r.status === 401 && loggedOutReply(d);
    } catch { out = false; }
    if (out) { loggedOut(); store(LEFT_KEY, String(Date.now())); toast(t('auth.out')); } else toast(t('auth.outfail'), true);
  } else {
    try { await login(); toast(t('auth.ok')); } catch { /* closed */ }
  }
  await refreshAuth();
}

/** Passphrase dialog. Resolves once logged in; rejects (status 401) when closed.
 *  @returns {Promise<void>} */
function login() {
  return new Promise((resolve, reject) => {
    const d = document.createElement('dialog');
    d.className = 'login ds-card';
    d.innerHTML = `<form><h3>${esc(t('login.title'))}</h3><p class="ds-muted">${esc(t('login.why'))}</p>
      <input class="ds-input" type="password" name="passphrase" autocomplete="current-password" required aria-label="${esc(t('login.ph'))}" placeholder="${esc(t('login.ph'))}">
      <p class="login-err" role="alert" hidden></p>
      <div class="actions"><button type="button" class="ds-button" data-variant="ghost" data-login="cancel">${esc(t('btn.cancel'))}</button><button type="submit" class="ds-button" data-variant="primary">${esc(t('login.go'))}</button></div></form>`;
    document.body.append(d);
    /** @type {HTMLFormElement} */
    const form = must('form', d); const err = must('.login-err', d);
    /** @param {boolean} ok */
    const done = (ok) => { d.close(); d.remove(); if (ok) resolve(); else reject(Object.assign(new Error(t('login.cancelled')), { status: 401, cancelled: true })); };
    must('[data-login=cancel]', d).addEventListener('click', () => done(false));
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      let r;
      /** @type {unknown} */
      let data = null;
      try {
        r = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'passphrase', passphrase: form.passphrase.value }) });
        data = await r.json().catch(() => null);
      } catch { r = { ok: false, status: 0 }; }
      // Only the board's own yes, with the session's token, is a login: a proxy's page answers 200 too.
      if (r.ok && answers('POST /api/session', data)) { settled = asked; CSRF = data.csrf; setAuth({ known: true, in: true, until: data.expires_at || '', member: data.member, role: data.role, teamMode: data.team_mode }); return done(true); }
      err.textContent = r.status === 401 ? t('login.bad') : r.status === 429 ? t('login.locked') : r.status === 503 ? t('login.off') : ((!r.ok && refusal(data) && data.error) || t('login.failed'));
      err.hidden = false; form.passphrase.value = ''; form.passphrase.focus();
    });
    d.showModal(); form.passphrase.focus();
  });
}
