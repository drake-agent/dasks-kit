'use strict';

// ---------- side panel ----------
// One panel for every node. ≥1024px it slides in over the right edge (no scrim; the board keeps its layout and stays
// clickable); below 1024px it is a full-height bottom sheet over a scrim (modal: focus stays in it). Only transform and
// opacity animate. A task opens in quick view; "Open card" turns the same panel into FULL mode (taskPanel).
// Live reloads redraw the content in place: no new animation, same scroll spot, same focus.
const SHEET_MQ = window.matchMedia('(max-width: 1023.98px)');
function openPanel(id) { if (S.selected !== id) S.panelMode = 'quick'; seenCard(id); S.selected = id; S.link = null; renderPanel(); }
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
function closePanel(clear = true) {
  if (clear) { S.selected = null; S.link = null; S.panelMode = 'quick'; }
  const p = $('#panel'), s = $('#scrim');
  if (p.hidden || !p.classList.contains('open')) { if (clear) returnFocus(); return; } // closed, or already on its way out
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
function showPanel(inner, key, mode = 'node') {
  const p = $('#panel'), s = $('#scrim');
  const open = !p.hidden && p.classList.contains('open');
  const same = open && p.dataset.id === key && p.dataset.mode === mode;
  const body = $('.qv-body', p);
  const keepScroll = same && body ? body.scrollTop : 0;
  const had = p.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  p.innerHTML = `<div class="qv-grab" aria-hidden="true"></div><button type="button" class="ds-button close" data-variant="ghost" data-size="icon" data-action="close-panel" aria-label="${esc(t('close'))}">✕</button>${mode === 'node' ? `<div class="qv-bar"></div><div class="qv-body">${inner}</div>` : inner}`;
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
SHEET_MQ.addEventListener?.('change', sheetMode);

function renderPanel() {
  const id = S.selected;
  const n = D.node(id);
  if (!n) { closePanel(); return; }
  const p = $('#panel');
  const mode = n.kind === 'task' ? (S.panelMode === 'full' ? 'full' : 'quick') : 'node';
  // Don't clobber a form the user is typing in, or has changed and not saved yet, when a live update arrives.
  if (!p.hidden && p.dataset.id === id && p.dataset.mode === mode && ((p.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) || [...p.querySelectorAll('form')].some(formDirty))) return;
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
const QV_ACTS = 3; // latest activity entries in the quick view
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
 *  the logged-in user with the card version this screen drew. 200 = the board reloads; a refusal leaves the card as drawn. */
async function specUnblock(el) {
  const id = el.dataset.id;
  if (!id || SB_INFLIGHT.has(id)) return;
  const expected = Number(el.dataset.version); // the card as drawn, never re-read
  const d = el.closest('[data-qv="specblock"]')?.dataset || {};
  SB_INFLIGHT.add(id); el.disabled = true;
  let lifted = false;
  try {
    let sv = 0;
    try { sv = Number((await api(`/api/tasks/${encodeURIComponent(id)}/spec`)).metadata.version) || 0; }
    catch (e) { if (e.status !== 404) throw e; }
    if (!window.confirm(t('sb.confirm', { note: d.note, by: d.by, at: String(d.at || '').slice(0, 16).replace('T', ' '), bv: d.bv, cv: sv }))) return;
    await api(`/api/tasks/${encodeURIComponent(id)}/spec/unblock`, { expected_version: expected, expected_spec_version: sv });
    lifted = true;
  } catch (e) {
    toast(e.status === 409 ? t('sb.e409') : e.status === 403 ? t('sb.e403') : t('sb.efail', { n: e.status || 0 }), true);
  } finally {
    SB_INFLIGHT.delete(id);
    for (const b of document.querySelectorAll(`[data-action="spec-unblock"][data-id="${CSS.escape(id)}"]`)) b.disabled = false;
  }
  if (lifted) { toast(t('sb.done')); await load(); }
}
const ACTS = new Map(); // task id -> its last activity list (drawn at once on a redraw; the fetch then refreshes it)
/** What makes two notes "the same news": the first commit hash in the note (7+ hex, with a digit and a letter), else the
 *  text with its numbers blanked. Only notes fold; every status move stays its own line. */
const actKey = (a) => (a && a.action === 'note' && a.note
  ? ((/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/.exec(a.note) || [])[0] || String(a.note).replace(/\d+/g, '#').trim()) : null);
/** Pure: activity newest first -> groups; a run of notes with the same key becomes one group (newest first inside). */
function foldActs(acts) {
  const out = [];
  for (const a of acts || []) {
    const k = actKey(a); const last = out[out.length - 1];
    if (k && last && last.key === k) last.items.push(a); else out.push({ key: k, items: [a] });
  }
  return out;
}
const actWhen = (a) => esc(String(a.at || '').slice(5, 16).replace('T', ' '));
/** A status move as two pills (before → after). */
const actMove = (a) => (a.from || a.to ? ` <span class="act-move">${a.from ? `<span class="status st-${esc(a.from)}">${esc(stLabel(a.from))}</span>` : '·'} <span aria-hidden="true">→</span> ${a.to ? `<span class="status st-${esc(a.to)}">${esc(stLabel(a.to))}</span>` : '·'}</span>` : '');
const actLine = (a) => `<span class="when">${actWhen(a)}</span>
      <b>${esc(a.actor)}</b> ${esc(enumLabel('action', a.action))}${actMove(a)}${a.note ? `<div class="note">${esc(a.note)}</div>` : ''}`;
function actsHtml(acts, n) {
  const groups = foldActs(acts);
  const list = n ? groups.slice(0, n) : groups;
  return list.length ? `<ol class="acts">${list.map((g) => {
    if (g.items.length === 1) return `<li>${actLine(g.items[0])}</li>`;
    const newest = g.items[0], oldest = g.items[g.items.length - 1];
    return `<li class="act-fold"><details><summary><span class="when">${actWhen(oldest)}–${esc(String(newest.at || '').slice(11, 16))}</span> ${esc(t('act.fold', { n: g.items.length }))}<div class="note">${esc(newest.note)}</div></summary>
      <ol class="acts">${g.items.map((a) => `<li>${actLine(a)}</li>`).join('')}</ol></details></li>`;
  }).join('')}</ol>`
    : `<p class="empty">${esc(t('act.none'))}</p>`;
}
/** Quick view: chip line, title, red "needs your answer" box, context, facts, PR summary, next steps, latest activity;
 *  a pinned "Open card". */
function quickPanel(x) {
  const ask = qvAsk(x); const next = qvNext(x); const ctx = ctxHtml(x);
  const sec = (k, title, html) => `<section class="qv-sec" data-qv="${k}"><h3>${esc(title)}</h3>${html}</section>`;
  return `<div class="qv-bar" data-qv="head"><span class="chip app">${esc(appName(x.goal))}</span><span class="chip">${esc(x.priority)}</span><span class="chip">${esc(enumLabel('kind', x.kind))}</span></div>
  <div class="qv-body"><h2 id="panel-title">${esc(tt(x))}</h2>
    ${ask ? `<div class="qv-needs" data-qv="needs" role="note"><div class="qv-needs-k">${esc(t('qv.needs'))}</div><p>${esc(ask)}</p></div>` : ''}
    ${specBlockHtml(x)}
    ${ctx ? `<div class="qv-glance" data-qv="glance">${ctx}</div>` : ''}
    ${qvFacts(x)}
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
const baseAttrs = (o, keys, version) => `data-base="${esc(JSON.stringify(Object.fromEntries(keys.map((k) => [k, k === 'done_criteria' ? (o[k] || []).join('\n') : String(o[k] ?? '')]))))}"${version !== undefined ? ` data-version="${esc(version)}"` : ''}`;
function formChanges(f) {
  let base = {}; try { base = JSON.parse(f.dataset.base || '{}'); } catch { /* none */ }
  const changed = {};
  const norm = (k, v) => (k === 'done_criteria' ? String(v).split('\n').map((x) => x.trim()).filter(Boolean).join('\n') : String(v));
  for (const [k, v] of new FormData(f)) if (Object.hasOwn(base, k) && norm(k, v) !== norm(k, base[k])) changed[k] = String(v);
  return { base, changed };
}
/** After a successful save the baseline becomes what was sent (normalized like the server stores it): anything typed
 *  while the request was on its way still differs from it, so it stays an unsaved edit. */
function rebase(f, sent, version) {
  let old = {}; try { old = JSON.parse(f.dataset.base || '{}'); } catch { /* none */ }
  const norm = (k, v) => (k === 'done_criteria' ? String(v).split('\n').map((x) => x.trim()).filter(Boolean).join('\n') : String(v));
  for (const [k, v] of Object.entries(sent)) if (Object.hasOwn(old, k)) old[k] = norm(k, v);
  f.dataset.base = JSON.stringify(old);
  if (version !== undefined) f.dataset.version = String(version);
}
const formDirty = (f) => (f.dataset.base ? Object.keys(formChanges(f).changed).length > 0 : [...f.querySelectorAll('textarea,input')].some((el) => el.value.trim()));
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

function taskPanel(x) {
  const pr = safeUrl(x.pr);
  const opt = (list, v, label) => list.map((s) => `<option value="${esc(s)}" ${s === v ? 'selected' : ''}>${esc(label ? label(s) : s)}</option>`).join('');
  const dt = (k, html) => `<dt>${esc(t(k))}</dt><dd>${html}</dd>`;
  return `<div class="kind">${esc(t('task'))} · ${esc(x.id)}</div><h2>${esc(tt(x))}</h2>
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px"><span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>
    <span class="chip">${esc(enumLabel('kind', x.kind))}</span><span class="chip">${esc(x.priority)}</span>${x.project ? `<span class="chip project" title="${esc(t('qv.f.project'))}">${esc(x.project)}</span>` : ''}${x.approvals !== 'none' ? `<span class="chip">${esc(t('needs.approval', { a: enumLabel('appr', x.approvals) }))}</span>` : ''}</div>
  ${x.summary ? `<section class="handoff-summary"><h3>${esc(t('sec.summary'))}</h3><div class="summary-text">${esc(x.summary)}</div>${x.summary_by ? `<div class="muted">${esc(x.summary_by)}${x.summary_at ? ` · ${stamp(x.summary_at)} (${esc(agoText(x.summary_at))})` : ''}</div>` : ''}</section>` : ''}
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
  <section><h3>${esc(t('sec.activity'))}</h3><div class="activity" data-activity="${esc(x.id)}"><p class="empty">${esc(t('loading'))}</p></div></section>
  <section><h3>${esc(t('sec.body'))}</h3>${cardLead(x) ? `<p class="lead">${esc(cardLead(x))}</p>` : ''}<pre class="body">${esc(foldLog(x.body).plain)}</pre>${rawToggle(x.body, `${x.id}|body`)}</section>
  <section><h3>${esc(t('sec.addnote'))}</h3><form data-form="note" data-id="${esc(x.id)}"><textarea class="ds-input" name="note" rows="2" placeholder="${esc(t('note.ph'))}"></textarea><div class="actions" style="margin-top:8px"><button class="ds-button" data-variant="secondary" type="submit">${esc(t('note.add'))}</button></div></form></section>`;
}

/** The card panel's alarm row (GET /api/tasks/:id carries the card's alarms): the next pending one, on one line. */
function fillAlarm(id, alarms) {
  const dd = document.querySelector(`[data-alarm="${CSS.escape(id)}"]`), dtEl = document.querySelector(`[data-alarm-dt="${CSS.escape(id)}"]`);
  if (!dd || !dtEl) return;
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
async function fillActivity(id, n = 0) {
  const el = document.querySelector(`[data-activity="${CSS.escape(id)}"]`);
  if (!el) return;
  try {
    const x = await api(`/api/tasks/${encodeURIComponent(id)}`);
    const acts = (x.activity || []).slice().reverse();
    ACTS.set(id, acts);
    fillAlarm(id, x.alarms || []);
    if (!el.isConnected) return;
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
async function fillDelegate(id) {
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
        ? `<form class="team-tool-form" data-form="team-delegate" data-id="${esc(id)}"><div class="grid2">
            <label>${esc(t('team.del.provider'))}<select class="ds-select" name="provider">${r.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('')}</select></label>
            <label>${esc(t('team.del.prompt'))}<input class="ds-input" name="prompt" placeholder="..."></label>
          </div><div class="actions"><button type="submit" class="ds-button" data-variant="secondary" data-size="sm">${esc(t('team.del.launch'))}</button></div></form>`
        : `<p class="empty">${esc(t('team.del.need_official'))}</p>`;
    }
    el.innerHTML = `<section class="qv-sec"><h3>${esc(t('team.del.title'))}</h3>${runsHtml}${formHtml}</section>`;
  } catch { /* optional */ }
}

// ---------- live window (GET /api/tasks/:id/live; SSE `live` says it changed) ----------
const LIVES = new Map(); // task id -> its last live window
/** What the runner's agent is doing now and its diff so far; '' when the card has no live data. */
function liveHtml(v) {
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
async function fillLive(id) {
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

// ---------- Context block: the "## Context" section of the task body, "Label: text" lines in any language ----------
function ctxOf(x) {
  const m = /(^|\n)## Context[ \t]*\n([\s\S]*?)(?=\n## |$)/.exec(x.body || '');
  if (!m) return null;
  const out = { rows: [] };
  for (const line of m[2].split('\n')) {
    const k = /^([^:]{1,10}):\s*(.*)$/.exec(line.trim());
    if (!k) { if (line.trim() && out.rows.length) out.rows[out.rows.length - 1][1] += ' ' + line.trim(); continue; }
    out.rows.push([k[1], k[2]]);
  }
  return out;
}
const ctxLabel = (k) => (Object.hasOwn(DICT.en, `ctx.${k}`) ? t(`ctx.${k}`) : k);
function ctxHtml(x) {
  const c = ctxOf(x);
  if (!c || !c.rows.length) return '';
  return `<dl class="ctx">${c.rows.map(([k, v]) => `<dt class="${k === 'Recommend' ? 'rec' : ''}">${esc(ctxLabel(k))}</dt><dd class="${k === 'Recommend' ? 'rec' : ''}">${esc(v)}</dd>`).join('')}</dl>`;
}
