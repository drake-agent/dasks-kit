// The two lines above every board page: the daily summary and the just-finished cards, with what this browser dismissed.
import { $, agoText, esc } from './app-html.js';
import { t, tt } from './app-lang.js';
import { S, board } from './app-state.js';
import { store, stored } from './app-storage.js';
import { TOP, markAfter, prRef, tickerItems, tickerShown } from './done-ticker.js';

/** @import { Summary, SummaryCard } from './board-types.ts' */

/** Daily summary: written by the board once a day (GET /api/summary); shown here until this browser dismisses that one
 *  (localStorage 'dasks.summarySeen' = the dismissed summary's time). */
const SUM_KEY = 'dasks.summarySeen';
export const SUM = { open: false, seen: '' };
/** The steps unattended runs left for the human; empty when there are none. Each row opens its card.
 *  @param {NonNullable<Summary['skipped']>} xs */
const sumSkipped = (xs) => (xs.length ? `<h3>${esc(t('sum.skipped', { n: xs.length }))}</h3><ul class="tick-list">${xs.map((x) => `<li><button type="button" class="tick-card sum-skip" data-action="select" data-id="${esc(x.id)}"><span class="tick-title">${esc(x.title)}</span><span class="sum-step">${esc(x.step)}${x.why ? ` · ${esc(x.why)}` : ''}</span></button></li>`).join('')}</ul>` : '');
export function toggleSummary() { SUM.open = !SUM.open; renderSummary(); }
/** Got it: this summary stays away in this browser. */
export function dismissSummary() { SUM.seen = S.summary?.at || ''; store(SUM_KEY, SUM.seen); SUM.open = false; renderSummary(); }
export function renderSummary() {
  const el = $('#day-summary'), s = S.summary;
  if (!el) return;
  if (!s || s.at === (stored(SUM_KEY) || SUM.seen)) { el.hidden = true; el.innerHTML = ''; return; }
  const w = s.waiting, waiting = w.asks.length + w.approve.length + w.blocked.length;
  const fails = s.failures.length + s.warnings.length, stuck = s.stuck.machines.length + s.stuck.cards.length;
  const skipped = s.skipped || [];   // a summary written before this field has none
  /** @type {[string, number][]} */
  const counts = [['sum.done', s.finished.length], ['sum.waiting', waiting], ['sum.stuck', stuck], ['sum.failures', fails]];
  if (skipped.length) counts.push(['sum.skips', skipped.length]);
  const nums = counts.map(([k, n]) => `<span class="sum-n${n && k !== 'sum.done' ? ' warn' : ''}">${esc(t(k, { n }))}</span>`).join('');
  /** @param {SummaryCard[]} xs */
  const cards = (xs) => xs.map((x) => `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="tick-title">${esc(x.title)}</span>${x.hours ? `<span class="tick-ago">· ${esc(t('sum.nonews', { n: x.hours }))}</span>` : ''}</button></li>`).join('');
  /** @param {string} k @param {SummaryCard[]} xs */
  const part = (k, xs) => (xs.length ? `<h3>${esc(t(k, { n: xs.length }))}</h3><ul class="tick-list">${cards(xs)}</ul>` : '');
  const more = SUM.open ? `<div class="sum-more">${part('sum.finished', s.finished)}${part('sum.asks', w.asks)}${part('sum.approve', w.approve)}${part('sum.blocked', w.blocked)}${sumSkipped(skipped)}
    ${s.stuck.machines.length ? `<h3>${esc(t('sum.machines', { n: s.stuck.machines.length }))}</h3><ul class="tick-list">${s.stuck.machines.map((m) => `<li>${esc(m.machine)} · ${esc(agoText(m.last_seen))}</li>`).join('')}</ul>` : ''}
    ${part('sum.stale', s.stuck.cards)}
    ${fails ? `<h3>${esc(t('sum.failed', { n: fails }))}</h3><ul class="tick-list">${s.failures.map((f) => `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(f.id)}"><span class="tick-title">${esc(f.id)}</span><span class="tick-ago">${esc(f.note)}</span></button></li>`).join('')}${s.warnings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>` : '';
  el.innerHTML = `<div class="sum-head"><b>${esc(t('sum.title', { day: s.day }))}</b>${nums}</div><div class="tick-acts"><button type="button" class="tick-more" data-action="sum-more" aria-expanded="${SUM.open}">${esc(t(SUM.open ? 'done.tick.less' : 'sum.open'))}</button><button type="button" class="ds-button tick-seen" data-variant="secondary" data-size="sm" data-action="sum-ok">${esc(t('done.tick.ok'))}</button></div>${more}`;
  el.hidden = false;
}

/** Done ticker: one line on every board page listing cards that reached done since this browser last pressed Got it (no
 *  mark yet: the last 24 h; never more than 7 days). Read from the board's own state, so every way to done counts.
 *  done-ticker.js picks the cards; the mark is localStorage 'dasks.doneSeen' (ms). */
const TICK_KEY = 'dasks.doneSeen';
/** open: the list is expanded; mark: the last Got it in this tab, so it still clears the line when storage refuses. */
const TICK = { open: false, mark: 0 };
const tickMark = () => Math.max(Number(stored(TICK_KEY)) || 0, TICK.mark);
export function renderDoneTicker() {
  const el = $('#done-ticker');
  if (!el) return;
  const items = tickerItems(board().tasks, Date.now(), tickMark());
  if (!items.length) { el.hidden = true; el.innerHTML = ''; TICK.open = false; return; }
  const { shown, more } = tickerShown(items, TICK.open);
  /** @param {typeof items[number]} item */
  const line = ({ x, at }) => {
    const pr = prRef(x.pr);
    return `<li><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="tick-ok" aria-hidden="true">✓</span><span class="tick-title">${esc(tt(x))}</span>${pr ? `<span class="tick-pr">— ${esc(pr)}</span>` : ''}<span class="tick-ago">· ${esc(agoText(new Date(at).toISOString()))}</span></button></li>`;
  };
  const toggle = more > 0 ? `<button type="button" class="tick-more" data-action="tick-more" aria-expanded="false">${esc(t('done.tick.more', { n: more }))}</button>`
    : TICK.open && items.length > TOP ? `<button type="button" class="tick-more" data-action="tick-more" aria-expanded="true">${esc(t('done.tick.less'))}</button>` : '';
  el.innerHTML = `<ul class="tick-list">${shown.map(line).join('')}</ul><div class="tick-acts">${toggle}<button type="button" class="ds-button tick-seen" data-variant="secondary" data-size="sm" data-action="tick-ok" title="${esc(t('done.tick.ok.title'))}">${esc(t('done.tick.ok'))}</button></div>`;
  el.hidden = false;
}
export function toggleDoneTicker() { TICK.open = !TICK.open; renderDoneTicker(); }
/** Got it: the mark moves to the newest done time on the line, so the line clears until another card finishes. */
export function tickSeen() {
  if (!S.data) return;
  TICK.mark = markAfter(tickerItems(S.data.tasks, Date.now(), tickMark()), tickMark());
  store(TICK_KEY, String(TICK.mark));
  TICK.open = false;
  renderDoneTicker();
}
