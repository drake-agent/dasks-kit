// Rows and tiles more than one screen draws: your-turn and running lists, goal tiles, task rows, folded text.
import { TURN_TOP, appTasks, ctxOf, doingAt, doingFor, isArchived, isRunnerCard, isStale, isTurn, msState, runningOf, turnAsk, turnKind, turnParts } from './app-cards.js';
import { actorLabel, ago, claimChip, clamp, esc, prioIcon, ring } from './app-html.js';
import { enumLabel, stLabel, t, tt } from './app-lang.js';
import { newMark } from './app-seen.js';
import { D, S, appName, board, projects, tagOf } from './app-state.js';
import { firstLine, foldLog, readable } from './app-text.js';
import { DICT } from './i18n.js';

/** @import { Card } from './board-types.ts' */

/** The same split as HTML: each "kind n" stays on one line, so a phone never wraps the number away from its kind.
 *  @param {Card[]} cards */
export const turnSplitHtml = (cards) => turnParts(cards).map((p) => `<span class="nw">${esc(p)}</span>`).join(' · ');

/** "+N more" / "less" under a long list; `key` names the list so each one remembers its own state.
 *  @param {string} key @param {number} hidden */
export function moreBtn(key, hidden) {
  if (hidden <= 0 && !S.more.has(key)) return '';
  const open = S.more.has(key);
  return `<button type="button" class="more-link more-btn" data-action="more" data-key="${esc(key)}" aria-expanded="${open}">${esc(open ? t('more.less') : t('more.n', { n: hidden }))}</button>`;
}
/** The first `top` of a list, or all of it once the reader asked for more.
 *  @type {<T>(items: T[], key: string, top: number) => T[]} */
export const limited = (items, key, top) => (S.more.has(key) ? items : items.slice(0, top));

/** One your-turn row: priority, title, project · what is asked · how long ago. `select` opens the card (board views only).
 *  @param {Card} x @param {boolean} select */
function turnRow(x, select) {
  const ask = readable(firstLine(turnAsk(x) || (x.status === 'review' ? t('review.ready') : '')));
  // One row anatomy for a your-turn item on every screen: the kind (decide · approve · run) as the amber tag, the title,
  // then one quiet line (project · question · wait).
  const sub = `<span class="turn-tag">${esc(t(`turn.${turnKind(x)}`))}</span> ${esc(appName(x.goal))}${ask ? ` · ${esc(ask)}` : ''} · ${esc(ago(x.updated))}`;
  const inner = `<span class="ds-row-main"><span class="ds-row-title">${esc(tt(x))}${newMark(x)}</span><span class="ds-row-sub">${sub}</span></span>`;
  return select ? `<button type="button" class="ds-row" data-action="select" data-id="${esc(x.id)}" aria-selected="${S.selected === x.id}">${inner}<span class="ds-row-trailing ico ico-right" aria-hidden="true"></span></button>`
    : `<div class="ds-row">${inner}</div>`;
}
/** @param {Card[]} items @param {string} key @param {boolean} select */
export function turnList(items, key, select, top = TURN_TOP) {
  if (!items.length) return `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('today.noneeds'))}</p></div>`;
  return `<div class="ds-list turn">${limited(items, key, top).map((x) => turnRow(x, select)).join('')}</div>${moreBtn(key, items.length - top)}`;
}

/** Running cards as mission cards: project initial, title, how long; stale ones dimmed with "stalled?".
 *  @param {Card} x @param {boolean} select */
export function missionCard(x, select) {
  const stale = isStale(x);
  const who = x.claimed_by ? actorLabel(x.claimed_by) : (x.lane === 'none' ? x.owner : enumLabel('lane', x.lane));
  const status = isRunnerCard(x) ? `<span class="ds-mission-status" data-state="running">${esc(t('runner.running'))}</span>` : stale ? `<span class="ds-mission-status" data-state="attention">${esc(t('stalled'))}</span>` : `<span class="ds-mission-status" data-state="running">${esc(t('doing.for', { t: doingFor(x) }))}</span>`;
  const head = `<span class="ds-agent-icon" aria-hidden="true">${esc(appName(x.goal).slice(0, 1))}</span><span class="mtitle">${esc(tt(x))}${newMark(x)}</span>${status}`;
  const sub = `<span class="msub">${esc(appName(x.goal))} · ${esc(who)}${stale ? ` · ${esc(t('stalled.since', { t: ago(doingAt(x)) }))}` : ''}</span>`;
  const attrs = `class="ds-mission${stale ? ' stale' : ''}"${stale ? ' data-stale="true"' : ''}`;
  return select ? `<button type="button" ${attrs} data-action="select" data-id="${esc(x.id)}"><span class="ds-mission-head">${head}</span>${sub}</button>`
    : `<div ${attrs}><div class="ds-mission-head">${head}</div>${sub}</div>`;
}
/** @param {Card[]} items @param {string} key @param {boolean} select */
export function missionList(items, key, select, top = 5) {
  if (!items.length) return `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('today.norun'))}</p></div>`;
  return `<div class="ds-stack" data-gap="2">${limited(items, key, top).map((x) => missionCard(x, select)).join('')}</div>${moreBtn(key, items.length - top)}`;
}

/** Late milestones of a goal (due passed, not done), from the roll-up.
 *  @param {string} gid */
const lateOf = (gid) => (D.roll(gid)?.milestones || []).filter((m) => m.late).length;

/** @param {string} app */
export function goalCard(app) {
  const g = D.goal(app); if (!g) return '';
  const tasks = appTasks(app);
  const turn = tasks.filter(isTurn).length, run = runningOf(tasks).length, late = lateOf(app);
  const line = tagOf(g);
  // Current milestone = the first one not done; last merge = the newest done card of this goal that has a PR.
  const cur = g.milestones.find((m) => msState(m, D.roll(m.id) || { pct: 0 }) !== 'done');
  const curPct = cur ? clamp((D.roll(cur.id) || { pct: 0 }).pct) : 0;
  const merged = board().tasks.filter((x) => x.goal === app && x.status === 'done' && x.pr).sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0))[0];
  return `<a class="ds-card goal-card" href="/p/${esc(app)}">
    <span class="goal-top"><span class="goal-name">${esc(appName(app))}</span>${ring(D.roll(app)?.pct ?? 0)}</span>
    ${line ? `<span class="goal-line">${esc(line)}</span>` : ''}
    ${cur ? `<span class="goal-ms">${esc(tt(cur))} · ${curPct}%</span>` : ''}${merged ? `<span class="goal-merge">${esc(t('home.lastmerge', { t: ago(merged.updated) }))}</span>` : ''}
    <span class="counts">${turn ? `<span class="ds-badge" data-tone="warning">${esc(t('home.turn.n', { n: turn }))}</span>` : ''}${run ? `<span class="ds-badge">${esc(t('home.doing.n', { n: run }))}</span>` : ''}${late ? `<span class="ds-badge" data-tone="danger">${esc(t('home.late.n', { n: late }))}</span>` : ''}${!turn && !run && !late ? `<span class="ds-badge" data-variant="outline">${esc(t('p.clear'))}</span>` : ''}</span>
  </a>`;
}
/** Milestone progress (GET /api/milestones, shipped in /api/board as `milestones`): one row per active milestone or
 *  version target, with the roll-up numbers, criteria met and a red flag when the done criteria are not checkable. */
export const msViews = () => (board().milestones || []).flatMap((g) => g.milestones);
/** @param {string} id */
export const msView = (id) => msViews().find((m) => m.id === id);

/** Computed server report only: stale describes the card's update time, never whether its job is alive.
 *  @param {Card} x */
export function stuckBadge(x) {
  const item = S.data?.stuck?.items.find((item) => item.id === x.id);
  if (!item) return '';
  // The card it waits on, by title when the board has it (an id only for a card it does not know).
  /** @param {string} id */
  const name = (id) => { const c = D.task(id); return c ? tt(c) : id; };
  const detail = item.root_blocker ? ` · ${name(item.root_blocker)}` : item.missing?.length ? ` · ${item.missing.join(', ')}` : '';
  const ignored = item.missing_ignored?.length ? ` · ${t('stuck.ignored')}` : '';
  // Amber only when the card waits on the user; every other stall is a grey note.
  return `<span class="ds-badge stuck-badge${item.reason === 'blocked-user' && isTurn(x) ? ' turn-tag' : ''}" data-reason="${esc(item.reason)}" title="${esc(t(`stuck.${item.reason}`) + detail + ignored)}">${esc(item.reason !== 'blocked-user' ? t(`stuck.${item.reason}`) : isTurn(x) ? t(`turn.${turnKind(x)}`) : t('stuck.waits'))} · ${esc(ago(new Date(Date.now() - item.age_hours * 3600_000).toISOString()))}</span>${detail || ignored ? `<span class="stuck-detail">${esc((detail + ignored).replace(/^ · /, ''))}</span>` : ''}`; // the card it waits on: a tooltip on a pointer, a wrapping line on touch
}
/** @param {Card} x */
export function taskRow(x) {
  return `<div class="row task-row st-${esc(x.status)} ${S.selected === x.id ? 'selected' : ''}" data-action="select" data-id="${esc(x.id)}">
    <span class="dot st-${esc(x.status)}" title="${esc(stLabel(x.status))}"></span>
    <span class="title">${esc(tt(x))}</span>
    <span class="meta">
      ${x.status === 'blocked-on-user' ? `<span class="chip user">${esc(stLabel('blocked-on-user'))}</span>` : ''}
      ${x.lane !== 'none' ? `<span class="chip">${esc(enumLabel('lane', x.lane))}</span>` : ''}
      ${stuckBadge(x)}${claimChip(x)}<span class="chip owner">${esc(x.owner)}</span>${x.priority === 'p0' && x.status !== 'done' ? prioIcon(x.priority) : ''}
    </span></div>`;
}
/** @param {string} k */
const ctxLabel = (k) => (Object.hasOwn(DICT.en, `ctx.${k}`) ? t(`ctx.${k}`) : k);
/** @param {Card} x */
export function ctxHtml(x) {
  const c = ctxOf(x);
  if (!c || !c.rows.length) return '';
  return `<dl class="ctx">${c.rows.map(([k, v]) => `<dt class="${k === 'Recommend' ? 'rec' : ''}">${esc(ctxLabel(k))}</dt><dd class="${k === 'Recommend' ? 'rec' : ''}">${esc(v)}</dd>`).join('')}</dl>`;
}

/** A "show original" toggle with the whole original text, when foldLog hid any line of it ('' otherwise). Closed at first; `key`
 *  (card id | section) keeps it open across live redraws once opened (S.rawOpen, set in app-events.js).
 *  @param {string} text @param {string} key */
export const rawToggle = (text, key) => { const n = foldLog(text).hidden; return n > 0 ? `<details class="raw" data-raw="${esc(key)}"${S.rawOpen.has(key) ? ' open' : ''}><summary>${esc(t('raw.show'))} · ${esc(t('raw.folded', { n }))}</summary><pre class="body">${esc(text)}</pre></details>` : ''; };
/** Text without its log lines, then the "show original" toggle (only the toggle when every line was a log line).
 *  @param {string} text @param {string} key */
export const foldedText = (text, key) => `${esc(foldLog(text).plain)}${rawToggle(text, key)}`;
/** One line with the count and the toggle; empty when nothing in `tasks` is archived.
 *  @param {Card[]} tasks */
export function archiveNote(tasks) {
  const n = tasks.filter(isArchived).length;
  if (!n) return '';
  return `<p class="archive-note"><button type="button" class="more-link" data-action="archive" aria-pressed="${S.archive}">${esc(t(S.archive ? 'archive.shown' : 'archive.hidden', { n }))}</button></p>`;
}

/** The projects, drawn as the same goal cards as Home (one goal card design everywhere: Home, Goals, Today's fold). */
export function projectStrip() {
  return `<nav class="goal-grid pstrip-grid" aria-label="${esc(t('nav.projects'))}">${projects().map(goalCard).join('')}</nav>`;
}
