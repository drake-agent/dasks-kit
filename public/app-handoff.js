// What one agent hands to the next as HTML: the work summary with what still backs it, what changed since, and the evidence of
// the checks (src/lib/card-handoff.ts builds the first two). It draws from what it is given and never asks the board.
import { actItem, actMove, actWhen, foldAttrs } from './app-activity.js';
import { actorLabel, agoText, esc, safeUrl, stamp } from './app-html.js';
import { enumLabel, stLabel, t, tt } from './app-lang.js';
import { D } from './app-state.js';

/** @import { Card, Coverage, CoverageKind, CoverageRef, Evidence, Handoff, HandoffBlocker, HandoffChange, HandoffDelta, HandoffQuestion, StaleReason, WorkSummary } from './board-types.ts' */

/** v0 is a version; null is one nobody recorded.
 *  @param {number | null | undefined} v */
const verText = (v) => (v === null || v === undefined ? t('ho.ver.unknown') : `v${v}`);
/** @param {string | undefined} tone @param {string} text */
const badge = (tone, text) => `<span class="ds-badge"${tone ? ` data-tone="${tone}"` : ''}>${esc(text)}</span>`;
/** @param {string | undefined} s */
const sha10 = (s) => String(s || '').slice(0, 10);
/** @type {Record<string, string>} */
const COV_TONE = { current: 'success', stale: 'warning', unverified: 'warning' };
/** A decision's id: two answers of one person at one version differ in nothing else.
 *  @param {CoverageRef} r */
const decisionId = (r) => (r.id ? ` <code>${esc(r.id)}</code>` : '');
/** @type {Record<CoverageKind, (r: CoverageRef) => string>} */
const COV_REF = {
  commit: (r) => `<code>${esc(sha10(r.sha))}</code>`,
  review: (r) => `${esc(t('ho.pass', { n: r.pass }))} · ${esc(enumLabel('ho.verdict', r.verdict))}${r.open ? ` (${Number(r.open)})` : ''}${r.head ? ` <code>${esc(sha10(r.head))}</code>` : ''}`,
  decision: (r) => `${esc(enumLabel('ho.choice', r.choice))}${decisionId(r)}${r.who ? ` · ${esc(actorLabel(r.who))}` : ''}${r.revision !== null && r.revision !== undefined ? ` · v${Number(r.revision)}` : ''}`,
};
/** Why one evidence row does not hold, in the page's language, from its refs.
 *  @param {CoverageKind} kind @param {Coverage} c @param {StaleReason[]} reasons */
function covWhy(kind, c, reasons) {
  if (c.status === 'unlinked' || c.status === 'unverified') return t(`ho.why.${c.status}`);
  const code = reasons.find((r) => r.kind === kind)?.code;
  if (c.status !== 'stale' || !code) return '';
  const was = c.covered || {}, now = c.current || {};
  return t(`ho.why.${code}`, { a: sha10(was.sha || now.head), b: sha10(now.sha), n: now.pass ?? was.pass ?? '', c: enumLabel('ho.choice', now.choice), v: now.revision ?? '' });
}
/** @param {CoverageKind} kind @param {Coverage} c @param {StaleReason[]} reasons */
const covRow = (kind, c, reasons) => {
  const ref = c.covered || c.current, why = covWhy(kind, c, reasons);
  return `<div class="ho-row" data-cov="${kind}" data-status="${esc(c.status)}"><dt>${esc(t(`ho.${kind}`))}</dt><dd>${ref ? `<span class="ho-ref">${COV_REF[kind](ref)}</span> ` : ''}${badge(COV_TONE[c.status], t(`ho.cov.${c.status}`))}${why ? `<span class="ho-why">${esc(why)}</span>` : ''}</dd></div>`;
};
/** The handoff summary and whether the commit, review and decision behind it still hold. Until the card's own read is in
 *  (or from a server without it) the summary alone, as before.
 *  @param {Card} x @param {WorkSummary | undefined} w */
function workSummaryHtml(x, w) {
  /** @param {string} extra */
  const head = (extra) => `<h3>${esc(t('sec.summary'))}${extra}</h3>`;
  /** @param {string | undefined} who @param {string | undefined} at */
  const by = (who, at, more = '') => (who ? `<div class="ho-by">${esc(actorLabel(who))}${at ? ` · ${stamp(at)} (${esc(agoText(at))})` : ''}${more}</div>` : '');
  if (!w) return x.summary ? `<section class="qv-sec handoff-summary" data-qv="worksum">${head('')}<div class="summary-text">${esc(x.summary)}</div>${by(x.summary_by, x.summary_at)}</section>` : '';
  /** @type {CoverageKind[]} */
  const rows = ['commit', 'review', 'decision'];
  // Nothing written and nothing to show: one quiet line instead of three empty rows.
  if (!w.present && rows.every((k) => w.coverage[k].status === 'absent')) return `<section class="qv-sec handoff-summary" data-qv="worksum">${head('')}<p class="empty">${esc(t('ho.none'))}</p></section>`;
  const other = w.stale_reasons.filter((r) => !rows.some((k) => k === r.kind));
  const tone = w.state === 'current' ? 'success' : w.state === 'stale' ? 'warning' : '';
  return `<section class="qv-sec handoff-summary" data-qv="worksum" data-state="${esc(w.state)}">${head(` ${badge(tone, t(`ho.state.${w.state}`))}`)}
    ${w.present ? `<div class="summary-text">${esc(w.text)}</div>${by(w.by, w.at, ` · <span class="ho-ver">${esc(t('ho.covers', { a: verText(w.covered_version), b: verText(w.current_version) }))}</span>`)}` : ''}
    ${other.length ? `<ul class="ho-list" data-tone="warning">${other.map((r) => `<li title="${esc(r.detail)}">${esc(t(`ho.why.${r.code}`))}</li>`).join('')}</ul>` : ''}
    <dl class="ho-cov">${rows.map((k) => covRow(k, w.coverage[k], w.stale_reasons)).join('')}</dl></section>`;
}
/** One change since the last agent: a log row as in the activity list, the other kinds in the same shape.
 *  @param {HandoffChange} c */
function changeItem(c) {
  if (c.kind === 'activity' || c.kind === 'status' || (c.kind === 'decision' && !c.choice)) return actItem(c);
  const what = c.kind === 'review' ? `${t('ho.review')} ${COV_REF.review(c)}`
    : c.kind === 'evidence' ? `${esc(t('ho.evidence'))}${c.head ? ` <code>${esc(sha10(c.head))}</code>` : ''}${c.checks_failed ? ` ${badge('danger', t('ho.checks_failed', { n: c.checks_failed }))}` : ''}`
      : c.kind === 'decision' ? `${esc(t('ho.decision'))}: ${esc(enumLabel('ho.choice', c.choice))}${decisionId(c)}${c.verified ? '' : ` ${badge('warning', t('ho.cov.unverified'))}`}`
        : `${esc(enumLabel('ho.msg', c.action))} <span class="ho-ver">#${Number(c.seq)}</span>`;
  const sig = c.kind === 'decision' ? 'decision' : c.kind === 'review' && c.verdict === 'open' || c.checks_failed ? 'failure' : c.action === 'question' ? 'ask' : c.action === 'blocked-on' ? 'blocker' : '';
  return `<li${sig ? ` class="act-sig" data-sig="${sig}"` : ''}><span class="when" title="${esc(c.at)}">${actWhen(c)}</span> <b>${esc(actorLabel(c.actor))}</b> ${what}${c.from || c.to ? actMove(c) : ''}${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}</li>`;
}
const HO_TOP = 4; // changes shown before "more"
/** @param {string} id @param {HandoffChange[]} list */
function changesHtml(id, list, omitted = 0) {
  const all = list.slice().reverse(), rest = all.slice(HO_TOP);
  return `<ol class="acts">${all.slice(0, HO_TOP).map(changeItem).join('')}</ol>${rest.length ? `<details class="ho-more"${foldAttrs(`ho|${id}`)}><summary>${esc(t('ho.more', { n: rest.length }))}</summary><ol class="acts">${rest.map(changeItem).join('')}</ol></details>` : ''}${omitted ? `<p class="ho-by">${esc(t('ho.omitted', { n: omitted }))}</p>` : ''}`;
}
/** A blocker in the page's language; another card is a link when this board has it.
 *  @param {HandoffBlocker} b */
function blockerHtml(b) {
  if (b.kind !== 'dependency') return esc(t(`ho.b.${b.kind}`, { n: b.open ?? b.item ?? 0, p: b.pass ?? '', c: b.name ?? '' })) + (b.note ? `<span class="ho-why">${esc(b.note)}</span>` : '');
  const x = D.task(b.id);
  return `${x ? `<a href="#" class="qv-dep" data-action="select" data-id="${esc(b.id)}">${esc(tt(x))}</a> <span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span>` : `<span class="mono">${esc(b.id)}</span>`}${b.state === 'open' ? '' : ` ${badge('danger', t(`ho.dep.${b.state}`))}`}`;
}
/** @param {HandoffQuestion} q @param {string} id */
function questionHtml(q, id) {
  const from = q.from ? `<b>${esc(actorLabel(q.from))}</b> ` : '';
  return `${q.seq ? `<span class="ho-ver">#${Number(q.seq)}</span> ` : ''}${from}${esc(q.text)}${q.kind === 'ask' ? ` <a class="ho-answer" href="/asks#${encodeURIComponent(id)}">${esc(t('ho.answer'))}</a>` : ''}`;
}
/** What changed since the last agent, what is in the way, and who is next.
 *  @param {Card} x @param {HandoffDelta | undefined} d */
function handoffDeltaHtml(x, d) {
  if (!d) return '';
  const a = d.last_agent, n = d.next_responsible, since = d.changes_since_last_agent, own = d.last_agent_changes;
  /** @param {string} k @param {string[]} items @param {string} tone */
  const block = (k, items, tone) => (items.length ? `<h4>${esc(t(`ho.${k}`))}</h4><ul class="ho-list" data-ho="${k}"${tone ? ` data-tone="${tone}"` : ''}>${items.map((h) => `<li>${h}</li>`).join('')}</ul>` : '');
  return `<section class="qv-sec ho-delta" data-qv="delta"><h3>${esc(t('ho.title'))} <span class="ho-ver">${esc(verText(d.from_version))} → ${esc(verText(d.to_version))}</span></h3>
    <dl class="ho-cov">
      <div class="ho-row" data-ho="last"><dt>${esc(t('ho.last'))}</dt><dd>${a ? `<b>${esc(actorLabel(a.actor))}</b> <span class="qv-dim">${esc(agoText(a.at))}</span>` : `<span class="qv-dim">${esc(t('ho.last.none'))}</span>`}</dd></div>
      <div class="ho-row" data-ho="next" data-role="${esc(n.role)}"><dt>${esc(t('ho.next'))}</dt><dd><b>${esc(n.actor ? actorLabel(n.actor) : t(`ho.role.${n.role}`))}</b><span class="ho-why">${esc(t(`ho.n.${n.code}`))}</span></dd></div>
    </dl>
    ${block('blockers', d.blockers.map(blockerHtml), 'warning')}
    ${block('questions', d.questions.map((q) => questionHtml(q, x.id)), 'warning')}
    ${since.length ? `<h4>${esc(t('ho.since'))}</h4>${changesHtml(x.id, since, d.changes_omitted)}` : own.length ? `<h4>${esc(t('ho.own'))}</h4>${changesHtml(x.id, own)}` : ''}
  </section>`;
}
/** Both, from the card's own read `h` ({ work_summary, handoff_delta }); undefined until that is in.
 *  @param {Card} x @param {Handoff | undefined} h */
export const handoffHtml = (x, h) => workSummaryHtml(x, h?.work_summary) + handoffDeltaHtml(x, h?.handoff_delta);

/** Structured verification evidence viewer inside the card panel (GET /api/tasks/:id/evidence).
 *  @param {Evidence | null} ev */
export function evidenceHtml(ev) {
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
