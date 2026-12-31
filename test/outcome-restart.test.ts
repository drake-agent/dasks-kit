// What a restart costs: the facts of the stored outcomes are kept beside the board, and used again only for an outcome that is provably
// the same; everything else about that file is a loss of time, never of truth.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard, commit, importFromDisk, openSqliteBoard } from '../src/lib/board-sqlite.ts';
import type * as History from '../src/lib/outcome-history.ts';
import { ledgerRel, type OutcomeRecord } from '../src/lib/outcome-history.ts';
import { HttpError } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';
import { serve, until } from './state-support.ts';

const A = 'beta.t-a', B = 'beta.t-b', N = 60;
const text = (id: string, job: string, o: Partial<OutcomeRecord> = {}) => JSON.stringify({ id, job, actor: 'a', at: '2026-01-01T00:00:00Z', version: 1, state: 'failed', note: 'a private note', evidence: [], ...o });
const damaged = (e: unknown) => e instanceof HttpError && e.status === 503 && /is damaged/.test(e.message);
let starts = 0;
/** The module as a new process has it: nothing in memory. */
const restart = async (root: string): Promise<typeof History> => {
  const h = await import(`../src/lib/outcome-history.ts?start=${++starts}`) as typeof History;
  h.serveOutcomes(root);
  return h;
};
/** Counts, while `run` runs: outcome files read, looked at (stat), and texts parsed as an outcome. */
async function costs(t: TestContext, run: () => unknown) {
  const n = { read: 0, stat: 0, parsed: 0 }, real = { read: fs.readFileSync, stat: fs.statSync, parse: JSON.parse };
  const ours = (f: unknown) => String(f).includes(`${path.sep}outcomes${path.sep}`);
  const mocks = [
    t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real.read>) => { if (ours(a[0])) n.read++; return real.read(...a); }),
    t.mock.method(fs, 'statSync', ((...a: Parameters<typeof real.stat>) => { if (ours(a[0])) n.stat++; return real.stat(...a); }) as typeof fs.statSync),
    t.mock.method(JSON, 'parse', (s: string, r?: never) => { if (s.includes('"evidence"')) n.parsed++; return real.parse(s, r); }),
  ];
  try { await run(); } finally { for (const m of mocks) m.mock.restore(); }
  return n;
}
/** A board with N outcomes of other cards and one of A and B each, in either store; `put` and `drop` change it as another program does. */
function board(t: TestContext, mode: 'git' | 'sqlite') {
  const b = tempRepo([task({ id: A, status: 'doing' }), task({ id: B, status: 'doing' })]), { root } = b, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-restart-')), db = path.join(dir, 'board.db');
  const jobs: [string, string][] = [...Array.from({ length: N }, (_, i): [string, string] => [`beta.t-old${i}`, `old-${i}`]), [A, 'a-1'], [B, 'b-1']];
  const now = Date.now; t.mock.method(Date, 'now', () => now() + 3_600_000); // everything here was written long ago
  const file = (job: string) => path.join(root, ledgerRel(job));
  const head = (...how: string[]) => execFileSync('git', ['-C', root, 'rev-parse', ...how, 'HEAD'], { encoding: 'utf8' }).trim();
  const raw = (sql: string, ...a: (string | Buffer)[]) => { const other = new DatabaseSync(db); try { other.prepare(sql).run(...a); } finally { other.close(); } };
  const open = () => { if (mode === 'sqlite') { openSqliteBoard(root, db); setBoardBackend('sqlite'); } };
  if (mode === 'git') { fs.mkdirSync(path.dirname(file('x')), { recursive: true }); for (const [id, job] of jobs) fs.writeFileSync(file(job), text(id, job)); } else {
    openSqliteBoard(root, db, { create: true });
    const tasks = execFileSync('git', ['-C', root, 'ls-files', 'data'], { encoding: 'utf8' }).trim().split('\n').map((rel) => ({ rel, content: fs.readFileSync(path.join(root, rel)) }));
    importFromDisk([...tasks, ...jobs.map(([id, job]) => ({ rel: ledgerRel(job), content: Buffer.from(text(id, job)) }))], { branch: head('--abbrev-ref'), head: head() });
    setBoardBackend('sqlite');
  }
  return {
    ...b, db, open, kept: path.join(root, 'run/outcome-facts.json'),
    put: (job: string, content: string) => { if (mode === 'sqlite') raw('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0) ON CONFLICT(rel) DO UPDATE SET content = excluded.content', ledgerRel(job), Buffer.from(content));
      else { const was = fs.statSync(file(job), { throwIfNoEntry: false }); fs.writeFileSync(file(job), content); if (was) fs.utimesSync(file(job), was.atime, was.mtime); } },
    drop: (job: string) => { if (mode === 'sqlite') raw('DELETE FROM files WHERE rel = ?', ledgerRel(job)); else fs.rmSync(file(job)); },
    stop: () => { if (mode === 'sqlite') { setBoardBackend('git'); closeSqliteBoard(); } },
    done: () => { setBoardBackend('git'); closeSqliteBoard(); fs.chmodSync(path.join(root, 'run'), 0o755); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
const jobsOf = (h: typeof History, root: string, id: string) => h.taskOutcomes(root, id).map((o) => o.job);

for (const mode of ['git', 'sqlite'] as const) {
  // Real case: the board restarts for an update, and the first card opened waited for every outcome ever stored to be read.
  test(`${mode}: a start after a clean one reads no outcome again as one, and what was written meanwhile only`, async (t) => {
    const b = board(t, mode);
    try {
      let h = await restart(b.root);
      const cold = await costs(t, () => h.outcomesReady(b.root));
      assert.deepEqual([cold.parsed, mode === 'git' ? cold.read : 0], [N + 2, mode === 'git' ? N + 2 : 0]);
      assert.equal(h.outcomesReady(b.root), null, 'nothing to wait for any more');
      assert.deepEqual([jobsOf(h, b.root, A), h.failedRuns(b.root, task({ id: A }))], [['a-1'], 1]);
      assert.equal(fs.statSync(b.kept).mode & 0o777, 0o600);
      assert.doesNotMatch(fs.readFileSync(b.kept, 'utf8'), /private note|evidence|actor/);

      b.stop(); b.open(); h = await restart(b.root);
      const warm = await costs(t, () => h.outcomesReady(b.root));
      assert.deepEqual([warm.parsed, warm.read, warm.stat > 0], [0, 0, mode === 'git']);
      assert.deepEqual(await costs(t, () => assert.deepEqual(jobsOf(h, b.root, A), ['a-1'])).then((c) => [c.parsed, c.stat]), [1, 0]);
      if (mode === 'git') assert.equal((await costs(t, () => h.failedRuns(b.root, task({ id: A })))).read, 0, 'a decision looks at every file, and reads none');

      // Stopped: one edited with its size and mtime as they were, one new, one deleted, one of another card now.
      b.stop();
      assert.equal(text(A, 'a-1').length, text(A, 'a-1', { version: 2 }).length);
      b.put('a-1', text(A, 'a-1', { version: 2 })); b.put('a-2', text(A, 'a-2')); b.drop('b-1'); b.put('old-1', text(B, 'old-1'));
      b.open(); h = await restart(b.root);
      assert.equal((await costs(t, () => h.outcomesReady(b.root))).parsed, 3);
      assert.deepEqual([h.taskOutcomes(b.root, A).map((o) => [o.job, o.version]).sort(), jobsOf(h, b.root, B)], [[['a-1', 2], ['a-2', 1]], ['old-1']]);
      assert.equal(h.outcomesFor(b.root, A).cardOfJob('old-1'), B);

      // Damaged while it was stopped, and repaired while it was stopped.
      b.stop(); b.put('old-2', '{'.repeat(9)); b.open(); h = await restart(b.root); await h.outcomesReady(b.root);
      for (const f of [() => h.taskOutcomes(b.root, A), () => h.failedRuns(b.root, task({ id: A }))]) assert.throws(f, damaged);
      b.stop(); b.put('old-2', text('beta.t-old2', 'old-2')); b.open(); h = await restart(b.root); await h.outcomesReady(b.root);
      assert.equal(jobsOf(h, b.root, A).length, 2);
    } finally { b.done(); }
  });

  test(`${mode}: a kept file that is damaged, of another board or other rules, or cannot be written only costs a full look`, async (t) => {
    const b = board(t, mode), said = t.mock.method(console, 'error', () => {});
    const lie = (about: string, body: string) => `${JSON.stringify({ about, sha256: createHash('sha256').update(body).digest('base64') })}\n${body}`;
    try {
      let h = await restart(b.root); await h.outcomesReady(b.root);
      const good = fs.readFileSync(b.kept, 'utf8'), [head, body] = [good.slice(0, good.indexOf('\n')), good.slice(good.indexOf('\n') + 1)], about = JSON.parse(head).about as string;
      const wrong = body.replaceAll('"failed"', '"done"'); assert.notEqual(wrong, body);
      const cases: Record<string, () => void> = {
        'cut off': () => fs.writeFileSync(b.kept, good.slice(0, good.length / 2)), 'empty': () => fs.writeFileSync(b.kept, ''), 'changed inside': () => fs.writeFileSync(b.kept, `${head}\n${wrong}`),
        'of another board': () => fs.writeFileSync(b.kept, lie(`/another${about}`, wrong)), 'of other rules': () => fs.writeFileSync(b.kept, lie(about.replace(/#.*/, '#0'), wrong)), 'no facts in it': () => fs.writeFileSync(b.kept, lie(about, '{"x":1,"y":["k",null]}')),
        'a folder': () => { fs.rmSync(b.kept); fs.mkdirSync(b.kept); }, 'a link to nothing': () => { fs.rmSync(b.kept, { recursive: true }); fs.symlinkSync('/nowhere/x', b.kept); }, 'gone': () => fs.rmSync(b.kept),
      };
      for (const [how, spoil] of Object.entries(cases)) {
        spoil(); b.stop(); b.open(); h = await restart(b.root);
        assert.equal((await costs(t, () => h.outcomesReady(b.root))).parsed, N + 2, how);
        assert.deepEqual([jobsOf(h, b.root, A), h.failedRuns(b.root, task({ id: A }))], [['a-1'], 1], how);
        if (how !== 'a folder') assert.equal(fs.readFileSync(b.kept, 'utf8').length, good.length, `${how}: whole again`);
      }
      fs.rmSync(b.kept); fs.chmodSync(path.dirname(b.kept), 0o555);
      h = await restart(b.root); await h.outcomesReady(b.root);
      if (process.getuid?.() !== 0) assert.equal(fs.existsSync(b.kept), false);
      assert.deepEqual(jobsOf(h, b.root, A), ['a-1']);
      assert.ok(said.mock.calls.some((c) => /outcome-facts\.json: not saved/.test(String(c.arguments[0]))));
      assert.deepEqual(fs.readdirSync(path.dirname(b.kept)).filter((f) => f.endsWith('.tmp')), []);
    } finally { b.done(); }
  });

  test(`${mode}: the first look lets others run, and misses nothing that is written while it goes on`, async (t) => {
    const b = board(t, mode);
    try {
      for (const [what, change, seen] of [
        ['a write of its own', (h: typeof History) => { if (mode === 'sqlite') commit([{ rel: ledgerRel('new'), content: text(A, 'new') }], 'x'); else { b.put('new', text(A, 'new')); h.outcomesChanged(b.root, ledgerRel('new')); } }, ['a-1', 'new']],
        ['another program\'s', (h: typeof History) => { b.drop('new'); h.outcomesChanged(b.root, null); }, ['a-1']],
        ['a lookup that does not wait', (h: typeof History) => assert.deepEqual(jobsOf(h, b.root, A), ['a-1']), ['a-1']],
      ] as const) {
        const h = await restart(b.root); let turns = 0, done = false, clock = 0;
        t.mock.method(performance, 'now', () => (clock += 9)); // every step takes long
        for (let i = 0; mode === 'git' && i < 450; i++) fs.writeFileSync(path.join(b.root, ledgerRel(`more-${i}`)), text('beta.t-more', `more-${i}`));
        if (mode === 'sqlite' && turns === 0 && !fs.existsSync(`${b.db}.more`)) { commit(Array.from({ length: 450 }, (_, i) => ({ rel: ledgerRel(`more-${i}`), content: text('beta.t-more', `more-${i}`) })), 'more'); fs.writeFileSync(`${b.db}.more`, ''); }
        const wait = h.outcomesReady(b.root)!.then(() => { done = true; });
        assert.equal(h.outcomesReady(b.root) === null, false);
        await new Promise((r) => setImmediate(r)); assert.equal(done, false, what);
        change(h);
        while (!done) { turns++; await new Promise((r) => setImmediate(r)); }
        await wait; performance.now = Object.getPrototypeOf(performance).now;
        assert.deepEqual([jobsOf(h, b.root, A).sort(), h.outcomesReady(b.root)], [seen, null], what);
      }
    } finally { b.done(); }
  });
}

test('each board keeps its own', async (t) => {
  const a = board(t, 'git'), b = board(t, 'git');
  try {
    b.put('b-9', text(A, 'b-9'));
    for (const x of [a, b]) { const h = await restart(x.root); await h.outcomesReady(x.root); }
    fs.copyFileSync(a.kept, b.kept);
    const h = await restart(b.root);
    assert.equal((await costs(t, () => h.outcomesReady(b.root))).parsed, N + 3);
    assert.deepEqual(jobsOf(h, b.root, A).sort(), ['a-1', 'b-9']);
  } finally { a.done(); b.done(); }
});

for (const mode of ['git', 'sqlite'] as const) test(`${mode}: a server started again shows what was written while it was stopped, and leaves the board's files alone`, async (t) => {
  const b = board(t, mode), cfg = mode === 'sqlite' ? { store: { mode: 'sqlite', sqlite_path: b.db } } : {};
  const outcomes = async (url: string) => { const r = await fetch(`${url}/api/tasks/${A}`, { headers: { 'X-Dasks-Actor': 'x@y' } }), j = await r.json() as { outcomes?: OutcomeRecord[] }; return [r.status, j.outcomes?.map((o) => o.job).sort()]; };
  const status = () => execFileSync('git', ['-C', b.root, 'status', '--porcelain', '--', 'data'], { encoding: 'utf8' });
  b.stop();
  try {
    const before = status();
    let s = await serve(b.root, {}, undefined, cfg);
    try { assert.deepEqual(await outcomes(s.url), [200, ['a-1']]); await until(() => fs.existsSync(b.kept)); } finally { await s.stop(); }
    assert.equal(status(), before);
    b.put('a-2', text(A, 'a-2'));
    s = await serve(b.root, {}, undefined, cfg);
    try { assert.deepEqual(await outcomes(s.url), [200, ['a-1', 'a-2']]); } finally { await s.stop(); }
    b.put('old-3', '{'); s = await serve(b.root, {}, undefined, cfg);
    try { assert.equal((await outcomes(s.url))[0], 503); } finally { await s.stop(); }
  } finally { b.done(); }
});
