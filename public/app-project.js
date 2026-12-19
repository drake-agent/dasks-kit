'use strict';

// ---------- Project pages (/p/<app>) ----------
const ST_ORDER = { 'blocked-on-user': 0, review: 1, doing: 2, todo: 3, done: 4, cancelled: 5 };
const appTasks = (app) => S.data.tasks.filter((x) => x.status !== 'cancelled' && x.goal === app);
// Your turn per project (goal tiles, project pages): the same rule as everywhere else (isTurn), not every review card.
const needsOf = (tasks) => turnOf(tasks);
const runningOf = (tasks) => tasks.filter((x) => x.status === 'doing').sort((a, b) => (a.started_at || a.updated).localeCompare(b.started_at || b.updated));
const matches = (x, words) => words.some((w) => `${x.id} ${x.title} ${x.title_ko || ''} ${x.title_en || ''}`.toLowerCase().includes(String(w).toLowerCase()));
const byOpen = (a, b) => ST_ORDER[a.status] - ST_ORDER[b.status] || byPrio(a, b);
/** A widget's or node's text in the current language: <k>_<lang>, else <k>. */
const loc = (o, k) => (o && (o[`${k}_${LANG}`] || o[k])) || '';

/** The projects, drawn as the same goal cards as Home (one goal card design everywhere: Home, Goals, Today's fold). */
function projectStrip() {
  return `<nav class="goal-grid pstrip-grid" aria-label="${esc(t('nav.projects'))}">${projects().map(goalCard).join('')}</nav>`;
}
function projectCard(app) {
  const g = D.goal(app); if (!g) return '';
  const tasks = appTasks(app);
  const need = needsOf(tasks).length, run = runningOf(tasks).length, pct = Math.round(D.roll(app)?.pct ?? 0);
  return `<a class="pcard card" href="/p/${esc(app)}">
    <span class="pname">${esc(appName(app))}</span>
    <span class="pbig">${pct}<small>%</small></span>
    ${pctBar(pct)}
    <span class="pmeta">${need ? `<span class="ds-badge" data-tone="warning">${esc(t('p.needyou', { n: need }))}</span>` : `<span class="ds-badge" data-variant="outline">${esc(t('p.clear'))}</span>`}${run ? `<span class="ds-badge">${esc(t('p.running', { n: run }))}</span>` : ''}</span>
  </a>`;
}

function projectChrome() {
  document.body.classList.add('project-mode');
  const list = projects();
  const links = list.map((a) => `<a href="/p/${esc(a)}" data-p="${esc(a)}" ${a === PAGE ? 'aria-current="page"' : ''}>${esc(appName(a))}</a>`).join('');
  // The More buttons stay (login and language live in that menu); only the links become project links.
  const [moreTop, moreBottom] = [$('.tabs .nav-more'), $('.bottombar .nav-more')];
  $('.tabs').innerHTML = `<a href="/">${esc(t('nav.board'))}</a>${links}`;
  if (moreTop) $('.tabs').append(moreTop);
  $('.tabs').setAttribute('aria-label', t('nav.projects'));
  $('.bottombar').innerHTML = `<a href="/"><span>${esc(t('nav.back'))}</span></a>${list.map((a) => `<a href="/p/${esc(a)}" ${a === PAGE ? 'aria-current="page"' : ''}><span>${esc(appName(a))}</span></a>`).join('')}`;
  if (moreBottom) $('.bottombar').append(moreBottom);
  // On /p/<app> a hash link would stay on the project page: the menu's board views go to the board.
  for (const a of document.querySelectorAll('#more-menu a[href^="#/"]')) a.setAttribute('href', `/${a.getAttribute('href')}`);
  $('.bottombar').setAttribute('aria-label', t('nav.projects'));
  $('.brand').setAttribute('href', '/');
}

function projectWidgets(v, g) {
  // Every project shows its tasks in its structure and its ideas; a view without those widgets gets them at the end.
  const widgets = [...v.widgets];
  // A project with a profile shows it near the top (after the stat cards) unless the view places it.
  if (g?.profile && !widgets.some((w) => w.type === 'profile')) { const at = widgets.findIndex((w) => w.type !== 'stats'); widgets.splice(at < 0 ? widgets.length : at, 0, { type: 'profile' }); }
  if (!widgets.some((w) => w.type === 'work')) widgets.push({ type: 'work' });
  if (!widgets.some((w) => w.type === 'ideas')) widgets.push({ type: 'ideas' });
  // The dependency graph sits right after the tasks unless the view places it; an auto one hides when nothing links.
  if (!widgets.some((w) => w.type === 'deps')) widgets.splice(widgets.findIndex((w) => w.type === 'work') + 1, 0, { type: 'deps', auto: true });
  return widgets;
}

function widgetSection(w, g, v, i) {
  let html = '';
  try { html = (Object.hasOwn(WIDGET, w.type) ? WIDGET[w.type] : () => '')(w, g, v, i); } catch (e) { console.error(e); html = `<p class="empty">${esc(t('w.failed', { w: w.type }))}</p>`; }
  if (!html) return '';
  // Agent-written titles are text (escaped); only the built-in HEAD headings are markup.
  const title = loc(w, 'title') ? esc(loc(w, 'title')) : Object.hasOwn(HEAD, w.type) ? HEAD[w.type](v) : '';
  const extra = w.type === 'work' ? ` structure-${esc(v.structure || 'list')}` : '';
  return `<section class="pw pw-${esc(w.type)}${extra} ${w.span === 'half' ? 'half' : 'full'}" data-i="${i}">${title ? `<h2>${title}</h2>` : ''}${html}</section>`;
}

function viewProject() {
  projectChrome();
  const g = D.goal(PAGE);
  if (!g) return `<p class="empty">${esc(t('noproject', { p: PAGE }))} <a href="/">${esc(t('backtoboard'))}</a></p>`;
  const v = S.pview || { widgets: [] };
  const name = loc(v, 'title') || appName(PAGE);
  document.title = `${name} · Dasks`;
  const goalLine = loc(v, 'tagline') || tagOf(g) || tt(g);
  const body = projectWidgets(v, g).map((w, i) => widgetSection(w, g, v, i)).join('');
  const who = v.default ? t('p.layout.default') : t('p.layout', { v: v.version, who: v.updated_by, t: ago(v.updated) });
  const repo = g.repo && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(g.repo) ? g.repo.replace(/\/$/, '') : '';
  const repoLine = repo ? `<p class="prepo"><a href="${esc(repo)}" target="_blank" rel="noopener noreferrer">${esc(repo.replace('https://github.com/', ''))}</a></p>` : '';
  return `<div class="phead"><h1>${esc(name)}</h1><p class="pgoal"><b>${esc(t('p.goal'))}</b> ${esc(goalLine)}</p>${repoLine}</div>
    ${nowStrip(appTasks(PAGE), g)}
    <div class="pgrid">${body}</div>
    <p class="pfoot">${esc(who)} · ${esc(t('p.edit', { cmd: `dasks view set ${PAGE}` }))}</p>`;
}

// ---------- project page: the Now strip and "new since you last looked" ----------
// Drawn from board data only (no server writes). The last-seen time lives in this browser's localStorage, one key per
// project page; without storage the marks still work for this tab (the time the page was last hidden).
const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const NOW_WHY = { blocked: 0, overdue: 1, today: 2 };
const NOW_TONE = { blocked: 'danger', overdue: 'warning', today: 'info' };
const NOW_TOP = 6;
/** Open cards that wait on the user, or whose milestone is past due / due today (local day): [{x, why, due}]. */
function nowItems(tasks, g, today = dayOf(new Date())) {
  const due = new Map((g.milestones || []).filter((m) => m.due && m.status !== 'done').map((m) => [m.id, m.due]));
  const out = [];
  for (const x of tasks) {
    if (x.status === 'done' || x.status === 'cancelled') continue;
    const d = due.get(x.milestone) || '';
    const why = x.status === 'blocked-on-user' ? 'blocked' : d && d < today ? 'overdue' : d === today ? 'today' : '';
    if (why) out.push({ x, why, due: d });
  }
  return out.sort((a, b) => NOW_WHY[a.why] - NOW_WHY[b.why] || a.due.localeCompare(b.due) || byPrio(a.x, b.x));
}
function nowStrip(tasks, g) {
  const items = nowItems(tasks, g);
  const fresh = tasks.filter(isNewSince).length;
  const head = `<h2>${esc(t('now'))}${items.length ? ` <span class="hmeta">${items.length}</span>` : ''}${fresh ? ` <span class="hmeta now-fresh">${esc(t('new.count', { n: fresh }))}</span>` : ''}</h2>`;
  if (!items.length) return `<section class="pnow quiet" aria-label="${esc(t('now'))}">${head}<p class="empty">${esc(t('now.clear'))}</p></section>`;
  const rows = limited(items, 'now', NOW_TOP).map(({ x, why, due }) => `<li class="nowrow st-${esc(x.status)}">
    <span class="ds-badge" data-tone="${NOW_TONE[why]}">${esc(t(`now.${why}`))}</span>
    <button type="button" class="ptitle pick" data-action="select" data-id="${esc(x.id)}">${esc(tt(x))}</button>${newMark(x)}
    <span class="nowmeta">${esc(due && why !== 'blocked' ? due.slice(5) : ago(x.updated))}</span></li>`).join('');
  return `<section class="pnow" aria-label="${esc(t('now'))}">${head}<ul class="nowlist">${rows}</ul>${moreBtn('now', items.length - NOW_TOP)}</section>`;
}

const SEEN_KEY = PAGE ? `dasks.seen.${PAGE}` : '';
/** since: the viewer's last look at this page (ms; 0 = first visit, nothing is marked); opened: card id -> its
 *  `updated` (ms) when the viewer opened it, so a later write marks it again. */
const SEEN = { since: (SEEN_KEY && Number(stored(SEEN_KEY))) || 0, hiddenAt: 0, opened: new Map() };
// A first visit sets the baseline now, so the next visit has one even if this tab never fires pagehide.
if (SEEN_KEY && !SEEN.since) store(SEEN_KEY, String(Date.now()));
/** The card's status, PR or log moved after the viewer last looked (every progress write bumps `updated`). */
const isNewSince = (x) => { const u = Date.parse(x.updated) || 0; return SEEN.since > 0 && u > SEEN.since && u > (SEEN.opened.get(x.id) ?? 0); };
const newMark = (x) => (PAGE && isNewSince(x) ? `<span class="newmark" data-new="${esc(x.id)}" title="${esc(t('new.title', { t: ago(x.updated) }))}">${esc(t('new'))}</span>` : '');
/** Opening a card counts as looking at it: its mark goes away now, not on the next redraw. */
function seenCard(id) {
  if (!PAGE || !id) return;
  const x = S.data && D.task(id);
  SEEN.opened.set(id, x ? Date.parse(x.updated) || 0 : Infinity);
  for (const el of document.querySelectorAll(`.newmark[data-new="${CSS.escape(id)}"]`)) el.remove();
}
function leavePage() { if (!SEEN_KEY) return; SEEN.hiddenAt = Date.now(); store(SEEN_KEY, String(SEEN.hiddenAt)); }
if (SEEN_KEY) {
  window.addEventListener('pagehide', leavePage);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { leavePage(); return; }
    // Back on the page: what moved while it was hidden is the new "new".
    if (SEEN.hiddenAt) { SEEN.since = SEEN.hiddenAt; SEEN.opened.clear(); render(); }
  });
}

// Default headings for widgets that always appear (escaped HTML).
const HEAD = {
  work: (v) => `${esc(t('work'))} <span class="hmeta">${esc(t(`work.${v.structure || 'list'}`))}</span>`,
  ideas: () => { const open = (S.ideas?.ideas || []).filter((i) => i.status === 'open').length; return `${esc(t('ideas'))}${open ? ` <span class="hmeta">${open}</span>` : ''}`; },
  deps: () => esc(t('deps')),
  profile: () => esc(t('profile')),
};

function rowTask(x, sub) {
  const pr = safeUrl(x.pr);
  return `<li class="prow st-${esc(x.status)}"><span class="dot st-${esc(x.status)}" title="${esc(stLabel(x.status))}"></span>
    <span class="pt"><button type="button" class="ptitle pick" data-action="select" data-id="${esc(x.id)}">${esc(tt(x))}</button>${newMark(x)}${sub ? `<span class="psub">${sub}</span>` : ''}</span>
    ${pr ? `<a class="ppr" href="${esc(pr)}" target="_blank" rel="noopener noreferrer">${esc(t('kv.pr'))}</a>` : ''}</li>`;
}
const listOrEmpty = (items, emptyKey) => (items.length ? `<ul class="plist">${items.join('')}</ul>` : `<p class="empty">${esc(t(emptyKey))}</p>`);
const more = (n) => (n > 0 ? `<p class="pmore">${esc(t('w.more', { n }))}</p>` : '');
const msState = (m, r) => (r.pct >= 100 || m.status === 'done' ? 'done' : m.status === 'blocked' || r.late ? 'blocked' : m.status === 'active' ? 'active' : 'planned');
const statusSub = (x) => `<b class="st-${esc(x.status)}">${esc(stLabel(x.status))}</b> · ${esc(ago(x.updated))}`;

/** Last notes of a task (## Notes lines "- YYYY-MM-DD HH:MM actor: text"), newest first. */
function notesOf(x, n = 2) {
  const m = /(^|\n)## Notes\n([\s\S]*?)(?=\n## |$)/.exec(x.body || '');
  if (!m) return [];
  return m[2].split('\n').map((l) => /^-\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+([^:]{1,40}):\s*(.*)$/.exec(l.trim())).filter(Boolean)
    .map((r) => ({ at: r[1].replace(' ', 'T'), who: r[2], text: r[3] })).slice(-n).reverse();
}

const workOpenTasks = (tasks) => tasks.filter((x) => x.status !== 'done').sort(byOpen);
const statusTaskRows = (tasks, lim) => tasks.slice(0, lim).map((x) => rowTask(x, statusSub(x)));

function workColumn(tasks, status, weekAgo) {
  const col = tasks.filter((x) => x.status === status);
  if (status === 'done') return col.filter((x) => Date.parse(x.updated) >= weekAgo).sort((a, b) => b.updated.localeCompare(a.updated));
  if (status === 'blocked-on-user' || status === 'review') return col.sort(byTurn);
  if (status === 'doing') return col.sort(runningOrder);
  return col.sort(byPrio);
}

function workCard(x, status) {
  const stale = isStale(x);
  const meta = status === 'doing' ? (isRunnerCard(x) ? esc(t('runner.running')) : stale ? `<span class="stalled">${esc(t('stalled'))}</span>` : esc(t('doing.for', { t: doingFor(x) }))) : esc(ago(x.updated));
  return `<div class="ds-kanban-card${stale ? ' stale' : ''}" data-action="select" data-id="${esc(x.id)}" tabindex="0" role="button"><span class="kc-title">${x.status === 'done' ? '' : `${prioIcon(x.priority)} `}${esc(tt(x))}${newMark(x)}</span><span class="ds-kanban-meta">${claimChip(x)}${meta}</span></div>`;
}

const WORK = {
  kanban(tasks, lim) {
    const weekAgo = Date.now() - 7 * 86400000;
    const cols = ['blocked-on-user', 'review', 'doing', 'todo', 'done'];
    return `<div class="ds-kanban pkanban">${cols.map((s) => {
      const col = workColumn(tasks, s, weekAgo);
      const total = s === 'done' ? tasks.filter((x) => x.status === 'done').length : col.length;
      return `<div class="ds-kanban-col st-${s}"${s === 'blocked-on-user' && col.length ? ' data-active' : ''}><div class="ds-kanban-head"><span class="dot st-${s}"></span>${esc(stLabel(s))} · ${total}${s === 'done' ? ` <span class="hmeta">${esc(t('work.recentdone'))}</span>` : ''}</div>
        ${col.slice(0, lim).map((x) => workCard(x, s)).join('')}${more(col.length - lim)}</div>`;
    }).join('')}</div>`;
  },
  threads(tasks, lim) {
    // Open cards, plus what finished in the last two days: the live conversations.
    const recent = Date.now() - 2 * 86400000;
    const live = tasks.filter((x) => x.status !== 'done' || Date.parse(x.updated) >= recent).sort((a, b) => b.updated.localeCompare(a.updated));
    return live.length ? `<ol class="threads">${live.slice(0, lim).map((x) => {
      // Notes that are log lines drop out; then the card's lead, its Context "Do" row, its result line (logs folded).
      const notes = notesOf(x, Infinity).filter((n) => !isLogLine(n.text)).slice(0, 2);
      const c = ctxOf(x); const doRow = c && c.rows.find(([k]) => k === 'Do');
      const lead = cardLead(x); const res = plainResult(resultLine(x));
      const lines = notes.length ? notes.map((n) => `<li><b>${esc(n.who)}</b> <span class="when">${esc(ago(n.at))}</span> ${esc(n.text)}</li>`).join('')
        : lead ? `<li>${esc(lead)}</li>` : doRow && doRow[1] ? `<li>${esc(doRow[1])}</li>` : res ? `<li>${esc(res)}</li>` : `<li class="muted">${esc(t('work.nonotes'))}</li>`;
      return `<li class="thread st-${esc(x.status)}"><div class="thead"><span class="dot st-${esc(x.status)}"></span><button type="button" class="ptitle pick" data-action="select" data-id="${esc(x.id)}">${esc(tt(x))}</button>${newMark(x)}<span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span></div>
        <ul class="tnotes">${lines}</ul></li>`;
    }).join('')}</ol>${more(live.length - lim)}` : `<p class="empty">${esc(t('work.empty'))}</p>`;
  },
  list(tasks, lim, g) {
    const open = tasks.filter((x) => x.status !== 'done' && x.status !== 'cancelled').sort(byOpen);
    const done = tasks.filter((x) => x.status === 'done').length;
    const doneLine = done ? `<p class="pmore">${esc(t('work.donecount', { n: done }))}</p>` : '';
    if (!g || !open.length) return `${listOrEmpty(statusTaskRows(open, lim), 'w.allclear')}${more(open.length - lim)}${doneLine}`;
    // Open cards grouped by milestone in the goal's order; empty or unknown milestones last under "no milestone".
    const known = new Set(g.milestones.map((m) => m.id));
    const groups = [...g.milestones.map((m) => ({ id: m.id, name: tt(m), ts: open.filter((x) => x.milestone === m.id) })),
      { id: 'none', name: t('ms.none'), ts: open.filter((x) => !known.has(x.milestone)) }].filter((x) => x.ts.length);
    return `${groups.map(({ id, name, ts }) => `<section class="msgroup" data-ms="${esc(id)}"><h3 class="msg-head">${esc(name)} <span class="n">${ts.length}</span></h3>
      <ul class="plist">${statusTaskRows(ts, lim).join('')}</ul>${more(ts.length - lim)}</section>`).join('')}${doneLine}`;
  },
  tree(tasks, lim, g) {
    const groups = g.milestones.map((m) => ({ m, ts: tasks.filter((x) => x.milestone === m.id) })).filter((x) => x.ts.length);
    if (!groups.length) return `<p class="empty">${esc(t('work.empty'))}</p>`;
    return `<ol class="ptree">${groups.map(({ m, ts }) => {
      const r = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
      const open = workOpenTasks(ts);
      const done = ts.length - open.length;
      return `<li class="tbranch ms-${msState(m, r)}"><div class="tbhead"><span class="sname">${esc(tt(m))}</span><span class="counts">${r.done}/${r.total}</span>${pctBar(r.pct, r.late)}</div>
        ${open.length ? `<ul class="plist">${statusTaskRows(open, lim).join('')}</ul>${more(open.length - lim)}` : ''}
        ${done ? `<p class="pmore">${esc(t('work.donecount', { n: done }))}</p>` : ''}</li>`;
    }).join('')}</ol>`;
  },
};

/** "~/a/b/notes.md #24" -> "notes.md #24"; keeps the last path part of each " · "-separated source. */
const shortSource = (src) => String(src).split(' · ').map((p) => p.replace(/^.*\/(?=[^/\s]+(\s|$))/, '')).join(' · ');

const WIDGET = {
  // The goal's why and its profile (lib/profile.ts): what works today, what is missing. Agent-written text: escaped.
  profile(w, g) {
    const p = g.profile && typeof g.profile === 'object' ? g.profile : null;
    const arr = (x) => (Array.isArray(x) ? x.filter((i) => i && typeof i === 'object') : []);
    const feats = arr(p?.features), gaps = arr(p?.gaps).slice().sort((a, b) => (b.must === true) - (a.must === true));
    if (!g.why && !feats.length && !gaps.length) return '';
    const why = g.why ? `<p class="pf-why">${esc(g.why)}</p>` : '';
    const fl = feats.map((f) => `<li><b>${esc(String(f.area ?? ''))}</b> ${esc(String(f.text ?? ''))}${f.ref ? ` <span class="pf-ref">${esc(String(f.ref))}</span>` : ''}</li>`).join('');
    const gl = gaps.map((x) => `<li><span class="ds-badge"${x.must === true ? ' data-tone="warning"' : ''}>${esc(t(x.must === true ? 'profile.must' : 'profile.later'))}</span> ${esc(String(x.text ?? ''))}${x.why ? ` <span class="pf-ref">${esc(String(x.why))}</span>` : ''}</li>`).join('');
    const none = `<p class="empty">${esc(t('profile.none'))}</p>`;
    const meta = p ? t('profile.meta', { at: String(p.as_of ?? '').slice(0, 10), who: String(p.by ?? '') }) : '';
    const cols = p ? `<div class="pf-cols"><div><h3>${esc(t('profile.features'))}</h3>${fl ? `<ul>${fl}</ul>` : none}</div>
      <div><h3>${esc(t('profile.gaps'))}</h3>${gl ? `<ul>${gl}</ul>` : none}</div></div><p class="pf-meta">${esc(meta)}</p>` : '';
    return why + cols;
  },
  countdown(w) {
    const c = countdownOf(w);
    return `<div class="cd"><div class="cd-num">${esc(c.big)}</div><div class="cd-txt"><b>${esc(c.unit)}${c.small ? ` <span>${esc(c.small)}</span>` : ''}</b><span>${esc(loc(w, 'label') || t('cd.target'))} · ${esc(c.day)} ${esc(c.zone)}</span></div></div>`;
  },
  stats(w, g) {
    const tasks = appTasks(PAGE);
    const dayAgo = Date.now() - 86400000;
    const card = (label, value, delta, dir) => `<div class="ds-card stat-card"><div class="ds-stat"><span class="ds-stat-label">${esc(label)}</span>${value}${delta ? `<span class="ds-stat-delta"${dir ? ` data-dir="${dir}"` : ''}>${esc(delta)}</span>` : ''}</div></div>`;
    const num = (n) => `<span class="ds-stat-value${n === 0 ? ' zero' : ''}">${n}</span>`;
    const item = {
      progress: () => card(t('stat.progress'), ring(D.roll(PAGE)?.pct ?? 0, true)),
      needs_you: () => { const turn = turnOf(tasks); const p0 = turn.filter((x) => x.priority === 'p0').length; return card(t('stat.needs_you'), num(turn.length), p0 ? t('stat.p0', { n: p0 }) : '', 'down'); },
      running: () => { const run = runningOf(tasks); const st = run.filter(isStale).length; return card(t('stat.running'), num(run.length), st ? t('stat.stalled', { n: st }) : '', 'down'); },
      todo: () => card(t('stat.todo'), num(tasks.filter((x) => x.status === 'todo').length)),
      done: () => card(t('stat.done'), num(tasks.filter((x) => x.status === 'done').length)),
      done_24h: () => card(t('stat.done_24h'), num(tasks.filter((x) => x.status === 'done' && Date.parse(x.done_at || '') >= dayAgo).length), '', 'up'),
      countdown: () => { const c = countdownOf(w); return card(loc(w, 'label') || t('cd.target'), `<span class="ds-stat-value big">${esc(c.big)}<small>${esc(c.unit)}</small></span>`, c.day, 'down'); },
      stage: () => {
        const ms = g.milestones; const i = ms.findIndex((m) => msState(m, D.roll(m.id) || { pct: 0 }) !== 'done');
        if (i < 0) return card(t('stat.stage'), `<span class="ds-stat-value big">✓</span>`, t('w.allclear'), 'up');
        const { key, name } = stageParts(tt(ms[i]), i);
        return card(t('stat.stage'), `<span class="ds-stat-value big">${esc(key)}</span>`, name, 'up');
      },
    };
    const items = w.items || ['needs_you', 'running', 'todo', 'progress'];
    return `<div class="stats">${items.filter((k) => Object.hasOwn(item, k)).map((k) => item[k]()).join('')}</div>`;
  },
  needs_you(w, g, v, i) {
    // Top 5 (or the view's limit) in your-turn order (p0, then oldest); "more" shows the rest.
    return turnList(turnOf(appTasks(PAGE)), `w${i}`, true, w.limit || TURN_TOP);
  },
  running(w, g, v, i) {
    return missionList(runningOf(appTasks(PAGE)).sort(runningOrder), `w${i}`, true, w.limit || 6);
  },
  recent(w) {
    const since = Date.now() - (w.days || 1) * 86400000; const lim = w.limit || 8;
    const all = appTasks(PAGE).filter((x) => x.status === 'done' && Date.parse(x.updated) >= since).sort((a, b) => b.updated.localeCompare(a.updated));
    return listOrEmpty(all.slice(0, lim).map((x) => rowTask(x, `${esc(plainResult(resultLine(x)) || cardLead(x))} · ${esc(ago(x.updated))}`)), 'w.nofin') + more(all.length - lim);
  },
  stages(w, g) { const ms = pickMilestones(w, g); return planChart(ms) + stageTimeline(ms); },
  timeline(w, g) { const ms = pickMilestones(w, g); return planChart(ms) + stageTimeline(ms); },
  map(w, g) {
    const nodes = w.nodes || g.milestones.map((m) => ({ label: m.title, label_ko: m.title_ko, label_en: m.title_en, milestone: m.id }));
    const tasks = appTasks(PAGE);
    const sets = nodes.map((n) => tasks.filter((x) => (!n.milestone || x.milestone === n.milestone) && (!n.match || matches(x, n.match))));
    nodes.forEach((n, i) => {
      if (!n.rest) return;
      const taken = new Set(nodes.flatMap((o, j) => (j !== i && !o.rest && (!o.milestone || o.milestone === n.milestone) ? sets[j].map((x) => x.id) : [])));
      sets[i] = sets[i].filter((x) => !taken.has(x.id));
    });
    return `<ol class="pmap">${nodes.map((n, i) => {
      const ts = [...sets[i]].sort((a, b) => ST_ORDER[a.status] - ST_ORDER[b.status]);
      const done = ts.filter((x) => x.status === 'done').length;
      const need = needsOf(ts).length, run = runningOf(ts).length;
      const pct = ts.length ? Math.round((done / ts.length) * 100) : 0;
      const st = !ts.length ? 'planned' : done === ts.length ? 'done' : need ? 'blocked' : run ? 'active' : 'planned';
      return `<li class="mnode ms-${st}"><div class="mhead"><span class="mlabel">${esc(loc(n, 'label'))}</span><span class="mpct">${ts.length ? `${done}/${ts.length}` : '—'}</span></div>
        ${pctBar(pct)}
        <div class="swarm" role="img" aria-label="${esc(t('map.aria', { d: done, r: run, n: need, t: ts.length }))}">${ts.map((x) => `<i class="st-${esc(x.status)}" title="${esc(stLabel(x.status))}: ${esc(tt(x))}"></i>`).join('')}</div>
        ${need || run ? `<div class="mflags">${need ? `<span class="ds-badge" data-tone="warning">${esc(t('p.needyou', { n: need }))}</span>` : ''}${run ? `<span class="ds-badge">${esc(t('p.running', { n: run }))}</span>` : ''}</div>` : ''}</li>`;
    }).join('')}</ol>
    <p class="legend-s">${['done', 'doing', 'review', 'blocked-on-user', 'todo'].map((s) => `<span><i class="st-${s}"></i>${esc(stLabel(s))}</span>`).join('')}</p>`;
  },
  track(w) {
    const ids = w.milestones ? new Set(w.milestones) : null;
    const all = appTasks(PAGE).filter((x) => (!ids || ids.has(x.milestone)) && matches(x, w.match));
    const done = all.filter((x) => x.status === 'done').length;
    const open = workOpenTasks(all);
    const lim = w.limit || 8;
    const pct = all.length ? Math.round((done / all.length) * 100) : 0;
    return `<div class="trk"><div class="trk-num"><b>${done}<small>/${all.length}</small></b><span>${esc(t('trk.done'))}</span></div>${pctBar(pct)}
      <div class="trk-counts">${['blocked-on-user', 'review', 'doing', 'todo'].map((s) => { const n = all.filter((x) => x.status === s).length; return n ? `<span class="pill st-${s}">${n} ${esc(stLabel(s))}</span>` : ''; }).join('')}</div></div>
      ${listOrEmpty(statusTaskRows(open, lim), 'w.allclear')}${more(open.length - lim)}`;
  },
  apps() {
    return `<div class="pstrip in">${projects().filter((a) => a !== PAGE).map((a) => projectCard(a)).join('')}</div>`;
  },
  work(w, g, v) {
    const s = Object.hasOwn(WORK, v.structure) ? v.structure : 'list';
    return `${archiveNote(S.data.tasks.filter((x) => x.goal === PAGE))}${WORK[s](pageTasks(PAGE), w.limit || (s === 'kanban' ? 6 : s === 'threads' ? 10 : 12), g)}`;
  },
  ideas(w) {
    const all = S.ideas?.ideas || [];
    const open = all.filter((i) => i.status === 'open').reverse();
    const promoted = all.filter((i) => i.status === 'promoted');
    const lim = w.limit || 12;
    const row = (i) => {
      const src = safeUrl(i.source);
      const note = loc(i, 'note');
      return `<li class="idea"><span class="ibul" aria-hidden="true"></span><span class="pt"><span class="ptitle">${esc(tt(i))}</span>
        ${note ? `<span class="inote">${esc(note)}</span>` : ''}
        <span class="psub">${src ? `<a href="${esc(src)}" target="_blank" rel="noopener noreferrer">${esc(t('ideas.source'))}</a> · ` : i.source ? `<span title="${esc(i.source)}">${esc(shortSource(i.source))}</span> · ` : ''}${esc(t('ideas.by', { who: i.added_by, t: ago(i.added_at) }))}</span></span></li>`;
    };
    return `${open.length ? `<ul class="plist ideas">${open.slice(0, lim).map(row).join('')}</ul>` : `<p class="empty">${esc(t('ideas.empty'))}</p>`}${more(open.length - lim)}
      ${promoted.length ? `<p class="pmore">${esc(t('ideas.promoted', { n: promoted.length }))}: ${promoted.slice(-4).map((i) => `${esc(tt(i))} → <span class="mono">${esc(i.promoted_task_id)}</span>`).join(' · ')}</p>` : ''}`;
  },
  deps(w) { return depView(depGraph(appTasks(PAGE)), w); },
};

/** Days (or hours) to a countdown date: {big, unit, small, day, zone}. */
function countdownOf(w) {
  // Without tz the date is in the viewer's local time.
  const target = Date.parse(`${w.date}T${w.time || '00:00'}:00${w.tz || ''}`);
  const ms = target - Date.now();
  const [y, m, d] = String(w.date).split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(LANG === 'ko' ? 'ko-KR' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  let big, unit, small;
  if (ms <= 0) { const n = Math.floor(-ms / 86400000); big = n ? `+${n}` : '0'; unit = n === 1 ? t('cd.u.past1') : n ? t('cd.u.past') : t('cd.u.today'); small = ''; }
  else if (ms < 86400000) { big = Math.floor(ms / 3600000); unit = big === 1 ? t('cd.u.hour') : t('cd.u.hours'); small = t('unit.m', { n: Math.floor((ms % 3600000) / 60000) }); }
  else { big = Math.floor(ms / 86400000); unit = big === 1 ? t('cd.u.day') : t('cd.u.days'); small = t('unit.h', { n: Math.floor((ms % 86400000) / 3600000) }); }
  const zone = w.tz ? `(UTC${w.tz})` : t('cd.localtime');
  return { big: String(big), unit, small, day, zone };
}

/** "Step 1: Release build" -> {key: '1', name: 'Release build'}; "S1.0: …", "Stage 1a: …" and the Korean "0단계 …" alike.
 *  No key: '·'. */
function stageParts(title, i) {
  const m = /^(?:(?:Step|Stage)\s+)?(S?\d+(?:\.\d+)?[a-z]?)(?:단계)?\s*[:·.]?\s+(.+)$/i.exec(title) || /^(\d+)단계\s*(.+)$/.exec(title);
  return m ? { key: m[1], name: m[2] } : { key: '·', name: title };
}

/** Milestones as a ds-timeline: key, rail (done = green), title, then done/total · due (late in red) · waiting on you. */
function stageTimeline(ms) {
  if (!ms.length) return `<p class="empty">${esc(t('work.empty'))}</p>`;
  return `<div class="ds-timeline">${ms.map((m, i) => {
    const r = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
    const st = msState(m, r);
    const { key, name } = stageParts(tt(m), i);
    const turn = S.data.tasks.filter((x) => x.milestone === m.id && isTurn(x)).length;
    const bits = [r.total ? `${r.done}/${r.total}` : esc(t(`ms.${m.status}`))];
    if (m.due) bits.push(r.late ? `<span class="ds-badge" data-tone="danger">${esc(t('due.late', { d: m.due.slice(5) }))}</span>` : esc(t('due', { d: m.due.slice(5) })));
    if (turn) bits.push(`<span class="ds-badge" data-tone="warning">${esc(t('home.turn.n', { n: turn }))}</span>`);
    return `<div class="ds-timeline-item ms-${st}"${st === 'done' ? ' data-state="done"' : ''}><span class="ds-tl-time">${esc(key)}</span><span class="ds-tl-rail"></span>
      <span class="ds-tl-body"><span class="ds-tl-title">${esc(name)}</span><span class="ds-tl-sub">${bits.join(' · ')}</span></span></div>`;
  }).join('')}</div>`;
}

// ---------- Stages: plan vs actual over the stage timeline ----------
// Milestones have a due day, cards do not, so a stage's plan runs from its first card's `created` to the milestone's due
// (end of that day, the reader's time zone). Actual runs to the last card's update when every card is done, else to now.
// "At this pace" uses the last 7 days' done count of the stage; no pace, no estimate.
const DAY = 86_400_000;
const dueEnd = (due) => { const ms = Date.parse(`${due}T23:59:59`); return Number.isFinite(ms) ? ms : null; };
/** Pure: milestones + the board's cards -> [{m, total, done, start, due, end, finished, eta}] (ms; null when unknown). */
function planRows(ms, tasks, now) {
  return ms.map((m) => {
    const ts = (tasks || []).filter((x) => x.milestone === m.id && x.status !== 'cancelled');
    const total = ts.length, done = ts.filter((x) => x.status === 'done').length;
    const starts = ts.map((x) => Date.parse(x.created)).filter(Number.isFinite);
    const finished = total > 0 && done === total;
    const ends = ts.map((x) => Date.parse(x.updated)).filter(Number.isFinite);
    const week = ts.filter((x) => x.status === 'done' && now - (Date.parse(x.updated) || 0) <= 7 * DAY).length;
    return { m, total, done, start: starts.length ? Math.min(...starts) : null, due: m.due ? dueEnd(m.due) : null,
      end: finished && ends.length ? Math.max(...ends) : now, finished, eta: !finished && week > 0 ? now + ((total - done) / (week / 7)) * DAY : null };
  });
}
const md = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}`; };
function planChart(ms) {
  const now = Date.now();
  const rows = planRows(ms, S.data.tasks, now).filter((r) => r.start !== null);
  if (!rows.some((r) => r.due !== null)) return '';
  // The window: first start to the latest of due / end / estimate, an estimate shown at most 60 days out.
  const from = Math.min(...rows.map((r) => r.start));
  const to = Math.max(now + DAY, ...rows.map((r) => Math.max(r.due ?? 0, r.end, r.eta !== null ? Math.min(r.eta, now + 60 * DAY) : 0)));
  const W = 1000, L = 180, R = 940, RH = 28;
  const x = (v) => (L + ((v - from) / (to - from)) * (R - L)).toFixed(1);
  const body = rows.map((r, i) => {
    const y = 26 + i * RH, { key, name } = stageParts(tt(r.m), i);
    const label = `${key === '·' ? '' : `${key} `}${name.length > 16 ? `${name.slice(0, 15)}…` : name}`;
    const parts = [`<text class="pv-name" x="0" y="${y + 9}">${esc(label)}</text><text x="0" y="${y + 21}">${r.done}/${r.total}</text>`];
    if (r.due !== null) parts.push(`<rect class="pv-plan" x="${x(r.start)}" y="${y - 1}" width="${Math.max(1, x(r.due) - x(r.start)).toFixed(1)}" height="14" rx="3"/>`);
    if (r.finished) parts.push(`<rect class="pv-done" x="${x(r.start)}" y="${y + 1}" width="${Math.max(2, x(r.end) - x(r.start)).toFixed(1)}" height="10" rx="3"/>`);
    else {
      const cut = r.due !== null ? Math.min(r.end, Math.max(r.due, r.start)) : r.end;
      parts.push(`<rect class="pv-act" x="${x(r.start)}" y="${y + 1}" width="${Math.max(2, x(cut) - x(r.start)).toFixed(1)}" height="10" rx="3"/>`);
      if (r.due !== null && r.end > r.due) parts.push(`<rect class="pv-over" x="${x(Math.max(r.due, r.start))}" y="${y + 1}" width="${Math.max(1, x(r.end) - x(Math.max(r.due, r.start))).toFixed(1)}" height="10" rx="3"/>`);
      if (r.eta !== null) { const ex = Math.min(r.eta, to); parts.push(`<rect class="pv-eta" x="${x(now)}" y="${y + 2}" width="${Math.max(1, x(ex) - x(now)).toFixed(1)}" height="8" rx="3"/><text x="${(+x(ex) + 4).toFixed(1)}" y="${y + 10}">${esc(r.eta > to ? `${md(r.eta)}+` : md(r.eta))}</text>`); }
    }
    return `<g class="pv-row"><title>${esc(tt(r.m))}</title>${parts.join('')}</g>`;
  }).join('');
  const bottom = 26 + rows.length * RH;
  const ticks = [0, 1, 2, 3].map((k) => { const v = from + ((to - from) * k) / 3, tx = x(v); return `<line class="pv-grid" x1="${tx}" x2="${tx}" y1="16" y2="${bottom}"/><text x="${tx}" y="${bottom + 14}" text-anchor="middle">${md(v)}</text>`; }).join('');
  const late = rows.filter((r) => !r.finished && r.due !== null && now > r.due).length;
  const eta = rows.filter((r) => r.eta !== null).map((r) => r.eta);
  const head = `<div class="pv-head"><span class="pv-title">${esc(t('plan.title'))}</span>${late ? `<span class="ds-badge" data-tone="danger">${esc(t('plan.late', { n: late }))}</span>` : ''}${eta.length ? `<span class="ds-badge" data-tone="warning">${esc(t('plan.eta', { d: md(Math.max(...eta)) }))}</span>` : ''}</div>`;
  const legend = `<p class="pv-legend"><span><i class="plan"></i>${esc(t('plan.l.plan'))}</span><span><i class="act"></i>${esc(t('plan.l.act'))}</span><span><i class="over"></i>${esc(t('plan.l.over'))}</span><span><i class="done"></i>${esc(t('plan.l.done'))}</span><span><i class="eta"></i>${esc(t('plan.l.eta'))}</span></p>`;
  return `<div class="pv">${head}<div class="pv-box"><svg class="pv-svg" viewBox="0 0 ${W} ${bottom + 20}" role="img" aria-label="${esc(t('plan.aria', { n: rows.length, l: late }))}">${ticks}
    <line class="pv-now" x1="${x(now)}" x2="${x(now)}" y1="10" y2="${bottom}"/><text class="pv-nowt" x="${x(now)}" y="10" text-anchor="middle">${esc(t('plan.today'))}</text>${body}</svg></div>${legend}</div>`;
}

function pickMilestones(w, g) {
  if (!w.milestones) return g.milestones;
  return w.milestones.map((id) => g.milestones.find((m) => m.id === id)).filter(Boolean);
}

// ---------- Dependency graph (deps widget): depends_on drawn as layers, the longest open chain highlighted ----------
const isOpen = (x) => x.status !== 'done' && x.status !== 'cancelled';
/** Every id in depends_on, finished or not (same parsing as qvBlockers; the card itself never counts). */
function depIdsOf(x) {
  const raw = String(x.depends_on ?? '').replace(/#[\s\S]*$/, '');
  return [...new Set(raw.split(/[,\s]+/).map((v) => v.trim()).filter((v) => v && v.toLowerCase() !== 'none' && v !== x.id))];
}
/** The project's open cards that wait on something, and what they wait on (one hop: a dep's own deps are not followed
 *  unless it is an open card of this project too). Node: {id, task (null = unknown id), deps, layer, len, best}.
 *  layer = longest dep chain above it; len = open cards on the longest chain ending here (finished and unknown nodes
 *  count 0). An edge that closes a cycle is dropped (cut) so the rest still draws. chain = that longest chain, first
 *  card to do first, or [] when no open card waits on another open card. */
function depGraph(tasks) {
  const nodes = new Map(); const edges = []; const cut = new Set();
  const add = (id) => { if (!nodes.has(id)) nodes.set(id, { id, task: D.task(id) || null, deps: [] }); return nodes.get(id); };
  for (const x of tasks.filter(isOpen)) {
    const ids = depIdsOf(x); if (!ids.length) continue;
    add(x.id).deps = ids;
    for (const d of ids) { add(d); edges.push([d, x.id]); }
  }
  const state = new Map(); // 1 = on the current path, 2 = finished
  const visit = (n) => {
    state.set(n.id, 1); n.layer = 0; n.best = null;
    let above = 0;
    for (const d of n.deps) {
      if (state.get(d) === 1) { cut.add(`${d}>${n.id}`); continue; }
      const m = nodes.get(d); if (!state.has(d)) visit(m);
      n.layer = Math.max(n.layer, m.layer + 1);
      if (m.len > above) { above = m.len; n.best = d; }
    }
    n.len = (n.task && isOpen(n.task) ? 1 : 0) + above; state.set(n.id, 2);
  };
  for (const n of nodes.values()) if (!state.has(n.id)) visit(n);
  const prio = (n) => PRIO_RANK[n.task?.priority] ?? 9;
  const end = [...nodes.values()].sort((a, b) => b.len - a.len || prio(a) - prio(b) || a.id.localeCompare(b.id))[0];
  const chain = [];
  for (let n = end; n && end.len >= 2; n = n.best && nodes.get(n.best)) chain.unshift(n.id);
  return { nodes, edges, cut, chain };
}
/** Node size and gaps (px). Phones (box < 560px) stretch the nodes to fill the row, at least wPhone wide (two fit at 390px). */
const DG = { w: 184, h: 64, wPhone: 140, gap: 12, row: 12, layer: 34 };
/** Positions: one band per layer, top = do first; a band wider than the box wraps into rows. Inside a band, cards on
 *  the chain come first, then by the mean column of what they wait on (fewer crossings), then priority. Rows start at
 *  the left edge, so the gaps between columns line up from top to bottom: edges that skip rows run down them. */
function depLayout(g, avail) {
  const phone = avail < 560;
  const cols = Math.max(1, Math.floor((avail + DG.gap) / ((phone ? DG.wPhone : DG.w) + DG.gap)));
  const w = phone ? Math.min(220, Math.floor((avail - DG.gap * (cols - 1)) / cols)) : DG.w;
  const onChain = new Set(g.chain); const col = new Map(); const pos = new Map();
  const bands = [];
  for (const n of g.nodes.values()) (bands[n.layer] ||= []).push(n);
  let y = 0; let width = 0;
  for (const band of bands.filter(Boolean)) {
    const mean = (n) => { const cs = n.deps.filter((d) => col.has(d)).map((d) => col.get(d)); return cs.length ? cs.reduce((a, b) => a + b, 0) / cs.length : 0; };
    band.sort((a, b) => onChain.has(b.id) - onChain.has(a.id) || mean(a) - mean(b) || (PRIO_RANK[a.task?.priority] ?? 9) - (PRIO_RANK[b.task?.priority] ?? 9) || a.id.localeCompare(b.id));
    for (let i = 0; i < band.length; i += cols) {
      const row = band.slice(i, i + cols);
      row.forEach((n, j) => { col.set(n.id, j); pos.set(n.id, { j, x: j * (w + DG.gap), y }); });
      width = Math.max(width, row.length * (w + DG.gap) - DG.gap);
      y += DG.h + DG.row;
    }
    y += DG.layer - DG.row;
  }
  const rows = [...new Set([...pos.values()].map((p) => p.y))];
  return { pos, rows, w, h: DG.h, width, height: Math.max(0, y - DG.layer) };
}
function depView(g, w) {
  if (!g.edges.length) return w.auto ? '' : `<p class="empty">${esc(t('deps.none'))}</p>`;
  // Box width = #main's content box minus the section's padding and border (at most 20px + 0.5px a side); a half-width
  // widget gets one of the two .pgrid columns (16px apart) above 760px, where the grid has two.
  const main = document.querySelector('#main'); const cs = main && window.getComputedStyle?.(main);
  let inner = main?.clientWidth ? main.clientWidth - (parseFloat(cs?.paddingLeft) || 0) - (parseFloat(cs?.paddingRight) || 0) : 1000;
  if (w.span === 'half' && window.innerWidth > 760) inner = (inner - 16) / 2;
  const L = depLayout(g, Math.max(260, inner - 42));
  const onChain = new Set(g.chain);
  const chainEdge = new Set(g.chain.slice(1).map((id, i) => `${g.chain[i]}>${id}`));
  const kind = (n) => (!n.task ? 'missing' : !isOpen(n.task) ? 'finished' : n.task.goal !== PAGE ? 'other' : 'open');
  const edges = g.edges.map(([a, b]) => {
    const p = L.pos.get(a), q = L.pos.get(b);
    const x1 = p.x + L.w / 2, y1 = p.y + L.h, x2 = q.x + L.w / 2, y2 = q.y, dy = Math.max(14, (y2 - y1) / 2);
    // Rows in between: leave through the gap under the source row, run down the column gap beside the target, enter
    // through the gap above it, so the line never passes behind another card.
    const skips = L.rows.some((r) => r > p.y && r < q.y);
    const gx = q.j > 0 ? q.x - DG.gap / 2 : q.x + L.w + DG.gap / 2;
    const route = skips ? `M${x1} ${y1}V${y1 + DG.row / 2}H${gx}V${y2 - DG.row / 2}H${x2}V${y2 - 5}`
      : `M${x1} ${y1}C${x1} ${y1 + dy} ${x2} ${y2 - dy} ${x2} ${y2 - 5}`;
    const k = `${a}>${b}`; const from = kind(g.nodes.get(a));
    const cls = [chainEdge.has(k) ? 'crit' : '', g.cut.has(k) ? 'cut' : '', from === 'missing' ? 'missing' : from === 'finished' ? 'finished' : ''].filter(Boolean).join(' ');
    // A cut edge points up (it closes a cycle): drawn as a dashed straight line, no arrow.
    return g.cut.has(k) ? `<path class="${cls}" d="M${x2} ${y2}L${x1} ${y1}"/>`
      : `<path class="${cls}" d="${route}"/><path class="tip ${cls}" d="M${x2 - 4} ${y2 - 7}L${x2 + 4} ${y2 - 7}L${x2} ${y2}Z"/>`;
  }).join('');
  // DOM order = reading order (band by band, left to right), so Tab follows the picture.
  const order = [...g.nodes.values()].sort((a, b) => L.pos.get(a.id).y - L.pos.get(b.id).y || L.pos.get(a.id).x - L.pos.get(b.id).x);
  const nodes = order.map((n) => {
    const p = L.pos.get(n.id); const k = kind(n); const crit = onChain.has(n.id);
    const style = `left:${p.x}px;top:${p.y}px;width:${L.w}px;height:${L.h}px`;
    if (k === 'missing') return `<div class="dg-node missing" style="${style}" title="${esc(n.id)}"><span class="dg-t mono">${esc(n.id)}</span><span class="dg-s">${esc(t('deps.missing'))}</span></div>`;
    const x = n.task; const where = k === 'other' ? ` · ${esc(appName(x.goal))}` : '';
    const label = `${tt(x)} · ${stLabel(x.status)}${crit ? ` · ${t('deps.onchain')}` : ''}`;
    return `<button type="button" class="dg-node st-${esc(x.status)} ${k}${crit ? ' crit' : ''}" style="${style}" data-action="select" data-id="${esc(n.id)}" aria-label="${esc(label)}" title="${esc(tt(x))}">
      <span class="dg-t">${esc(tt(x))}</span><span class="dg-s"><span class="dot st-${esc(x.status)}"></span>${esc(stLabel(x.status))}${where}</span></button>`;
  }).join('');
  const missing = [...g.nodes.values()].filter((n) => !n.task).length;
  const notes = [missing ? t('deps.missing.n', { n: missing }) : '', g.cut.size ? t('deps.cycle', { n: g.cut.size }) : ''].filter(Boolean);
  const chain = g.chain.length
    ? `<p class="dg-chain"><b>${esc(t('deps.chain', { n: g.chain.length }))}</b> ${g.chain.map((id) => `<button type="button" class="dg-pick" data-action="select" data-id="${esc(id)}">${esc(tt(D.task(id)))}</button>`).join('<span aria-hidden="true"> → </span>')}</p>`
    : `<p class="dg-chain muted">${esc(t('deps.nochain'))}</p>`;
  return `${chain}<div class="dg-wrap"><div class="dg-canvas" role="group" aria-label="${esc(t('deps.aria', { n: g.nodes.size }))}" style="width:${L.width}px;height:${L.height}px">
    <svg class="dg-edges" width="${L.width}" height="${L.height}" aria-hidden="true">${edges}</svg>${nodes}</div></div>
    <p class="legend-s dg-legend"><span><i class="crit"></i>${esc(t('deps.l.chain'))}</span><span><i class="finished"></i>${esc(t('deps.l.finished'))}</span><span><i class="missing"></i>${esc(t('deps.l.missing'))}</span>${notes.length ? `<span>${esc(notes.join(' · '))}</span>` : ''}</p>`;
}

// The countdown, "ago" labels and "stalled?" flags drift: refresh project pages, home and Today once a minute
// (render() keeps a comment being typed on Today and never redraws a side panel with unsaved edits).
setInterval(() => { if (S.data && !document.hidden && (PAGE || S.view === 'home' || S.view === 'today')) render(); }, 60_000);

applyStatic();
window.addEventListener('hashchange', route);
refreshAuth();
load().then(() => { route(); connect(); }).catch((e) => { $('#main').innerHTML = `<p class="empty">${esc(t('load.fail', { e: e.message }))}</p>`; });
