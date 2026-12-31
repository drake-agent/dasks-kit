// Real case: a page script used a name another script defined, so a moved function or a changed load order blanked the page
// with no failing test. The pages are ES modules now; these tests keep every import real, served and one-way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { STATIC } from '../src/lib/server-static.ts';
import { appSource, importsOf, loadUi, moduleGraph, moduleScripts, pageGlobals, PUBLIC_DIR, publicFiles, stubElement } from './app-source.ts';

const PAGES = publicFiles('.html'), SCRIPTS = publicFiles('.js');
const read = (f: string) => fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8');

test('every page starts from modules; the only classic script is the blocking theme boot', () => {
  assert.deepEqual(moduleScripts('index.html'), ['app.js'], 'one entry, no load order to keep');
  for (const p of PAGES) {
    const classic = [...read(p).matchAll(/<script(?![^>]*type="module")[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(classic, ['/theme-boot.js'], p);
  }
});

test('every module a page reaches is served, and no script is left out of every page', () => {
  const reached = new Set(PAGES.flatMap(moduleScripts).flatMap(moduleGraph));
  for (const f of reached) assert.equal(STATIC[`/${f}`], f, `${f} has a route in server-static.ts`);
  assert.deepEqual(SCRIPTS.filter((f) => f !== 'theme-boot.js' && !reached.has(f)), []);
  for (const [route, f] of Object.entries(STATIC)) assert.ok(fs.existsSync(path.join(PUBLIC_DIR, f)), `${route} → ${f}`);
  const preloads = [...read('index.html').matchAll(/<link rel="modulepreload" href="\/([\w/-]+\.js)">/g)].map((m) => m[1]);
  assert.deepEqual(preloads, moduleGraph('app.js').filter((f) => f !== 'app.js').sort(), 'index.html preloads what app.js imports');
});

test('imports never go in a circle', () => {
  const done = new Set<string>();
  const visit = (f: string, trail: string[]) => {
    assert.ok(!trail.includes(f), `${[...trail.slice(trail.indexOf(f)), f].join(' → ')}`);
    if (done.has(f)) return;
    for (const d of importsOf(f)) visit(d, [...trail, f]);
    done.add(f);
  };
  for (const f of SCRIPTS) visit(f, []);
});

test('every name a script uses is its own, imported or the browser\'s; no import is unused or written to', () => {
  const options: ts.CompilerOptions = {
    allowJs: true, checkJs: true, noEmit: true, noUnusedLocals: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, moduleDetection: ts.ModuleDetectionKind.Force, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'], types: [],
  };
  // Cannot find name (and "did you mean"), no such module or export, assignment to an import or a constant, unused.
  const WIRING = new Set([2304, 2552, 2307, 2305, 2724, 2459, 2614, 2632, 2588, 2451, 6133, 6192, 6196]);
  const wiring = (host: ts.CompilerHost, files: string[]) => {
    const program = ts.createProgram(files, options, host);
    return files.flatMap((f) => { const sf = program.getSourceFile(f)!; return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]; })
      .filter((d) => d.category === ts.DiagnosticCategory.Error && (WIRING.has(d.code) || d.code < 2000))
      .map((d) => `${path.basename(d.file!.fileName)}:${d.file!.getLineAndCharacterOfPosition(d.start!).line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  };
  const files = SCRIPTS.map((f) => path.join(PUBLIC_DIR, f));
  const host = ts.createCompilerHost(options);
  assert.deepEqual(wiring(host, files), []);
  // the check sees a broken import: the same modules with one export renamed
  const broken = { ...host, getSourceFile: (f: string, v: ts.ScriptTarget | ts.CreateSourceFileOptions) => (path.basename(f) === 'app-team.js'
    ? ts.createSourceFile(f, read('app-team.js').replace('export function teamBannersHtml', 'export function renamed'), v, true) : host.getSourceFile(f, v)) };
  assert.ok(wiring(broken, files).some((d) => d.startsWith('app-home.js:') && d.includes('teamBannersHtml')));
});

test('modules share state through imports, never through window; the app state takes only the keys it declares', async () => {
  assert.doesNotMatch(appSource, /\b(?:window|globalThis|self)\.\w+\s*=[^=]/);
  for (const f of SCRIPTS.filter((x) => x !== 'theme-boot.js')) assert.doesNotMatch(read(f), /\bwindow\.(?:Dasks\w*|DoneTicker)\b|typeof DICT\b/, f);
  const { S } = await loadUi(pageGlobals('/'));
  const used = new Set([...appSource.matchAll(/(?<![\w.])S\.([a-zA-Z]+)\b/g)].map((m) => m[1]));
  assert.deepEqual([...used].filter((k) => !Object.hasOwn(S, k)), []);
  assert.throws(() => { S.notDeclared = 1; }, TypeError);
});

test('the page starts: static copy, one listener per event, first read, then the event stream', async () => {
  const bound: string[] = [], fetched: string[] = [], streams: string[] = [];
  const globals = pageGlobals('/?lang=ko#/home', {
    fetch: async (u: string) => {
      fetched.push(u);
      const body = u === '/api/board' ? { version: 1, now: '2026-12-31T00:00:00Z', tasks: [], goals: [], links: [], projects: [], lanes: [], milestones: [], hands_off: false, stuck: { items: [] }, rollup: { pct: 0, goals: [] }, northstar: { title: 'N', why: '', horizon: '' } } : {};
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    },
    EventSource: class { constructor(u: string) { streams.push(u); } addEventListener() {} },
  });
  const main = stubElement();
  globals.document.querySelector = (q: string) => (q === '#main' ? main : stubElement());
  globals.document.addEventListener = (k: string) => { bound.push(k); };
  const app = await loadUi(globals);
  for (let i = 0; i < 200 && !streams.length; i++) await new Promise((r) => setImmediate(r));
  assert.equal(globals.document.documentElement.lang, 'ko');
  assert.equal(app.S.view, 'home');
  assert.match(main.innerHTML, /home-wrap/);
  assert.deepEqual(streams, ['/api/events']);
  assert.deepEqual(['/api/session', '/api/board'].map((u) => fetched.filter((x) => x === u).length), [1, 1], 'each read once');
  for (const k of ['submit', 'change', 'input', 'drop']) assert.equal(bound.filter((x) => x === k).length, 1, k);
  assert.throws(() => app.noSuchName, /no module of the board page exports noSuchName/);
});

test('login state: whoever draws from it hears of every read, and a failed read keeps what was known', async () => {
  let answer: () => Promise<Response> = async () => new Response(JSON.stringify({ logged_in: true, csrf: 'c1', member: 'mina', role: 'owner', team_mode: true }), { headers: { 'Content-Type': 'application/json' } });
  let online = false;
  const app = await loadUi(pageGlobals('/', { fetch: () => (online ? answer() : new Promise(() => {})) }));
  online = true;
  const heard: boolean[] = [];
  app.onAuthChange(() => heard.push(app.AUTH.in));
  await app.refreshAuth();
  assert.deepEqual([app.AUTH.in, app.AUTH.member], [true, 'mina']);
  answer = async () => { throw new Error('offline'); };
  await app.refreshAuth();
  assert.deepEqual([app.AUTH.in, app.AUTH.known], [true, false]);
  answer = async () => new Response('{"logged_in":false,"login":true,"team_mode":true}', { status: 401 });
  await app.refreshAuth();
  assert.deepEqual(heard, [true, true, false]);
});

test('login state: a read overtaken by a later read or a logout changes nothing; a lapse, a new role and a login each redraw', async () => {
  const answers: ((status: number, body?: object) => void)[] = [];
  let online = false;
  const app = await loadUi(pageGlobals('/', { fetch: (u: string, init?: { method?: string }) => {
    if (!online) return new Promise(() => {});
    if (init?.method === 'POST') return Promise.resolve(new Response('{"ok":true}')); // the logout
    return new Promise((r) => { answers.push((status, body = { logged_in: false, login: true, team_mode: true }) => r(new Response(JSON.stringify(body), { status }))); });
  } }));
  online = true;
  const changes: boolean[] = [];
  app.onAccessChange((left: boolean) => changes.push(left));
  const alex = (role: string) => ({ logged_in: true, member: 'alex', role, team_mode: true, csrf: 'c' });
  const read = async (status: number, body?: object) => { const done = app.refreshAuth(); answers.pop()!(status, body); await done; };
  await read(200, alex('owner')); await read(200, alex('owner'));
  assert.deepEqual(changes, [false], 'the same answer again is no change');
  await read(200, alex('member')); await read(401); await read(200, alex('member'));
  assert.deepEqual(changes, [false, false, false, false], 'a role, a lapse, the same person back: redrawn, nobody left');

  const slow = app.refreshAuth(), late = answers.pop()!;
  await read(401);
  late(200, alex('member')); await slow;
  assert.equal(app.AUTH.in, false, 'the older read lands last and is dropped');

  await read(200, alex('member'));
  const old = app.refreshAuth(), stale = answers.pop()!, out = app.authClick();
  answers.pop()!(200, alex('member'));
  while (!answers.length) await new Promise((r) => setImmediate(r)); // logged out; the read after it is asked
  stale(200, alex('member')); await old;
  assert.deepEqual([app.AUTH.in, app.USER], [false, ''], 'a read from before the logout does not log in again');
  answers.pop()!(401); await out;
  assert.equal(app.AUTH.in, false);
  assert.equal(changes.at(-1), true, 'a logout: the person left');
});

test('a write is done only when the board says so; any other answer throws the same words and never its own text', async () => {
  let answer = () => new Response('{}'), online = false, posts = 0;
  const app = await loadUi(pageGlobals('/', { fetch: async (_u: string, init?: { method?: string }) => {
    if (!online) return new Promise(() => {});
    if (init?.method !== 'POST') return new Response('<!doctype html>login', { headers: { 'Content-Type': 'text/html' } });
    posts++; return answer();
  } }));
  online = true;
  const json = (body: string, status = 200) => () => new Response(body, { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  const html = (status: number) => () => new Response('<!doctype html><h1>Sign in to the proxy</h1>', { status, headers: { 'Content-Type': 'text/html' } });
  const send = () => app.write('/api/tasks/beta.t-a', { note: 'hi' }, (r: { id?: string }) => r.id === 'beta.t-a');
  const shapes = { 'a login page': html(200), 'a proxy error page': html(502), 'no fields': json('{}'), 'another card': json('{"id":"beta.t-b"}'), 'a list': json('[]'), 'null': json('null'), 'a version that is no number': json('{"id":"beta.t-a","version":"2"}'), 'cut short': json('{"id":"beta.t'), 'HTML called JSON': json('<!doctype html>') };
  for (const [name, a] of Object.entries(shapes)) {
    answer = a; posts = 0;
    await assert.rejects(send(), (e: Error & { unconfirmed?: boolean }) => e.unconfirmed === true && e.message === app.DICT.en['write.unknown'], name);
    assert.equal(posts, 1, `${name}: sent once`);
  }
  answer = json('{"error":"the card changed","rule":"version"}', 409);
  await assert.rejects(send(), (e: Error & { status?: number; rule?: string }) => e.status === 409 && e.rule === 'version' && e.message === 'the card changed', 'the board\'s own refusal is unchanged');
  answer = html(403);
  await assert.rejects(send(), { message: 'HTTP 403' });
  answer = json('{"id":"beta.t-a","version":2}');
  assert.deepEqual(await send(), { id: 'beta.t-a', version: 2 });
});

test('the rules for an answer to a write are pure, in one module that the board page and /asks share', () => {
  assert.deepEqual(importsOf('write-replies.js'), []);
  assert.doesNotMatch(read('write-replies.js'), /\b(?:document|window|fetch|localStorage|FormData)\b|\blet\b(?! at\b)|\bawait\b/);
  for (const page of ['index.html', 'asks.html']) assert.ok(moduleScripts(page).flatMap(moduleGraph).includes('write-replies.js'), page);
  for (const f of SCRIPTS.filter((x) => x !== 'write-replies.js')) assert.doesNotMatch(read(f), /(?:function|const) shows(?:[A-Z]\w*)?\b/, f);
});

// Real case: the card panel's one file read the board, kept drafts and drew the log and the handoff, so a change to a badge sat
// next to the code that saves an edit.
test('the activity log and the handoff only draw what they are given; an edit form in conflict does not draw the panel', async () => {
  for (const f of ['app-activity.js', 'app-handoff.js']) {
    assert.doesNotMatch(read(f), /\b(?:document|window|fetch|localStorage|await)\b/, f);
    for (const d of ['app-session.js', 'app-drafts.js', 'app-conflicts.js', 'app-panel.js']) assert.ok(!moduleGraph(f).includes(d), `${f} reaches ${d}`);
  }
  assert.ok(!moduleGraph('app-conflicts.js').includes('app-panel.js'));

  const app = await loadUi(pageGlobals('/?lang=en'));
  const card = { id: 'beta.t-a', summary: 'Parser <done>.', summary_by: 'claude--alex', summary_at: '' };
  const cardRead = { work_summary: { present: false, coverage: { commit: { status: 'absent' }, review: { status: 'absent' }, decision: { status: 'absent' } }, stale_reasons: [] } };
  const alone = '<section class="qv-sec handoff-summary" data-qv="worksum"><h3>Handoff summary</h3><div class="summary-text">Parser &lt;done&gt;.</div><div class="ho-by">claude via alex</div></section>';
  assert.equal(app.handoffHtml(card, undefined), alone, 'before the read is in: the summary alone');
  assert.ok(app.handoffHtml(card, cardRead).includes(app.DICT.en['ho.none']));
  assert.equal(app.HANDOFFS.size, 0, 'nothing is kept by drawing');
  app.HANDOFFS.set(card.id, cardRead);
  assert.equal(app.handoffHtml(card, undefined), alone, 'only the read it is given counts');

  assert.equal(app.evidenceHtml(null), '');
  const html = app.evidenceHtml({ ci_sha: '0123456789abcdef', summary: 'ran <all>', recorded_by: 'codex--mina', checks: [{ name: 'e2e', status: 'fail', detail: '<b>1</b>' }],
    artifacts: [{ label: 'log', url: 'https://ci.example/log?a=1&b=2' }, { label: 'bad', url: 'javascript:alert(1)' }] });
  assert.match(html, /data-status="fail">e2e: [^<]+ \(&lt;b&gt;1&lt;\/b&gt;\)<\/span>/);
  assert.match(html, /<a class="chip" href="https:\/\/ci\.example\/log\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">log<\/a>/);
  assert.match(html, / 0123456789<\/span>.*ran &lt;all&gt;.*codex via mina/s);
  assert.ok(!html.includes('javascript:') && !html.includes('bad'), 'an unsafe link is left out');
});

test('every write of the board page goes through write(), which checks the answer', () => {
  assert.doesNotMatch(appSource, /\bapi\((?:`[^`]*`|'[^']*'),/);
  assert.ok((appSource.match(/\bawait write\(/g) ?? []).length >= 15);
});
