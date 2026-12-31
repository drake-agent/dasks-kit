// Small HTML pieces every screen uses (escaping, bars, rings, chips, ages) and the toast line.
import { t } from './app-lang.js';

export const $ = (sel, el = document) => el.querySelector(sel);
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
export const clamp = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
export const pctBar = (pct, late) => `<span class="ds-progress bar${late ? ' late' : ''}" role="img" aria-label="${clamp(pct)}%"><span class="ds-progress-fill" style="--value:${clamp(pct)}%"></span></span>`;
/** Progress ring (ds-ring): the number sits inside. */
export const ring = (pct, big) => `<span class="ds-ring${big ? ' ring-lg' : ''}" style="--value:${clamp(pct)}" role="img" aria-label="${clamp(pct)}%"><svg viewBox="0 0 36 36" aria-hidden="true"><circle class="ds-ring-track" cx="18" cy="18" r="15.9" pathLength="100"/><circle class="ds-ring-fill" cx="18" cy="18" r="15.9" pathLength="100"/></svg><span class="ds-ring-label">${clamp(pct)}%</span></span>`;
const PRIO = { p0: ['urgent', '!'], p1: ['high', '↑'], p2: ['medium', '·'], p3: ['low', '↓'] };
export const prioIcon = (p) => { const [lv, ch] = PRIO[p] || PRIO.p3; const l = `${t(`prio.${lv}`)} (${p || 'p3'})`; return `<span class="ds-priority" data-level="${lv}" role="img" aria-label="${esc(l)}" title="${esc(l)}">${ch}</span>`; };
/** Render internal agent ID `claude--alex` as "claude via alex" in UI chips and panels. */
export const actorLabel = (a) => {
  const s = String(a || '');
  const i = s.indexOf('--');
  return i > 0 ? `${s.slice(0, i)} via ${s.slice(i + 2)}` : s;
};
export const claimChip = (x) => (x.claimed_by && x.status !== 'done' && x.status !== 'cancelled'
  ? `<span class="chip claim" title="${esc(actorLabel(x.claimed_by))} · ${esc((x.claimed_at || '').slice(0, 16).replace('T', ' '))}">● ${esc(actorLabel(x.claimed_by))}${x.claimed_at ? ` · ${ago(x.claimed_at)}` : ''}</span>` : '');
export const stamp = (iso) => esc(String(iso || '').slice(0, 16).replace('T', ' '));
export function ago(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const m = Math.round(ms / 60000);
  if (m < 60) return t('unit.m', { n: Math.max(m, 0) });
  const h = Math.round(m / 60);
  return h < 48 ? t('unit.h', { n: h }) : t('unit.d', { n: Math.round(h / 24) });
}
export const agoText = (iso) => t('ago', { t: ago(iso) });
export function toast(msg, err = false) {
  const el = $('#toast');
  el.textContent = msg; el.className = 'toast' + (err ? ' err' : ''); el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, err ? 6000 : 2200);
}
