// The fleet page (/fleet): the captain lease, every runner's last heartbeat and the captain chat. Refreshed every 10 s.
// Chat posts go out as the logged-in human (session cookie + CSRF); every value goes in through textContent.
import { answers, loggedOutReply, refusal } from './contracts.js';
import { DICT } from './i18n.js';
import { get, inOrder, keeping, missedLine } from './kept.js';
import { showsMessage } from './write-replies.js';

/** @import { BoardError, Lang, Vars } from './board-types.ts' */

/** @type {Lang} */
const LANG = (() => {
  let l = new URLSearchParams(location.search).get('lang');
  if (l !== 'ko' && l !== 'en') { try { l = localStorage.getItem('dasks.lang'); } catch { l = null; } }
  return l === 'ko' ? 'ko' : 'en';
})();
/** @param {string} k @param {Vars} [v] @returns {string} */
const tr = (k, v) => {
  let s = (DICT[LANG][k] ?? DICT.en[k]) || k;
  if (v) s = s.replace(/\{(\w+)\}/g, (m, x) => (v[x] !== undefined ? String(v[x]) : m));
  return s;
};
/** An element of this page, by id or, for the parts of a form, by selector; fleet.html has each of them.
 *  @template {HTMLElement} [E=HTMLElement]
 *  @param {string} sel @returns {E} */
function must(sel) {
  /** @type {E | null} */
  const found = document.querySelector(sel);
  if (!found) throw new Error(`no ${sel} on this page`);
  return found;
}
/** @param {string} id */
const $ = (id) => must(`#${id}`);
/** @param {string} tag @param {string} [cls] @param {string} [text] */
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
/** @param {string} iso */
const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(LANG === 'ko' ? 'ko-KR' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
document.documentElement.lang = LANG;
document.title = `Dasks · ${tr('nav.fleet')}`;
$('fleet-title').textContent = tr('nav.fleet');
/** @type {NodeListOf<HTMLElement>} */
const labelled = document.querySelectorAll('[data-k]');
for (const e of labelled) e.textContent = tr(e.dataset.k ?? '');
/** @type {HTMLTextAreaElement} */
const box = must('#chat-form textarea');
box.placeholder = tr('fleet.chat.ph');
/** @type {HTMLInputElement} */
const pass = must('#login-form input');
pass.placeholder = tr('fleet.chat.pass');

let csrf = '', seq = -1; // the last chat message shown; 0: there was none, -1: not read yet
async function session() {
  const r = await fetch('/api/session', { credentials: 'same-origin' });
  /** @type {unknown} */
  const d = await r.json().catch(() => null);
  if (r.ok && answers('GET /api/session', d)) csrf = d.csrf;
  else if (r.status === 401 && loggedOutReply(d)) csrf = ''; // anything else says nothing: who was logged in goes on
  $('login-form').hidden = !!csrf; $('chat-form').hidden = !csrf;
}
/** That the lists on the page are the board's, and when they were read. */
const READ = keeping(), turn = inOrder();
function showMissed() { const line = missedLine(READ.get('fleet'), tr, LANG); $('missed').textContent = line; $('missed').hidden = !line; }
async function refresh() {
  const mine = turn('fleet');
  try {
    const [cap, fleet, chat] = await Promise.all([get('/api/captain', tr), get('/api/fleet', tr), seq < 0 ? get('/api/captain/chat', tr) : get(`/api/captain/chat?since=${seq}`, tr)]);
    if (!mine()) return;
    $('captain').textContent = cap.lease ? tr('fleet.captain.on', { who: cap.lease.holder, t: when(cap.lease.expires_at) }) : tr('fleet.captain.none');
    const list = $('machines');
    list.replaceChildren(...fleet.machines.map((m) => {
      const li = el('li', 'fleet-machine');
      const head = el('div', 'fleet-row');
      head.append(el('strong', '', m.machine), el('span', `ds-badge state-${m.state}`, tr(`fleet.state.${m.state}`)));
      const meta = el('div', 'fleet-meta', [tr('fleet.seen', { t: when(m.last_seen) }), tr('fleet.slots', { n: m.slots }), m.harnesses.join(', '), m.version ? `v${m.version}` : '', m.behind ? tr('fleet.behind') : '', m.update ? tr('fleet.held', { why: m.update }) : ''].filter(Boolean).join(' · '));
      li.append(head, meta);
      if (m.cards.length) li.append(el('div', 'fleet-cards', m.cards.join(' ')));
      return li;
    }));
    if (!fleet.machines.length) list.append(el('li', 'fleet-note', tr('fleet.machines.none')));
    $('quiet-note').textContent = tr('fleet.quiet.note', { n: fleet.dead_min });
    const ol = $('chat');
    if (seq <= 0 && !chat.messages.length) ol.replaceChildren(el('li', 'fleet-note', tr('fleet.chat.none')));
    if (chat.messages.length && seq <= 0) ol.replaceChildren();
    for (const m of chat.messages.filter((x) => x.seq > seq)) { // two reads may have asked from the same message on
      const li = el('li', m.from === 'user' ? 'mine' : '');
      li.append(el('div', 'fleet-meta', `${m.from} · ${when(m.at)}`), el('div', 'fleet-text', m.text));
      ol.append(li);
    }
    seq = chat.messages.at(-1)?.seq ?? chat.last_seq; // one answer holds 200 messages at most: go on from the last one shown
    READ.good('fleet', true);
    if (seq < chat.last_seq) void refresh();
  } catch (e) {
    if (!mine(false)) return;
    const err = /** @type {BoardError} */ (e);
    if (!READ.missed('fleet', err)) $('captain').textContent = `${tr('fleet.loadfail')} (${err.message})`;
  }
  showMissed();
}
$('chat-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('chat-err');
  const sent = box.value, last = seq;
  err.hidden = true;
  const r = await fetch('/api/captain/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'user', 'X-Dasks-CSRF': csrf }, body: JSON.stringify({ text: sent }) });
  /** @type {unknown} */
  const d = await r.json().catch(() => null);
  if (r.ok && answers('POST /api/captain/chat', d) && showsMessage(d, sent, last)) { if (box.value === sent) box.value = ''; return refresh(); } // text typed since stays
  // An answer that does not show the message leaves it in the box: it may have been sent.
  err.textContent = r.ok ? tr('write.unknown') : tr('fleet.chat.err', { e: (refusal(d) && d.error) || r.status }); err.hidden = false;
  if (r.status === 401) await session();
});
$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('chat-err');
  const r = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'passphrase', passphrase: pass.value }) });
  pass.value = '';
  /** @type {unknown} */
  const d = await r.json().catch(() => null);
  if (!r.ok || !answers('POST /api/session', d)) { err.textContent = r.ok ? tr('login.failed') : tr('fleet.chat.err', { e: (refusal(d) && d.error) || r.status }); err.hidden = false; return; }
  err.hidden = true;
  await session(); await refresh();
});
session().then(refresh);
setInterval(refresh, 10_000);
