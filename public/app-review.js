import { esc } from './app-html.js';
import { t, tt } from './app-lang.js';
import { D, S, appName } from './app-state.js';

/** @import { TriageItem } from './board-types.ts' */

/** Review triage (More, then Review): every card in review with a PR, in the buckets a person clears in this order. The
 *  server sorts (src/lib/triage.ts, GET /api/review-triage); this only draws it. Read-only. */
export function viewReview() {
  const r = S.triage;
  const head = `<div class="view-head"><h1>${esc(t('rv.title'))}</h1></div><p class="rv-note">${esc(t('rv.note', { n: r ? r.stale_days : 3 }))}</p>`;
  if (!r) return `${head}<p class="loading">${esc(t('loading'))}</p>`;
  if (!r.total) return `${head}<p class="empty">${esc(t('rv.none'))}</p>`;
  /** @param {TriageItem} x */
  const ci = (x) => `<span class="chip rv-ci" data-ci="${esc(x.ci)}">${esc(t(`rv.ci.${x.ci}`))}</span>`;
  /** @param {TriageItem} x */
  const row = (x) => { const card = D.task(x.id); return `<li class="rv-row"><button type="button" class="tick-card" data-action="select" data-id="${esc(x.id)}"><span class="chip app">${esc(appName(x.goal))}</span><span class="tick-title">${esc(card ? tt(card) : x.title)}</span></button>
    <span class="rv-meta">${ci(x)}<span class="chip">${esc(t(`rv.rev.${x.review}`))}</span><a href="${esc(x.pr)}" target="_blank" rel="noopener noreferrer">#${esc(x.pr.split('/').pop())}</a><span class="rv-why">${esc(x.why)}</span></span></li>`; };
  return head + r.order.map((b) => {
    const xs = r.buckets[b];
    return `<section class="rv-bucket" data-bucket="${esc(b)}"><h2 class="sec-title">${esc(t(`rv.b.${b}`))} · ${xs.length}</h2>${xs.length ? `<ul class="plist">${xs.map(row).join('')}</ul>` : `<p class="empty">${esc(t('rv.empty'))}</p>`}</section>`;
  }).join('');
}
