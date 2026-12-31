// The board page's modules for tests: their source text, and loadUi, which runs them for real. index.html names the entry
// and the import statements name the rest, as in the browser, so a module the page would not load is not tested either.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DICT as UI_DICT } from '../public/i18n.js';

/** The UI copy, looked up by any string. */
export const DICT: Record<string, Record<string, string>> = UI_DICT;
export const PUBLIC_DIR = path.resolve(import.meta.dirname, '../public');
const read = (name: string) => fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');

/** Every file of public/ with this ending, in any folder, by its path there. */
export const publicFiles = (ending: string): string[] => fs.readdirSync(PUBLIC_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith(ending)).map((f) => f.split(path.sep).join('/'));
/** The files a page module imports, by their path in public/. */
export const importsOf = (name: string): string[] => [...read(name).matchAll(/^import\s[^;]*?from '(\.{1,2}\/[\w./-]+\.js)';$/gm)].map((m) => path.posix.join(path.posix.dirname(name), m[1]));
/** `entry` and everything it reaches, imports before importers (the order the browser runs them). */
export function moduleGraph(entry: string): string[] {
  const seen = new Set<string>(), out: string[] = [];
  const visit = (f: string) => { if (seen.has(f)) return; seen.add(f); importsOf(f).forEach(visit); out.push(f); };
  visit(entry);
  return out;
}
export const moduleScripts = (page: string): string[] => [...read(page).matchAll(/<script type="module" src="\/([\w/-]+\.js)"><\/script>/g)].map((m) => m[1]);

export const appScripts = moduleScripts('index.html').flatMap(moduleGraph).map((name) => ({ name, source: read(name) }));
/** The board's own modules as one text, for tests that read the code (shared files like i18n.js have their own tests). */
export const appSource = appScripts.filter(({ name }) => /^app(-[\w-]+)?\.js$/.test(name)).map(({ source }) => source).join('\n');

// ---------- running the modules ----------
// Node's own module loader links them, so a missing export or a wrong path fails here as it does in the browser. Each
// loadUi call gets fresh module instances (?ui=<n>, carried from importer to import), and the browser globals of that call
// come in as constants on the module's first line; everything else is the file as served.
const pages = new Map<string, Record<string, unknown>>();
Object.assign(globalThis, { __uiPages: pages });
registerHooks({
  resolve(spec, context, next) {
    const page = context.parentURL && new URL(context.parentURL).searchParams.get('ui');
    const r = next(spec, context);
    return page && r.url.startsWith('file:') ? { ...r, url: `${r.url}?ui=${page}` } : r;
  },
  load(url, context, next) {
    const page = url.startsWith('file:') && new URL(url).searchParams.get('ui');
    if (!page) return next(url, context);
    const names = Object.keys(pages.get(page)!).join(', ');
    return { format: 'module', shortCircuit: true, source: `const { ${names} } = globalThis.__uiPages.get('${page}'); ${fs.readFileSync(fileURLToPath(url), 'utf8')}` };
  },
});

/** Run the board page (public/app.js) against `globals` (document, window, fetch …). Returns every export of its modules by
 *  name, read live; a name no module exports throws, so a test never passes on something that is gone. */
export async function loadUi(globals: Record<string, unknown>): Promise<any> {
  const page = String(pages.size + 1);
  pages.set(page, globals);
  const at = (f: string) => `${pathToFileURL(path.join(PUBLIC_DIR, f)).href}?ui=${page}`;
  await import(at('app.js'));
  const from = new Map<string, Record<string, unknown>>();
  for (const f of moduleGraph('app.js')) {
    const ns = await import(at(f));
    for (const k of Object.keys(ns)) from.set(k, ns);
  }
  return new Proxy({}, {
    get(_, k) {
      if (typeof k !== 'string' || k === 'then') return undefined; // awaited: a page is not a promise
      const ns = from.get(k);
      if (!ns) throw new Error(`no module of the board page exports ${k}`);
      return ns[k];
    },
  });
}

/** An element of a page with no DOM: takes any write, answers any call with nothing. */
export const stubElement = (): any => new Proxy({ dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, {
  get(t: any, k) { if (k in t) return t[k]; if (k === 'querySelectorAll') return () => []; if (k === 'querySelector' || k === 'closest') return () => null; return typeof k === 'string' && /^(add|remove|set|get|focus|blur|scroll|contains|matches|append)/.test(k) ? () => null : undefined; },
  set(t, k, v) { t[k] = v; return true; },
});
/** Browser globals for loadUi at `url`: stub elements, no timer runs, no request ends. `now` fixes the clock; `over` replaces
 *  any of them. */
export function pageGlobals(url: string, over: Record<string, unknown> = {}, now?: number): any {
  const { pathname, search, hash, href } = new URL(url, 'http://x');
  return {
    document: { documentElement: stubElement(), body: stubElement(), hidden: false, activeElement: null, querySelector: () => stubElement(), querySelectorAll: () => [], getElementById: () => null, addEventListener() {}, removeEventListener() {} },
    window: { innerWidth: 1440, scrollY: 0, scrollTo() {}, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) },
    location: { pathname, search, hash, href }, history: { ['replace' + 'State']() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, CSS: { escape: (s: string) => s },
    fetch: () => new Promise(() => {}), EventSource: class { addEventListener() {} }, HTMLDetailsElement: class {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, getComputedStyle: () => ({ transitionDuration: '0s', transitionDelay: '0s' }),
    ...(now === undefined ? {} : { Date: Object.assign(function (...a: any[]) { return a.length ? new (Date as any)(...a) : new Date(now); }, { now: () => now, parse: Date.parse, UTC: Date.UTC }) }),
    ...over,
  };
}
