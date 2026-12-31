// A card's activity log as HTML: which entries keep a line of their own, which fold together, and the folds the reader opened.
// It draws from what it is given and never asks the board (app-panel.js reads the entries).
import { actorLabel, esc } from './app-html.js';
import { enumLabel, stLabel, t } from './app-lang.js';
import { S } from './app-state.js';

/** @import { Activity } from './board-types.ts' */
/** Entries drawn together: `key` is set while all of them are the same news.
 *  @typedef {{ routine: boolean, key: string | null, items: Activity[] }} ActGroup */

/** A person of this board: `user`, or in team mode an owner or member (/api/board sends their handles).
 *  @param {string} a */
const isPersonActor = (a) => a === 'user' || !!(S.data?.team_mode && [...(S.data.owners || []), ...(S.data.members || [])].includes(a));
/** Good news that names a failure: "0 failed", "no errors", "errors: 0", "오류 없음", "0건 실패". Dropped from a note before
 *  its words are read; "10 errors" and "v2.0 failed" are not it. */
const ACT_FINE = [
  /(?<![\w.,])(0|no|zero|without)( any)?( unhandled| fatal)? (fail\w*|\w*errors?|block\w*|crash\w*|timeouts?|\w*exceptions?|panics?|tracebacks?|segfaults?|ooms?)\b/gi,
  /(\bexit(ed)?( with)? (code|status)|종료 ?코드(는|가|이)?)[ :=]*0+(?![\w.]*\d)/gi,
  /\b(fail\w*|errors?) ?[:=] ?0(?![\w.,]*\d)/gi,
  /(?<![\d.,])0 ?(건|개)?(의)? ?(실패|오류|에러|타임아웃|크래시|예외)/g,
  /(실패|오류|에러|타임아웃|중단|크래시|예외|깨짐)(은|는|이|가|도)? ?(없(음|이|었|습|는|다|어|고)|0 ?(건|개))/g,
];
/** Words in a note that make an entry worth its own line. A wrong hit only keeps a line visible; it never hides one.
 *  @type {[string, RegExp][]} */
const ACT_WORDS = [
  ['failure', new RegExp([
    /\b(fail(s|ed|ing|ures?)?|crash(es|ed)?|broken|timed?\s*out|timeouts?|\w*errors?|\w*exceptions?|panics?|revert(s|ed|ing)?|abort(ed|s)?|denied|refused)\b/,
    /\b(fatal|unhandled|traceback|segfault(s|ed)?|segmentation fault|oom|killed|errno|enoent|econnrefused|econnreset|etimedout)\b|\bERR!/,
    /\b(ci|builds?|checks?|tests?)[ :]+((is|are|was|were|went|still|now|all) )*red\b|\bred (ci|builds?|checks?|tests?)\b/,
    /\bexit(ed)?( with)? (code|status)[ :=]*-?0*[1-9]|종료 ?코드(는|가|이)?[ :=]*-?0*[1-9]/,
    /실패|오류|에러|타임아웃|시간\s*초과|중단|되돌림|리버트|크래시|예외|깨짐|깨졌/,
  ].map((re) => re.source).join('|'), 'i')],
  ['blocker', /\b(blocked|blockers?|stuck|waiting (on|for) (the )?(you|user|human|owner|approval|decision|answer|input))\b|막힘|막혔/i],
  ['decision', /\b(decided|approved|rejected|decision:)|결정|승인|반려/i],
  ['ask', /\?(\s|$)|\bneeds?[ _](you|your|user|a human|input|a decision)\b|\b(please|question)\b|확인해|부탁|질문/i],
];
/** What an entry is to a person reading the log: ask, answer, decision, blocker, failure, human, or '' for the rest.
 *  Anything but '' always keeps its own line.
 *  @param {Activity} a */
export function actSignal(a) {
  if (a.action === 'ask' || /^user decision k\d+ /.test(a.note || '') || /^\s*HUMAN-STEP:/i.test(a.note || '')) return 'ask';
  if (a.action === 'answer') return 'answer';
  const note = ACT_FINE.reduce((s, re) => s.replace(re, ' '), String(a.note || ''));
  const word = (ACT_WORDS.find(([, re]) => re.test(note)) || [])[0];
  if (isPersonActor(a.actor)) return word === 'decision' ? 'decision' : 'human';
  if (a.to === 'blocked-on-user') return 'blocker';
  return word || '';
}
const ROUTINE = new Set(['now', 'note', 'edit', 'claim', 'i18n', 'rename']);
/** An agent's step on the way: folds with its neighbours. The start of work (todo → doing) is one; other moves are not.
 *  @param {Activity} a */
const isRoutine = (a) => !!a.actor && !actSignal(a) && (a.from || a.to ? a.from === 'todo' && a.to === 'doing' && (a.action === 'status' || a.action === 'claim') : ROUTINE.has(a.action));
/** What makes two notes "the same news": the first commit hash in the note (7+ hex, with a digit and a letter), else the
 *  text with its numbers blanked.
 *  @param {Activity} a */
const actKey = (a) => (a.action === 'note' && a.note
  ? ((/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/.exec(a.note) || [])[0] || String(a.note).replace(/\d+/g, '#').trim()) : null);
/** Pure: activity newest first -> groups, every entry in exactly one, order kept. Adjacent routine agent steps share a
 *  group; any other entry is alone in its own. `key`: set while the whole group is the same news.
 *  @param {Activity[] | null | undefined} acts */
export function foldActs(acts) {
  /** @type {ActGroup[]} */
  const out = [];
  for (const a of acts || []) {
    const routine = isRoutine(a), key = routine ? actKey(a) : null, last = out[out.length - 1];
    if (routine && last && last.routine) { last.items.push(a); if (last.key !== key) last.key = null; }
    else out.push({ routine, key, items: [a] });
  }
  return out;
}
/** @param {Activity} a */
export const actWhen = (a) => esc(String(a.at || '').slice(5, 16).replace('T', ' '));
/** A status move as two pills (before → after).
 *  @param {Activity} a */
export const actMove = (a) => (a.from || a.to ? ` <span class="act-move">${a.from ? `<span class="status st-${esc(a.from)}">${esc(stLabel(a.from))}</span>` : '·'} <span aria-hidden="true">→</span> ${a.to ? `<span class="status st-${esc(a.to)}">${esc(stLabel(a.to))}</span>` : '·'}</span>` : '');
/** @type {Record<string, string>} */
const ACT_TONE = { ask: 'warning', answer: 'success', decision: 'success', blocker: 'warning', failure: 'danger', human: 'info' };
/** @param {string} sig */
const actBadge = (sig) => (sig ? ` <span class="ds-badge" data-tone="${ACT_TONE[sig]}">${esc(t(`act.sig.${sig}`))}</span>` : '');
/** @param {Activity} a */
const actLine = (a) => `<span class="when" title="${esc(a.at || '')}">${actWhen(a)}</span>
      <b>${esc(actorLabel(a.actor))}</b> ${esc(enumLabel('action', a.action))}${actMove(a)}${actBadge(actSignal(a))}${a.note ? `<div class="note">${esc(a.note)}</div>` : ''}`;
/** @param {Activity} a */
export const actItem = (a) => { const sig = actSignal(a); return `<li${sig ? ` class="act-sig" data-sig="${sig}"` : ''}>${actLine(a)}</li>`; };
/** Folds the reader opened, by key: a live redraw keeps them open. */
export const OPEN_FOLDS = new Set();
/** @param {string} k */
export const foldAttrs = (k) => ` data-fold="${esc(k)}"${OPEN_FOLDS.has(k) ? ' open' : ''}`;
/** One fold: time span, who, how many, the latest entry; opened, every entry in full. New entries join at the newest end,
 *  so its key is the oldest one.
 *  @param {ActGroup} g */
function actFold(g) {
  const newest = g.items[0], oldest = g.items[g.items.length - 1];
  /** @param {Activity} a */
  const day = (a) => String(a.at || '').slice(0, 10);
  const to = day(oldest) === day(newest) ? esc(String(newest.at || '').slice(11, 16)) : actWhen(newest);
  const span = actWhen(oldest) === actWhen(newest) ? actWhen(newest) : `${actWhen(oldest)}–${to}`;
  const people = [...new Set(g.items.map((a) => actorLabel(a.actor)))].join(', ');
  const latest = newest.note || (newest.to ? `${stLabel(newest.from ?? '')} → ${stLabel(newest.to)}` : enumLabel('action', newest.action));
  return `<li class="act-fold"><details${foldAttrs(`act|${oldest.at}|${oldest.actor}|${oldest.action}`)}><summary><span class="when">${span}</span> <b>${esc(people)}</b> ${esc(t(g.key ? 'act.fold' : 'act.routine', { n: g.items.length }))}<div class="note">${esc(latest)}</div></summary>
      <ol class="acts">${g.items.map(actItem).join('')}</ol></details></li>`;
}
/** The newest `n` groups of a log (0 = all of them).
 *  @param {Activity[] | undefined} acts @param {number} n */
export function actsHtml(acts, n) {
  const groups = foldActs(acts);
  const list = n ? groups.slice(0, n) : groups;
  return list.length ? `<ol class="acts">${list.map((g) => (g.items.length === 1 ? actItem(g.items[0]) : actFold(g))).join('')}</ol>`
    : `<p class="empty">${esc(t('act.none'))}</p>`;
}
