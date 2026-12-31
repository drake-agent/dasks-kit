// The Home screen (your turn, running, milestones, project progress, records drawer) and the Goals tree.
import { STUCK_MS, byTurn, isTurn, msState, runningOf, runningOrder, turnOf, visibleTasks } from './app-cards.js';
import { ago, clamp, esc, pctBar } from './app-html.js';
import { stLabel, t, tt } from './app-lang.js';
import { archiveNote, missionList, msViews, projectStrip, taskRow, turnList, turnSplitHtml } from './app-rows.js';
import { D, S, appName, board, projects } from './app-state.js';
import { teamBannersHtml } from './app-team.js';
import { firstLine, readable } from './app-text.js';

/** @import { Card, MilestoneView, ProgressKind } from './board-types.ts' */

// ---------- Home: project progress rows and the records drawer ----------
// Every number is the length of the id list it opens: progressRow returns the lists, the row draws their lengths and
// the open list draws those same ids, so a count and its list cannot disagree.
/** @type {ProgressKind[]} */
const PROG_KINDS = ['turn', 'doing', 'stalled'];
const STALL_REASONS = ['doing-stale', 'review-stale'];
/** One pass over the board: open cards per goal, cards by id, why each stuck card is stuck. */
function progIndex() {
  /** @type {Map<string, Card[]>} */
  const byGoal = new Map();
  /** @type {Map<string, Card>} */
  const byId = new Map();
  for (const x of board().tasks) {
    byId.set(x.id, x);
    if (x.status === 'cancelled') continue;
    const own = byGoal.get(x.goal);
    if (own) own.push(x); else byGoal.set(x.goal, [x]);
  }
  /** @type {Map<string, string>} */
  const stuck = new Map((board().stuck?.items || []).map((item) => [item.id, item.reason]));
  return { byGoal, byId, stuck };
}
/** @typedef {ReturnType<typeof progIndex>} ProgressIndex */
/** A project's row: current stage (first milestone not done), and the ids behind your turn · running · stalled.
 *  @param {string} app */
export function progressRow(app, idx = progIndex()) {
  const g = D.goal(app);
  const tasks = idx.byGoal.get(app) || [];
  const ms = g ? g.milestones : [];
  const cur = ms.find((m) => msState(m, D.roll(m.id) || { pct: 0 }) !== 'done');
  const stage = cur ? { id: cur.id, title: tt(cur), pct: clamp(D.roll(cur.id)?.pct) } : null;
  const turn = turnOf(tasks);
  const turnIds = new Set(turn.map((x) => x.id));
  const stalled = tasks.filter((x) => STALL_REASONS.includes(idx.stuck.get(x.id) ?? '') && !turnIds.has(x.id))
    .sort((a, b) => (Date.parse(a.updated) || 0) - (Date.parse(b.updated) || 0) || a.id.localeCompare(b.id));
  return {
    app, stage, allDone: !cur && ms.length > 0,
    turn: turn.map((x) => x.id), doing: runningOf(tasks).map((x) => x.id), stalled: stalled.map((x) => x.id),
  };
}
/** One progress row per project, in nav order. */
export function progressRows(idx = progIndex()) { return projects().map((app) => progressRow(app, idx)); }
/** The one plain line a report card shows, by why the card is listed.
 *  @param {Card} x @param {string} why */
function reportLine(x, why) {
  if (why === 'turn' || (why === 'important' && isTurn(x))) return readable(firstLine(x.needs_user)).trim() || t('prog.line.pr');
  if (why === 'doing' || (why === 'important' && x.status === 'doing')) return t('prog.line.doing', { t: ago(x.started_at || x.updated) });
  if (why === 'stalled') return t('prog.line.stalled', { t: ago(x.updated) });
  return t('prog.line.updated', { t: ago(x.updated) });
}
/** A card as a small report: project · status, title, one plain line, the id small and quiet. Opens the card panel.
 *  @param {Card} x @param {string} line */
export function reportCard(x, line) {
  return `<button type="button" class="rcard ds-card" data-action="select" data-id="${esc(x.id)}"><span class="rc-head"><span class="rc-app">${esc(appName(x.goal))}</span><span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span></span><span class="rc-title">${esc(tt(x))}</span>${line ? `<span class="rc-line">${esc(line)}</span>` : ''}<span class="rc-id mono">${esc(x.id)}</span></button>`;
}
/** The cards behind a list of ids, each as a report.
 *  @param {string[]} ids @param {ProgressIndex} idx @param {string} why */
const reportCards = (ids, idx, why) => ids.map((id) => { const x = idx.byId.get(id); return x ? reportCard(x, reportLine(x, why)) : ''; }).join('');
/** @type {Record<ProgressKind, string>} */
const PROG_LABEL = { turn: 'prog.turn', doing: 'prog.doing', stalled: 'prog.stalled' };
/** One count: a button that opens its list when there is something to open, plain text otherwise.
 *  @param {ReturnType<typeof progressRow>} r @param {ProgressKind} kind */
function progCount(r, kind) {
  const ids = r[kind];
  const n = ids.length;
  const label = `<span class="pr-k">${esc(t(PROG_LABEL[kind]))}</span> <b>${n}</b>`;
  if (!n) return `<span class="pr-n" data-zero data-kind="${kind}" data-n="${n}">${label}</span>`;
  const open = S.prog?.app === r.app && S.prog.kind === kind;
  return `<button type="button" class="pr-n" data-action="prog" data-id="${esc(r.app)}" data-key="${kind}" aria-expanded="${open}" aria-controls="prog-list-${esc(r.app)}" aria-label="${esc(t('prog.open', { app: appName(r.app), what: t(PROG_LABEL[kind]), n }))}" data-kind="${kind}" data-n="${n}">${label}</button>`;
}
/** @param {ReturnType<typeof progressRow>} r @param {ProgressIndex} idx */
function progressRowHtml(r, idx) {
  const label = r.stage ? r.stage.title : t(r.allDone ? 'prog.alldone' : 'prog.nostage');
  const pct = r.stage ? r.stage.pct : r.allDone ? 100 : null;
  const bar = pct === null ? '' : `${pctBar(pct)}<span class="pr-pct">${pct}%</span>`;
  const open = S.prog?.app === r.app ? S.prog.kind : null;
  const list = open ? reportCards(r[open], idx, open) : '';
  return `<div class="pr-item"><div class="pr-row" data-app="${esc(r.app)}">
    <div class="pr-name"><a class="pr-app" href="/p/${esc(r.app)}">${esc(appName(r.app))}</a><span class="pr-stage">${esc(label)}</span></div>
    <div class="pr-bar">${bar}</div>
    <div class="pr-counts">${PROG_KINDS.map((k) => progCount(r, k)).join('')}</div></div>
    <div class="pr-list" id="prog-list-${esc(r.app)}"${open ? ` role="region" aria-label="${esc(t('prog.list', { app: appName(r.app), what: t(PROG_LABEL[open]) }))}"` : ' hidden'}>${list}</div></div>`;
}
/** Home's last section. An open list whose project is gone or that became empty closes here (live reloads). */
export function progressSection() {
  const idx = progIndex();
  const rows = progressRows(idx);
  const { prog } = S;
  if (prog && !rows.find((r) => r.app === prog.app)?.[prog.kind].length) S.prog = null;
  const body = rows.length ? `<div class="pr-rows">${rows.map((r) => progressRowHtml(r, idx)).join('')}</div>`
    : `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('prog.none'))}</p></div>`;
  return `<section class="prog"><div class="sec-head"><h2 class="sec-title">${esc(t('prog.title'))}</h2><a class="sec-link" href="#/goals">${esc(t('home.goals.all'))} <span class="ico ico-right" aria-hidden="true"></span></a></div>${body}</section>`;
}
/** @param {MilestoneView} m */
function milestoneRow(m) {
  const weak = m.criteria_warnings.length ? `<span class="chip late ms-weak" title="${esc(m.criteria_warnings.join('\n'))}">${esc(t('ms.weak'))}</span>` : '';
  const late = m.late ? `<span class="chip late">${esc(t('late'))}</span>` : '';
  const crit = m.criteria.length ? `<span class="ms-crit">${esc(t('ms.crit', { m: m.criteria_met, n: m.criteria.length }))}</span>` : '';
  return `<button type="button" class="ms-line" data-action="select" data-id="${esc(m.id)}" data-weak="${m.criteria_warnings.length ? 1 : 0}">
    <span class="ms-name"><span class="pr-app">${esc(appName(m.goal))}</span> <span class="pr-stage">${esc(tt(m))}</span></span>
    <span class="ms-bar">${pctBar(m.pct, m.late)}<span class="pr-pct">${m.pct}%</span></span>
    <span class="ms-meta"><span class="counts">${m.done}/${m.total}</span>${crit}${late}${weak}</span></button>`;
}
function milestoneSection() {
  const list = msViews().filter((m) => m.status === 'active' || m.current);
  const body = list.length ? `<div class="ms-lines">${list.map(milestoneRow).join('')}</div>`
    : `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('ms.noactive'))}</p></div>`;
  return `<section class="ms-progress"><div class="sec-head"><h2 class="sec-title">${esc(t('ms.title'))}</h2></div>${body}</section>`;
}
const FOLD_TOP = 8;
/** Records: important work (open p0 cards, in your-turn order). */
export function folderModel() {
  const open = ['todo', 'doing', 'review', 'blocked-on-user'];
  const important = board().tasks.filter((x) => x.priority === 'p0' && open.includes(x.status)).sort(byTurn).map((x) => x.id);
  return { important: { ids: important } };
}
export function folderColumn() {
  const idx = progIndex();
  const f = folderModel();
  /** @param {string} key @param {string} label @param {string[]} ids @param {string} why */
  const fold = (key, label, ids, why) => {
    const head = `<span class="fold-name">${esc(label)}</span><span class="fold-n">${ids.length}</span>`;
    if (!ids.length) return `<div class="fold"><div class="fold-btn" data-zero>${head}</div></div>`;
    const open = S.folders.has(key);
    const mk = `fold-${key}`;
    const shown = S.more.has(mk) ? ids : ids.slice(0, FOLD_TOP);
    const more = ids.length > FOLD_TOP ? `<button type="button" class="more-link more-btn" data-action="more" data-key="${mk}" aria-expanded="${S.more.has(mk)}">${esc(S.more.has(mk) ? t('more.less') : t('fold.more', { n: ids.length - FOLD_TOP }))}</button>` : '';
    const list = open ? `<div class="fold-list" id="fold-${key}">${reportCards(shown, idx, why)}${more}</div>` : '';
    return `<div class="fold"><button type="button" class="fold-btn" data-action="fold" data-key="${key}" aria-expanded="${open}" aria-controls="fold-${key}">${head}<span class="ico ico-right fold-caret" aria-hidden="true"></span></button>${list}</div>`;
  };
  return `<aside class="home-side${S.drawer ? ' open' : ''}" id="home-side"${S.drawer ? ` role="dialog" aria-modal="true" aria-label="${esc(t('fold.title'))}"` : ''}>
    <div class="side-head"><h2 class="side-title">${esc(t('fold.title'))}</h2><button type="button" class="ds-button side-close" data-variant="ghost" data-size="icon" data-action="drawer-close" aria-label="${esc(t('fold.close'))}">✕</button></div>
    ${fold('important', t('fold.important'), f.important.ids, 'important')}</aside>`;
}

export function viewHome() {
  const live = board().tasks.filter((x) => x.status !== 'cancelled');
  const turn = turnOf(live);
  const running = live.filter((x) => x.status === 'doing').sort(runningOrder);
  const banner = turn.length
    ? `<div class="ds-banner sx-banner" data-tone="warning">
        <span class="sx-count">${turn.length}</span>
        <div class="ds-banner-body"><div class="ds-banner-title">${esc(t('home.turn'))}</div><div class="sx-split">${turnSplitHtml(turn)}</div><div class="sx-sub">${esc(t('home.turn.sub'))}</div>
          <a class="ds-button sx-answer" data-variant="primary" data-size="sm" href="#/today">${esc(t('home.answer'))} <span class="ico ico-right" aria-hidden="true"></span></a></div></div>`
    : `<div class="ds-banner" data-tone="success"><div class="ds-banner-body"><div class="ds-banner-title">${esc(t('home.turn.none'))}</div></div></div>`;
  // Order: what waits on the user (banner, then the list) and what runs now come first; the projects follow.
  // The records folder sits in a left column on wide screens and in a drawer behind the records button on a phone.
  const rec = `<button type="button" class="ds-button home-rec" data-variant="secondary" data-size="sm" data-action="drawer-open" aria-expanded="${S.drawer}" aria-controls="home-side">${esc(t('fold.title'))}</button>`;
  const scrim = S.drawer ? '<div class="home-scrim" data-action="drawer-close"></div>' : '';
  return `<div class="home-wrap">${folderColumn()}${scrim}<div class="home">${rec}${teamBannersHtml()}${banner}
    <div class="home-row">
      <section><h2 class="sec-title">${esc(t('home.turn.first'))}</h2>${turnList(turn, 'home-turn', true)}</section>
      <section><h2 class="sec-title">${esc(t('home.running'))} <span class="n">${running.length}</span></h2><p class="turn-split">${esc(t('today.recent', { n: running.filter((x) => Date.now() - (Date.parse(x.updated) || 0) < STUCK_MS()).length, h: 6 }))}</p>${missionList(running, 'home-run', true)}</section>
    </div>
    ${milestoneSection()}
    ${progressSection()}</div></div>`;
}

// ---------- Goals ----------
/** @param {string} id @param {boolean} has */
const caret = (id, has) => `<button class="caret${has ? '' : ' spacer'}" data-action="toggle" data-id="${esc(id)}" aria-expanded="${S.expanded.has(id)}" aria-label="${esc(t('expand'))}">
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;

export function viewGoals() {
  const ns = board().northstar;
  const r = board().rollup;
  const out = [`<div class="view-head"><h1>${esc(t('nav.goals'))}</h1></div><div class="goals-layout"><div>
    <div class="ns-card card row-like ${S.selected === 'north' ? 'selected' : ''}" data-action="select" data-id="north" style="cursor:pointer">
      <h2>${esc(tt(ns))}</h2>
      <p>${esc(ns?.why)}</p>
      <p class="muted" style="font-size:13px">${esc(t('horizon', { h: ns?.horizon || '' }))}</p>
      <div class="ns-pct"><b>${r.pct}%</b>${pctBar(r.pct)}</div>
    </div>${projectStrip()}<div class="tree">`];
  for (const g of D.goals()) {
    const gr = D.roll(g.id) || { pct: 0 };
    const open = S.expanded.has(g.id);
    out.push(`<div class="goal card">
      <div class="row goal-row ${S.selected === g.id ? 'selected' : ''}" data-action="select" data-id="${esc(g.id)}">
        ${caret(g.id, g.milestones.length > 0)}<span class="title">${esc(tt(g))}</span>
        <span class="meta">${gr.version ? `<span class="chip">${esc(t(gr.version.ready ? 'version.ready' : 'version.progress', { m: tt(D.milestone(gr.version.milestone)), d: gr.version.done, n: gr.version.total }))}</span>` : ''}<span class="chip owner">${esc(g.owner)}</span>${pctBar(gr.pct)}<span class="pct">${gr.pct}%</span></span>
      </div>`);
    if (open) for (const m of g.milestones) {
      const mr = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
      const mall = board().tasks.filter((x) => x.milestone === m.id);
      const tasks = visibleTasks(mall);
      const mopen = S.expanded.has(m.id);
      out.push(`<div class="row ms-row ${S.selected === m.id ? 'selected' : ''}" data-action="select" data-id="${esc(m.id)}">
        ${caret(m.id, mall.length > 0)}<span class="title">${esc(tt(m))}</span>
        <span class="meta">
          ${mr.late ? `<span class="chip late">${esc(t('late'))}</span>` : ''}
          ${m.due ? `<span class="chip">${esc(t('due', { d: m.due }))}</span>` : mr.needsDate ? `<span class="chip nodate">${esc(t('nodate'))}</span>` : ''}
          <span class="counts">${mr.done}/${mr.total}</span>${pctBar(mr.pct, mr.late)}<span class="pct">${mr.pct}%</span>
        </span></div>`);
      if (mopen) { for (const x of tasks) out.push(taskRow(x)); const note = archiveNote(mall); if (note) out.push(note); }
    }
    out.push('</div>');
  }
  out.push('</div></div></div>');
  return out.join('');
}
