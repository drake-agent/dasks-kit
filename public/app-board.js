// The Today, Board and Connections screens.
import { STUCK_MS, byPrio, ctxOf, isArchived, isTurn, needsYou, runningOf, runningOrder, turnAsk, turnKind, visibleTasks } from './app-cards.js';
import { draftIds } from './app-drafts.js';
import { ago, esc, prioIcon, safeUrl, stamp } from './app-html.js';
import { enumLabel, stLabel, t, tt } from './app-lang.js';
import { closePanel, showPanel } from './app-panel.js';
import { archiveNote, ctxHtml, limited, missionList, moreBtn, projectStrip, stuckBadge, turnSplitHtml } from './app-rows.js';
import { D, PROPER, S, STATUSES, appName, appOf, board } from './app-state.js';
import { teamBannersHtml } from './app-team.js';
import { cardLead, plainResult, resultLine } from './app-text.js';

/** @import { Card, Link } from './board-types.ts' */

export function viewToday() {
  const needs = needsYou();
  // A card that is not your turn any more (someone closed it) stays while a comment on it is unsent.
  const unsent = draftIds('comment').filter((id) => !needs.some((x) => x.id === id)).flatMap((id) => D.task(id) ?? []);
  const running = runningOf(board().tasks);
  const dayAgo = Date.now() - 24 * 3600_000;
  const finished = board().tasks.filter((x) => x.status === 'done' && Date.parse(x.updated) >= dayAgo).sort((a, b) => b.updated.localeCompare(a.updated));
  /** @type {string[]} */
  const noDate = [];
  for (const g of board().rollup.goals) for (const m of g.milestones) if (m.needsDate) noDate.push(m.id);
  /** @param {Card} x @param {string} sub */
  const item = (x, sub) => `<div class="item card">
      <div class="top"><span class="chip app">${esc(appName(x.goal))}</span><span class="t" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button">${esc(tt(x))}</span></div>
      <div class="sub">${sub}</div></div>`;
  // Today leads with the work (your turn, running, finished); the per-project tiles (the same as Goals) come folded after it.
  return `<div class="view-head"><h1>${esc(t('today'))}</h1></div>${teamBannersHtml()}<div class="today">
  <section><h2><span class="dot st-blocked-on-user"></span>${esc(t('today.needs'))} <span class="n">${needs.length}</span></h2>
    ${needs.length ? `<p class="turn-split">${turnSplitHtml(needs)}</p>` : ''}
    ${answeredLines()}<div class="items">${unsent.map((x) => needItem(x, true)).join('')}${needs.length ? needs.map((x) => needItem(x)).join('') : `<p class="empty">${esc(t('today.noneeds'))}</p>`}</div>
    ${noDate.length ? `<details class="needs-date"><summary class="more-link">${esc(t('today.nodate', { n: noDate.length }))}</summary><ul>${noDate.map((id) => { const m = D.milestone(id); return `<li data-action="select" data-id="${esc(id)}"><span class="chip app">${esc(appName(appOf(id)))}</span>${esc(tt(m))}</li>`; }).join('')}</ul></details>` : ''}
  </section>
  <section class="compact"><h2><span class="dot st-doing"></span>${esc(t('today.running'))} <span class="n">${running.length}</span></h2>
    <p class="turn-split">${esc(t('today.recent', { n: running.filter((x) => Date.now() - (Date.parse(x.updated) || 0) < STUCK_MS()).length, h: 6 }))}</p>
    ${missionList([...running].sort(runningOrder), 'today-run', true, 8)}
  </section>
  <section class="compact"><h2><span class="dot st-done"></span>${esc(t('today.finished'))} <span class="n">${finished.length}</span></h2>
    <div class="items">${finished.length ? limited(finished, 'today-fin', 8).map((x) => item(x, esc(plainResult(resultLine(x)) || cardLead(x) || '—'))).join('') : `<p class="empty">${esc(t('today.nofin'))}</p>`}</div>${moreBtn('today-fin', finished.length - 8)}
  </section></div>
  <details class="today-proj"${S.todayProjOpen ? ' open' : ''}><summary class="more-link">${esc(t('today.byproj'))}</summary>${projectStrip()}</details>`;
}

/** One your-turn card read as a decision: the question first (needs_user, else the Context "Do" line), the Recommend
 *  line right above the buttons, the rest of the Context folded. A Context block whose rows all say the same thing is
 *  shown once, with a flag asking for a rewrite.
 *  @param {Card} x */
function needParts(x) {
  const c = ctxOf(x);
  const rows = c ? c.rows : [];
  /** @param {string} k */
  const row = (k) => { const r = rows.find(([key]) => key === k); return r ? String(r[1]).trim() : ''; };
  const same = rows.length >= 3 && new Set(rows.map(([, v]) => String(v).trim())).size === 1;
  const ask = turnAsk(x) || (x.status === 'review' ? t('review.ready') : '');
  return { ask, rec: same ? '' : row('Recommend'), same, more: rows.length > 0 && !same };
}
/** A card with an open user ask (A/B choice) is answered on /asks, not marked done here. `left`: no longer your turn, here
 *  for its unsent comment.
 *  @param {Card} x */
function needItem(x, left = false) {
  const pr = safeUrl(x.pr);
  const p = needParts(x);
  const commenting = left || S.commenting === x.id;
  /** @param {string} action @param {string} key @param {boolean} [primary] */
  const btn = (action, key, primary) => `<button type="button" class="ds-button" data-variant="${primary ? 'primary' : 'secondary'}" data-action="${action}" data-id="${esc(x.id)}">${esc(t(key))}</button>`;
  const prsum = x.pr_summary && x.status === 'review' && ctxOf(x);
  const more = p.more || prsum ? `<details class="need-more" data-need="${esc(x.id)}"${S.needOpen.has(x.id) ? ' open' : ''}><summary class="more-link">${esc(t('need.more'))}</summary>
      ${p.more ? ctxHtml(x) : ''}${prsum ? `<p class="need-prsum"><b>${esc(t('kv.prsum'))}</b> ${esc(x.pr_summary)}</p>` : ''}</details>` : '';
  return `<div class="item card need" data-id="${esc(x.id)}">
    <div class="top"><span class="chip app">${esc(appName(x.goal))}</span>${left ? `<span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>` : `<span class="turn-tag">${esc(t(`turn.${turnKind(x)}`))}</span>`}${x.priority === 'p0' ? prioIcon(x.priority) : ''}<span class="need-age">${esc(ago(x.updated))}</span></div>
    <div class="t" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button">${esc(tt(x))}</div>
    ${p.ask && !left ? `<p class="need-q">${esc(p.ask)}</p>` : ''}
    ${p.same ? `<p class="need-dup"><span class="ds-badge" data-tone="warning">${esc(t('need.same'))}</span></p>` : ''}
    ${p.rec ? `<p class="need-rec"><span class="ds-badge" data-tone="accent">${esc(t('ctx.Recommend'))}</span><span>${esc(p.rec)}</span></p>` : ''}
    ${pr ? `<a class="sub" href="${esc(pr)}" target="_blank" rel="noopener noreferrer">${esc(pr.replace(/^https?:\/\//, ''))}</a>` : ''}
    ${commenting ? `<form data-form="comment" data-id="${esc(x.id)}"><textarea class="ds-input" name="note" placeholder="${esc(t('comment.ph'))}" required></textarea>
      <div class="btns"><button class="ds-button" data-variant="primary" type="submit">${esc(t('btn.send'))}</button><button class="ds-button" data-variant="secondary" type="button" data-action="cancel-comment">${esc(t('btn.cancel'))}</button></div></form>`
    : `<div class="btns">${x.user_ask ? `<a class="ds-button" data-variant="primary" href="/asks#${encodeURIComponent(x.id)}">${esc(t('btn.decide'))}</a>` : x.status === 'review' ? btn('approve', 'btn.approve', true) : btn('done', `btn.done.${turnKind(x)}`, true)}${x.lane === 'failed-terminal' ? btn('reset', 'btn.reset') : ''}${btn('comment', 'btn.comment')}</div>`}
    ${more}
  </div>`;
}
/** Answers given on this page in the last 10 minutes, newest first: the green "done" lines over the list. */
const ANSWER_MS = 10 * 60_000;
function answeredLines() {
  const now = Date.now();
  S.answered = S.answered.filter((a) => now - a.at < ANSWER_MS);
  if (!S.answered.length) return '';
  return `<ul class="answered" role="status">${S.answered.slice(0, 3).map((a) => `<li><span aria-hidden="true">✓</span> ${esc(t(a.key, { title: a.title }))}</li>`).join('')}</ul>`;
}
/** @param {string} id @param {string} key */
export function noteAnswered(id, key) {
  const x = D.task(id);
  S.answered = [{ id, key, title: x ? tt(x) : id, at: Date.now() }, ...S.answered.filter((a) => a.id !== id)];
}

// ---------- Board ----------
/** The cards of the board scope: every card for 'all', else one goal or one milestone. */
function scopeAll() {
  const sc = S.scope;
  const { tasks } = board();
  if (D.goal(sc)) return tasks.filter((x) => x.goal === sc);
  if (D.milestone(sc)) return tasks.filter((x) => x.milestone === sc);
  return tasks;
}
/** @param {Card} x */
const isOpenCard = (x) => x.status !== 'done' && x.status !== 'cancelled' && !isArchived(x);
/** Board column order: most urgent first, then the card waiting longest (created, else updated). byPrio stays
 *  newest-first for the other views.
 *  @param {Card} x */
const ageMs = (x) => Date.parse(x.created || x.updated) || 0;
/** @param {Card} a @param {Card} b */
const boardOrder = (a, b) => String(a.priority || 'p3').localeCompare(String(b.priority || 'p3')) || ageMs(a) - ageMs(b) || a.id.localeCompare(b.id);
const BOARD_CAP = 6;
export function viewBoard() {
  if (S.scope !== 'all' && !D.goal(S.scope) && !D.milestone(S.scope)) S.scope = 'all';
  // The goal a scope belongs to: its chip is pressed and its milestones fill the select.
  const goal = D.goal(S.scope) || D.goals().find((g) => g.milestones.some((m) => m.id === S.scope)) || null;
  const pickedId = goal ? goal.id : 'all';
  // Chip counts are open cards over the whole board, never narrowed by the search or the stuck filter.
  /** @param {string} id */
  const openIn = (id) => board().tasks.filter((x) => (id === 'all' || x.goal === id) && isOpenCard(x)).length;
  const chipList = [{ id: 'all', label: t('board.scope.all') }, ...D.goals().map((g) => ({ id: g.id, label: appName(g.id) }))]
    .map((c) => ({ ...c, n: openIn(c.id) })).filter(({ id, n }) => id === 'all' || n || id === pickedId);
  const chips = `<div class="board-chips" role="group" aria-label="${esc(t('board.pick'))}">${chipList.map(({ id, label, n }) => `<button type="button" class="chip board-chip" data-action="scope-chip" data-scope="${esc(id)}" aria-pressed="${id === pickedId}">${esc(label)} <span class="n">${n}</span></button>`).join('')}</div>`;
  const picker = goal ? `<select class="ds-select picker" data-action="scope" aria-label="${esc(t('board.pick'))}">
    <option value="${esc(goal.id)}" ${S.scope === goal.id ? 'selected' : ''}>${esc(t('board.all', { a: appName(goal.id) }))}</option>
    ${goal.milestones.map((m) => `<option value="${esc(m.id)}" ${S.scope === m.id ? 'selected' : ''}>${esc(tt(m))}</option>`).join('')}</select>` : '';
  const mode = `<div class="ds-segmented" role="group" aria-label="${esc(t('board.layout'))}"><button type="button" class="ds-segment" data-action="mode" data-mode="board" aria-pressed="${S.mode === 'board'}">${esc(t('board.board'))}</button><button type="button" class="ds-segment" data-action="mode" data-mode="list" aria-pressed="${S.mode === 'list'}">${esc(t('board.list'))}</button></div>`;
  // A search looks through every project (title, card id, owner), not just the picked scope.
  const q = S.q.trim().toLowerCase();
  /** @param {Card} x */
  const hit = (x) => [tt(x), x.title, x.id, x.owner].some((v) => String(v || '').toLowerCase().includes(q));
  const all = q ? board().tasks : scopeAll();
  const tasks = visibleTasks(all).filter((x) => !q || hit(x));
  const stuckIds = new Set((board().stuck?.items || []).map((item) => item.id));
  const nStuck = tasks.filter((x) => stuckIds.has(x.id)).length;
  const shown = S.boardStuck ? tasks.filter((x) => stuckIds.has(x.id)) : tasks;
  const open = shown.filter((x) => x.status !== 'done');
  // Done cards live behind the "done today" pill: "today" means the card's last update falls on today's local calendar
  // day (done_at is sent only for the done ticker's window).
  const done = tasks.filter((x) => x.status === 'done').sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0));
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const nToday = done.filter((x) => { const ms = Date.parse(x.updated); return ms >= dayStart && ms < dayEnd; }).length;
  const doneOpen = S.boardDone || (q && done.length > 0); // a search with done hits shows them
  const pills = `<div class="board-pills"><button type="button" class="board-pill" data-action="board-done" data-drop="done" aria-pressed="${!!S.boardDone}">${esc(t('board.done.today', { n: nToday }))}</button>${board().stuck
    ? `<button type="button" class="board-pill" data-action="board-stuck" aria-pressed="${!!S.boardStuck}" title="${esc(t('stuck.note'))}"${!nStuck && !S.boardStuck ? ' disabled' : ''}>${esc(t('board.stuck', { n: nStuck }))}</button>` : ''}</div>`;
  const doneList = doneOpen ? `<section class="done-list" aria-label="${esc(stLabel('done'))}">${done.length
    ? done.map((x) => `<div class="done-row" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button"><span class="title">${esc(tt(x))}</span><span class="when">${esc(ago(x.updated))}</span></div>`).join('')
    : `<p class="empty">${esc(t('board.empty'))}</p>`}</section>` : '';
  const search = `<input type="search" class="ds-input board-q" data-action="board-q" value="${esc(S.q)}" placeholder="${esc(t('board.q'))}" aria-label="${esc(t('board.q'))}" enterkeyhint="search">`;
  let body;
  // Your turn (blocked on the user) leads both layouts: the first column on the board, the first group in the list. Done has
  // no column: it is the pill and its list.
  const COLS = ['blocked-on-user', ...STATUSES.filter((s) => s !== 'blocked-on-user' && s !== 'done')];
  if (!tasks.length) body = `<p class="empty" style="padding:14px">${esc(t('board.empty'))}</p>`;
  else if (S.mode === 'list') {
    // Grouped by status in column order, so each row needs no status of its own; a row's one meta line is its wait.
    // A row opens its card and nothing else: marking done happens in the side panel.
    /** @param {Card} x */
    const row = (x) => `<div class="check st-${esc(x.status)}" data-action="select" data-id="${esc(x.id)}"><span class="title">${esc(tt(x))}</span>${stuckBadge(x)}</div>`;
    // Statuses with no board column (cancelled, shown with the archive) follow the columns, so no card drops out.
    // The first group is your turn by the shared rule (isTurn: blocked on the user, or a PR waiting for the user's OK),
    // the same number Home and the goal tiles show; every other card sits under its status.
    const listed = [...open].sort(byPrio); // the list keeps the order other views use (urgent first, then newest)
    const order = [...COLS, ...new Set(listed.map((x) => x.status).filter((st) => !COLS.includes(st)))];
    /** @type {[string, Card[]][]} */
    const byStatus = [['blocked-on-user', listed.filter(isTurn)], ...order.filter((st) => st !== 'blocked-on-user')
      .map((st) => /** @type {[string, Card[]]} */ ([st, listed.filter((x) => x.status === st && !isTurn(x))])), ['blocked-on-user', listed.filter((x) => x.status === 'blocked-on-user' && !isTurn(x))]];
    const groups = byStatus.filter(([, g]) => g.length);
    body = `<div class="checklist card">${groups.map(([st, g]) => `<h3 class="check-group"><span class="dot st-${esc(st)}"></span>${esc(stLabel(st))} <span class="n">${g.length}</span></h3>${g.map(row).join('')}`).join('')}</div>`;
  } else {
    // Your-turn column = the shared rule (isTurn), like the list and Home; a review PR waiting for the user's OK sits there,
    // not under Review. An empty column folds to a strip that still takes a drop; a full one shows its first six until
    // expanded, and a search shows every hit.
    /** @param {string} st */
    const colOf = (st) => (st === 'blocked-on-user' ? open.filter(isTurn) : open.filter((x) => x.status === st && !isTurn(x))).sort(boardOrder);
    body = `<div class="kanban">${COLS.map((s) => {
      const col = colOf(s);
      const head = `<h3><span class="dot st-${s}"></span><span class="col-name">${esc(stLabel(s))}</span> <span class="n">${col.length}</span></h3>`;
      if (!col.length) return `<div class="col folded" data-drop="${s}" title="${esc(stLabel(s))}">${head}</div>`;
      const key = `board:${s}`; const over = !q && col.length > BOARD_CAP; const expanded = S.more.has(key);
      const more = over ? `<button type="button" class="more-link" data-action="more" data-key="${key}" aria-expanded="${expanded}">${esc(expanded ? t('board.less') : t('board.more', { n: col.length - BOARD_CAP }))}</button>` : '';
      return `<div class="col" data-drop="${s}">${head}<div class="cards">${(over && !expanded ? col.slice(0, BOARD_CAP) : col).map(kcard).join('')}</div>${more}</div>`;
    }).join('')}</div>`;
  }
  const found = q ? `<p class="tri-cache">${esc(t('board.found', { n: tasks.length }))}</p>` : '';
  return `<div class="view-head"><h1>${esc(t('board'))}</h1>${search}${picker}${pills}${mode}</div>${chips}${found || archiveNote(all)}${doneList}${body}`;
}
/** One board card: the title, then one meta row (decision, priority, age, then what it waits on or its lane). A stuck card
 *  gets a warning edge.
 *  @param {Card} x */
function kcard(x) {
  const stuck = !!board().stuck?.items.some((item) => item.id === x.id);
  const decision = x.kind === 'decision' || x.user_ask ? `<span class="chip decision-tag">${esc(t('board.decision'))}</span>` : '';
  const wait = stuck ? stuckBadge(x) : x.lane && x.lane !== 'none' ? `<span class="chip">${esc(enumLabel('lane', x.lane))}</span>` : '';
  const born = x.created || x.updated;
  return `<div class="kcard card"${stuck ? ' data-stuck' : ''} draggable="true" data-drag="${esc(x.id)}">
    <div class="t" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button" style="cursor:pointer">${esc(tt(x))}</div>
    <div class="tags">${decision}${prioIcon(x.priority)}<span class="chip age" title="${stamp(born)}">${esc(ago(born))}</span>${wait}</div>
    <select class="ds-select kmove" data-size="sm" data-action="set-status" data-id="${esc(x.id)}" aria-label="${esc(t('board.moveto'))}">${STATUSES.map((s) => `<option value="${s}" ${s === x.status ? 'selected' : ''}>${esc(stLabel(s))}</option>`).join('')}</select>
  </div>`;
}

// ---------- Connections ----------
function nodePos() {
  const ids = D.goals().map((g) => g.id);
  /** @type {Record<string, [number, number]>} */
  const pos = {}; const cx = 400, cy = 270, r = 205;
  ids.forEach((id, i) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / ids.length; pos[id] = [cx + r * Math.cos(a), cy + r * Math.sin(a)]; });
  pos.north = [cx, cy];
  return { ids, pos };
}

/** A two-word project name (Mobile App, Help Center) goes on two lines so it stays inside its ring.
 *  @param {string} name */
const nodeText = (name) => (name.includes(' ') ? `<text class="two" y="-10">${name.split(' ').map((w, i) => `<tspan x="0" dy="${i ? 14 : 0}">${esc(w)}</tspan>`).join('')}</text>` : `<text y="-2">${esc(name)}</text>`);
export function viewConnections() {
  const { links } = board();
  const { ids, pos } = nodePos();
  // One arrow per project pair and link type (a count when several cards link the same way), so the map stays readable.
  /** @type {Map<string, { a: string, b: string, type: string, items: number[] }>} */
  const groups = new Map();
  links.forEach((l, i) => {
    const a = appOf(l.from), b = appOf(l.to);
    if (a === b || !pos[a] || !pos[b]) return;
    const k = `${a}|${b}|${l.type}`;
    const g = groups.get(k);
    if (g) g.items.push(i); else groups.set(k, { a, b, type: l.type, items: [i] });
  });
  /** @type {Record<string, string[]>} */
  const pairs = {};
  for (const [k, g] of groups) { const p = [g.a, g.b].sort().join('|'); (pairs[p] = pairs[p] || []).push(k); }
  const edges = [];
  for (const [key, g] of groups) {
    const { a, b } = g, i = g.items[0], l = links[i];
    const group = pairs[[a, b].sort().join('|')];
    const k = group.indexOf(key) - (group.length - 1) / 2;
    const [x1, y1] = pos[a], [x2, y2] = pos[b];
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const sgn = a < b ? 1 : -1;
    const off = group.length > 1 ? (k * 26 + 10) * sgn : 0;
    const r = 44, ux = dx / len, uy = dy / len;
    const sx = x1 + ux * r, sy = y1 + uy * r, ex = x2 - ux * (r + 6), ey = y2 - uy * (r + 6);
    const qx = (x1 + x2) / 2 + nx * off * 2, qy = (y1 + y2) / 2 + ny * off * 2;
    const d = `M${sx.toFixed(1)},${sy.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`;
    const sel = S.link !== null && g.items.includes(S.link);
    const tip = g.items.map((j) => `${links[j].from} → ${links[j].to}: ${links[j].note}`).join('\n');
    const n = g.items.length;
    // the count sits a third of the way along the curve, clear of the hub and of the target's label
    /** @param {number} p @param {number} q @param {number} e */
    const at = (p, q, e) => 0.4225 * p + 0.455 * q + 0.1225 * e; // quadratic Bézier at t = 0.35
    const badge = n > 1 ? `<g class="ecount" transform="translate(${at(sx, qx, ex).toFixed(1)},${at(sy, qy, ey).toFixed(1)})"><circle r="10"/><text y="4">${n}</text></g>` : '';
    edges.push(`<g><path class="hit" d="${d}" data-action="link" data-i="${i}"><title>${esc(tip)}</title></path><path class="edge ${esc(l.type)} ${sel ? 'sel' : ''}" d="${d}" marker-end="url(#arr-${esc(l.type)})"/>${badge}</g>`);
  }
  const nodeR = ids.length > 6 ? 38 : 44;
  const nodes = ids.map((id) => {
    const [x, y] = pos[id];
    const g = D.roll(id); const pct = g ? g.pct : 0;
    const C = 2 * Math.PI * nodeR;
    return `<g class="node" data-action="select-app" data-id="${esc(id)}" style="cursor:pointer" transform="translate(${x.toFixed(1)},${y.toFixed(1)})">
      <circle r="${nodeR}"/><circle class="ring" r="${nodeR}" stroke-dasharray="${(C * pct / 100).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90)"/>
      ${nodeText(appName(id))}<text class="sub" y="${appName(id).includes(' ') ? 24 : 16}">${pct}%</text></g>`;
  }).join('');
  const spokes = ids.map((id) => `<line class="spoke" x1="400" y1="270" x2="${pos[id][0].toFixed(1)}" y2="${pos[id][1].toFixed(1)}"/>`).join('');
  /** @param {string} k */
  const marker = (k) => `<marker id="arr-${k}" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--${k})"/></marker>`;
  const svg = `<svg viewBox="80 20 640 500" role="img" aria-label="${esc(t('conn.map'))}"><defs>${['feeds', 'blocks', 'shares'].map(marker).join('')}</defs>
    ${spokes}${edges.join('')}<g class="center"><circle cx="400" cy="270" r="34"/><text x="400" y="275">${esc(PROPER.north)}</text></g>${nodes}</svg>`;
  const list = links.map((l, i) => linkCard(l, i)).join('');
  return `<div class="view-head"><h1>${esc(t('conn'))}</h1><div class="legend">${['feeds', 'blocks', 'shares'].map((k) => `<span><i style="background:var(--${k})"></i>${esc(t(`link.${k}`))}</span>`).join('')}</div></div>
  <div class="conn"><div class="map card">${svg}</div><div class="links-list">${list || `<p class="empty">${esc(t('conn.empty'))}</p>`}</div></div>`;
}

/** @param {string} id */
function nodeLabel(id) {
  const n = D.node(id);
  return `<span class="chip app">${esc(appName(appOf(id)))}</span><span>${esc(n ? n.title : id)}</span>`;
}
/** @param {Link} l @param {number} i */
function linkCard(l, i) {
  return `<div class="link card ${esc(l.type)} ${S.link === i ? 'sel' : ''}" data-action="link" data-i="${i}">
    <div class="ends">${nodeLabel(l.from)}<span class="arrow">→ ${esc(t(`link.${l.type}`))} →</span>${nodeLabel(l.to)}</div>
    <div class="muted">${esc(l.note)}</div></div>`;
}
export function renderLinkPanel() {
  const l = S.link === null ? undefined : board().links[S.link];
  if (!l) { closePanel(); return; }
  /** @param {string} id @param {string} key */
  const end = (id, key) => { const n = D.node(id); return `<section><h3>${esc(t(key))}</h3>
    <div class="row" data-action="goto" data-id="${esc(id)}"><span class="title">${esc(n ? n.title : id)}</span><span class="chip">${esc(n ? t(n.kind) : t('unknown'))}</span></div>
    <div class="mono muted" style="padding:0 14px">${esc(id)}</div></section>`; };
  showPanel(`<div class="kind">${esc(t('link'))} · ${esc(t(`link.${l.type}`))}</div><h2>${esc(l.note || `${l.from} → ${l.to}`)}</h2>${end(l.from, 'sec.from')}${end(l.to, 'sec.to')}
    <p class="muted" style="font-size:13px">${esc(t('conn.edit'))}</p>`, `link-${S.link}`);
}
