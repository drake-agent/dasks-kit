// A board file that is there but cannot be read (EIO, too many open files, a sqlite read error): no write may take it for an empty one
// and store it anew, and no reader may show it as one.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { boardText, commitFiles, HttpError } from '../src/lib/write-commit.ts';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { allFiles, closeSqliteBoard, importFromDisk, openSqliteBoard, sqliteBoard } from '../src/lib/board-sqlite.ts';
import { CaptainChat, CaptainLease } from '../src/lib/captain.ts';
import { readActivity } from '../src/lib/collab.ts';
import { Fleet } from '../src/lib/fleet.ts';
import { addIdea, MAX_IDEAS } from '../src/lib/idea-store.ts';
import { addLesson, MAX_LESSONS } from '../src/lib/lessons.ts';
import { loadBoard } from '../src/lib/load.ts';
import { postMessage, readMessages, waitMessages } from '../src/lib/messages.ts';
import { appendReviewRun } from '../src/lib/review-runs.ts';
import { cursorFile, moveCursor, readCursor } from '../src/lib/start.ts';
import { readSummary } from '../src/lib/summary.ts';
import { writeView } from '../src/lib/views.ts';
import { createTaskOrIdea, readTask, updateTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';
import { serve } from './state-support.ts';

const A = 'beta.t-a', BIG = 'beta.t-big', ME = 'codex@desktop', AT = '2026-10-10T10:00:00+09:00';
const PR = (n: number) => `https://github.com/acme/app/pull/${n}`, CTX = { what: 'a', why: 'b', do: 'c', rec: 'd', after: 'e' };
const lines = (...rows: object[]) => rows.map((r) => JSON.stringify(r) + '\n').join('');
const acts = lines({ at: AT, actor: ME, action: 'create' }, { at: AT, actor: ME, action: 'note', note: 'the first reason' });
const notes = (n: number) => Array.from({ length: n }, (_, i) => `- 2026-10-10 10:00 helper: ${'n'.repeat(180)} ${i}`).join('\n');
const item = { added_by: ME, added_at: AT, version: 1, updated: AT, updated_by: ME };
/** Files as a board has them after some months: lists that are full, with an archive each. */
const STORED: Record<string, string> = {
  'data/activity/beta/t-a.jsonl': acts, 'data/activity/ideas/beta.jsonl': acts, 'data/activity/views/beta.jsonl': acts,
  'data/ideas/beta.json': JSON.stringify({ version: 1, ideas: Array.from({ length: MAX_IDEAS }, (_, i) => ({ ...item, id: `beta.i-n${i}`, title: `n${i}`, note: '', source: '', status: 'dropped' })) }),
  'data/ideas/archive/beta.jsonl': lines({ id: 'beta.i-gone', title: 'Gone' }),
  'data/lessons/beta.json': JSON.stringify({ version: 1, lessons: Array.from({ length: MAX_LESSONS }, (_, i) => ({ ...item, id: `beta.l-n${i}`, text: `n${i}`, files: [], task: '', status: 'retired' })) }),
  'data/lessons/archive/beta.jsonl': lines({ id: 'beta.l-gone', text: 'gone' }),
  'data/notes/beta/t-big.md': `# ${BIG}: older notes\n- the oldest note\n`,
  'data/views/beta.json': JSON.stringify({ title: 'Beta', structure: 'threads', widgets: [{ type: 'apps' }], version: 4 }),
  // The card's first PR is only in this log: its history was cut off.
  'data/pr-links/beta/t-a.json': JSON.stringify({ v: 2, card: A, whole: true, links: [{ version: 1, pr: PR(1) }, { version: 3, pr: PR(2) }], heads: [] }),
};
const STORES = ['git', 'sqlite'] as const;
function board(mode: typeof STORES[number]) {
  const b = tempRepo([task({ id: A, status: 'doing', version: '3', pr: PR(2), pr_summary: 'x' }), task({ id: BIG, status: 'doing', body: `\n## Context\nx\n\n## Notes\n${notes(150)}\n` })]), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-unread-'));
  for (const [rel, text] of Object.entries(STORED)) { const at = path.join(b.root, rel); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); }
  const git = (...a: string[]) => execFileSync('git', ['-C', b.root, ...a], { encoding: 'utf8' }).trim();
  git('add', '-A'); git('commit', '-q', '--amend', '--no-edit');
  if (mode === 'sqlite') {
    openSqliteBoard(b.root, path.join(dir, 'board.db'), { create: true });
    importFromDisk(git('ls-files', 'data').split('\n').map((rel) => ({ rel, content: fs.readFileSync(path.join(b.root, rel)) })), { branch: 'main', head: git('rev-parse', 'HEAD') });
    setBoardBackend('sqlite');
  }
  const all = () => (mode === 'sqlite' ? Object.fromEntries([...allFiles()].map(([rel, c]) => [rel, c.toString()])) : { head: git('rev-parse', 'HEAD'), status: git('status', '--porcelain', '--', 'data') });
  return { ...b, all, done: () => { setBoardBackend('git'); closeSqliteBoard(); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
/** Runs `run` while the n-th read of this board file fails; says whether there was one. */
function failing(t: TestContext, mode: typeof STORES[number], root: string, rel: string, nth: number, run: () => void): boolean {
  let n = 0;
  const fails = () => ++n === nth;
  if (mode === 'sqlite') {
    const { q } = sqliteBoard()!, real = q.row.get;
    q.row.get = function (this: unknown, ...a: unknown[]) { if (a[0] === rel && fails()) throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' }); return Reflect.apply(real, q.row, a); } as typeof real;
    try { run(); } finally { q.row.get = real; }
  } else {
    const at = path.join(root, rel), real = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real>) => { if (String(a[0]) === at && fails()) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); return real(...a); });
    try { run(); } finally { mock.mock.restore(); }
  }
  return n >= nth;
}
const kept = (text: string) => (now: string) => text.trim().split('\n').every((l) => now.includes(l));

// Real case: one EIO while a card was edited, and its whole history was gone; the edit answered 200.
const WRITES: [what: string, rel: string, write: (root: string, n: number) => unknown, isKept: (now: string) => boolean][] = [
  ['a note on a card', 'data/activity/beta/t-a.jsonl', (root, n) => updateTask(root, A, {}, ME, { appendNote: `note ${n}` }), kept(acts)],
  ['an idea', 'data/activity/ideas/beta.jsonl', (root, n) => addIdea(root, 'beta', { title: `idea ${n}` }, ME), kept(acts)],
  ['an idea that moves an old one to the archive', 'data/ideas/archive/beta.jsonl', (root, n) => addIdea(root, 'beta', { title: `idea ${n}` }, ME), kept(STORED['data/ideas/archive/beta.jsonl'])],
  ['a lesson that moves an old one to the archive', 'data/lessons/archive/beta.jsonl', (root, n) => addLesson(root, 'beta', { text: `a lesson ${n}` }, ME), kept(STORED['data/lessons/archive/beta.jsonl'])],
  ['a note that moves older ones to the archive', 'data/notes/beta/t-big.md', (root, n) => updateTask(root, BIG, {}, ME, { appendNote: `${'x'.repeat(900)} ${n}` }), (now) => now.includes('the oldest note')],
  ['a page of a project: its log', 'data/activity/views/beta.jsonl', (root, n) => writeView(root, 'beta', { title: `T${n}`, widgets: [{ type: 'apps' }] }, ME), kept(acts)],
  ['a page of a project: its layout, which the write does not name', 'data/views/beta.json', (root, n) => writeView(root, 'beta', { title: `T${n}`, widgets: [{ type: 'apps' }] }, ME), (now) => JSON.parse(now).structure === 'threads' && JSON.parse(now).version > 4],
  ['another PR on a card', 'data/pr-links/beta/t-a.json', (root, n) => updateTask(root, A, { pr: PR(n + 2), pr_summary: 'y' }, ME, { context: CTX }), (now) => now.includes(`"${PR(1)}"`)],
];
for (const mode of STORES) for (const [what, rel, write, isKept] of WRITES) test(`${mode}: ${what} keeps what is stored, whichever read of it fails`, (t) => {
  const b = board(mode); let refused = 0;
  try {
    for (let n = 1; n < 20; n++) {
      const before = b.all(); let error: unknown;
      const wasRead = failing(t, mode, b.root, rel, n, () => { try { write(b.root, n); } catch (e) { error = e; } });
      const isWritten = !isDeepStrictEqual(b.all(), before);
      if (!isWritten) refused++;
      // A page is read once more to be the answer: that read may fail after the write.
      assert.ok(error ? !isWritten || rel === 'data/views/beta.json' : isWritten, `read ${n}: ${error ?? 'nothing was written'}`);
      if (!isWritten) write(b.root, n); // the next try goes through
      assert.ok(isKept(boardText(b.root, rel) || (n === 1 && !wasRead ? STORED[rel] : '')), `read ${n}: ${boardText(b.root, rel).slice(0, 300)}`);
      if (!wasRead) return assert.ok(refused > 0, 'it was read, and refused');
    }
    assert.fail('it never stops reading');
  } finally { b.done(); }
});

test('a file that is not there is empty; the 503 of any other names it; a review is stored without the count of a log nobody could read', (t) => {
  for (const mode of STORES) {
    const b = board(mode), rel = 'data/activity/beta/t-a.jsonl', unread = (e: unknown) => e instanceof HttpError && e.status === 503 && e.message.includes(rel);
    try {
      assert.deepEqual([boardText(b.root, 'data/activity/beta/t-none.jsonl'), readActivity(b.root, BIG)], ['', []]);
      failing(t, mode, b.root, rel, 1, () => assert.throws(() => readActivity(b.root, A), unread));
      const input = { head: 'a'.repeat(40), base: 'main', merge_base: '', tier: 'normal', verdict: 'open', open: 1, noted: 0 };
      failing(t, mode, b.root, rel, 1, () => appendReviewRun(b.root, A, { ...input, pass: 1 }, 'codex@laptop'));
      appendReviewRun(b.root, A, { ...input, pass: 2 }, 'codex@laptop');
      assert.deepEqual(boardText(b.root, 'data/review-runs/beta/t-a.jsonl').trim().split('\n').map((l) => JSON.parse(l)).map((r) => [r.card_version, r.activity_count]), [[3, undefined], [3, 2]]);
      commitFiles(b.root, [{ rel: 'data/activity/beta/t-new.jsonl', content: acts }], 'x');
    } finally { b.done(); }
  }
});

/** Runs `run` while each call of this node:fs function on this path fails, as a damaged disk block or too many open files make it. */
function unreadable(t: TestContext, how: 'readFileSync' | 'readdirSync', at: string, run: () => void): void {
  const real = fs[how] as (...a: unknown[]) => unknown, mock = t.mock.method(fs, how, (...a: unknown[]) => { if (String(a[0]) === at) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); return real(...a); });
  try { run(); } finally { mock.mock.restore(); }
}
const unread = (rel: string) => (e: unknown) => e instanceof HttpError && e.status === 503 && e.message.includes(`${rel} cannot be read right now (EIO)`);

// Real case: after one failed read the next message of a card was number 1 again, and whoever asked for those after 1 never saw it.
test('a card\'s messages: none is stored while the earlier ones cannot be read; the next has the next number; who waits is told', async (t) => {
  const { root, cleanup } = tempRepo(), rel = 'run/messages/beta/t-a.jsonl', at = path.join(root, rel), post = (text: string) => postMessage(root, A, { text, kind: 'fyi' }, ME).message.seq;
  try {
    assert.equal(post('first'), 1); const before = fs.readFileSync(at, 'utf8');
    unreadable(t, 'readFileSync', at, () => { assert.throws(() => post('lost'), unread(rel)); assert.throws(() => readMessages(root, A), unread(rel)); });
    assert.equal(fs.readFileSync(at, 'utf8'), before);
    fs.appendFileSync(at, '{"seq":2,"te'); // a crash while it was written
    assert.equal(post('second'), 2);
    assert.deepEqual(readMessages(root, A).filter((m) => m.seq > 1).map((m) => m.text), ['second']);
    const waits = waitMessages(root, A, { since: 2 }, 30, '', () => {}); waits.catch(() => {});
    let n = 0; const real = fs.readFileSync, mock = t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real>) => { if (String(a[0]) === at && ++n === 2) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return real(...a); });
    assert.equal(post('third'), 3, 'stored, though who waits could not read it'); mock.mock.restore();
    await assert.rejects(waits, unread(rel));
  } finally { cleanup(); }
});

test('the captain\'s chat and lease, the machines, a read cursor and the last summary: what could not be read is not written over', (t) => {
  const { root, cleanup } = tempRepo(), at = (name: string) => path.join(root, 'run', name), chat = () => new CaptainChat(root), lease = () => new CaptainLease(root);
  try {
    chat().post('user', 'one'); const held = lease().take('claude@a', 600, undefined);
    const beat = (machine: string, f = new Fleet(root)) => f.beat({ machine, harnesses: [], slots: 1, cards: [], version: '', enabled: true }, 'x@y'); beat('a'); beat('b');
    moveCursor(root, ME, { [A]: 3, [BIG]: 5 });
    const [c, l] = [chat(), lease()], said = t.mock.method(console, 'error', () => {});
    unreadable(t, 'readFileSync', at('captain-chat.jsonl'), () => { const started = chat(); for (const x of [c, started]) assert.throws(() => x.post('user', 'two'), unread('run/captain-chat.jsonl')); });
    assert.deepEqual([c.post('user', 'two').seq, chat().since(1).map((m) => m.text)], [2, ['two']]);
    unreadable(t, 'readFileSync', at('captain.json'), () => assert.throws(() => l.take('codex@b', 600, undefined), unread('run/captain.json')));
    assert.throws(() => l.take('codex@b', 600, undefined), (e) => e instanceof HttpError && e.status === 409); assert.equal(l.holds('claude@a', held.lease_id), true);
    l.release(held.lease_id); assert.equal(l.current(), null); assert.equal(lease().current(), null);
    let started!: Fleet; unreadable(t, 'readFileSync', at('fleet.json'), () => { started = new Fleet(root); beat('c', started); });
    assert.deepEqual(new Fleet(root).list(5).map((m) => m.machine), ['a', 'b']); beat('c', started);
    for (const f of [started, new Fleet(root)]) assert.deepEqual(f.list(5).map((m) => m.machine), ['a', 'b', 'c']);
    assert.ok(said.mock.calls.length >= 2, 'it is told');
    unreadable(t, 'readFileSync', cursorFile(root, ME), () => assert.throws(() => moveCursor(root, ME, { [A]: 4 }), (e) => e instanceof HttpError && e.status === 503));
    moveCursor(root, ME, { [A]: 4 }); assert.deepEqual(readCursor(root, ME), { [A]: 4, [BIG]: 5 });
    assert.equal(readSummary(root), null); fs.writeFileSync(at('summary.json'), '{"day":"2026-10-10","until":"x"}');
    unreadable(t, 'readFileSync', at('summary.json'), () => assert.throws(() => readSummary(root), unread('run/summary.json')));
  } finally { cleanup(); }
});

// Real case: a folder that could not be listed for a moment had no cards: a second card of the same name was filed past the limit.
test('a folder or card that cannot be read is no empty folder and no missing card to a write, and no board to show', (t) => {
  const { root, cleanup } = tempRepo([task({ id: A, title: 'Add the login page' })]), dir = path.join(root, 'data/tasks/beta'), file = path.join(dir, 't-a.md');
  const create = (title: string) => createTaskOrIdea(root, { goal: 'beta', title }, ME, new Date(), { intake: { todo_limit: 1, goal_limits: {}, exempt_actors: [], dup_check: true } });
  const before = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  try {
    for (const [how, at, rel] of [['readdirSync', dir, 'data/tasks/beta'], ['readFileSync', file, 'data/tasks/beta/t-a.md']] as const) unreadable(t, how, at, () => {
      for (const title of ['add the  Login page', 'Another']) assert.throws(() => create(title), unread(rel), `${how} ${title}`);
    });
    unreadable(t, 'readdirSync', dir, () => assert.throws(() => loadBoard(root), unread('data/tasks/beta')));
    unreadable(t, 'readdirSync', path.join(root, 'data/goals'), () => assert.throws(() => create('Another'), unread('data/goals')));
    unreadable(t, 'readFileSync', file, () => { assert.throws(() => readTask(root, A), unread('data/tasks/beta/t-a.md')); assert.throws(() => updateTask(root, A, { title: 'x' }, ME), unread('data/tasks/beta/t-a.md')); });
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }), before, 'nothing was written');
    assert.throws(() => create('add the  Login page'), (e) => e instanceof HttpError && e.status === 409);
    assert.throws(() => readTask(root, 'beta.t-none'), (e) => e instanceof HttpError && e.status === 404);
    fs.rmSync(dir, { recursive: true }); assert.deepEqual(loadBoard(root).tasks, [], 'no folder, no cards');
  } finally { cleanup(); }
});

// Real case: a damaged disk block under one card's log. A folder in its place fails to be read for whoever runs this test.
test('server: one card\'s log that cannot be read stops what is about that card alone, and is never shown as no history', async () => {
  const ASKS = 'beta.t-asks', STALLED = 'beta.t-stalled', DONE = 'beta.t-done', FINE = 'beta.t-fine', hour = (n: number) => new Date(Date.now() - n * 3600_000).toISOString();
  const { root, cleanup } = tempRepo([task({ id: ASKS, status: 'doing' }), task({ id: STALLED, status: 'doing', claimed_by: ME, claimed_at: hour(30), stage: 'building', stage_at: hour(30) }), task({ id: DONE, status: 'done', updated: hour(1) }), task({ id: FINE, status: 'doing', claimed_by: ME, claimed_at: hour(30) })]);
  const s = await serve(root), get = async (route: string) => { const r = await fetch(s.url + route, { headers: { 'X-Dasks-Actor': 'x@y' } }); return { status: r.status, json: await r.json() }; };
  const said = (id: string) => new RegExp(`data/activity/beta/${id.slice(5)}\\.jsonl cannot be read right now \\(EISDIR\\)`);
  try {
    const ask = { state: 'needs-user', note: 'n', evidence: [], job: 'j', ask: { kind: 'taste', wants: 'a colour', options: [{ key: 'A', text: 'Red', effect: 'proceed' }, { key: 'B', text: 'Blue', effect: 'proceed' }], rec: { key: 'A', why: 'it is warm' } } };
    const asked = await s.post(`/api/tasks/${ASKS}/outcome`, ask, 'job-runner'); assert.equal(asked.status, 200, await asked.text());
    assert.equal((await get('/api/asks')).json.count, 1);
    for (const id of [ASKS, STALLED, DONE]) { const at = path.join(root, `data/activity/beta/${id.slice(5)}.jsonl`); fs.rmSync(at, { force: true }); fs.mkdirSync(at, { recursive: true }); }
    const note = await s.post(`/api/tasks/${FINE}`, { note: 'another card is written as ever' }, ME); assert.equal(note.status, 200, await note.text());

    const { status, json } = await get('/api/board'), card = (id: string) => json.tasks.find((c: { id: string }) => c.id === id);
    assert.deepEqual([status, json.tasks.length], [200, 4]);
    assert.ok(card(ASKS).user_ask, 'its question may still be open');
    assert.ok(card(STALLED).stage_stall_min > 0); assert.equal('holder_seen' in card(STALLED), false); assert.equal('done_at' in card(DONE), false);
    for (const id of [ASKS, STALLED, DONE]) {
      const read = await get(`/api/tasks/${id}`), write = await s.post(`/api/tasks/${id}`, { note: 'x' }, ME);
      assert.equal(read.status, 503); assert.match(read.json.error, said(id));
      assert.equal(write.status, 503); assert.match((await write.json()).error, said(id));
    }
    const asks = (await get('/api/asks')).json;
    assert.deepEqual([asks.count, asks.unavailable.length], [0, 1]); assert.match(asks.unavailable[0].error, said(ASKS));
    const dead = await get('/api/claims/dead?hours=6'); assert.equal(dead.status, 503); assert.match(dead.json.error, said(STALLED));
    assert.equal((await get(`/api/tasks/${FINE}`)).status, 200);
  } finally { await s.stop(); cleanup(); }
});

// Real case: `expected_version: [7]` went through as 7.
test('expected_version is a number or a string of digits, on every route that takes one', async () => {
  const { root, cleanup } = tempRepo([task({ id: A, version: '7' })]), s = await serve(root);
  const { versionOf } = await import('../src/lib/bodies.ts');
  try {
    assert.deepEqual([7, '7', 0, undefined, null, ''].map(versionOf), [7, 7, 0, undefined, undefined, undefined]);
    const bad = [[7], ['7'], [[7]], { toString: '7' }, true, -1, 1.5, ' 7', '7.0', '-1'];
    for (const v of bad) {
      assert.throws(() => versionOf(v), (e) => e instanceof HttpError && e.status === 400, JSON.stringify(v));
      for (const [route, body] of [[`/api/tasks/${A}`, { note: 'x' }], [`/api/tasks/${A}/claim`, {}], ['/api/views/beta', { widgets: [{ type: 'apps' }] }]] as const) assert.equal((await s.post(route, { ...body, expected_version: v }, ME)).status, 400, `${route} ${JSON.stringify(v)}`);
    }
    assert.equal((await s.post(`/api/tasks/${A}`, { note: 'x', expected_version: '7' }, ME)).status, 200);
  } finally { await s.stop(); cleanup(); }
});

// Real case: the look whether a card's id is taken failed once, and a new card of the same title took the place of the old one, with its PR
// and its owner.
for (const id of ['', 'beta.t-taken']) test(`a new card ${id ? 'with an id of its own' : 'of the same title'}: none is made while nobody can say whether the id is taken`, (t) => {
  const old = task({ id: 'beta.t-taken', title: 'Taken', pr: PR(1), owner: 'ann' }), { root, cleanup } = tempRepo([old]), at = path.join(root, 'data/tasks/beta/t-taken.md');
  try {
    const before = fs.readFileSync(at, 'utf8'), make = () => createTaskOrIdea(root, { goal: 'beta', title: 'Taken', body: 'new', ...(id ? { id } : {}) }, ME, new Date(), { exempt: [ME] });
    const stat = fs.statSync, exists = fs.existsSync;
    const mocks = [t.mock.method(fs, 'existsSync', (p: fs.PathLike) => String(p) !== at && exists(p)),
      t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...o: []) => { if (String(p) === at) throw Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' }); return stat(p, ...o); }) as typeof stat)];
    try { assert.throws(make, unread('data/tasks/beta/t-taken.md')); } finally { for (const m of mocks) m.mock.restore(); }
    assert.equal(fs.readFileSync(at, 'utf8'), before);
    if (id) assert.throws(make, /already exists/); else assert.equal((make() as { id: string }).id, 'beta.t-taken-2');
    assert.equal(fs.readFileSync(at, 'utf8'), before);
  } finally { cleanup(); }
});
