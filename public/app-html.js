// Small HTML pieces every screen uses (escaping, bars, rings, chips, ages) and the toast line.
import { t } from './app-lang.js';

/** @import { Card } from './board-types.ts' */

/** The first element `sel` matches in `el`, or null. As with querySelector, the caller names its kind.
 *  @template {HTMLElement} [E=HTMLElement]
 *  @param {string} sel @param {ParentNode} el @returns {E | null} */
export const $ = (sel, el = document) => el.querySelector(sel);
/** The same for an element that is always there: throws, naming it, when it is not.
 *  @template {HTMLElement} [E=HTMLElement]
 *  @param {string} sel @param {ParentNode} el @returns {E} */
export function must(sel, el = document) {
  /** @type {E | null} */
  const found = el.querySelector(sel);
  if (!found) throw new Error(`no ${sel} on this page`);
  return found;
}
/** Every element `sel` matches on the page.
 *  @type {(sel: string) => NodeListOf<HTMLElement>} */
export const every = (sel) => document.querySelectorAll(sel);
/** The element an event happened on.
 *  @param {Event} e */
export const targetOf = (e) => /** @type {HTMLElement} */ (e.target);
/** What has the focus, `body` when nothing does. */
export const focused = () => /** @type {HTMLElement | null} */ (document.activeElement);
/** @type {Record<string, string>} */
const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** @param {unknown} v */
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ENTITY[c]);
/** @param {string | null | undefined} u */
export const safeUrl = (u) => (u && /^https?:\/\//i.test(u) ? u : '');
/** @param {number | undefined} n */
export const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
/** @type {(pct: number, late?: boolean) => string} */
export const pctBar = (pct, late) => `<span class="ds-progress bar${late ? ' late' : ''}" role="img" aria-label="${clamp(pct)}%"><span class="ds-progress-fill" style="--value:${clamp(pct)}%"></span></span>`;
/** Progress ring (ds-ring): the number sits inside.
 *  @type {(pct: number, big?: boolean) => string} */
export const ring = (pct, big) => `<span class="ds-ring${big ? ' ring-lg' : ''}" style="--value:${clamp(pct)}" role="img" aria-label="${clamp(pct)}%"><svg viewBox="0 0 36 36" aria-hidden="true"><circle class="ds-ring-track" cx="18" cy="18" r="15.9" pathLength="100"/><circle class="ds-ring-fill" cx="18" cy="18" r="15.9" pathLength="100"/></svg><span class="ds-ring-label">${clamp(pct)}%</span></span>`;
/** @type {Record<string, [string, string]>} */
const PRIO = { p0: ['urgent', '!'], p1: ['high', '↑'], p2: ['medium', '·'], p3: ['low', '↓'] };
/** @param {string} p */
export const prioIcon = (p) => { const [lv, ch] = PRIO[p] || PRIO.p3; const l = `${t(`prio.${lv}`)} (${p || 'p3'})`; return `<span class="ds-priority" data-level="${lv}" role="img" aria-label="${esc(l)}" title="${esc(l)}">${ch}</span>`; };
/** Render internal agent ID `claude--alex` as "claude via alex" in UI chips and panels.
 *  @param {string | null | undefined} a */
export const actorLabel = (a) => {
  const s = String(a || '');
  const i = s.indexOf('--');
  return i > 0 ? `${s.slice(0, i)} via ${s.slice(i + 2)}` : s;
};
/** @param {Card} x */
export const claimChip = (x) => (x.claimed_by && x.status !== 'done' && x.status !== 'cancelled'
  ? `<span class="chip claim" title="${esc(actorLabel(x.claimed_by))} · ${esc((x.claimed_at || '').slice(0, 16).replace('T', ' '))}">● ${esc(actorLabel(x.claimed_by))}${x.claimed_at ? ` · ${ago(x.claimed_at)}` : ''}</span>` : '');
/** @param {string | null | undefined} iso */
export const stamp = (iso) => esc(String(iso || '').slice(0, 16).replace('T', ' '));
/** @param {string | undefined} iso */
export function ago(iso) {
  const ms = Date.now() - Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return '';
  const m = Math.round(ms / 60000);
  if (m < 60) return t('unit.m', { n: Math.max(m, 0) });
  const h = Math.round(m / 60);
  return h < 48 ? t('unit.h', { n: h }) : t('unit.d', { n: Math.round(h / 24) });
}
/** @param {string | undefined} iso */
export const agoText = (iso) => t('ago', { t: ago(iso) });
/** @type {number | undefined} */
let toastTimer;
/** @param {string} msg */
export function toast(msg, err = false) {
  const el = must('#toast');
  el.textContent = msg; el.className = 'toast' + (err ? ' err' : ''); el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, err ? 6000 : 2200);
}
