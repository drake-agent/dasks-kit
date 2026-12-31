// The one rule for a refresh that brings no answer of the board (a login page, a server error, a cut or foreign body): what the
// last good answer about the same thing gave stays, with a line that says it could not be refreshed. Without a good answer
// before it, the page shows its error as on a first load. What is surely the board's own refusal is an answer: nothing is
// kept past it.
// Every page draws by this rule, in its own words and style.
import { answers, isBoardsNo, refusal } from './contracts.js';

/** @import { BoardError, Lang, Reply, Vars } from './board-types.ts' */
/** The last good answer about one thing. at: when it came (ms); missed: a later read brought no answer.
 *  @template T
 *  @typedef {{ value: T, at: number, missed: boolean }} Kept */

/** What good answers gave, by the thing they are about (a card, a list). One store holds what one person saw.
 *  @template T */
export function keeping() {
  /** @type {Map<string, Kept<T>>} */
  const last = new Map();
  return {
    /** @param {string} thing */
    get: (thing) => last.get(thing),
    /** @param {string} thing @param {T} value */
    good(thing, value) { last.set(thing, { value, at: Date.now(), missed: false }); },
    /** A read about `thing` threw `err`: what stays on the page, or undefined when the error is to be shown.
     *  @param {string} thing @param {BoardError} err @returns {Kept<T> | undefined} */
    missed(thing, err) {
      if (isBoardsNo(err.status, err.data)) last.delete(thing);
      const had = last.get(thing);
      if (had) had.missed = true;
      return had;
    },
    /** The person left: the next one sees nothing of theirs. */
    forget() { last.clear(); },
  };
}
/** The order of answers about one thing, whoever asked: take a turn before the request, and use its answer only when the turn
 *  says so. The answer to a later request counts once it came; an earlier one that comes after it is old. One that failed
 *  (`good` false) only asks whether it is old, and takes nothing from an earlier answer still on its way. */
export function inOrder() {
  /** @type {Map<string, { asked: number, used: number }>} */
  const turns = new Map();
  /** @param {string} thing */
  return (thing) => {
    const all = turns.get(thing) ?? { asked: 0, used: 0 }, mine = ++all.asked;
    turns.set(thing, all);
    return (good = true) => {
      if (mine < all.used) return false;
      if (good) all.used = mine;
      return true;
    };
  };
}
/** The line that goes with what stayed; '' while it is as the board last said.
 *  @param {Kept<unknown> | undefined} kept @param {(key: string, vars?: Vars) => string} words @param {Lang} lang */
export const missedLine = (kept, words, lang) => (kept?.missed
  ? words('read.missed', { t: new Date(kept.at).toLocaleTimeString(lang === 'ko' ? 'ko-KR' : 'en-US', { hour: '2-digit', minute: '2-digit' }) }) : '');

/** One read of the board by a page that has no app-session.js: its answer as contracts.js has it. Anything else throws, with
 *  the status and, when the board itself refused, its body.
 *  @template {string} P
 *  @param {P} path @param {(key: string, vars?: Vars) => string} words @returns {Promise<Reply<`GET ${P}`>>} */
export async function get(path, words) {
  const r = await fetch(path, { credentials: 'same-origin' });
  /** @type {unknown} */
  const answer = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(String(r.status)), { status: r.status, data: refusal(answer) ? answer : null });
  /** @type {string[]} */
  const at = [];
  if (!answers(`GET ${path}`, answer, at)) throw new Error(words('read.unknown', { at: `${path} ${at.join('')}`.trim() }));
  return answer;
}
