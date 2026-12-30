// The read speedups (docs/api.md "Reply cache"): GET /api/board and the whole-list GET /api/tasks share one reply cache
// keyed by everything the reply reads, so a hands-off flip, a write or a reload is never answered with an older reply or
// a stale 304. Large replies are gzipped off the main thread; slow API requests are logged without query values. And the
// pure helpers the speedups lean on give what they replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import YAML from 'yaml';
import { task, tempRepo } from './helpers.ts';
import { serve, until } from './state-support.ts';
import { benchTasks } from '../scripts/bench-board.ts';
import { localeOrder } from '../src/lib/schema.ts';
import { followUpsEdit, withFollowUps } from '../src/lib/runner-pr-body.ts';
import { parseFlatYaml } from '../src/lib/load.ts';
import { serializeTask } from '../src/lib/write.ts';

const PR = 'https://github.com/example/proj/pull/7';
const get = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((ok, no) => {
  http.get(url, { headers }, (res) => { const c: Buffer[] = []; res.on('data', (d) => c.push(d)); res.on('end', () => ok({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(c) })); }).on('error', no);
});
const json = (r: { headers: http.IncomingHttpHeaders; body: Buffer }) => JSON.parse((r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.body) : r.body).toString('utf8'));

test('hands-off flip: the cached /api/tasks and /api/board answer it at once, and an old ETag gets no 304', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-rev', status: 'review', pr: PR } as any), task({ id: 'beta.t-todo' })]);
  const s = await serve(root);
  const cfg = path.join(root, 'test-config.json');
  const set = (on: boolean) => fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), hands_off: { enabled: on } }));
  const asks = (list: any[]) => list.filter((t) => t.decision_request).map((t) => t.id);
  try {
    for (const gz of [{}, { 'Accept-Encoding': 'gzip' }] as Record<string, string>[]) {
      set(false);
      const off = await get(`${s.url}/api/tasks`, gz);
      assert.deepEqual(asks(json(off)), ['beta.t-rev'], 'off: the review card asks');
      assert.deepEqual(asks(json(await get(`${s.url}/api/tasks`, gz))), ['beta.t-rev'], 'off again: the cached reply');
      assert.deepEqual(asks(json(await get(`${s.url}/api/board`, gz)).tasks), ['beta.t-rev']);
      set(true);
      const on = await get(`${s.url}/api/tasks`, { ...gz, 'If-None-Match': String(off.headers.etag) });
      assert.equal(on.status, 200, 'the ETag from before the flip is not current');
      assert.notEqual(on.headers.etag, off.headers.etag);
      assert.deepEqual(asks(json(on)), [], 'on: a review card asks nothing');
      const board = json(await get(`${s.url}/api/board`, gz));
      assert.equal(board.hands_off, true);
      assert.deepEqual(asks(board.tasks), []);
      assert.deepEqual(asks(json(await get(`${s.url}/api/tasks?status=review&fields=id,decision_request`, gz))), [], 'a filtered list too');
      set(false);
      assert.deepEqual(asks(json(await get(`${s.url}/api/tasks`, gz))), ['beta.t-rev'], 'off: back at once');
      assert.equal(json(await get(`${s.url}/api/board`, gz)).hands_off, false);
    }
  } finally { await s.stop(); cleanup(); }
});

test('a write shows on the next whole-list read, every query and the board; an unchanged board answers 304', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one', title: 'One' }), task({ id: 'gamma.t-two', title: 'Two' })]);
  const s = await serve(root);
  try {
    const queries = ['', '?status=open&fields=slim', '?goal=beta', '?limit=1', '?limit=1&cursor=beta.t-one'];
    const title = async (q: string) => (json(await get(`${s.url}/api/tasks${q}`, { 'Accept-Encoding': 'gzip' })) as any[]).find((t) => t.id === 'beta.t-one')?.title;
    for (const q of queries.slice(0, 4)) assert.equal(await title(q), 'One', q);
    const tag = String((await get(`${s.url}/api/tasks`)).headers.etag);
    assert.equal((await get(`${s.url}/api/tasks`, { 'If-None-Match': tag })).status, 304);
    const w = await s.post('/api/tasks/beta.t-one', { title: 'One, renamed' });
    assert.equal(w.status, 200, await w.text());
    for (const q of queries.slice(0, 4)) assert.equal(await title(q), 'One, renamed', q);
    assert.equal((await get(`${s.url}/api/tasks`, { 'If-None-Match': tag })).status, 200, 'the write moved the tag');
    assert.equal(json(await get(`${s.url}/api/board`)).tasks.find((t: any) => t.id === 'beta.t-one').title, 'One, renamed');
    // a hand edit committed by another process (git mode): the watcher reload reaches the cached list
    const file = path.join(root, 'data/tasks/gamma/t-two.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('title: Two', 'title: Two by hand'));
    await until(async () => (json(await get(`${s.url}/api/tasks`)) as any[]).find((t) => t.id === 'gamma.t-two').title === 'Two by hand');
  } finally { await s.stop(); cleanup(); }
});

test('/api/tasks: a gzip held past a write is never sent older than that write', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one', title: 'One' })]);
  // the gzip of a cached reply waits this long, so the write below lands while it runs
  const s = await serve(root, { DASKS_TEST_BOARD_GZIP_DELAY_MS: '3000' });
  try {
    await get(`${s.url}/api/tasks`); // the plain reply is cached; its gzip is not made yet
    let heldAt = 0;
    const held = get(`${s.url}/api/tasks`, { 'Accept-Encoding': 'gzip' }).then((r) => { heldAt = Date.now(); return r; });
    await new Promise((r) => setTimeout(r, 200));
    const w = await s.post('/api/tasks/beta.t-one', { title: 'One, renamed' });
    assert.equal(w.status, 200, await w.text());
    const wroteAt = Date.now();
    const late = await held;
    assert.ok(heldAt > wroteAt, 'the held reply was sent after the write finished');
    assert.equal((json(late) as any[])[0].title, 'One, renamed', 'so it carries the write');
  } finally { await s.stop(); cleanup(); }
});

test('/api/tasks under a stream of writes during its gzip: the reply sent is never older than a write finished before it', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one', title: 'v0' })]);
  const s = await serve(root, { DASKS_TEST_BOARD_GZIP_DELAY_MS: '600' });
  try {
    await get(`${s.url}/api/tasks`);
    const done: { title: string; at: number }[] = [];
    let heldAt = 0;
    const held = get(`${s.url}/api/tasks`, { 'Accept-Encoding': 'gzip' }).then((r) => { heldAt = Date.now(); return r; });
    // writes keep landing while each gzip runs, until the reply is out (retries, then the plain fallback)
    for (let i = 1; !heldAt && i < 60; i++) {
      const w = await s.post('/api/tasks/beta.t-one', { title: `v${i}` });
      assert.equal(w.status, 200, await w.text());
      done.push({ title: `v${i}`, at: Date.now() });
      await new Promise((r) => setTimeout(r, 150));
    }
    const late = await held;
    const sent = Number(String((json(late) as any[])[0].title).slice(1));
    const newestBefore = Math.max(0, ...done.filter((d) => d.at < heldAt).map((d) => Number(d.title.slice(1))));
    assert.ok(sent >= newestBefore, `the reply carries v${sent}, but v${newestBefore} was written before it was sent`);
  } finally { await s.stop(); cleanup(); }
});

test('a filtered whole list after a write builds only its own cards (review pass 1)', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one' }), task({ id: 'gamma.t-two', status: 'review', pr: PR } as any)]);
  const s = await serve(root);
  try {
    const w = await s.post('/api/tasks/beta.t-one', { title: 'renamed' });
    assert.equal(w.status, 200, await w.text());
    const parses = async () => (await (await fetch(`${s.url}/api/health`)).json()).reload.task_parses;
    const before = await parses();
    const list = json(await get(`${s.url}/api/tasks?goal=gamma`)) as any[];
    assert.deepEqual(list.map((t) => t.id), ['gamma.t-two']);
    assert.ok(list[0].decision_request, 'the served card as before');
    assert.equal(await parses(), before, 'a read parses no card');
    assert.equal((json(await get(`${s.url}/api/tasks?goal=beta`)) as any[])[0].title, 'renamed');
  } finally { await s.stop(); cleanup(); }
});

test('large replies (gzipped off the main thread) unzip to the plain reply; small ones stay in place', async () => {
  const { root, cleanup } = tempRepo(benchTasks(150, new Date()).map((t) => ({ ...t, goal: 'beta', id: t.id.replace(/^[a-z]+\./, 'beta.'), milestone: 'beta.m1', file: t.file.replace(/tasks\/[a-z]+\//, 'tasks/beta/'), depends_on: '' })));
  const s = await serve(root);
  try {
    for (const route of ['/api/tasks?limit=1000', '/api/stuck', '/api/tasks', '/api/board']) {
      const plain = await get(s.url + route);
      const gz = await get(s.url + route, { 'Accept-Encoding': 'gzip' });
      assert.equal(plain.status, 200, route);
      assert.ok(plain.body.length >= 64 * 1024 || route === '/api/stuck', `${route} is a large reply (${plain.body.length} B)`);
      assert.equal(gz.headers['content-encoding'], 'gzip', route);
      assert.equal(gz.headers.vary, 'Accept-Encoding', route);
      const a = JSON.parse(plain.body.toString('utf8')), b = json(gz);
      if (route === '/api/stuck' || route === '/api/board') { delete a.now; delete b.now; delete a.stuck; delete b.stuck; delete a.items; delete b.items; delete a.top; delete b.top; }
      assert.deepEqual(b, a, route);
      const head = await new Promise<http.IncomingMessage>((ok, no) => http.request(s.url + route, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } }, ok).on('error', no).end());
      assert.equal(head.statusCode, 200, `HEAD ${route}`);
    }
  } finally { await s.stop(); cleanup(); }
});

test('slow API requests are logged with method, path, status and ms; never a query value, a body or a long poll', async () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one' })]);
  const s = await serve(root, { DASKS_SLOW_REQUEST_MS: '0' }); // every request counts as slow here
  try {
    await get(`${s.url}/api/tasks?owner=secret-query-value`);
    const w = await s.post('/api/tasks/beta.t-one', { note: 'secret-body-value' });
    assert.equal(w.status, 200, await w.text());
    await get(`${s.url}/api/tasks/beta.t-one/messages/wait?since=0&timeout=1`);
    await get(`${s.url}/`);
    await until(() => /slow request: \S+ POST \/api\/tasks\/beta\.t-one 200 \d+ ms/.test(s.logs()));
    const lines = s.logs().split('\n').filter((l) => l.startsWith('slow request: '));
    assert.ok(lines.some((l) => /^slow request: \d{4}-\d\d-\d\dT[\d:.]+Z GET \/api\/tasks 200 \d+ ms$/.test(l)), lines.join('\n'));
    assert.ok(!s.logs().includes('secret-query-value') && !s.logs().includes('secret-body-value'), 'no query value, no body');
    assert.ok(!lines.some((l) => l.includes('/messages/wait')), 'a long poll is never slow');
    assert.ok(!lines.some((l) => / \/ /.test(l)), 'only API requests');
  } finally { await s.stop(); cleanup(); }
});

test('localeOrder sorts as localeCompare does', () => {
  const words = ['beta.t-a', 'beta.t-b', 'alpha.t-z', 'Beta', 'b', 'a-b', 'ab', 'a.b', 'é', 'e', 'z', '10', '9', 'p1', 'p0', '', '2026-12-01T00:00:00Z', '2026-11-30T23:59:59Z'];
  assert.deepEqual([...words].sort(localeOrder), [...words].sort((a, b) => a.localeCompare(b)));
});

test('followUpsEdit: null when the PR already lists exactly these follow-ups (no edit call), else the new body', () => {
  const body = withFollowUps('Intro\n', ['R1 [P3] a']);
  assert.equal(followUpsEdit(body, ['R1 [P3] a']), null);
  assert.equal(followUpsEdit(`${body}\n`, ['R1 [P3] a']), null, 'gh prints the body with a newline');
  assert.equal(followUpsEdit(body, ['R1 [P3] a', 'R2 [P3] b']), withFollowUps(body, ['R1 [P3] a', 'R2 [P3] b']));
  assert.equal(followUpsEdit('Intro\n', ['R1 [P3] a']), body);
});

test('parseFlatYaml answers only what YAML.parse answers (or leaves the text to it)', () => {
  // every card of a synthetic board, as written: the fast path takes them all, with YAML's answer
  for (const t of benchTasks(300, new Date('2026-10-01T00:00:00Z'))) {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(serializeTask(t))![1];
    const flat = parseFlatYaml(fm);
    assert.ok(flat, t.id);
    assert.deepEqual(flat, YAML.parse(fm), t.id);
  }
  // values YAML reads as something else, or that need the full parser: left to it
  for (const v of ['', '~', 'null', 'Null', 'TRUE', 'True', 'yes', '.5', '+.5', '1.0', '1e3', '0x1F', '0o17', '+1', '-1', '007', '.inf', '-.Inf', '.NaN',
    'a: b', 'a #b', '#c', '- x', '[a]', '{a: 1}', '&a', '*a', '!t', '|', '>', '%x', '@x', '`x', '"a\\nb"', "'it''s'", '"a', 'a:', '?', 'a\tb', 'a\u2028b'])
    for (const text of [`k: ${v}`]) {
      const flat = parseFlatYaml(text);
      let want: unknown; try { want = YAML.parse(text); } catch { want = 'throws'; }
      if (flat !== null) assert.deepEqual(flat, want, JSON.stringify(text));
    }
  // whitespace other than ASCII spaces at either end is part of the value (review pass 1): never trimmed away
  for (const v of ['\u3000"quoted"', 'a\u3000', '\u00a0a', 'a\u2003', '\u205fx']) {
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(serializeTask(task({ result: v })))![1];
    assert.equal(YAML.parse(fm).result, v, JSON.stringify(v));
    assert.equal((parseFlatYaml(fm) ?? YAML.parse(fm)).result, v, JSON.stringify(v));
  }
  // a long run of spaces inside a value (review pass 2): kept as YAML keeps it
  const spaced = `a${' '.repeat(5000)}b`;
  assert.deepEqual(parseFlatYaml(`k:   ${spaced}   `), { k: spaced });
  for (const text of ['k: 1\nk: 2', 'null: x', '1: x', '__proto__: x', 'k: v\n  more', 'k:\n  - a', 'k: v\r', '# c\nk: v', 'k: v\n\nj: w', 'k:v']) assert.equal(parseFlatYaml(text), null, JSON.stringify(text));
  // a deterministic sweep of short tricky values in every form a value line takes
  const atoms = ['a', '0', '1', '.', '-', '+', ':', ' ', '#', '"', "'", '\\', '[', '{', ',', '&', '*', '!', '|', '>', '%', '@', '?', 'e', 'x', 'o', 'true', 'null', '~', 'inf', 'ü', '\u4e2d'];
  let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 20000; i++) {
    let v = ''; for (let j = Math.floor(rnd() * 5); j > 0; j--) v += atoms[Math.floor(rnd() * atoms.length)];
    for (const text of [`k: ${v}`, `k: "${v}"`, `k: '${v}'`, `${v}: x`, YAML.stringify({ k: v }, { lineWidth: 0 }).replace(/\n$/, '')]) {
      const flat = parseFlatYaml(text);
      if (flat === null) continue;
      assert.deepEqual(flat, YAML.parse(text), JSON.stringify(text));
    }
  }
});
