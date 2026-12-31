// The page language and its words. LANG is changed only here (setLanguage); every other module reads the live binding.
// Every word of UI copy comes from DICT (i18n.js) through t(); card titles through tt() (title_ko / title_en, falling back
// to the original title). Language: ?lang=ko|en, else the saved choice, else English.
import { store, stored } from './app-storage.js';
import { readable } from './app-text.js';
import { DICT } from './i18n.js';

/** @import { Lang, Titled, Vars } from './board-types.ts' */

const LANG_KEY = 'dasks.lang';
/** @type {Lang} */
export let LANG = (() => {
  let q = null;
  try { q = new URLSearchParams(location.search).get('lang'); } catch { /* none */ }
  if (q === 'ko' || q === 'en') { store(LANG_KEY, q); return q; }
  const s = stored(LANG_KEY);
  return s === 'en' || s === 'ko' ? s : 'en';
})();
/** Switch the language and remember it; the caller redraws.
 *  @param {Lang} l */
export function setLanguage(l) { LANG = l; store(LANG_KEY, l); }
/** UI copy for `key` in the current language ({name} filled from vars).
 *  @param {string} key @param {Vars} [vars] */
export function t(key, vars) {
  const d = DICT[LANG] || DICT.en;
  let s = Object.hasOwn(d, key) ? d[key] : Object.hasOwn(DICT.en, key) ? DICT.en[key] : key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
  return s;
}
/** A card's title in the current language, else its original title (markdown links as their text).
 *  @param {Titled | null | undefined} o */
export const tt = (o) => readable((o && (o[`title_${LANG}`] || o.title)) || '').trim();
/** @param {string} s */
export const stLabel = (s) => t(`st.${s}`);
/** Stored values shown as words: a known value gets its label, anything else shows as is.
 *  @type {(prefix: string, v: string | null | undefined) => string} */
export const enumLabel = (prefix, v) => (Object.hasOwn(DICT.en, `${prefix}.${v}`) ? t(`${prefix}.${v}`) : String(v ?? ''));
