// The side panel: a card (quick view and full card), goal, milestone, north star or link, with its live window and forms.
import { OPEN_FOLDS, actsHtml } from './app-activity.js';
import { ctxOf, hasOpenUserPr, isTurn } from './app-cards.js';
import { baseAttrs } from './app-conflicts.js';
import { era, formDirty, giveBack, keepForms, putBack, redraw, waitsInFull } from './app-drafts.js';
import { evidenceHtml, handoffHtml } from './app-handoff.js';
import { $, actorLabel, agoText, claimChip, esc, every, focused, must, pctBar, safeUrl, stamp, targetOf, toast } from './app-html.js';
import { LANG, enumLabel, stLabel, t, tt } from './app-lang.js';
import { ctxHtml, foldedText, msView, rawToggle, taskRow } from './app-rows.js';
import { seenCard } from './app-seen.js';
import { AUTH, api, failure, onAuthChange, write } from './app-session.js';
import { D, MS_STATUSES, S, STATUSES, appName, appOf, board, laneOptions } from './app-state.js';
import { cardLead, foldLog } from './app-text.js';
import { keeping, missedLine } from './kept.js';
import { showsUnblocked } from './write-replies.js';

/** @import { Activity, Alarm, Card, Evidence, Goal, Handoff, LiveWindow, Milestone, NorthStar, Reply } from './board-types.ts' */
/** @import { Kept } from './kept.js' */

// ---------- side panel ----------
// One panel for every node. ≥1024px it slides in over the right edge (no scrim; the board keeps its layout and stays
// clickable); below 1024px it is a full-height bottom sheet over a scrim (modal: focus stays in it). Only transform and
// opacity animate. A task opens in quick view; "Open card" turns the same panel into FULL mode (taskPanel).
// Live reloads redraw the content in place: no new animation, same scroll spot, same focus.
export const SHEET_MQ = window.matchMedia('(max-width: 1023.98px)');
/** @param {string} id */
export function openPanel(id) { if (S.selected !== id) S.panelMode = waitsInFull(id) ? 'full' : 'quick'; seenCard(id); S.selected = id; S.link = null; renderPanel(); }
/** Longest transition on `el` in ms (0 with reduced motion: the design-system durations are 0 there).
 *  @param {HTMLElement} el */
function motionMs(el) {
  const cs = getComputedStyle(el);
  /** @param {string} v */
  const list = (v) => String(v || '0s').split(',').map((d) => parseFloat(d) * (/ms\s*$/.test(d) ? 1 : 1000) || 0);
  const dur = list(cs.transitionDuration), del = list(cs.transitionDelay);
  return Math.max(0, ...dur.map((d, i) => d + (del[i] ?? del[0] ?? 0)));
}
/** Run `fn` once `el`'s own transform transition ends (or after its duration, if the browser never says).
 *  @param {HTMLElement} el @param {() => void} fn */
function afterMotion(el, fn) {
  const ms = motionMs(el);
  if (!ms) { fn(); return; }
  let timer = 0;
  /** @param {TransitionEvent} [e] */
  const end = (e) => { if (e && (e.target !== el || e.propertyName !== 'transform')) return; el.removeEventListener('transitionend', end); clearTimeout(timer); fn(); };
  el.addEventListener('transitionend', end);
  timer = setTimeout(() => end(), ms + 80);
}
export function closePanel(clear = true) {
  if (clear) { S.selected = null; S.link = null; S.panelMode = 'quick'; }
  const p = must('#panel'), s = must('#scrim');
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
  if (!o || (a && a !== document.body && !must('#panel').contains(a))) return; // the user already moved on
  const el = o.link !== undefined ? $(`#main [data-action="link"][data-i="${o.link}"]`)
    : $(`#main [data-action="select"][data-id="${CSS.escape(o.id ?? '')}"]`);
  if (!el) return;
  if (!el.matches('a[href],button,input,select,textarea,[tabindex]')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}
/** @param {HTMLElement} el */
const focusKey = (el) => `${el.dataset.action || ''}|${el.dataset.id || ''}|${el.dataset.lane || ''}|${el.getAttribute('href') || ''}|${el.getAttribute('name') || ''}`;
/** Show `inner` in the panel. `key` + `mode` name what it shows: the same key and mode again = a live update, drawn in place.
 *  @param {string} inner @param {string} key */
export function showPanel(inner, key, mode = 'node') {
  const p = must('#panel'), s = must('#scrim');
  const open = !p.hidden && p.classList.contains('open');
  const same = open && p.dataset.id === key && p.dataset.mode === mode;
  const body = $('.qv-body', p);
  const keepScroll = same && body ? body.scrollTop : 0;
  const at = focused(), had = at && p.contains(at) ? focusKey(at) : null;
  keepForms(p);
  p.innerHTML = `<div class="qv-grab" aria-hidden="true"></div><button type="button" class="ds-button close" data-variant="ghost" data-size="icon" data-action="close-panel" aria-label="${esc(t('close'))}">✕</button>${mode === 'node' ? `<div class="qv-bar"></div><div class="qv-body">${inner}</div>` : inner}`;
  giveBack(p);
  p.dataset.id = key; p.dataset.mode = mode;
  if ($('#panel-title', p)) p.setAttribute('aria-labelledby', 'panel-title'); else p.removeAttribute('aria-labelledby');
  sheetMode();
  const nb = $('.qv-body', p); if (nb) nb.scrollTop = keepScroll;
  if (had) {
    // The focused control may be gone (e.g. a blocker link that opened another card): keep focus in the panel, never on body.
    /** @type {NodeListOf<HTMLElement>} */
    const controls = p.querySelectorAll('a,button,input,select,textarea');
    ([...controls].find((el) => focusKey(el) === had) || must('[data-action="close-panel"]', p)).focus({ preventScroll: true });
  }
  if (open) return;
  p.hidden = false; s.hidden = false;
  p.getBoundingClientRect(); // start from the closed position, then let it slide in
  p.classList.add('open'); s.classList.add('open'); document.body.classList.add('panel-open');
  must('[data-action="close-panel"]', p).focus({ preventScroll: true });
}
/** Phone/tablet sheet = modal (scrim, focus trap); desktop side panel = not modal (the board stays usable). */
function sheetMode() { must('#panel').setAttribute('aria-modal', String(SHEET_MQ.matches)); }
/** Hook the panel to the page, once: sheet or side panel by width, folds the reader opened, the Spec button by login. */
export function bindPanel() {
  SHEET_MQ.addEventListener?.('change', sheetMode);
  document.addEventListener('toggle', (e) => {
    const d = targetOf(e), k = d?.dataset?.fold;
    if (k) { if (/** @type {HTMLDetailsElement} */ (d).open) OPEN_FOLDS.add(k); else OPEN_FOLDS.delete(k); }
  }, true);
  onAuthChange(syncSpecButtons); // in place: an unsaved form stays as typed
}

export function renderPanel() {
  const id = S.selected;
  const n = D.node(id);
  if (!id || !n) { closePanel(); return; }
  const p = must('#panel');
  const mode = n.kind === 'task' ? (S.panelMode === 'full' ? 'full' : 'quick') : 'node';
  // Don't clobber a form the user is typing in, or has changed and not saved yet, when a live update arrives.
  if (p.classList.contains('open') && p.dataset.id === id && p.dataset.mode === mode && ((p.contains(document.activeElement) && document.activeElement?.matches('input,textarea,select')) || [...p.querySelectorAll('form')].some(formDirty))) return;
  if (n.kind === 'task') {
    showPanel(mode === 'full' ? fullPanel(n.obj) : quickPanel(n.obj), id, mode); fillActivity(id, mode === 'quick' ? QV_ACTS : 0); fillEvidence(id); fillDelegate(id);
    if (mode === 'quick') fillLive(id);
    return;
  }
  if (n.kind === 'milestone') return showPanel(milestonePanel(n.obj), id);
  if (n.kind === 'goal') return showPanel(goalPanel(n.obj), id);
  if (n.obj) showPanel(nsPanel(n.obj), id); else closePanel();
}

// ---------- quick view: the key facts first ----------
export const QV_ACTS = 3; // latest activity entries in the quick view
/** Body sections that say what comes next, in this order of preference. */
const QV_NEXT = ['Next', 'Done criteria'];
/** The ask in the red box: only when the card is your turn (isTurn), from needs_user, else the Context "Do" line (the
 *  one turnRow shows). '' = no box.
 *  @param {Card} x */
function qvAsk(x) {
  if (!isTurn(x)) return '';
  const c = ctxOf(x); const doRow = c && c.rows.find(([k]) => k === 'Do');
  return String(x.needs_user || '').trim() || (doRow ? String(doRow[1]).trim() : '');
}
/** Unfinished dependencies from depends_on ("a, b", "none", "x # note"): known open cards and unknown ids.
 *  @param {Card} x */
function qvBlockers(x) {
  const raw = String(x.depends_on ?? '').replace(/#[\s\S]*$/, '');
  const ids = [...new Set(raw.split(/[,\s]+/).map((v) => v.trim()).filter((v) => v && v.toLowerCase() !== 'none'))];
  return ids.map((id) => ({ id, task: D.task(id) || null })).filter((b) => !b.task || (b.task.status !== 'done' && b.task.status !== 'cancelled'));
}
/** The first non-empty QV_NEXT section of the body: {heading, text}, else null.
 *  @param {Card} x */
function qvNext(x) {
  for (const h of QV_NEXT) {
    const m = new RegExp(`(^|\\n)## ${h}[ \\t]*\\n([\\s\\S]*?)(?=\\n## |$)`).exec(x.body || '');
    const text = m ? m[2].trim() : '';
    if (text) return { heading: h, text };
  }
  return null;
}
/** Markdown-ish lines as text: "- x" lines become a list, the rest paragraphs (all escaped).
 *  @param {string} text */
function qvLines(text) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  let list = [];
  const flush = () => { if (list.length) out.push(`<ul>${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`); list = []; };
  for (const raw of String(text).split('\n')) {
    const l = raw.trim(); const b = /^[-*]\s+(.*)$/.exec(l);
    if (b) { list.push(b[1]); continue; }
    flush(); if (l) out.push(`<p>${esc(l)}</p>`);
  }
  flush();
  return out.join('');
}
/** PR line: "#20" (link) and where it stands, from the fields the card has (draft, your OK, in review, done).
 *  @param {Card} x */
function qvPr(x) {
  const pr = safeUrl(x.pr); if (!pr) return '';
  const n = (/\/pull\/(\d+)/.exec(pr) || [])[1];
  const state = !hasOpenUserPr(x) ? ['draft', 'neutral'] : x.status === 'done' ? ['done', 'success'] : isTurn(x) ? ['yours', 'warning'] : x.status === 'review' ? ['review', 'info'] : null;
  return `<a class="qv-pr" href="${esc(pr)}" target="_blank" rel="noopener noreferrer">${n ? `#${esc(n)}` : esc(pr.replace(/^https?:\/\//, ''))}</a>${state ? ` <span class="ds-badge" data-tone="${state[1]}">${esc(t(`qv.pr.${state[0]}`))}</span>` : ''}`;
}
/** @param {Card} x */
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
 *  screen shows, its version included: the lift names that version, never one fetched at tap time. '' = not blocked.
 *  @param {Card} x */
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
/** The lift button for a drawn block ({id, version}: the section's data); disabled while its lift is on its way.
 *  @param {{ id?: string, version?: string | number }} d */
const sbButton = (d) => `<button type="button" class="ds-button sb-lift" data-variant="primary" data-action="spec-unblock" data-id="${esc(d.id)}" data-version="${esc(d.version)}"${SB_INFLIGHT.has(String(d.id)) ? ' disabled' : ''}>${esc(t('sb.lift'))}</button>`;
/** Login or logout: add or drop the lift button in every drawn Spec block, from the block as drawn (its version too). */
function syncSpecButtons() {
  for (const sec of every('#panel [data-qv="specblock"]')) {
    const btn = sec.querySelector('[data-action="spec-unblock"]');
    if (AUTH.in && !btn) sec.insertAdjacentHTML('beforeend', sbButton(sec.dataset));
    else if (!AUTH.in && btn) btn.remove();
  }
}
/** Tap on the lift button: read the current spec version (404 = 0), confirm what is lifted, then POST /spec/unblock as
 *  the logged-in user with the card version this screen drew. True = lifted, the caller reloads the board; a refusal
 *  leaves the card as drawn.
 *  @param {HTMLButtonElement} el */
export async function specUnblock(el) {
  const id = el.dataset.id;
  if (!id || SB_INFLIGHT.has(id)) return;
  const expected = Number(el.dataset.version); // the card as drawn, never re-read
  /** @type {HTMLElement | null} */
  const block = el.closest('[data-qv="specblock"]');
  /** @type {DOMStringMap} */
  const d = block?.dataset ?? {};
  SB_INFLIGHT.add(id); el.disabled = true;
  let lifted = false; const owner = era;
  try {
    let sv = 0;
    try { sv = (await api(`/api/tasks/${encodeURIComponent(id)}/spec`)).metadata.version; }
    catch (e) { if (failure(e).status !== 404) throw e; }
    if (!window.confirm(t('sb.confirm', { note: d.note, by: d.by, at: String(d.at || '').slice(0, 16).replace('T', ' '), bv: d.bv, cv: sv }))) return;
    await write(`/api/tasks/${encodeURIComponent(id)}/spec/unblock`, { expected_version: expected, expected_spec_version: sv }, (r) => showsUnblocked(r, id, expected), owner);
    lifted = true;
  } catch (err) {
    const e = failure(err);
    toast(e.unconfirmed || e.left ? e.message : e.status === 409 ? t('sb.e409') : e.status === 403 ? t('sb.e403') : t('sb.efail', { n: e.status || 0 }), true);
  } finally {
    SB_INFLIGHT.delete(id);
    /** @type {NodeListOf<HTMLButtonElement>} */
    const drawn = document.querySelectorAll(`[data-action="spec-unblock"][data-id="${CSS.escape(id)}"]`);
    for (const b of drawn) b.disabled = false;
  }
  if (lifted) toast(t('sb.done'));
  return lifted;
}
/** @type {Map<string, Activity[]>} */
export const ACTS = new Map(); // task id -> its last activity list (drawn at once on a redraw; the fetch then refreshes it)
const MISSING = new Set(); // task ids whose last read said that a damaged run result may be missing (outcomes_incomplete)
/** @type {Map<string, Handoff>} */
export const HANDOFFS = new Map(); // task id -> the last { work_summary, handoff_delta } of GET /api/tasks/:id (drawn at once, like ACTS)
/** What else the panel's reads gave, by card id, as kept.js keeps it: the alarms (read with the activity log and the handoff),
 *  the evidence, the cloud delegate.
 *  @type {{ card: ReturnType<typeof keeping<Alarm[] | null>>, evidence: ReturnType<typeof keeping<Evidence | null>>, delegates: ReturnType<typeof keeping<Reply<'GET /api/delegates?card=x'>>> }} */
const READS = { card: keeping(), evidence: keeping(), delegates: keeping() };
/** @param {Kept<unknown> | undefined} kept */
const missedHtml = (kept) => { const line = missedLine(kept, t, LANG); return line ? `<p class="ho-by" role="status" data-missed>${esc(line)}</p>` : ''; };
/** The newest `n` entries of a card's log (0 = all), as last read. @param {string} id @param {number} n */
const activityHtml = (id, n) => (ACTS.has(id) ? missedHtml(READS.card.get(id)) + (MISSING.has(id) ? `<p class="muted">${esc(t('act.incomplete'))}</p>` : '') + actsHtml(ACTS.get(id), n) : `<p class="empty">${esc(t('loading'))}</p>`);
/** @param {string} id */
const evidenceSlot = (id) => { const kept = READS.evidence.get(id); return kept?.value ? evidenceHtml(kept.value) + missedHtml(kept) : ''; };
/** The person left: the next one reads every card anew. */
export function forgetCards() { for (const m of [ACTS, MISSING, HANDOFFS, LIVES]) m.clear(); for (const r of Object.values(READS)) r.forget(); }
/** Quick view: chip line, title, red "needs your answer" box, context, facts, PR summary, next steps, latest activity;
 *  a pinned "Open card".
 *  @param {Card} x */
export function quickPanel(x) {
  const ask = qvAsk(x); const next = qvNext(x); const ctx = ctxHtml(x);
  /** @param {string} k @param {string} title @param {string} html */
  const sec = (k, title, html) => `<section class="qv-sec" data-qv="${k}"><h3>${esc(title)}</h3>${html}</section>`;
  return `<div class="qv-bar" data-qv="head"><span class="chip app">${esc(appName(x.goal))}</span><span class="chip">${esc(x.priority)}</span><span class="chip">${esc(enumLabel('kind', x.kind))}</span></div>
  <div class="qv-body"><h2 id="panel-title">${esc(tt(x))}</h2>
    ${ask ? `<div class="qv-needs" data-qv="needs" role="note"><div class="qv-needs-k">${esc(t('qv.needs'))}</div><p>${esc(ask)}</p></div>` : ''}
    ${specBlockHtml(x)}
    ${ctx ? `<div class="qv-glance" data-qv="glance">${ctx}</div>` : ''}
    ${qvFacts(x)}
    <div data-handoff="${esc(x.id)}">${handoffHtml(x, HANDOFFS.get(x.id))}</div>
    <div data-evidence="${esc(x.id)}">${evidenceSlot(x.id)}</div>
    <div data-delegate="${esc(x.id)}"></div>
    <div data-live="${esc(x.id)}">${liveHtml(LIVES.get(x.id))}</div>
    ${x.pr_summary ? sec('prsum', t('kv.prsum'), `<p class="qv-text">${esc(x.pr_summary)}</p>`) : ''}
    ${next ? sec('next', t('qv.next'), `<div class="qv-text">${qvLines(next.text)}</div>`) : ''}
    ${sec('activity', t('qv.activity'), `<div class="activity" data-activity="${esc(x.id)}">${activityHtml(x.id, QV_ACTS)}</div>`)}
  </div>
  <div class="qv-foot" data-qv="foot"><button type="button" class="ds-button" data-variant="primary" data-action="qv-full" data-id="${esc(x.id)}">${esc(t('qv.open'))}</button><span class="mono qv-id">${esc(x.id)}</span></div>`;
}
/** FULL mode: the task panel with its edit form, and a way back to the quick view.
 *  @param {Card} x */
function fullPanel(x) {
  return `<div class="qv-bar"><button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="qv-back" data-id="${esc(x.id)}">‹ ${esc(t('qv.back'))}</button></div>
  <div class="qv-body">${taskPanel(x)}</div>`;
}

/** @param {string} label @param {string} html */
const field = (label, html) => `<label>${esc(label)}${html}</label>`;
const saveBtn = () => `<div class="actions"><button class="ds-button" data-variant="primary" type="submit">${esc(t('save'))}</button></div>`;

/** @param {NorthStar} ns */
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

/** @param {Goal} g */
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

/** @param {Milestone} m */
function milestonePanel(m) {
  const mr = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
  const tasks = board().tasks.filter((x) => x.milestone === m.id);
  const mv = msView(m.id);
  const warn = mv?.criteria_warnings.length ? `<div class="ds-banner ms-warn"><div class="ds-banner-body"><div class="ds-banner-title">${esc(t('ms.weak'))}</div><ul>${mv.criteria_warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul><div class="muted">${esc(t('ms.weak.how'))}</div></div></div>` : '';
  return `${warn}<div class="kind">${esc(t('milestone'))} · ${esc(appName(appOf(m.id)))} · ${mr.done}/${mr.total} · ${mr.pct}%${mr.late ? ` · <span style="color:var(--late)">${esc(t('late'))}</span>` : ''}</div><h2>${esc(tt(m))}</h2>
  <form data-form="node" data-id="${esc(m.id)}" ${baseAttrs(m, ['title', 'status', 'due', 'done_criteria'])}>
    ${field(t('f.title'), `<input class="ds-input" name="title" value="${esc(m.title)}" required>`)}
    <div class="grid2">
      ${field(t('f.status'), `<select class="ds-select" name="status">${MS_STATUSES.map((s) => `<option value="${s}" ${s === m.status ? 'selected' : ''}>${esc(t(`ms.${s}`))}</option>`).join('')}</select>`)}
      ${field(t('f.due'), `<input class="ds-input" type="date" name="due" value="${esc(m.due)}">`)}
    </div>
    ${field(t('f.criteria'), `<textarea class="ds-input" name="done_criteria" rows="5">${esc((m.done_criteria ?? []).join('\n'))}</textarea>`)}
    ${saveBtn()}
  </form>
  <section><h3>${esc(t('sec.tasks'))}</h3>${tasks.length ? tasks.map(taskRow).join('') : `<p class="empty">${esc(t('notasks'))}</p>`}</section>`;
}

/** @param {Card} x */
export function taskPanel(x) {
  const pr = safeUrl(x.pr);
  /** @param {readonly string[]} list @param {string} v @param {(s: string) => string} [label] */
  const opt = (list, v, label) => list.map((s) => `<option value="${esc(s)}" ${s === v ? 'selected' : ''}>${esc(label ? label(s) : s)}</option>`).join('');
  /** @param {string} k @param {string} html */
  const dt = (k, html) => `<dt>${esc(t(k))}</dt><dd>${html}</dd>`;
  return `<div class="kind">${esc(t('task'))} · ${esc(x.id)}</div><h2>${esc(tt(x))}</h2>
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px"><span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>
    <span class="chip">${esc(enumLabel('kind', x.kind))}</span><span class="chip">${esc(x.priority)}</span>${x.project ? `<span class="chip project" title="${esc(t('qv.f.project'))}">${esc(x.project)}</span>` : ''}${x.approvals !== 'none' ? `<span class="chip">${esc(t('needs.approval', { a: enumLabel('appr', x.approvals) }))}</span>` : ''}</div>
  <div data-handoff="${esc(x.id)}">${handoffHtml(x, HANDOFFS.get(x.id))}</div>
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
  <div data-evidence="${esc(x.id)}">${evidenceSlot(x.id)}</div>
  <div data-delegate="${esc(x.id)}"></div>
  <section><h3>${esc(t('sec.activity'))}</h3><div class="activity" data-activity="${esc(x.id)}">${activityHtml(x.id, 0)}</div></section>
  <section><h3>${esc(t('sec.body'))}</h3>${cardLead(x) ? `<p class="lead">${esc(cardLead(x))}</p>` : ''}<pre class="body">${esc(foldLog(x.body).plain)}</pre>${rawToggle(x.body, `${x.id}|body`)}</section>
  <section><h3>${esc(t('sec.addnote'))}</h3><form data-form="note" data-id="${esc(x.id)}"><textarea class="ds-input" name="note" rows="2" placeholder="${esc(t('note.ph'))}"></textarea><div class="actions" style="margin-top:8px"><button class="ds-button" data-variant="secondary" type="submit">${esc(t('note.add'))}</button></div></form></section>`;
}

/** The card panel's alarm row (GET /api/tasks/:id carries the card's alarms): the next pending one, on one line.
 *  @param {string} id @param {Alarm[] | null} alarms */
function fillAlarm(id, alarms) {
  const dd = $(`[data-alarm="${CSS.escape(id)}"]`), dtEl = $(`[data-alarm-dt="${CSS.escape(id)}"]`);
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
/** Fill the panel's activity list with the newest `n` entries (0 = all); the list is kept for the next redraw.
 *  @param {string} id */
export async function fillActivity(id, n = 0) {
  const el = document.querySelector(`[data-activity="${CSS.escape(id)}"]`), mine = era;
  if (!el) return;
  try {
    const x = await api(`/api/tasks/${encodeURIComponent(id)}`);
    if (!el.isConnected || mine !== era) return; // the panel was drawn again meanwhile, with a read of its own: this older one keeps out
    const acts = x.activity.slice().reverse();
    ACTS.set(id, acts); if (x.outcomes_incomplete) MISSING.add(id); else MISSING.delete(id);
    const next = { work_summary: x.work_summary, handoff_delta: x.handoff_delta };
    const news = JSON.stringify(next) !== JSON.stringify(HANDOFFS.get(id));
    HANDOFFS.set(id, next);
    const alarms = x.alarms_unavailable ? null : x.alarms;
    READS.card.good(id, alarms); fillAlarm(id, alarms);
    const ho = document.querySelector(`#panel [data-handoff="${CSS.escape(id)}"]`);
    // The same as drawn: leave it, with its focus. An area without the delta was drawn before any read came in.
    if (ho && (news || !ho.querySelector('[data-qv="delta"]'))) ho.innerHTML = handoffHtml(x, next);
    el.innerHTML = activityHtml(id, n);
  } catch (e) {
    if (!el.isConnected || mine !== era) return;
    const err = failure(e), kept = READS.card.missed(id, err);
    if (kept) fillAlarm(id, kept.value); else ACTS.delete(id);
    el.innerHTML = kept ? activityHtml(id, n) : `<p class="empty">${esc(err.message)}</p>`;
  }
}

/** @param {string} id */
async function fillEvidence(id) {
  const el = document.querySelector(`#panel [data-evidence="${CSS.escape(id)}"]`), mine = era;
  if (!el) return;
  try {
    const r = await api(`/api/tasks/${encodeURIComponent(id)}/evidence`);
    if (!el.isConnected || mine !== era) return;
    READS.evidence.good(id, r.evidence);
  } catch (e) {
    if (!el.isConnected || mine !== era) return;
    READS.evidence.missed(id, failure(e));
  }
  el.innerHTML = evidenceSlot(id);
}

/** A card's cloud delegate as the board says it now, or as it last did (kept.js); null when the panel moved on or nothing is known.
 *  @param {string} id @param {Element} el */
async function delegatesOf(id, el) {
  const mine = era, moved = () => !el.isConnected || mine !== era;
  try { const r = await api(`/api/delegates?card=${encodeURIComponent(id)}`); if (moved()) return null; READS.delegates.good(id, r); return r; }
  catch (e) { return moved() ? null : READS.delegates.missed(id, failure(e))?.value ?? null; }
}
/** Phase 2 Cloud Delegate control & run history inside the card panel (team mode only).
 *  @param {string} id */
export async function fillDelegate(id) {
  if (!S.data?.team_mode) return;
  const el = $(`#panel [data-delegate="${CSS.escape(id)}"]`);
  if (!el) return;
  try {
    const r = await delegatesOf(id, el);
    if (!r || (!r.enabled && !r.runs.length)) return;
    const task = D.task(id);
    const proj = (S.data.projects || []).find((p) => p.id === task?.goal);
    const isOfficial = !proj || proj.lifecycle === 'official';
    const { runs } = r;
    const active = runs.find((x) => x.status === 'queued' || x.status === 'running');
    const runsHtml = runs.slice(0, 3).map((run) => `<div class="del-run">
      <div><strong>${esc(run.provider_label || run.provider)}</strong> · <span class="chip">${esc(run.status)}</span> · ${esc(run.display_actor)}${run.pr_url && safeUrl(run.pr_url) ? ` · <a href="${esc(safeUrl(run.pr_url))}" target="_blank" rel="noopener noreferrer">${esc(t('kv.pr'))}</a>` : ''}${run.summary ? `<div class="muted">${esc(run.summary)}</div>` : ''}</div>
      ${(run.status === 'queued' || run.status === 'running') ? `<button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="team-delegate-cancel" data-id="${esc(run.id)}" data-card="${esc(id)}">${esc(t('team.del.cancel'))}</button>` : ''}
    </div>`).join('') + missedHtml(READS.delegates.get(id));
    let formHtml = '';
    if (r.enabled && !active && task && task.status !== 'done' && task.status !== 'cancelled' && r.providers.length) {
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
      for (const old of el.querySelectorAll('.del-run,[data-missed]')) old.remove();
      must('h3', el).insertAdjacentHTML('afterend', runsHtml);
    } else {
      redraw(el, `<section class="qv-sec"><h3>${esc(t('team.del.title'))}</h3>${runsHtml}${formHtml}</section>`);
      if (!el.querySelector('form')) putBack(must('section', el), 'team-delegate', id);
    }
  } catch { /* optional */ }
}

// ---------- live window (GET /api/tasks/:id/live; SSE `live` says it changed) ----------
/** @type {Map<string, LiveWindow>} */
export const LIVES = new Map(); // task id -> its last live window
/** What the runner's agent is doing now and its diff so far; '' when the card has no live data.
 *  @param {LiveWindow | undefined} v */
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
/** Read the card's live window and redraw only its slot (an open file list stays open).
 *  @param {string} id */
export async function fillLive(id) {
  let v; const mine = era;
  try { v = await api(`/api/tasks/${encodeURIComponent(id)}/live`); } catch { return; } // the last one stays
  if (mine !== era) return;
  // Two reads can cross (a reconnect and a live event): an answer older than the one shown is dropped, by the board's
  // own ordering rule (seq; a new run once the shown one ended).
  const cur = LIVES.get(id);
  if (cur && v.seq < cur.seq && !(cur.ended && cur.run_id !== v.run_id)) return;
  LIVES.set(id, v);
  const el = document.querySelector(`#panel [data-live="${CSS.escape(id)}"]`);
  if (!el) return;
  const open = el.querySelector('details')?.open;
  el.innerHTML = liveHtml(v);
  if (open) el.querySelector('details')?.setAttribute('open', '');
}
