'use strict';

// ---------- Today ----------
// Today lists your turn in the same order as Home (turnOf: p0, then the longest wait).
function needsYou() { return turnOf(S.data.tasks); }
function byPrio(a, b) { return a.priority.localeCompare(b.priority) || b.updated.localeCompare(a.updated); }

/** A "show original" toggle with the whole original text, when foldLog hid any line of it ('' otherwise). Closed at first; `key`
 *  (card id | section) keeps it open across live redraws once opened (S.rawOpen, the toggle listener). */
const rawToggle = (text, key) => { const n = foldLog(text).hidden; return n > 0 ? `<details class="raw" data-raw="${esc(key)}"${S.rawOpen?.has(key) ? ' open' : ''}><summary>${esc(t('raw.show'))} · ${esc(t('raw.folded', { n }))}</summary><pre class="body">${esc(text)}</pre></details>` : ''; };
/** Text without its log lines, then the "show original" toggle (only the toggle when every line was a log line). */
const foldedText = (text, key) => `${esc(foldLog(text).plain)}${rawToggle(text, key)}`;
/** "… PR https://github.com/o/r/pull/12 …" reads as "… PR o/r#12 …" in one-line summaries. */
const shortPrs = (s) => String(s || '').replace(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\S*/g, '$1#$2');
/** A result line in people's words: "human (claude): PR owner/repo#86 …" reads "Claude · PR owner/repo#86 …" (the agent
 *  by name). */
const plainResult = (s) => shortPrs(s).replace(/^((?:human \((?:claude|codex)\):\s*)?)result:\s*/i, '$1').replace(/^human \((claude|codex)\):\s*/i, (_, a) => `${a[0].toUpperCase()}${a.slice(1).toLowerCase()} · `)
  // A result line reads as a sentence: no "result:" label (stripped above, also after the agent name), a machine path shows its last part ("…/x.md"), and a PR ref
  // said twice ("dasks#81 merged dasks#81") is said once.
  .replace(/\S+/g, shortPath).replace(/^(.*\S)\s+(\S+)\s*$/, (all, head, last) => (sameRefBefore(head, last) ? head : all));
/** One word of a result line: a machine path shows its last part ("…/x.md"); a URL (anything with "://") stays whole. */
const shortPath = (w) => (w.includes('://') ? w : w.replace(/(?<![^(['"`])(?:~|\/(?:Users|home|private|tmp|var|opt))\/[^)'"`,]+/g, (m) => `…/${m.split('/').filter(Boolean).pop()}`));
/** The line's last word is a PR ref the line already said, as a whole word (not dasks#810 vs dasks#81, not
 *  other/dasks#81 vs dasks#81). Word by word, so a long line costs one pass. */
const sameRefBefore = (head, last) => /^[\w.-]+#\d+$/.test(last) && head.split(/\s+/).some((w) => bare(w) === last);
/** A word without the brackets and quotes around it and the punctuation after it ("(dasks#81)," → "dasks#81"), in one pass from each end. */
function bare(w) {
  const open = '([{"\'`', close = ')]}"\'`.,;:'; // a leading dot belongs to the name (.github#81 is not github#81)
  let i = 0, j = w.length;
  while (i < j && open.includes(w[i])) i++;
  while (j > i && close.includes(w[j - 1])) j--;
  return w.slice(i, j);
}
function viewToday() {
  const needs = needsYou();
  const running = runningOf(S.data.tasks);
  const dayAgo = Date.now() - 24 * 3600_000;
  const finished = S.data.tasks.filter((x) => x.status === 'done' && Date.parse(x.updated) >= dayAgo).sort((a, b) => b.updated.localeCompare(a.updated));
  const noDate = [];
  for (const g of S.data.rollup.goals) for (const m of g.milestones) if (m.needsDate) noDate.push(m.id);
  const item = (x, sub) => `<div class="item card">
      <div class="top"><span class="chip app">${esc(appName(x.goal))}</span><span class="t" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button">${esc(tt(x))}</span></div>
      <div class="sub">${sub}</div></div>`;
  // Today leads with the work (your turn, running, finished); the per-project tiles (the same as Goals) come folded after it.
  return `<div class="view-head"><h1>${esc(t('today'))}</h1></div>${teamBannersHtml()}<div class="today">
  <section><h2><span class="dot st-blocked-on-user"></span>${esc(t('today.needs'))} <span class="n">${needs.length}</span></h2>
    ${needs.length ? `<p class="turn-split">${turnSplitHtml(needs)}</p>` : ''}
    ${answeredLines()}<div class="items">${needs.length ? needs.map(needItem).join('') : `<p class="empty">${esc(t('today.noneeds'))}</p>`}</div>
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
 *  shown once, with a flag asking for a rewrite. */
function needParts(x) {
  const c = ctxOf(x);
  const rows = c ? c.rows : [];
  const row = (k) => { const r = rows.find(([key]) => key === k); return r ? String(r[1]).trim() : ''; };
  const same = rows.length >= 3 && new Set(rows.map(([, v]) => String(v).trim())).size === 1;
  const ask = turnAsk(x) || (x.status === 'review' ? t('review.ready') : '');
  return { ask, rec: same ? '' : row('Recommend'), same, more: rows.length > 0 && !same };
}
/** A card with an open user ask (A/B choice) is answered on /asks, not marked done here. */
function needItem(x) {
  const pr = safeUrl(x.pr);
  const p = needParts(x);
  const commenting = S.commenting === x.id;
  const btn = (action, key, primary) => `<button type="button" class="ds-button" data-variant="${primary ? 'primary' : 'secondary'}" data-action="${action}" data-id="${esc(x.id)}">${esc(t(key))}</button>`;
  const prsum = x.pr_summary && x.status === 'review' && ctxOf(x);
  const more = p.more || prsum ? `<details class="need-more" data-need="${esc(x.id)}"${S.needOpen?.has(x.id) ? ' open' : ''}><summary class="more-link">${esc(t('need.more'))}</summary>
      ${p.more ? ctxHtml(x) : ''}${prsum ? `<p class="need-prsum"><b>${esc(t('kv.prsum'))}</b> ${esc(x.pr_summary)}</p>` : ''}</details>` : '';
  return `<div class="item card need" data-id="${esc(x.id)}">
    <div class="top"><span class="chip app">${esc(appName(x.goal))}</span><span class="turn-tag">${esc(t(`turn.${turnKind(x)}`))}</span>${x.priority === 'p0' ? prioIcon(x.priority) : ''}<span class="need-age">${esc(ago(x.updated))}</span></div>
    <div class="t" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button">${esc(tt(x))}</div>
    ${p.ask ? `<p class="need-q">${esc(p.ask)}</p>` : ''}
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
  S.answered = (S.answered || []).filter((a) => now - a.at < ANSWER_MS);
  if (!S.answered.length) return '';
  return `<ul class="answered" role="status">${S.answered.slice(0, 3).map((a) => `<li><span aria-hidden="true">✓</span> ${esc(t(a.key, { title: a.title }))}</li>`).join('')}</ul>`;
}
function noteAnswered(id, key) {
  const x = D.task(id);
  S.answered = [{ id, key, title: x ? tt(x) : id, at: Date.now() }, ...(S.answered || []).filter((a) => a.id !== id)];
}

/** Running cards older than this are flagged as possibly stalled. */
const STUCK_MS = () => 6 * 3600_000;
const PRIO_RANK = { p0: 0, p1: 1, p2: 2, p3: 3 };

// ---------- Archive (old done, cancelled) ----------
const ARCHIVE_MS = 7 * 86400000;
/** Archived = cancelled, or done more than 7 days ago (by its last update). Hidden unless the toggle is on. */
function isArchived(x) {
  if (x.status === 'cancelled') return true;
  return x.status === 'done' && Date.now() - Date.parse(x.updated) > ARCHIVE_MS;
}
function visibleTasks(tasks) { return S.archive ? tasks : tasks.filter((x) => !isArchived(x)); }
/** One line with the count and the toggle; empty when nothing in `tasks` is archived. */
function archiveNote(tasks) {
  const n = tasks.filter(isArchived).length;
  if (!n) return '';
  return `<p class="archive-note"><button type="button" class="more-link" data-action="archive" aria-pressed="${S.archive}">${esc(t(S.archive ? 'archive.shown' : 'archive.hidden', { n }))}</button></p>`;
}
function toggleArchive() { S.archive = !S.archive; store('dasks.archive', S.archive ? '1' : '0'); render(); }
function pageTasks(app) { return visibleTasks(S.data.tasks.filter((x) => x.goal === app)); }

// ---------- Board ----------
/** The cards of the board scope: every card for 'all', else one goal or one milestone. */
function scopeAll() {
  const sc = S.scope;
  const tasks = S.data.tasks;
  if (D.goal(sc)) return tasks.filter((x) => x.goal === sc);
  if (D.milestone(sc)) return tasks.filter((x) => x.milestone === sc);
  return tasks;
}
const isOpenCard = (x) => x.status !== 'done' && x.status !== 'cancelled' && !isArchived(x);
/** Board column order: most urgent first, then the card waiting longest (created, else updated). byPrio stays
 *  newest-first for the other views. */
const ageMs = (x) => Date.parse(x.created || x.updated) || 0;
const boardOrder = (a, b) => String(a.priority || 'p3').localeCompare(String(b.priority || 'p3')) || ageMs(a) - ageMs(b) || a.id.localeCompare(b.id);
const BOARD_CAP = 6;
function viewBoard() {
  if (S.scope !== 'all' && !D.goal(S.scope) && !D.milestone(S.scope)) S.scope = 'all';
  // The goal a scope belongs to: its chip is pressed and its milestones fill the select.
  const goal = D.goal(S.scope) || D.goals().find((g) => g.milestones.some((m) => m.id === S.scope)) || null;
  const pickedId = goal ? goal.id : 'all';
  // Chip counts are open cards over the whole board, never narrowed by the search or the stuck filter.
  const openIn = (id) => S.data.tasks.filter((x) => (id === 'all' || x.goal === id) && isOpenCard(x)).length;
  const chipList = [['all', t('board.scope.all')], ...D.goals().map((g) => [g.id, appName(g.id)])]
    .map(([id, label]) => [id, label, openIn(id)]).filter(([id, , n]) => id === 'all' || n || id === pickedId);
  const chips = `<div class="board-chips" role="group" aria-label="${esc(t('board.pick'))}">${chipList.map(([id, label, n]) => `<button type="button" class="chip board-chip" data-action="scope-chip" data-scope="${esc(id)}" aria-pressed="${id === pickedId}">${esc(label)} <span class="n">${n}</span></button>`).join('')}</div>`;
  const picker = goal ? `<select class="ds-select picker" data-action="scope" aria-label="${esc(t('board.pick'))}">
    <option value="${esc(goal.id)}" ${S.scope === goal.id ? 'selected' : ''}>${esc(t('board.all', { a: appName(goal.id) }))}</option>
    ${goal.milestones.map((m) => `<option value="${esc(m.id)}" ${S.scope === m.id ? 'selected' : ''}>${esc(tt(m))}</option>`).join('')}</select>` : '';
  const mode = `<div class="ds-segmented" role="group" aria-label="${esc(t('board.layout'))}"><button type="button" class="ds-segment" data-action="mode" data-mode="board" aria-pressed="${S.mode === 'board'}">${esc(t('board.board'))}</button><button type="button" class="ds-segment" data-action="mode" data-mode="list" aria-pressed="${S.mode === 'list'}">${esc(t('board.list'))}</button></div>`;
  // A search looks through every project (title, card id, owner), not just the picked scope.
  const q = S.q.trim().toLowerCase();
  const hit = (x) => [tt(x), x.title, x.id, x.owner].some((v) => String(v || '').toLowerCase().includes(q));
  const all = q ? S.data.tasks : scopeAll();
  const tasks = visibleTasks(all).filter((x) => !q || hit(x));
  const stuckIds = new Set((S.data.stuck?.items || []).map((item) => item.id));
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
  const pills = `<div class="board-pills"><button type="button" class="board-pill" data-action="board-done" data-drop="done" aria-pressed="${!!S.boardDone}">${esc(t('board.done.today', { n: nToday }))}</button>${S.data.stuck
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
    const row = (x) => `<div class="check st-${esc(x.status)}" data-action="select" data-id="${esc(x.id)}"><span class="title">${esc(tt(x))}</span>${stuckBadge(x)}</div>`;
    // Statuses with no board column (cancelled, shown with the archive) follow the columns, so no card drops out.
    // The first group is your turn by the shared rule (isTurn: blocked on the user, or a PR waiting for the user's OK),
    // the same number Home and the goal tiles show; every other card sits under its status.
    const listed = [...open].sort(byPrio); // the list keeps the order other views use (urgent first, then newest)
    const order = [...COLS, ...new Set(listed.map((x) => x.status).filter((st) => !COLS.includes(st)))];
    const groups = [['blocked-on-user', listed.filter(isTurn)], ...order.filter((st) => st !== 'blocked-on-user')
      .map((st) => [st, listed.filter((x) => x.status === st && !isTurn(x))]), ['blocked-on-user', listed.filter((x) => x.status === 'blocked-on-user' && !isTurn(x))]]
      .filter(([, g]) => g.length);
    body = `<div class="checklist card">${groups.map(([st, g]) => `<h3 class="check-group"><span class="dot st-${esc(st)}"></span>${esc(stLabel(st))} <span class="n">${g.length}</span></h3>${g.map(row).join('')}`).join('')}</div>`;
  } else {
    // Your-turn column = the shared rule (isTurn), like the list and Home; a review PR waiting for the user's OK sits there,
    // not under Review. An empty column folds to a strip that still takes a drop; a full one shows its first six until
    // expanded, and a search shows every hit.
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
 *  gets a warning edge. */
function kcard(x) {
  const stuck = !!S.data.stuck?.items.some((item) => item.id === x.id);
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
  const pos = {}; const cx = 400, cy = 270, r = 205;
  ids.forEach((id, i) => { const a = -Math.PI / 2 + (i * 2 * Math.PI) / ids.length; pos[id] = [cx + r * Math.cos(a), cy + r * Math.sin(a)]; });
  pos.north = [cx, cy];
  return { ids, pos };
}

/** A two-word project name (Mobile App, Help Center) goes on two lines so it stays inside its ring. */
const nodeText = (name) => (name.includes(' ') ? `<text class="two" y="-10">${name.split(' ').map((w, i) => `<tspan x="0" dy="${i ? 14 : 0}">${esc(w)}</tspan>`).join('')}</text>` : `<text y="-2">${esc(name)}</text>`);
function viewConnections() {
  const links = S.data.links;
  const { ids, pos } = nodePos();
  // One arrow per project pair and link type (a count when several cards link the same way), so the map stays readable.
  const groups = new Map();
  links.forEach((l, i) => {
    const a = appOf(l.from), b = appOf(l.to);
    if (a === b || !pos[a] || !pos[b]) return;
    const k = `${a}|${b}|${l.type}`;
    if (!groups.has(k)) groups.set(k, { a, b, type: l.type, items: [] });
    groups.get(k).items.push(i);
  });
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
    const sel = g.items.includes(S.link);
    const tip = g.items.map((j) => `${links[j].from} → ${links[j].to}: ${links[j].note}`).join('\n');
    const n = g.items.length;
    // the count sits a third of the way along the curve, clear of the hub and of the target's label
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
  const marker = (k) => `<marker id="arr-${k}" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--${k})"/></marker>`;
  const svg = `<svg viewBox="80 20 640 500" role="img" aria-label="${esc(t('conn.map'))}"><defs>${['feeds', 'blocks', 'shares'].map(marker).join('')}</defs>
    ${spokes}${edges.join('')}<g class="center"><circle cx="400" cy="270" r="34"/><text x="400" y="275">${esc(PROPER.north)}</text></g>${nodes}</svg>`;
  const list = links.map((l, i) => linkCard(l, i)).join('');
  return `<div class="view-head"><h1>${esc(t('conn'))}</h1><div class="legend">${['feeds', 'blocks', 'shares'].map((k) => `<span><i style="background:var(--${k})"></i>${esc(t(`link.${k}`))}</span>`).join('')}</div></div>
  <div class="conn"><div class="map card">${svg}</div><div class="links-list">${list || `<p class="empty">${esc(t('conn.empty'))}</p>`}</div></div>`;
}

function nodeLabel(id) {
  const n = D.node(id);
  return `<span class="chip app">${esc(appName(appOf(id)))}</span><span>${esc(n ? n.title : id)}</span>`;
}
function linkCard(l, i) {
  return `<div class="link card ${esc(l.type)} ${S.link === i ? 'sel' : ''}" data-action="link" data-i="${i}">
    <div class="ends">${nodeLabel(l.from)}<span class="arrow">→ ${esc(t(`link.${l.type}`))} →</span>${nodeLabel(l.to)}</div>
    <div class="muted">${esc(l.note)}</div></div>`;
}
function renderLinkPanel() {
  const l = S.data.links[S.link];
  if (!l) { closePanel(); return; }
  const end = (id, key) => { const n = D.node(id); return `<section><h3>${esc(t(key))}</h3>
    <div class="row" data-action="goto" data-id="${esc(id)}"><span class="title">${esc(n ? n.title : id)}</span><span class="chip">${esc(n ? t(n.kind) : t('unknown'))}</span></div>
    <div class="mono muted" style="padding:0 14px">${esc(id)}</div></section>`; };
  showPanel(`<div class="kind">${esc(t('link'))} · ${esc(t(`link.${l.type}`))}</div><h2>${esc(l.note || `${l.from} → ${l.to}`)}</h2>${end(l.from, 'sec.from')}${end(l.to, 'sec.to')}
    <p class="muted" style="font-size:13px">${esc(t('conn.edit'))}</p>`, `link-${S.link}`);
}

// ---------- writes ----------
/** Every write from this page names the version the user was looking at: if the card changed meanwhile (a new PR, a
 *  status move), the server answers 409 and nothing lands. Then say so and show the fresh card. */
async function writeTask(id, body, okMsg) {
  const x = D.task(id);
  const guarded = { ...body, ...(x ? { expected_version: x.version ?? 0 } : {}) };
  try {
    // A card that asks the user (review, blocked-on-user) moves on only with a signed decision.
    // A card waiting on a user decision (user_ask) is answered in /asks; a hand move needs no approve/reject receipt.
    if (x && !x.user_ask && body.status && body.status !== x.status && ASKING.includes(x.status)) await decideFirst(x, body.status === 'done' ? 'approve' : 'reject');
    await api(`/api/tasks/${encodeURIComponent(id)}`, guarded);
  // A refused move (state rule) says why; only a version conflict means someone else changed the card.
  } catch (e) { toast(e.status === 409 && e.rule !== 'transition' ? t('toast.changed') : e.message, true); await load(); return false; }
  toast(okMsg);
  // The write landed: a failed refresh after it must not hide that (the next live event or tick reloads).
  try { await load(); } catch (e) { toast(e.message, true); }
  return true;
}
const ASKING = ['review', 'blocked-on-user'];
/** Record the decision for exactly the question this screen shows (the card's decision_request from the last board
 *  load, never one fetched now): if the card asks something else by now, the server answers 409 and nothing is signed.
 *  An earlier identical answer counts. */
async function decideFirst(x, choice) {
  const want = x.decision_request;
  if (!want || want.card !== x.id || want.revision !== (x.version ?? 0)) throw Object.assign(new Error(t('toast.changed')), { status: 409 });
  try { await api('/api/decisions', { card: want.card, revision: want.revision, scope: want.scope, choice }); }
  catch (e) { if (!(e.status === 409 && e.data && e.data.decision && e.data.decision.choice === choice && e.data.decision.scope_hash === want.scope_hash)) throw e; }
}
async function setStatus(id, status) {
  const x = D.task(id);
  if (!x || x.status === status) return;
  const body = { status };
  // Moving a done card back to todo/doing, or a cancelled card anywhere, is a reopen; the server refuses it without the flag.
  if (x.status === 'cancelled' || (x.status === 'done' && ['todo', 'doing'].includes(status))) body.reopen = true;
  if (status === 'blocked-on-user' && !x.needs_user) {
    const need = window.prompt(t('prompt.need'));
    if (!need) { render(); return; }
    body.needs_user = need;
  }
  await writeTask(id, body, t('toast.moved', { s: stLabel(status) }));
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action],[data-lang]');
  if (!el) return;
  if (el.dataset.lang) { setLang(el.dataset.lang); return; }
  const a = el.dataset.action, id = el.dataset.id;
  if (a === 'auth') { el.disabled = true; try { await authClick(); } finally { el.disabled = false; } return; }
  if (a === 'toggle') {
    e.stopPropagation();
    S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id);
    store('dasks.expanded', JSON.stringify([...S.expanded]));
    render();
  } else if (a === 'tick-more') {
    TICK.open = !TICK.open; renderDoneTicker(); $('#done-ticker [data-action="tick-more"]')?.focus({ preventScroll: true });
  } else if (a === 'tick-ok') {
    tickSeen();
  } else if (a === 'sum-more') {
    SUM.open = !SUM.open; renderSummary(); $('#day-summary [data-action="sum-more"]')?.focus({ preventScroll: true });
  } else if (a === 'sum-ok') {
    SUM.seen = S.summary?.at || ''; store(SUM_KEY, SUM.seen); SUM.open = false; renderSummary();
  } else if (a === 'select') {
    if (el.matches('input')) return;
    e.preventDefault();
    if (S.drawer && el.closest('#home-side')) S.drawer = false; // a card picked in the records drawer: the drawer goes first
    // Focus goes back here on close; a card picked inside the panel (a blocker, a milestone's task) keeps the first one.
    if (!el.closest('#panel')) S.opener = { id };
    openPanel(id); if (S.view === 'goals' || S.view === 'home') render();
  } else if (a === 'spec-unblock') {
    await specUnblock(el);
  } else if (a === 'qv-full' || a === 'qv-back') {
    // Leaving full mode redraws the panel: unsaved edits there are only dropped after the user says so.
    if (a === 'qv-back' && [...$('#panel').querySelectorAll('form')].some(formDirty) && !window.confirm(t('confirm.discard'))) return;
    S.panelMode = a === 'qv-full' ? 'full' : 'quick'; renderPanel();
    $(`#panel [data-action="${a === 'qv-full' ? 'qv-back' : 'qv-full'}"]`)?.focus({ preventScroll: true });
  } else if (a === 'goto') {
    S.selected = id; S.link = null; S.keepSelection = true; S.expanded.add(appOf(id));
    const x = D.task(id); if (x) S.expanded.add(x.milestone);
    location.hash = '#/goals';
  } else if (a === 'select-app') {
    S.selected = id; S.keepSelection = true; S.expanded.add(id); location.hash = '#/goals';
  } else if (a === 'close-panel') closePanel();
  else if (a === 'done') {
    el.disabled = true;
    // A green line says it went through (the reload drops the card from the list).
    if (await writeTask(id, { status: 'done', if_status: 'review,blocked-on-user', note: t('note.fromToday') }, t('toast.done'))) { noteAnswered(id, 'need.answered.done'); render(); }
  } else if (a === 'approve') {
    el.disabled = true;
    const x = D.task(id);
    // The approval names what was approved: the version and the PR the user saw (only while it is still in review).
    const pr = x && safeUrl(x.pr);
    if (await writeTask(id, { status: 'done', if_status: 'review', note: `${t('note.approved')}${x && x.approvals !== 'none' ? ` (${enumLabel('appr', x.approvals)})` : ''}${pr ? ` ${pr}` : ''} v${x ? x.version ?? 0 : 0}` }, t('toast.approved'))) { noteAnswered(id, 'need.answered.approve'); render(); }
  } else if (a === 'reset') {
    // Retry cap reached: the user resets the attempt count with a one-line reason (the server requires one).
    const reason = window.prompt(t('prompt.reset'));
    if (!reason || !reason.trim()) return;
    el.disabled = true;
    const x = D.task(id);
    try { await api(`/api/tasks/${encodeURIComponent(id)}/reset-attempts`, { reason: reason.trim(), ...(x ? { expected_version: x.version ?? 0 } : {}) }); toast(t('toast.reset')); }
    catch (e) { toast(e.message, true); }
    await load();
  } else if (a === 'comment') { S.commenting = id; render(); const ta = document.querySelector('form[data-form="comment"] textarea'); ta && ta.focus(); }
  else if (a === 'cancel-comment') { S.commenting = null; render(); }
  else if (a === 'mode') { S.mode = el.dataset.mode; store('dasks.mode', S.mode); render(); }
  else if (a === 'archive') toggleArchive();
  else if (a === 'more') { const k = el.dataset.key; S.more.has(k) ? S.more.delete(k) : S.more.add(k); render(); }
  else if (a === 'prog') {
    const same = S.prog?.app === id && S.prog.kind === el.dataset.key;
    S.prog = same ? null : { app: id, kind: el.dataset.key };
    render(); refocus(`[data-action="prog"][data-id="${CSS.escape(id)}"][data-key="${CSS.escape(el.dataset.key)}"]`);
  } else if (a === 'fold') {
    const k = el.dataset.key; S.folders.has(k) ? S.folders.delete(k) : S.folders.add(k);
    render(); refocus(`[data-action="fold"][data-key="${CSS.escape(k)}"]`);
  } else if (a === 'drawer-open') { S.drawer = true; render(); refocus('#home-side [data-action="drawer-close"]'); }
  else if (a === 'drawer-close') closeDrawer();
  else if (a === 'scope-chip') { S.scope = el.dataset.scope; store('dasks.scope', S.scope); render(); }
  else if (a === 'project-approve') {
    el.disabled = true;
    const expected_version = el.dataset.version ? Number(el.dataset.version) : undefined;
    try { await api(`/api/projects/${encodeURIComponent(id)}/approve`, expected_version ? { expected_version } : {}); toast(t('team.approved', { id })); await load(); }
    catch (err) { toast(err.message, true); el.disabled = false; }
  } else if (a === 'project-archive') {
    el.disabled = true;
    const expected_version = el.dataset.version ? Number(el.dataset.version) : undefined;
    try { await api(`/api/projects/${encodeURIComponent(id)}/archive`, expected_version ? { expected_version } : {}); toast(t('team.archived_ok', { id })); await load(); }
    catch (err) { toast(err.message, true); el.disabled = false; }
  } else if (a === 'team-tool') {
    const k = el.dataset.key || null;
    S.teamTool = S.teamTool === k ? null : k;
    if (S.teamTool !== 'tokens') { S.teamMintedToken = ''; S.teamMintedPrompt = ''; }
    if (S.teamTool !== 'slack') S.teamSyncCmd = '';
    if (S.teamTool) await loadTeamToolData(S.teamTool);
    render();
  } else if (a === 'team-prompt-copy') {
    if (S.teamMintedPrompt && navigator.clipboard) {
      await navigator.clipboard.writeText(S.teamMintedPrompt).catch(() => {});
      toast(t('team.tokens.prompt_copied'));
    }
  } else if (a === 'team-token-copy') {
    if (S.teamMintedToken && navigator.clipboard) {
      await navigator.clipboard.writeText(S.teamMintedToken).catch(() => {});
      toast(t('team.tokens.copied'));
    }
  } else if (a === 'team-token-revoke') {
    el.disabled = true;
    try {
      const r = await api(`/api/team/tokens/${encodeURIComponent(id)}/revoke`, {});
      toast(r?.disconnected > 0 ? t('team.tokens.disconnected') : t('team.tokens.revoked'));
      await loadTeamToolData('tokens'); render();
    } catch (err) { toast(err.message, true); el.disabled = false; }
  } else if (a === 'team-slack-stop') {
    el.disabled = true;
    try { await api(`/api/slack/syncs/${encodeURIComponent(id)}/stop`, {}); toast(t('team.slack.stopped')); await loadTeamToolData('slack'); render(); }
    catch (err) { toast(err.message, true); el.disabled = false; }
  } else if (a === 'team-delegate-cancel') {
    el.disabled = true;
    try { await api(`/api/delegates/${encodeURIComponent(id)}/cancel`, {}); toast(t('team.del.cancelled')); if (el.dataset.card) fillDelegate(el.dataset.card); await load(); }
    catch (err) { toast(err.message, true); el.disabled = false; }
  } else if (a === 'board-done') { S.boardDone = !S.boardDone; render(); }
  else if (a === 'board-stuck') { S.boardStuck = !S.boardStuck; render(); }
  else if (a === 'link') { S.link = Number(el.dataset.i); S.selected = null; if (!el.closest('#panel')) S.opener = { link: S.link }; render(); }
});

// Stuck flags depend on the clock, not only on board changes: while the board or goals page is on screen, reload the
// board once a minute (the normal load path: counts and chips redraw together). One reload at a time; nothing while the
// tab is hidden or another view is open.
async function boardTick() {
  if (PAGE || !['board', 'goals'].includes(S.view) || document.hidden || boardTick.busy || loadsInFlight > 0) return false;
  boardTick.busy = true;
  try { await load(); } catch { /* the next tick or a live event retries */ } finally { boardTick.busy = false; }
  return true;
}
setInterval(boardTick, 60_000);
// Refresh live Listening status while the Agent tokens panel is open (only redraw when state changes, never while editing).
setInterval(async () => {
  if (S.teamTool !== 'tokens' || !AUTH.in || document.hidden) return;
  const activeEl = document.activeElement;
  if (activeEl && activeEl.closest?.('.team-tool-form')) return;
  const prev = JSON.stringify((S.teamTokens || []).map((x) => [x.id, !!x.listening, x.revoked_at || '']));
  await loadTeamToolData('tokens');
  const next = JSON.stringify((S.teamTokens || []).map((x) => [x.id, !!x.listening, x.revoked_at || '']));
  if (prev !== next) render();
}, 5_000);
// Folded <details> sections remember open/closed across live re-renders (toggle does not bubble: listen in capture).
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement)) return;
  // Today: a card's folded context stays open across live reloads.
  if (d.classList.contains('need-more')) { S.needOpen ??= new Set(); d.open ? S.needOpen.add(d.dataset.need) : S.needOpen.delete(d.dataset.need); return; }
  if (d.classList.contains('today-proj')) { S.todayProjOpen = d.open; return; }
  // Card panel: an opened "show original" stays open across live redraws of the same card.
  if (d.classList.contains('raw') && d.dataset.raw) { S.rawOpen ??= new Set(); d.open ? S.rawOpen.add(d.dataset.raw) : S.rawOpen.delete(d.dataset.raw); return; }
}, true);
// Board search: re-render on each keystroke, but never mid-composition (a Korean syllable being typed would be lost).
document.addEventListener('input', (e) => {
  if (e.target.dataset?.action === 'board-q' && !e.isComposing) { S.q = e.target.value; render(); }
});
document.addEventListener('compositionstart', (e) => { if (e.target.dataset?.action === 'board-q') S.composing = true; });
document.addEventListener('compositionend', (e) => {
  if (e.target.dataset?.action === 'board-q') { S.composing = false; S.q = e.target.value; render(); }
});
document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.dataset.action === 'scope') { S.scope = el.value; store('dasks.scope', S.scope); render(); }
  else if (el.dataset.action === 'set-status') await setStatus(el.dataset.id, el.value);
});
document.addEventListener('submit', async (e) => {
  const f = e.target; e.preventDefault();
  const fd = new FormData(f); const id = f.dataset.id;
  const btn = f.querySelector('[type=submit]'); if (btn) btn.disabled = true;
  try {
    if (f.dataset.form === 'task') {
      const { changed: body } = formChanges(f);
      if (!Object.keys(body).length) { toast(t('nochange')); return; }
      const sent = { ...body };
      body.expected_version = Number(f.dataset.version || 0);
      // Same rule as the board: done -> todo/doing and cancelled -> anything is a reopen.
      const cur = D.task(id);
      if (cur && body.status && body.status !== cur.status && (cur.status === 'cancelled' || (cur.status === 'done' && ['todo', 'doing'].includes(body.status)))) body.reopen = true;
      let saved;
      try { saved = await api(`/api/tasks/${encodeURIComponent(id)}`, body); }
      catch (err) {
        if (err.status === 409 && err.rule === 'transition') { toast(err.message, true); return; } // refused move: keep the form, say why
        if (err.status === 409 && err.data?.decision_request) { toast(err.message, true); return; } // a decision this form must not sign: keep the form, say why
        if (err.status === 409) { toast(t('toast.changed'), true); $('#panel').innerHTML = ''; await load(); return; }
        throw err;
      }
      rebase(f, sent, saved.version);
      toast(t('saved')); document.activeElement?.blur(); await load();
    } else if (f.dataset.form === 'node') {
      // Only what changed, with what it was: the server refuses (409) if an agent changed one of these fields meanwhile.
      const { base, changed } = formChanges(f);
      if (!Object.keys(changed).length) { toast(t('nochange')); return; }
      const body = { expected: {} };
      for (const [k, v] of Object.entries(changed)) { body[k] = k === 'done_criteria' ? v.split('\n').map((x) => x.trim()).filter(Boolean) : v; body.expected[k] = base[k]; }
      try { await api(`/api/nodes/${encodeURIComponent(id)}`, body); }
      catch (err) { if (err.status === 409) { toast(t('toast.changed'), true); $('#panel').innerHTML = ''; await load(); return; } throw err; }
      rebase(f, changed);
      toast(t('saved')); document.activeElement?.blur(); await load();
    } else if (f.dataset.form === 'note' || f.dataset.form === 'comment') {
      const note = String(fd.get('note') || '').trim(); if (!note) return;
      await api(`/api/tasks/${encodeURIComponent(id)}`, { note }); S.commenting = null;
      // Sent: the field is empty again, so the panel no longer counts as "being edited" and can refresh.
      for (const el of f.querySelectorAll('textarea')) if (el.value.trim() === note) el.value = '';
      toast(t('toast.comment')); document.activeElement?.blur(); await load();
    } else if (f.dataset.form === 'team-propose') {
      const payload = { id: String(fd.get('id') || '').trim(), title: String(fd.get('title') || '').trim(), why: String(fd.get('why') || '').trim(), repo: String(fd.get('repo') || '').trim() || undefined };
      const r = await api('/api/projects', payload);
      S.teamTool = null; toast(t('team.propose.ok', { id: r.project.id })); await load();
    } else if (f.dataset.form === 'team-token') {
      const ttlRaw = String(fd.get('ttl_sec') || '').trim();
      const projRaw = String(fd.get('project_scope') || '').trim();
      const payload = {
        agent: String(fd.get('agent') || 'claude').trim(),
        note: String(fd.get('note') || '').trim(),
        ...(projRaw ? { project_scope: projRaw } : {}),
        ...(ttlRaw ? { ttl_sec: Number(ttlRaw) } : {}),
      };
      const r = await api('/api/team/tokens', payload);
      S.teamMintedToken = r.token || ''; S.teamMintedPrompt = r.connect_prompt || '';
      await loadTeamToolData('tokens'); render();
    } else if (f.dataset.form === 'team-slack-sync') {
      const payload = { project_id: String(fd.get('project_id') || '').trim(), slack_channel: String(fd.get('slack_channel') || '').trim() };
      const r = await api('/api/slack/syncs', payload);
      S.teamSyncCmd = r.accept_command || ''; await loadTeamToolData('slack'); render();
    } else if (f.dataset.form === 'team-delegate') {
      const payload = { provider: String(fd.get('provider') || '').trim(), prompt: String(fd.get('prompt') || '').trim() };
      const r = await api(`/api/tasks/${encodeURIComponent(id)}/delegate`, payload);
      toast(t('team.del.started', { id: r.run.id })); fillDelegate(id); await load();
    }
  } catch (err) { toast(err.message, true); } finally { if (btn) btn.disabled = false; }
});

// drag & drop (desktop); touch uses the per-card status select
document.addEventListener('dragstart', (e) => { const c = e.target.closest?.('[data-drag]'); if (!c) return; e.dataTransfer.setData('text/plain', c.dataset.drag); c.classList.add('dragging'); });
document.addEventListener('dragend', (e) => { e.target.classList?.remove('dragging'); document.querySelectorAll('[data-drop].drop').forEach((c) => c.classList.remove('drop')); });
document.addEventListener('dragover', (e) => { const col = e.target.closest?.('[data-drop]'); if (!col) return; e.preventDefault(); col.classList.add('drop'); });
document.addEventListener('dragleave', (e) => { const col = e.target.closest?.('[data-drop]'); if (col && !col.contains(e.relatedTarget)) col.classList.remove('drop'); });
document.addEventListener('drop', async (e) => {
  const col = e.target.closest?.('[data-drop]'); if (!col) return;
  e.preventDefault(); col.classList.remove('drop');
  // A card dropped on the column it is already shown in does nothing: a review PR waiting for the user's OK sits under
  // your turn (isTurn) while its status stays review, so a drop there must not write blocked-on-user (a reject).
  const id = e.dataTransfer.getData('text/plain'), x = D.task(id);
  if (x && (isTurn(x) ? 'blocked-on-user' : x.status) === col.dataset.drop) return;
  await setStatus(id, col.dataset.drop);
});
/** Focus a control again after render() drew it anew (the old node is gone). */
const refocus = (sel) => $(`#main ${sel}`)?.focus({ preventScroll: true });
function closeDrawer() { S.drawer = false; render(); refocus('[data-action="drawer-open"]'); }
document.addEventListener('keydown', (e) => {
  const p = $('#panel'); const open = !p.hidden && p.classList.contains('open');
  if (e.key === 'Escape' && open) { closePanel(); return; }
  // Home: Esc closes the records drawer, then the open count list (the card panel above goes first).
  if (e.key === 'Escape' && S.view === 'home' && S.drawer) { closeDrawer(); return; }
  if (e.key === 'Escape' && S.view === 'home' && S.prog) {
    const { app, kind } = S.prog; S.prog = null; render();
    refocus(`[data-action="prog"][data-id="${CSS.escape(app)}"][data-key="${CSS.escape(kind)}"]`); return;
  }
  // The sheet (below 1024px) is modal: Tab cycles inside it.
  if (e.key === 'Tab' && open && SHEET_MQ.matches) {
    const f = [...p.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')].filter((el) => el.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && (i < 0 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
    return;
  }
  // Cards that are not buttons (role="button") open with Enter or Space too.
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[role="button"][data-action="select"]')) {
    e.preventDefault(); e.target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }
});
$('#scrim').addEventListener('click', () => closePanel());

// live reload via SSE
let seen = null; // {boot, version} of the last event
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => {
    $('#live').classList.add('on');
    // Reconnected (board restart, laptop sleep): reload if anything may have changed while we were away.
    let d = {}; try { d = JSON.parse(e.data); } catch { /* no payload */ }
    // First connection: compare with the board this page loaded (a write may have landed in between).
    const was = seen || (S.data ? { boot: d.boot, version: S.data.version } : null);
    if (!was || d.boot !== was.boot || d.version !== was.version) reloadSoon();
    seen = d;
    // A live update does not move the board version: read the open card's live window again, it may have changed.
    if (S.selected && S.data && D.task(S.selected)) fillLive(S.selected);
  });
  es.addEventListener('change', (e) => { try { seen = JSON.parse(e.data); } catch { /* no payload */ } reloadSoon(); });
  es.addEventListener('live', (e) => { let d = {}; try { d = JSON.parse(e.data); } catch { /* no payload */ } if (d.card && d.card === S.selected) fillLive(d.card); });
  es.onerror = () => {
    $('#live').classList.remove('on');
    // The browser retries on its own, except after an error answer (e.g. 503): then open a new stream ourselves.
    if (es.readyState === EventSource.CLOSED) setTimeout(connect, 10_000);
  };
}
