// The side panel: a card (quick view and full card), goal, milestone, north star or link, with its live window and forms.
import { ctxOf, hasOpenUserPr, isTurn } from './app-cards.js';
import { era, formChanges, formDirty, giveBack, holds, keepForms, putBack, redraw, waitsInFull } from './app-drafts.js';
import { $, actorLabel, agoText, claimChip, esc, pctBar, safeUrl, stamp, toast } from './app-html.js';
import { enumLabel, stLabel, t, tt } from './app-lang.js';
import { ctxHtml, foldedText, msView, rawToggle, taskRow } from './app-rows.js';
import { seenCard } from './app-seen.js';
import { AUTH, api, onAuthChange, write } from './app-session.js';
import { D, MS_STATUSES, S, STATUSES, appName, appOf, laneOptions } from './app-state.js';
import { cardLead, foldLog } from './app-text.js';
import { norm, showsNode, showsUnblocked } from './write-replies.js';

// ---------- side panel ----------
// One panel for every node. ≥1024px it slides in over the right edge (no scrim; the board keeps its layout and stays
// clickable); below 1024px it is a full-height bottom sheet over a scrim (modal: focus stays in it). Only transform and
// opacity animate. A task opens in quick view; "Open card" turns the same panel into FULL mode (taskPanel).
// Live reloads redraw the content in place: no new animation, same scroll spot, same focus.
export const SHEET_MQ = window.matchMedia('(max-width: 1023.98px)');
export function openPanel(id) { if (S.selected !== id) S.panelMode = waitsInFull(id) ? 'full' : 'quick'; seenCard(id); S.selected = id; S.link = null; renderPanel(); }
/** Longest transition on `el` in ms (0 with reduced motion: the design-system durations are 0 there). */
function motionMs(el) {
  const cs = getComputedStyle(el);
  const list = (v) => String(v || '0s').split(',').map((d) => parseFloat(d) * (/ms\s*$/.test(d) ? 1 : 1000) || 0);
  const dur = list(cs.transitionDuration), del = list(cs.transitionDelay);
  return Math.max(0, ...dur.map((d, i) => d + (del[i] ?? del[0] ?? 0)));
}
/** Run `fn` once `el`'s own transform transition ends (or after its duration, if the browser never says). */
function afterMotion(el, fn) {
  const ms = motionMs(el);
  if (!ms) { fn(); return; }
  let timer = 0;
  const end = (e) => { if (e && (e.target !== el || e.propertyName !== 'transform')) return; el.removeEventListener('transitionend', end); clearTimeout(timer); fn(); };
  el.addEventListener('transitionend', end);
  timer = setTimeout(end, ms + 80);
}
export function closePanel(clear = true) {
  if (clear) { S.selected = null; S.link = null; S.panelMode = 'quick'; }
  const p = $('#panel'), s = $('#scrim');
  if (p.hidden || !p.classList.contains('open')) { if (clear) returnFocus(); return; } // closed, or already on its way out
  keepForms(p);
  p.classList.remove('open'); s.classList.remove('open'); document.body.classList.remove('panel-open');
  if (clear) returnFocus();
  afterMotion(p, () => { if (p.classList.contains('open')) return; p.hidden = true; s.hidden = true; p.innerHTML = ''; delete p.dataset.id; delete p.dataset.mode; });
}
/** Focus goes back to the card that opened the panel, found again by data-id (the board may have been redrawn meanwhile). */
function returnFocus() {
  const o = S.opener; S.opener = null;
  const a = document.activeElement;
  if (!o || (a && a !== document.body && !$('#panel').contains(a))) return; // the user already moved on
  const el = o.link !== undefined ? $(`#main [data-action="link"][data-i="${o.link}"]`)
    : $(`#main [data-action="select"][data-id="${CSS.escape(o.id)}"]`);
  if (!el) return;
  if (!el.matches('a[href],button,input,select,textarea,[tabindex]')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}
const focusKey = (el) => el && `${el.dataset.action || ''}|${el.dataset.id || ''}|${el.dataset.lane || ''}|${el.getAttribute('href') || ''}|${el.name || ''}`;
/** Show `inner` in the panel. `key` + `mode` name what it shows: the same key and mode again = a live update, drawn in place. */
export function showPanel(inner, key, mode = 'node') {
  const p = $('#panel'), s = $('#scrim');
  const open = !p.hidden && p.classList.contains('open');
  const same = open && p.dataset.id === key && p.dataset.mode === mode;
  const body = $('.qv-body', p);
  const keepScroll = same && body ? body.scrollTop : 0;
  const had = p.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  keepForms(p);
  p.innerHTML = `<div class="qv-grab" aria-hidden="true"></div><button type="button" class="ds-button close" data-variant="ghost" data-size="icon" data-action="close-panel" aria-label="${esc(t('close'))}">✕</button>${mode === 'node' ? `<div class="qv-bar"></div><div class="qv-body">${inner}</div>` : inner}`;
  giveBack(p);
  p.dataset.id = key; p.dataset.mode = mode;
  if ($('#panel-title', p)) p.setAttribute('aria-labelledby', 'panel-title'); else p.removeAttribute('aria-labelledby');
  sheetMode();
  const nb = $('.qv-body', p); if (nb) nb.scrollTop = keepScroll;
  if (had) {
    // The focused control may be gone (e.g. a blocker link that opened another card): keep focus in the panel, never on body.
    const again = [...p.querySelectorAll('a,button,input,select,textarea')].find((el) => focusKey(el) === had);
    (again || $('[data-action="close-panel"]', p)).focus({ preventScroll: true });
  }
  if (open) return;
  p.hidden = false; s.hidden = false;
  p.getBoundingClientRect(); // start from the closed position, then let it slide in
  p.classList.add('open'); s.classList.add('open'); document.body.classList.add('panel-open');
  $('[data-action="close-panel"]', p).focus({ preventScroll: true });
}
/** Phone/tablet sheet = modal (scrim, focus trap); desktop side panel = not modal (the board stays usable). */
function sheetMode() { $('#panel').setAttribute('aria-modal', String(SHEET_MQ.matches)); }
/** Hook the panel to the page, once: sheet or side panel by width, folds the reader opened, the Spec button by login. */
export function bindPanel() {
  SHEET_MQ.addEventListener?.('change', sheetMode);
  document.addEventListener('toggle', (e) => {
    const k = e.target?.dataset?.fold;
    if (k) { if (e.target.open) OPEN_FOLDS.add(k); else OPEN_FOLDS.delete(k); }
  }, true);
  onAuthChange(syncSpecButtons); // in place: an unsaved form stays as typed
}

export function renderPanel() {
  const id = S.selected;
  const n = D.node(id);
  if (!n) { closePanel(); return; }
  const p = $('#panel');
  const mode = n.kind === 'task' ? (S.panelMode === 'full' ? 'full' : 'quick') : 'node';
  // Don't clobber a form the user is typing in, or has changed and not saved yet, when a live update arrives.
  if (p.classList.contains('open') && p.dataset.id === id && p.dataset.mode === mode && ((p.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) || [...p.querySelectorAll('form')].some(formDirty))) return;
  if (n.kind === 'task') {
    showPanel(mode === 'full' ? fullPanel(n.obj) : quickPanel(n.obj), id, mode); fillActivity(id, mode === 'quick' ? QV_ACTS : 0); fillEvidence(id); fillDelegate(id);
    if (mode === 'quick') fillLive(id);
    return;
  }
  if (n.kind === 'milestone') return showPanel(milestonePanel(n.obj), id);
  if (n.kind === 'goal') return showPanel(goalPanel(n.obj), id);
  return showPanel(nsPanel(n.obj), id);
}

// ---------- quick view: the key facts first ----------
export const QV_ACTS = 3; // latest activity entries in the quick view
/** Body sections that say what comes next, in this order of preference. */
const QV_NEXT = ['Next', 'Done criteria'];
/** The ask in the red box: only when the card is your turn (isTurn), from needs_user, else the Context "Do" line (the
 *  one turnRow shows). '' = no box. */
function qvAsk(x) {
  if (!isTurn(x)) return '';
  const c = ctxOf(x); const doRow = c && c.rows.find(([k]) => k === 'Do');
  return String(x.needs_user || '').trim() || (doRow ? String(doRow[1]).trim() : '');
}
/** Unfinished dependencies from depends_on ("a, b", "none", "x # note"): known open cards and unknown ids. */
function qvBlockers(x) {
  const raw = String(x.depends_on ?? '').replace(/#[\s\S]*$/, '');
  const ids = [...new Set(raw.split(/[,\s]+/).map((v) => v.trim()).filter((v) => v && v.toLowerCase() !== 'none'))];
  return ids.map((id) => ({ id, task: D.task(id) || null })).filter((b) => !b.task || (b.task.status !== 'done' && b.task.status !== 'cancelled'));
}
/** The first non-empty QV_NEXT section of the body: {heading, text}, else null. */
function qvNext(x) {
  for (const h of QV_NEXT) {
    const m = new RegExp(`(^|\\n)## ${h}[ \\t]*\\n([\\s\\S]*?)(?=\\n## |$)`).exec(x.body || '');
    const text = m ? m[2].trim() : '';
    if (text) return { heading: h, text };
  }
  return null;
}
/** Markdown-ish lines as text: "- x" lines become a list, the rest paragraphs (all escaped). */
function qvLines(text) {
  const out = []; let list = [];
  const flush = () => { if (list.length) out.push(`<ul>${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`); list = []; };
  for (const raw of String(text).split('\n')) {
    const l = raw.trim(); const b = /^[-*]\s+(.*)$/.exec(l);
    if (b) { list.push(b[1]); continue; }
    flush(); if (l) out.push(`<p>${esc(l)}</p>`);
  }
  flush();
  return out.join('');
}
/** PR line: "#20" (link) and where it stands, from the fields the card has (draft, your OK, in review, done). */
function qvPr(x) {
  const pr = safeUrl(x.pr); if (!pr) return '';
  const n = (/\/pull\/(\d+)/.exec(pr) || [])[1];
  const state = !hasOpenUserPr(x) ? ['draft', 'neutral'] : x.status === 'done' ? ['done', 'success'] : isTurn(x) ? ['yours', 'warning'] : x.status === 'review' ? ['review', 'info'] : null;
  return `<a class="qv-pr" href="${esc(pr)}" target="_blank" rel="noopener noreferrer">${n ? `#${esc(n)}` : esc(pr.replace(/^https?:\/\//, ''))}</a>${state ? ` <span class="ds-badge" data-tone="${state[1]}">${esc(t(`qv.pr.${state[0]}`))}</span>` : ''}`;
}
function qvFacts(x) {
  const rows = [
    ['status', `<span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span> <span class="qv-dim">${esc(agoText(x.updated))}</span>`],
    ['owner', `${esc(x.owner)}${claimChip(x) ? ` ${claimChip(x)}` : ''}`],
    ['lane', esc(enumLabel('lane', x.lane))],
  ];
  // Shown once the card has a spec state, so a lifted block shows where it landed.
  if (x.spec_state && x.spec_state !== 'none') rows.push(['spec', esc(enumLabel('spec', x.spec_state))]);
  const pr = qvPr(x); if (pr) rows.push(['pr', pr]);
  if (x.project) rows.push(['project', esc(x.project)]);
  if (x.secrets) rows.push(['secrets', `<code>${esc(x.secrets)}</code> <span class="qv-dim">${esc(t('secrets.hint'))}</span>`]);
  const bl = qvBlockers(x);
  if (bl.length) rows.push(['blockers', bl.map((b) => (b.task ? `<a href="#" class="qv-dep" data-action="select" data-id="${esc(b.id)}">${esc(tt(b.task))}</a> <span class="status st-${esc(b.task.status)}">${esc(stLabel(b.task.status))}</span>` : `<span class="mono">${esc(b.id)}</span>`)).join('<br>')]);
  return `<dl class="qv-facts" data-qv="facts">${rows.map(([k, v]) => `<div class="qv-row" data-field="${k}"><dt>${esc(t(`qv.f.${k}`))}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
}
// ---------- Spec block on the card ----------
/** Card ids whose lift request is on its way: a live redraw meanwhile draws the button disabled, never re-enabled. */
const SB_INFLIGHT = new Set();
/** The card's Spec block: what was blocked, by whom, when, at which spec version; only a logged-in human gets the
 *  lift button (the server lets only actor user lift without a newer spec version). The button carries what this
 *  screen shows, its version included: the lift names that version, never one fetched at tap time. '' = not blocked. */
function specBlockHtml(x) {
  if (x.spec_state !== 'blocked') return '';
  const at = x.blocked_at ? `${stamp(x.blocked_at)} (${esc(agoText(x.blocked_at))})` : '';
  const rows = [['sb.note', esc(x.block_note || '')], ['sb.by', esc(x.blocked_by || '')], ['sb.at', at]].filter(([, v]) => v);
  const data = { id: x.id, version: x.version ?? 0, bv: x.blocked_spec_version ?? 0, note: x.block_note || '', by: x.blocked_by || '', at: x.blocked_at || '' };
  const attrs = Object.entries(data).map(([k, v]) => ` data-${k}="${esc(v)}"`).join('');
  return `<section class="qv-sec sb" data-qv="specblock" role="note"${attrs}><h3>${esc(t('sb.title'))}</h3>
    <dl class="sb-facts">${rows.map(([k, v]) => `<dt>${esc(t(k))}</dt><dd>${v}</dd>`).join('')}</dl>
    <p class="sb-ver">${esc(t('sb.ver', { n: data.bv }))}</p>${AUTH.in ? sbButton(data) : ''}</section>`;
}
/** The lift button for a drawn block ({id, version}: the section's data); disabled while its lift is on its way. */
const sbButton = (d) => `<button type="button" class="ds-button sb-lift" data-variant="primary" data-action="spec-unblock" data-id="${esc(d.id)}" data-version="${esc(d.version)}"${SB_INFLIGHT.has(String(d.id)) ? ' disabled' : ''}>${esc(t('sb.lift'))}</button>`;
/** Login or logout: add or drop the lift button in every drawn Spec block, from the block as drawn (its version too). */
function syncSpecButtons() {
  for (const sec of document.querySelectorAll('#panel [data-qv="specblock"]')) {
    const btn = sec.querySelector('[data-action="spec-unblock"]');
    if (AUTH.in && !btn) sec.insertAdjacentHTML('beforeend', sbButton(sec.dataset));
    else if (!AUTH.in && btn) btn.remove();
  }
}
/** Tap on the lift button: read the current spec version (404 = 0), confirm what is lifted, then POST /spec/unblock as
 *  the logged-in user with the card version this screen drew. True = lifted, the caller reloads the board; a refusal
 *  leaves the card as drawn. */
export async function specUnblock(el) {
  const id = el.dataset.id;
  if (!id || SB_INFLIGHT.has(id)) return;
  const expected = Number(el.dataset.version); // the card as drawn, never re-read
  const d = el.closest('[data-qv="specblock"]')?.dataset || {};
  SB_INFLIGHT.add(id); el.disabled = true;
  let lifted = false; const owner = era;
  try {
    let sv = 0;
    try { sv = Number((await api(`/api/tasks/${encodeURIComponent(id)}/spec`)).metadata.version) || 0; }
    catch (e) { if (e.status !== 404) throw e; }
    if (!window.confirm(t('sb.confirm', { note: d.note, by: d.by, at: String(d.at || '').slice(0, 16).replace('T', ' '), bv: d.bv, cv: sv }))) return;
    await write(`/api/tasks/${encodeURIComponent(id)}/spec/unblock`, { expected_version: expected, expected_spec_version: sv }, (r) => showsUnblocked(r, id, expected), owner);
    lifted = true;
  } catch (e) {
    toast(e.unconfirmed || e.left ? e.message : e.status === 409 ? t('sb.e409') : e.status === 403 ? t('sb.e403') : t('sb.efail', { n: e.status || 0 }), true);
  } finally {
    SB_INFLIGHT.delete(id);
    for (const b of document.querySelectorAll(`[data-action="spec-unblock"][data-id="${CSS.escape(id)}"]`)) b.disabled = false;
  }
  if (lifted) toast(t('sb.done'));
  return lifted;
}
export const ACTS = new Map(); // task id -> its last activity list (drawn at once on a redraw; the fetch then refreshes it)
/** A person of this board: `user`, or in team mode an owner or member (/api/board sends their handles). */
const isPersonActor = (a) => a === 'user' || !!(S.data?.team_mode && [...(S.data.owners || []), ...(S.data.members || [])].includes(a));
/** Good news that names a failure: "0 failed", "no errors", "errors: 0", "오류 없음", "0건 실패". Dropped from a note before
 *  its words are read; "10 errors" and "v2.0 failed" are not it. */
const ACT_FINE = [
  /(?<![\w.,])(0|no|zero|without)( any)?( unhandled| fatal)? (fail\w*|\w*errors?|block\w*|crash\w*|timeouts?|\w*exceptions?|panics?|tracebacks?|segfaults?|ooms?)\b/gi,
  /(\bexit(ed)?( with)? (code|status)|종료 ?코드(는|가|이)?)[ :=]*0+(?![\w.]*\d)/gi,
  /\b(fail\w*|errors?) ?[:=] ?0(?![\w.,]*\d)/gi,
  /(?<![\d.,])0 ?(건|개)?(의)? ?(실패|오류|에러|타임아웃|크래시|예외)/g,
  /(실패|오류|에러|타임아웃|중단|크래시|예외|깨짐)(은|는|이|가|도)? ?(없(음|이|었|습|는|다|어|고)|0 ?(건|개))/g,
];
/** Words in a note that make an entry worth its own line. A wrong hit only keeps a line visible; it never hides one. */
const ACT_WORDS = [
  ['failure', new RegExp([
    /\b(fail(s|ed|ing|ures?)?|crash(es|ed)?|broken|timed?\s*out|timeouts?|\w*errors?|\w*exceptions?|panics?|revert(s|ed|ing)?|abort(ed|s)?|denied|refused)\b/,
    /\b(fatal|unhandled|traceback|segfault(s|ed)?|segmentation fault|oom|killed|errno|enoent|econnrefused|econnreset|etimedout)\b|\bERR!/,
    /\b(ci|builds?|checks?|tests?)[ :]+((is|are|was|were|went|still|now|all) )*red\b|\bred (ci|builds?|checks?|tests?)\b/,
    /\bexit(ed)?( with)? (code|status)[ :=]*-?0*[1-9]|종료 ?코드(는|가|이)?[ :=]*-?0*[1-9]/,
    /실패|오류|에러|타임아웃|시간\s*초과|중단|되돌림|리버트|크래시|예외|깨짐|깨졌/,
  ].map((re) => re.source).join('|'), 'i')],
  ['blocker', /\b(blocked|blockers?|stuck|waiting (on|for) (the )?(you|user|human|owner|approval|decision|answer|input))\b|막힘|막혔/i],
  ['decision', /\b(decided|approved|rejected|decision:)|결정|승인|반려/i],
  ['ask', /\?(\s|$)|\bneeds?[ _](you|your|user|a human|input|a decision)\b|\b(please|question)\b|확인해|부탁|질문/i],
];
/** What an entry is to a person reading the log: ask, answer, decision, blocker, failure, human, or '' for the rest.
 *  Anything but '' always keeps its own line. */
export function actSignal(a) {
  if (a.action === 'ask' || /^user decision k\d+ /.test(a.note || '') || /^\s*HUMAN-STEP:/i.test(a.note || '')) return 'ask';
  if (a.action === 'answer') return 'answer';
  const note = ACT_FINE.reduce((s, re) => s.replace(re, ' '), String(a.note || ''));
  const word = (ACT_WORDS.find(([, re]) => re.test(note)) || [])[0];
  if (isPersonActor(a.actor)) return word === 'decision' ? 'decision' : 'human';
  if (a.to === 'blocked-on-user') return 'blocker';
  return word || '';
}
const ROUTINE = new Set(['now', 'note', 'edit', 'claim', 'i18n', 'rename']);
/** An agent's step on the way: folds with its neighbours. The start of work (todo → doing) is one; other moves are not. */
const isRoutine = (a) => !!a.actor && !actSignal(a) && (a.from || a.to ? a.from === 'todo' && a.to === 'doing' && (a.action === 'status' || a.action === 'claim') : ROUTINE.has(a.action));
/** What makes two notes "the same news": the first commit hash in the note (7+ hex, with a digit and a letter), else the
 *  text with its numbers blanked. */
const actKey = (a) => (a && a.action === 'note' && a.note
  ? ((/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/.exec(a.note) || [])[0] || String(a.note).replace(/\d+/g, '#').trim()) : null);
/** Pure: activity newest first -> groups, every entry in exactly one, order kept. Adjacent routine agent steps share a
 *  group; any other entry is alone in its own. `key`: set while the whole group is the same news. */
export function foldActs(acts) {
  const out = [];
  for (const a of acts || []) {
    const routine = isRoutine(a), key = routine ? actKey(a) : null, last = out[out.length - 1];
    if (routine && last && last.routine) { last.items.push(a); if (last.key !== key) last.key = null; }
    else out.push({ routine, key, items: [a] });
  }
  return out;
}
const actWhen = (a) => esc(String(a.at || '').slice(5, 16).replace('T', ' '));
/** A status move as two pills (before → after). */
const actMove = (a) => (a.from || a.to ? ` <span class="act-move">${a.from ? `<span class="status st-${esc(a.from)}">${esc(stLabel(a.from))}</span>` : '·'} <span aria-hidden="true">→</span> ${a.to ? `<span class="status st-${esc(a.to)}">${esc(stLabel(a.to))}</span>` : '·'}</span>` : '');
const ACT_TONE = { ask: 'warning', answer: 'success', decision: 'success', blocker: 'warning', failure: 'danger', human: 'info' };
const actBadge = (sig) => (sig ? ` <span class="ds-badge" data-tone="${ACT_TONE[sig]}">${esc(t(`act.sig.${sig}`))}</span>` : '');
const actLine = (a) => `<span class="when" title="${esc(a.at || '')}">${actWhen(a)}</span>
      <b>${esc(actorLabel(a.actor))}</b> ${esc(enumLabel('action', a.action))}${actMove(a)}${actBadge(actSignal(a))}${a.note ? `<div class="note">${esc(a.note)}</div>` : ''}`;
const actItem = (a) => { const sig = actSignal(a); return `<li${sig ? ` class="act-sig" data-sig="${sig}"` : ''}>${actLine(a)}</li>`; };
/** Folds the reader opened, by key: a live redraw keeps them open. */
const OPEN_FOLDS = new Set();
const foldAttrs = (k) => ` data-fold="${esc(k)}"${OPEN_FOLDS.has(k) ? ' open' : ''}`;
/** One fold: time span, who, how many, the latest entry; opened, every entry in full. New entries join at the newest end,
 *  so its key is the oldest one. */
function actFold(g) {
  const newest = g.items[0], oldest = g.items[g.items.length - 1];
  const day = (a) => String(a.at || '').slice(0, 10);
  const to = day(oldest) === day(newest) ? esc(String(newest.at || '').slice(11, 16)) : actWhen(newest);
  const span = actWhen(oldest) === actWhen(newest) ? actWhen(newest) : `${actWhen(oldest)}–${to}`;
  const people = [...new Set(g.items.map((a) => actorLabel(a.actor)))].join(', ');
  const latest = newest.note || (newest.to ? `${stLabel(newest.from)} → ${stLabel(newest.to)}` : enumLabel('action', newest.action));
  return `<li class="act-fold"><details${foldAttrs(`act|${oldest.at}|${oldest.actor}|${oldest.action}`)}><summary><span class="when">${span}</span> <b>${esc(people)}</b> ${esc(t(g.key ? 'act.fold' : 'act.routine', { n: g.items.length }))}<div class="note">${esc(latest)}</div></summary>
      <ol class="acts">${g.items.map(actItem).join('')}</ol></details></li>`;
}
export function actsHtml(acts, n) {
  const groups = foldActs(acts);
  const list = n ? groups.slice(0, n) : groups;
  return list.length ? `<ol class="acts">${list.map((g) => (g.items.length === 1 ? actItem(g.items[0]) : actFold(g))).join('')}</ol>`
    : `<p class="empty">${esc(t('act.none'))}</p>`;
}

// ---------- handoff (work_summary and handoff_delta of GET /api/tasks/:id, src/lib/card-handoff.ts) ----------
export const HANDOFFS = new Map(); // task id -> the last { work_summary, handoff_delta } (drawn at once, like ACTS)
/** v0 is a version; null is one nobody recorded. */
const verText = (v) => (v === null || v === undefined ? t('ho.ver.unknown') : `v${v}`);
const badge = (tone, text) => `<span class="ds-badge"${tone ? ` data-tone="${tone}"` : ''}>${esc(text)}</span>`;
const sha10 = (s) => String(s || '').slice(0, 10);
const COV_TONE = { current: 'success', stale: 'warning', unverified: 'warning' };
/** A decision's id: two answers of one person at one version differ in nothing else. */
const decisionId = (r) => (r.id ? ` <code>${esc(r.id)}</code>` : '');
const COV_REF = {
  commit: (r) => `<code>${esc(sha10(r.sha))}</code>`,
  review: (r) => `${esc(t('ho.pass', { n: r.pass }))} · ${esc(enumLabel('ho.verdict', r.verdict))}${r.open ? ` (${Number(r.open)})` : ''}${r.head ? ` <code>${esc(sha10(r.head))}</code>` : ''}`,
  decision: (r) => `${esc(enumLabel('ho.choice', r.choice))}${decisionId(r)}${r.who ? ` · ${esc(actorLabel(r.who))}` : ''}${r.revision !== null && r.revision !== undefined ? ` · v${Number(r.revision)}` : ''}`,
};
/** Why one evidence row does not hold, in the page's language, from its refs. */
function covWhy(kind, c, reasons) {
  if (c.status === 'unlinked' || c.status === 'unverified') return t(`ho.why.${c.status}`);
  const code = (reasons.find((r) => r.kind === kind) || {}).code;
  if (c.status !== 'stale' || !code) return '';
  const was = c.covered || {}, now = c.current || {};
  return t(`ho.why.${code}`, { a: sha10(was.sha || now.head), b: sha10(now.sha), n: now.pass ?? was.pass ?? '', c: enumLabel('ho.choice', now.choice), v: now.revision ?? '' });
}
const covRow = (kind, c, reasons) => {
  const ref = c.covered || c.current, why = covWhy(kind, c, reasons);
  return `<div class="ho-row" data-cov="${kind}" data-status="${esc(c.status)}"><dt>${esc(t(`ho.${kind}`))}</dt><dd>${ref ? `<span class="ho-ref">${COV_REF[kind](ref)}</span> ` : ''}${badge(COV_TONE[c.status], t(`ho.cov.${c.status}`))}${why ? `<span class="ho-why">${esc(why)}</span>` : ''}</dd></div>`;
};
/** The handoff summary and whether the commit, review and decision behind it still hold. Until the card's own read is in
 *  (or from a server without it) the summary alone, as before. */
function workSummaryHtml(x, w) {
  const head = (extra) => `<h3>${esc(t('sec.summary'))}${extra}</h3>`;
  const by = (who, at, more = '') => (who ? `<div class="ho-by">${esc(actorLabel(who))}${at ? ` · ${stamp(at)} (${esc(agoText(at))})` : ''}${more}</div>` : '');
  if (!w) return x.summary ? `<section class="qv-sec handoff-summary" data-qv="worksum">${head('')}<div class="summary-text">${esc(x.summary)}</div>${by(x.summary_by, x.summary_at)}</section>` : '';
  const rows = ['commit', 'review', 'decision'];
  // Nothing written and nothing to show: one quiet line instead of three empty rows.
  if (!w.present && rows.every((k) => w.coverage[k].status === 'absent')) return `<section class="qv-sec handoff-summary" data-qv="worksum">${head('')}<p class="empty">${esc(t('ho.none'))}</p></section>`;
  const other = w.stale_reasons.filter((r) => !rows.includes(r.kind));
  const tone = { current: 'success', stale: 'warning' }[w.state];
  return `<section class="qv-sec handoff-summary" data-qv="worksum" data-state="${esc(w.state)}">${head(` ${badge(tone, t(`ho.state.${w.state}`))}`)}
    ${w.present ? `<div class="summary-text">${esc(w.text)}</div>${by(w.by, w.at, ` · <span class="ho-ver">${esc(t('ho.covers', { a: verText(w.covered_version), b: verText(w.current_version) }))}</span>`)}` : ''}
    ${other.length ? `<ul class="ho-list" data-tone="warning">${other.map((r) => `<li title="${esc(r.detail)}">${esc(t(`ho.why.${r.code}`))}</li>`).join('')}</ul>` : ''}
    <dl class="ho-cov">${rows.map((k) => covRow(k, w.coverage[k], w.stale_reasons)).join('')}</dl></section>`;
}
/** One change since the last agent: a log row as in the activity list, the other kinds in the same shape. */
function changeItem(c) {
  if (c.kind === 'activity' || c.kind === 'status' || (c.kind === 'decision' && !c.choice)) return actItem(c);
  const what = c.kind === 'review' ? `${t('ho.review')} ${COV_REF.review(c)}`
    : c.kind === 'evidence' ? `${esc(t('ho.evidence'))}${c.head ? ` <code>${esc(sha10(c.head))}</code>` : ''}${c.checks_failed ? ` ${badge('danger', t('ho.checks_failed', { n: c.checks_failed }))}` : ''}`
      : c.kind === 'decision' ? `${esc(t('ho.decision'))}: ${esc(enumLabel('ho.choice', c.choice))}${decisionId(c)}${c.verified ? '' : ` ${badge('warning', t('ho.cov.unverified'))}`}`
        : `${esc(enumLabel('ho.msg', c.action))} <span class="ho-ver">#${Number(c.seq)}</span>`;
  const sig = c.kind === 'decision' ? 'decision' : c.kind === 'review' && c.verdict === 'open' || c.checks_failed ? 'failure' : c.action === 'question' ? 'ask' : c.action === 'blocked-on' ? 'blocker' : '';
  return `<li${sig ? ` class="act-sig" data-sig="${sig}"` : ''}><span class="when" title="${esc(c.at)}">${actWhen(c)}</span> <b>${esc(actorLabel(c.actor))}</b> ${what}${c.from || c.to ? actMove(c) : ''}${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}</li>`;
}
const HO_TOP = 4; // changes shown before "more"
function changesHtml(id, list, omitted = 0) {
  const all = list.slice().reverse(), rest = all.slice(HO_TOP);
  return `<ol class="acts">${all.slice(0, HO_TOP).map(changeItem).join('')}</ol>${rest.length ? `<details class="ho-more"${foldAttrs(`ho|${id}`)}><summary>${esc(t('ho.more', { n: rest.length }))}</summary><ol class="acts">${rest.map(changeItem).join('')}</ol></details>` : ''}${omitted ? `<p class="ho-by">${esc(t('ho.omitted', { n: omitted }))}</p>` : ''}`;
}
/** A blocker in the page's language; another card is a link when this board has it. */
function blockerHtml(b) {
  if (b.kind !== 'dependency') return esc(t(`ho.b.${b.kind}`, { n: b.open ?? b.item ?? 0, p: b.pass ?? '', c: b.name ?? '' })) + (b.note ? `<span class="ho-why">${esc(b.note)}</span>` : '');
  const x = D.task(b.id);
  return `${x ? `<a href="#" class="qv-dep" data-action="select" data-id="${esc(b.id)}">${esc(tt(x))}</a> <span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>` : `<span class="mono">${esc(b.id)}</span>`}${b.state === 'open' ? '' : ` ${badge('danger', t(`ho.dep.${b.state}`))}`}`;
}
function questionHtml(q, id) {
  const from = q.from ? `<b>${esc(actorLabel(q.from))}</b> ` : '';
  return `${q.seq ? `<span class="ho-ver">#${Number(q.seq)}</span> ` : ''}${from}${esc(q.text)}${q.kind === 'ask' ? ` <a class="ho-answer" href="/asks#${encodeURIComponent(id)}">${esc(t('ho.answer'))}</a>` : ''}`;
}
/** What changed since the last agent, what is in the way, and who is next. */
function handoffDeltaHtml(x, d) {
  if (!d) return '';
  const a = d.last_agent, n = d.next_responsible, since = d.changes_since_last_agent, own = d.last_agent_changes;
  const block = (k, items, tone) => (items.length ? `<h4>${esc(t(`ho.${k}`))}</h4><ul class="ho-list" data-ho="${k}"${tone ? ` data-tone="${tone}"` : ''}>${items.map((h) => `<li>${h}</li>`).join('')}</ul>` : '');
  return `<section class="qv-sec ho-delta" data-qv="delta"><h3>${esc(t('ho.title'))} <span class="ho-ver">${esc(verText(d.from_version))} → ${esc(verText(d.to_version))}</span></h3>
    <dl class="ho-cov">
      <div class="ho-row" data-ho="last"><dt>${esc(t('ho.last'))}</dt><dd>${a ? `<b>${esc(actorLabel(a.actor))}</b> <span class="qv-dim">${esc(agoText(a.at))}</span>` : `<span class="qv-dim">${esc(t('ho.last.none'))}</span>`}</dd></div>
      <div class="ho-row" data-ho="next" data-role="${esc(n.role)}"><dt>${esc(t('ho.next'))}</dt><dd><b>${esc(n.actor ? actorLabel(n.actor) : t(`ho.role.${n.role}`))}</b><span class="ho-why">${esc(t(`ho.n.${n.code}`))}</span></dd></div>
    </dl>
    ${block('blockers', d.blockers.map(blockerHtml), 'warning')}
    ${block('questions', d.questions.map((q) => questionHtml(q, x.id)), 'warning')}
    ${since.length ? `<h4>${esc(t('ho.since'))}</h4>${changesHtml(x.id, since, d.changes_omitted)}` : own.length ? `<h4>${esc(t('ho.own'))}</h4>${changesHtml(x.id, own)}` : ''}
  </section>`;
}
const handoffHtml = (x) => { const h = HANDOFFS.get(x.id); return workSummaryHtml(x, h?.work_summary) + handoffDeltaHtml(x, h?.handoff_delta); };
/** Quick view: chip line, title, red "needs your answer" box, context, facts, PR summary, next steps, latest activity;
 *  a pinned "Open card". */
export function quickPanel(x) {
  const ask = qvAsk(x); const next = qvNext(x); const ctx = ctxHtml(x);
  const sec = (k, title, html) => `<section class="qv-sec" data-qv="${k}"><h3>${esc(title)}</h3>${html}</section>`;
  return `<div class="qv-bar" data-qv="head"><span class="chip app">${esc(appName(x.goal))}</span><span class="chip">${esc(x.priority)}</span><span class="chip">${esc(enumLabel('kind', x.kind))}</span></div>
  <div class="qv-body"><h2 id="panel-title">${esc(tt(x))}</h2>
    ${ask ? `<div class="qv-needs" data-qv="needs" role="note"><div class="qv-needs-k">${esc(t('qv.needs'))}</div><p>${esc(ask)}</p></div>` : ''}
    ${specBlockHtml(x)}
    ${ctx ? `<div class="qv-glance" data-qv="glance">${ctx}</div>` : ''}
    ${qvFacts(x)}
    <div data-handoff="${esc(x.id)}">${handoffHtml(x)}</div>
    <div data-evidence="${esc(x.id)}"></div>
    <div data-delegate="${esc(x.id)}"></div>
    <div data-live="${esc(x.id)}">${liveHtml(LIVES.get(x.id))}</div>
    ${x.pr_summary ? sec('prsum', t('kv.prsum'), `<p class="qv-text">${esc(x.pr_summary)}</p>`) : ''}
    ${next ? sec('next', t('qv.next'), `<div class="qv-text">${qvLines(next.text)}</div>`) : ''}
    ${sec('activity', t('qv.activity'), `<div class="activity" data-activity="${esc(x.id)}">${ACTS.has(x.id) ? actsHtml(ACTS.get(x.id), QV_ACTS) : `<p class="empty">${esc(t('loading'))}</p>`}</div>`)}
  </div>
  <div class="qv-foot" data-qv="foot"><button type="button" class="ds-button" data-variant="primary" data-action="qv-full" data-id="${esc(x.id)}">${esc(t('qv.open'))}</button><span class="mono qv-id">${esc(x.id)}</span></div>`;
}
/** FULL mode: the task panel with its edit form, and a way back to the quick view. */
function fullPanel(x) {
  return `<div class="qv-bar"><button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="qv-back" data-id="${esc(x.id)}">‹ ${esc(t('qv.back'))}</button></div>
  <div class="qv-body">${taskPanel(x)}</div>`;
}

const field = (label, html) => `<label>${esc(label)}${html}</label>`;
/** A form remembers what it showed (data-base) and the version it was rendered from (data-version): a save sends only the
 *  fields the user changed, measured against that, never against data a live reload brought in meanwhile. */
const valueOf = (o, k) => (k === 'done_criteria' ? (o[k] || []).join('\n') : String(o[k] ?? ''));
const baseAttrs = (o, keys, version) => `data-base="${esc(JSON.stringify(Object.fromEntries(keys.map((k) => [k, valueOf(o, k)]))))}"${version !== undefined ? ` data-version="${esc(version)}"` : ''}`;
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
  renderPanel(); // nothing unsaved left in the panel: draw it fresh
}
const saveBtn = () => `<div class="actions"><button class="ds-button" data-variant="primary" type="submit">${esc(t('save'))}</button></div>`;

function nsPanel(ns) {
  return `<div class="kind">${esc(t('northstar'))}</div><h2>${esc(tt(ns))}</h2>
  <form data-form="node" data-id="north" ${baseAttrs(ns, ['title', 'why', 'horizon'])}>
    ${field(t('f.title'), `<input class="ds-input" name="title" value="${esc(ns.title)}" required>`)}
    ${field(t('f.why'), `<textarea class="ds-input" name="why">${esc(ns.why)}</textarea>`)}
    ${field(t('f.horizon'), `<input class="ds-input" name="horizon" value="${esc(ns.horizon)}">`)}
    ${saveBtn()}
  </form>
  <section><h3>${esc(t('sec.goals'))}</h3>${D.goals().map((g) => { const gr = D.roll(g.id) || { pct: 0 }; return `<div class="row" data-action="select" data-id="${esc(g.id)}"><span class="title">${esc(appName(g.id))}</span>${pctBar(gr.pct)}<span class="pct">${gr.pct}%</span></div>`; }).join('')}
  <p class="muted" style="font-size:13px">${esc(t('rollup.note'))}</p></section>`;
}

function goalPanel(g) {
  const gr = D.roll(g.id) || { pct: 0 };
  return `<div class="kind">${esc(t('goal'))} · ${esc(appName(g.id))} · ${gr.pct}%</div><h2>${esc(tt(g))}</h2>
  <form data-form="node" data-id="${esc(g.id)}" ${baseAttrs(g, ['title', 'owner', 'why'])}>
    ${field(t('f.title'), `<input class="ds-input" name="title" value="${esc(g.title)}" required>`)}
    ${field(t('f.owner'), `<input class="ds-input" name="owner" value="${esc(g.owner)}">`)}
    ${field(t('f.why'), `<textarea class="ds-input" name="why">${esc(g.why)}</textarea>`)}
    ${saveBtn()}
  </form>
  <section><h3>${esc(t('sec.milestones'))}</h3>${g.milestones.map((m) => { const mr = D.roll(m.id) || { pct: 0 }; return `<div class="row" data-action="select" data-id="${esc(m.id)}"><span class="title">${esc(tt(m))}</span>${mr.late ? `<span class="chip late">${esc(t('late'))}</span>` : ''}${pctBar(mr.pct, mr.late)}<span class="pct">${mr.pct}%</span></div>`; }).join('')}</section>`;
}

function milestonePanel(m) {
  const mr = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
  const tasks = S.data.tasks.filter((x) => x.milestone === m.id);
  const mv = msView(m.id);
  const warn = mv?.criteria_warnings.length ? `<div class="ds-banner ms-warn"><div class="ds-banner-body"><div class="ds-banner-title">${esc(t('ms.weak'))}</div><ul>${mv.criteria_warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul><div class="muted">${esc(t('ms.weak.how'))}</div></div></div>` : '';
  return `${warn}<div class="kind">${esc(t('milestone'))} · ${esc(appName(appOf(m.id)))} · ${mr.done}/${mr.total} · ${mr.pct}%${mr.late ? ` · <span style="color:var(--late)">${esc(t('late'))}</span>` : ''}</div><h2>${esc(tt(m))}</h2>
  <form data-form="node" data-id="${esc(m.id)}" ${baseAttrs(m, ['title', 'status', 'due', 'done_criteria'])}>
    ${field(t('f.title'), `<input class="ds-input" name="title" value="${esc(m.title)}" required>`)}
    <div class="grid2">
      ${field(t('f.status'), `<select class="ds-select" name="status">${MS_STATUSES.map((s) => `<option value="${s}" ${s === m.status ? 'selected' : ''}>${esc(t(`ms.${s}`))}</option>`).join('')}</select>`)}
      ${field(t('f.due'), `<input class="ds-input" type="date" name="due" value="${esc(m.due)}">`)}
    </div>
    ${field(t('f.criteria'), `<textarea class="ds-input" name="done_criteria" rows="5">${esc(m.done_criteria.join('\n'))}</textarea>`)}
    ${saveBtn()}
  </form>
  <section><h3>${esc(t('sec.tasks'))}</h3>${tasks.length ? tasks.map(taskRow).join('') : `<p class="empty">${esc(t('notasks'))}</p>`}</section>`;
}

export function taskPanel(x) {
  const pr = safeUrl(x.pr);
  const opt = (list, v, label) => list.map((s) => `<option value="${esc(s)}" ${s === v ? 'selected' : ''}>${esc(label ? label(s) : s)}</option>`).join('');
  const dt = (k, html) => `<dt>${esc(t(k))}</dt><dd>${html}</dd>`;
  return `<div class="kind">${esc(t('task'))} · ${esc(x.id)}</div><h2>${esc(tt(x))}</h2>
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px"><span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>
    <span class="chip">${esc(enumLabel('kind', x.kind))}</span><span class="chip">${esc(x.priority)}</span>${x.project ? `<span class="chip project" title="${esc(t('qv.f.project'))}">${esc(x.project)}</span>` : ''}${x.approvals !== 'none' ? `<span class="chip">${esc(t('needs.approval', { a: enumLabel('appr', x.approvals) }))}</span>` : ''}</div>
  <div data-handoff="${esc(x.id)}">${handoffHtml(x)}</div>
  ${x.needs_user ? `<section><h3>${esc(t('sec.needs'))}</h3><div>${esc(x.needs_user)}</div></section>` : ''}
  ${specBlockHtml(x)}
  ${x.secrets ? `<section><h3>${esc(t('sec.secrets'))}</h3><div><code>${esc(x.secrets)}</code> <span class="muted">${esc(t('secrets.hint'))}</span></div></section>` : ''}
  ${ctxHtml(x) ? `<section><h3>${esc(t('sec.glance'))}</h3>${ctxHtml(x)}</section>` : ''}
  <form data-form="task" data-id="${esc(x.id)}" ${baseAttrs(x, ['title', 'status', 'owner', 'lane', 'priority', 'needs_user'], x.version ?? 0)}>
    ${field(t('f.title'), `<input class="ds-input" name="title" value="${esc(x.title)}" required>`)}
    <div class="grid2">
      ${field(t('f.status'), `<select class="ds-select" name="status">${opt([...STATUSES, 'cancelled'], x.status, stLabel)}</select>`)}
      ${field(t('f.owner'), `<input class="ds-input" name="owner" value="${esc(x.owner)}">`)}
    </div>
    <div class="grid2">
      ${field(t('f.lane'), `<select class="ds-select" name="lane">${opt(laneOptions(x.lane), x.lane, (l) => enumLabel('lane', l))}</select>`)}
      ${field(t('f.priority'), `<select class="ds-select" name="priority">${opt(['p0', 'p1', 'p2', 'p3'], x.priority)}</select>`)}
    </div>
    ${field(t('f.needs'), `<textarea class="ds-input" name="needs_user" rows="2">${esc(x.needs_user)}</textarea>`)}
    ${saveBtn()}
  </form>
  <dl class="kv">
    ${dt('kv.milestone', `<a href="#/goals" data-action="select" data-id="${esc(x.milestone)}">${esc(tt(D.milestone(x.milestone)) || x.milestone)}</a>`)}
    ${x.idea ? dt('kv.idea', `<span class="mono">${esc(x.idea)}</span>`) : ''}
    ${pr ? dt('kv.pr', `<a href="${esc(pr)}" target="_blank" rel="noopener noreferrer">${esc(pr.replace(/^https?:\/\//, ''))}</a>`) : ''}
    ${x.pr_summary ? dt('kv.prsum', esc(x.pr_summary)) : ''}
    ${x.result ? `<dt>${esc(t('kv.result'))}</dt><dd style="white-space:pre-wrap">${foldedText(x.result, `${x.id}|result`)}</dd>` : ''}
    ${x.claimed_by ? dt('kv.claimed', `${esc(actorLabel(x.claimed_by))} · ${stamp(x.claimed_at)} (${esc(agoText(x.claimed_at))})`) : ''}
    ${x.stage ? dt('kv.stage', `${esc(x.stage)}${x.stage_at ? ` · ${esc(agoText(x.stage_at))}` : ''}${x.stage_stall_min ? ` <span class="stage-stall">${esc(t('stage.stall', { m: x.stage_stall_min, t: x.holder_seen ? agoText(x.holder_seen) : '-' }))}</span>` : ''}`) : ''}
    <dt data-alarm-dt="${esc(x.id)}" hidden>${esc(t('kv.alarm'))}</dt><dd class="alarm-row" data-alarm="${esc(x.id)}" hidden></dd>
    ${dt('kv.version', esc(x.version ?? 0))}
    ${dt('kv.startedby', `${esc(enumLabel('by', x.started_by))}${x.started_at ? ` · ${stamp(x.started_at)}` : ''}`)}
    ${dt('kv.updated', `${stamp(x.updated)} (${esc(agoText(x.updated))})`)}
    <dt>${esc(t('kv.file'))}</dt><dd class="mono">${esc(x.file)}</dd>
  </dl>
  <div data-evidence="${esc(x.id)}"></div>
  <div data-delegate="${esc(x.id)}"></div>
  <section><h3>${esc(t('sec.activity'))}</h3><div class="activity" data-activity="${esc(x.id)}">${ACTS.has(x.id) ? actsHtml(ACTS.get(x.id), 0) : `<p class="empty">${esc(t('loading'))}</p>`}</div></section>
  <section><h3>${esc(t('sec.body'))}</h3>${cardLead(x) ? `<p class="lead">${esc(cardLead(x))}</p>` : ''}<pre class="body">${esc(foldLog(x.body).plain)}</pre>${rawToggle(x.body, `${x.id}|body`)}</section>
  <section><h3>${esc(t('sec.addnote'))}</h3><form data-form="note" data-id="${esc(x.id)}"><textarea class="ds-input" name="note" rows="2" placeholder="${esc(t('note.ph'))}"></textarea><div class="actions" style="margin-top:8px"><button class="ds-button" data-variant="secondary" type="submit">${esc(t('note.add'))}</button></div></form></section>`;
}

/** The card panel's alarm row (GET /api/tasks/:id carries the card's alarms): the next pending one, on one line. */
function fillAlarm(id, alarms) {
  const dd = document.querySelector(`[data-alarm="${CSS.escape(id)}"]`), dtEl = document.querySelector(`[data-alarm-dt="${CSS.escape(id)}"]`);
  if (!dd || !dtEl) return;
  dd.removeAttribute('title');
  if (alarms === null) {
    dd.hidden = dtEl.hidden = false;
    dd.textContent = t('alarm.unavailable');
    return;
  }
  const pending = alarms.filter((a) => a.state === 'pending');
  const next = pending[0];
  dd.hidden = dtEl.hidden = !next;
  if (!next) { dd.textContent = ''; return; }
  const local = new Date(next.at);
  const when = Number.isFinite(local.getTime()) ? `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')} ${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}` : next.at;
  // the count first: the prompt is cut at the panel's edge (the whole prompt is the row's tooltip)
  dd.textContent = t('alarm.next', { at: when }) + (pending.length > 1 ? ` ${t('alarm.more', { n: pending.length - 1 })}` : '') + ` · ${next.prompt.replace(/\s+/g, ' ')}`;
  dd.title = next.prompt;
}

// ---------- activity log (GET /api/tasks/:id carries the last 50 entries) ----------
/** Fill the panel's activity list with the newest `n` entries (0 = all); the list is kept for the next redraw. */
export async function fillActivity(id, n = 0) {
  const el = document.querySelector(`[data-activity="${CSS.escape(id)}"]`);
  if (!el) return;
  try {
    const x = await api(`/api/tasks/${encodeURIComponent(id)}`);
    if (!el.isConnected) return; // the panel was drawn again meanwhile, with a read of its own: this older one keeps out
    const acts = (x.activity || []).slice().reverse();
    ACTS.set(id, acts);
    const next = { work_summary: x.work_summary, handoff_delta: x.handoff_delta };
    const news = JSON.stringify(next) !== JSON.stringify(HANDOFFS.get(id));
    HANDOFFS.set(id, next);
    fillAlarm(id, x.alarms_unavailable ? null : x.alarms || []);
    const ho = document.querySelector(`#panel [data-handoff="${CSS.escape(id)}"]`);
    // The same as drawn: leave it, with its focus. An area without the delta was drawn before any read came in.
    if (ho && (news || !ho.querySelector('[data-qv="delta"]'))) ho.innerHTML = handoffHtml(x);
    el.innerHTML = actsHtml(acts, n);
  } catch (e) { el.innerHTML = `<p class="empty">${esc(e.message)}</p>`; }
}

/** Structured verification evidence viewer inside the card panel (GET /api/tasks/:id/evidence). */
function evidenceHtml(ev) {
  if (!ev) return '';
  const checks = (ev.checks || []).map((c) => `<span class="ev-pill" data-status="${esc(c.status)}">${esc(c.name)}: ${esc(t(`team.ev.${c.status}`) || c.status)}${c.detail ? ` (${esc(c.detail)})` : ''}</span>`).join('');
  const arts = (ev.artifacts || []).filter((a) => safeUrl(a.url)).map((a) => `<a class="chip" href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">${esc(a.label || a.url)}</a>`).join(' ');
  return `<section class="qv-sec"><h3>${esc(t('team.ev.title'))}${ev.ci_sha ? ` <span class="mono chip">${esc(t('team.ev.sha'))} ${esc(ev.ci_sha.slice(0, 10))}</span>` : ''}</h3>
    ${ev.summary ? `<p class="qv-text">${esc(ev.summary)}</p>` : ''}
    ${checks ? `<div class="ev-checks">${checks}</div>` : ''}
    ${arts ? `<div style="margin-top:6px">${arts}</div>` : ''}
    ${ev.recorded_by ? `<div class="muted" style="font-size:12px">${esc(t('team.ev.by', { who: actorLabel(ev.recorded_by) }))}${ev.recorded_at ? ` · ${esc(agoText(ev.recorded_at))}` : ''}</div>` : ''}
  </section>`;
}
async function fillEvidence(id) {
  const el = document.querySelector(`#panel [data-evidence="${CSS.escape(id)}"]`);
  if (!el) return;
  try {
    const r = await api(`/api/tasks/${encodeURIComponent(id)}/evidence`);
    if (el.isConnected) el.innerHTML = evidenceHtml(r.evidence);
  } catch { /* optional */ }
}

/** Phase 2 Cloud Delegate control & run history inside the card panel (team mode only). */
export async function fillDelegate(id) {
  if (!S.data?.team_mode) return;
  const el = document.querySelector(`#panel [data-delegate="${CSS.escape(id)}"]`);
  if (!el) return;
  try {
    const r = await api(`/api/delegates?card=${encodeURIComponent(id)}`);
    if (!el.isConnected || (!r.enabled && !(r.runs || []).length)) return;
    const task = D.task(id);
    const proj = (S.data.projects || []).find((p) => p.id === task?.goal);
    const isOfficial = !proj || proj.lifecycle === 'official';
    const runs = r.runs || [];
    const active = runs.find((x) => x.status === 'queued' || x.status === 'running');
    const runsHtml = runs.slice(0, 3).map((run) => `<div class="del-run">
      <div><strong>${esc(run.provider_label || run.provider)}</strong> · <span class="chip">${esc(run.status)}</span> · ${esc(run.display_actor)}${run.pr_url && safeUrl(run.pr_url) ? ` · <a href="${esc(safeUrl(run.pr_url))}" target="_blank" rel="noopener noreferrer">${esc(t('kv.pr'))}</a>` : ''}${run.summary ? `<div class="muted">${esc(run.summary)}</div>` : ''}</div>
      ${(run.status === 'queued' || run.status === 'running') ? `<button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="team-delegate-cancel" data-id="${esc(run.id)}" data-card="${esc(id)}">${esc(t('team.del.cancel'))}</button>` : ''}
    </div>`).join('');
    let formHtml = '';
    if (r.enabled && !active && task && task.status !== 'done' && task.status !== 'cancelled' && (r.providers || []).length) {
      formHtml = isOfficial
        ? `<form class="team-tool-form" data-form="team-delegate" data-id="${esc(id)}" ${baseAttrs({ provider: r.providers[0].id }, ['provider', 'prompt'])}><div class="grid2">
            <label>${esc(t('team.del.provider'))}<select class="ds-select" name="provider">${r.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('')}</select></label>
            <label>${esc(t('team.del.prompt'))}<input class="ds-input" name="prompt" placeholder="..."></label>
          </div><div class="actions"><button type="submit" class="ds-button" data-variant="secondary" data-size="sm">${esc(t('team.del.launch'))}</button></div></form>`
        : `<p class="empty">${esc(t('team.del.need_official'))}</p>`;
    }
    // The answer may come while something is being typed: then only the runs change and the form stays, even next to a
    // running one, as that text is for the next run.
    if ([...el.querySelectorAll('form')].some(formDirty)) {
      for (const run of el.querySelectorAll('.del-run')) run.remove();
      el.querySelector('h3').insertAdjacentHTML('afterend', runsHtml);
    } else {
      redraw(el, `<section class="qv-sec"><h3>${esc(t('team.del.title'))}</h3>${runsHtml}${formHtml}</section>`);
      if (!el.querySelector('form')) putBack(el.firstElementChild, 'team-delegate', id);
    }
  } catch { /* optional */ }
}

// ---------- live window (GET /api/tasks/:id/live; SSE `live` says it changed) ----------
export const LIVES = new Map(); // task id -> its last live window
/** What the runner's agent is doing now and its diff so far; '' when the card has no live data. */
export function liveHtml(v) {
  if (!v || !v.run_id) return '';
  const state = v.ended ? t('qv.live.ended') : v.phase ? t(`qv.live.p.${v.phase}`) : '';
  const steps = (v.steps || []).slice(-8).reverse();
  const diff = (v.diff || '').split('\n').map((l) => {
    const k = /^\+(?!\+\+ )/.test(l) ? 'add' : /^-(?!-- )/.test(l) ? 'del' : /^@@/.test(l) ? 'hunk' : '';
    return `<span${k ? ` class="lv-${k}"` : ''}>${esc(l)}</span>`;
  }).join('\n');
  return `<section class="qv-sec lv" data-qv="live"><h3>${esc(t('qv.live'))}${state ? ` <span class="chip${v.ended ? '' : ' claim'}">${esc(state)}</span>` : ''}${v.updated_at ? ` <span class="lv-when">${esc(agoText(v.updated_at))}</span>` : ''}</h3>
    ${steps.length ? `<ol class="acts">${steps.map((s) => `<li><span class="when">${esc(String(s.at || '').slice(11, 16))}</span>${esc(s.text)}</li>`).join('')}</ol>` : ''}
    ${(v.files || []).length ? `<details class="lv-files"><summary>${esc(t('qv.live.files', { n: v.files.length }))}</summary>
      <ul>${v.files.map((f) => `<li><span class="mono">${esc(f.status)} ${esc(f.path)}</span> <span class="lv-add">+${Number(f.added) || 0}</span> <span class="lv-del">-${Number(f.deleted) || 0}</span></li>`).join('')}</ul>
      ${v.diff ? `<pre class="lv-diff">${diff}</pre>` : ''}${v.diff_truncated ? `<p class="empty">${esc(t('qv.live.cut'))}</p>` : ''}</details>` : ''}
  </section>`;
}
/** Read the card's live window and redraw only its slot (an open file list stays open). */
export async function fillLive(id) {
  let v; try { v = await api(`/api/tasks/${encodeURIComponent(id)}/live`); } catch { return; }
  // Two reads can cross (a reconnect and a live event): an answer older than the one shown is dropped, by the board's
  // own ordering rule (seq; a new run once the shown one ended).
  const cur = LIVES.get(id);
  if (cur && (Number(v?.seq) || 0) < (Number(cur.seq) || 0) && !(cur.ended && cur.run_id !== v?.run_id)) return;
  LIVES.set(id, v);
  const el = document.querySelector(`#panel [data-live="${CSS.escape(id)}"]`);
  if (!el) return;
  const open = el.querySelector('details')?.open;
  el.innerHTML = liveHtml(v);
  if (open) el.querySelector('details')?.setAttribute('open', '');
}
