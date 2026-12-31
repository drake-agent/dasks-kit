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
import { dataStamps, setBoardBackend, sightChanges, storeFiles, sweepStamps, type FolderSight } from '../src/lib/board-files.ts';
import { checkedDbCopy, closeSqliteBoard, commit, importFromDisk, openSqliteBoard, sqliteBoard } from '../src/lib/board-sqlite.ts';
import { FileMemory } from '../src/lib/outcome-cache.ts';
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
const restart = async (root: string, sight?: FolderSight | null): Promise<typeof History> => {
  const h = await import(`../src/lib/outcome-history.ts?start=${++starts}`) as typeof History;
  h.serveOutcomes(root, sight);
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
  const raw = (sql: string, ...a: (string | Buffer)[]) => { const other = new DatabaseSync(db); try { if (a.length) other.prepare(sql).run(...a); else other.exec(sql); } finally { other.close(); } };
  const open = () => { if (mode === 'sqlite') { openSqliteBoard(root, db); setBoardBackend('sqlite'); } };
  if (mode === 'git') { fs.mkdirSync(path.dirname(file('x')), { recursive: true }); for (const [id, job] of jobs) fs.writeFileSync(file(job), text(id, job)); } else {
    openSqliteBoard(root, db, { create: true });
    const tasks = execFileSync('git', ['-C', root, 'ls-files', 'data'], { encoding: 'utf8' }).trim().split('\n').map((rel) => ({ rel, content: fs.readFileSync(path.join(root, rel)) }));
    importFromDisk([...tasks, ...jobs.map(([id, job]) => ({ rel: ledgerRel(job), content: Buffer.from(text(id, job)) }))], { branch: head('--abbrev-ref'), head: head() });
    setBoardBackend('sqlite');
  }
  return {
    ...b, db, dir, open, raw, file, kept: path.join(root, 'run/outcome-facts.json'),
    put: (job: string, content: string) => { if (mode === 'sqlite') raw('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0) ON CONFLICT(rel) DO UPDATE SET content = excluded.content', ledgerRel(job), Buffer.from(content));
      else { const was = fs.statSync(file(job), { throwIfNoEntry: false }); fs.writeFileSync(file(job), content); if (was) fs.utimesSync(file(job), was.atime, was.mtime); } },
    drop: (job: string) => { if (mode === 'sqlite') raw('DELETE FROM files WHERE rel = ?', ledgerRel(job)); else fs.rmSync(file(job)); },
    stop: () => { if (mode === 'sqlite') { setBoardBackend('git'); closeSqliteBoard(); } },
    done: () => { setBoardBackend('git'); closeSqliteBoard(); fs.mkdirSync(path.join(root, 'run'), { recursive: true }); fs.chmodSync(path.join(root, 'run'), 0o755); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
const jobsOf = (h: typeof History, root: string, id: string) => h.taskOutcomes(root, id).outcomes.map((o) => o.job);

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
      assert.deepEqual([h.taskOutcomes(b.root, A).outcomes.map((o) => [o.job, o.version]).sort(), jobsOf(h, b.root, B)], [[['a-1', 2], ['a-2', 1]], ['old-1']]);
      assert.equal(h.outcomesFor(b.root, A).cardOfJob('old-1'), B);

      // Damaged while it was stopped, and repaired while it was stopped.
      b.stop(); b.put('old-2', '{'.repeat(9)); b.open(); h = await restart(b.root); await h.outcomesReady(b.root);
      assert.throws(() => h.failedRuns(b.root, task({ id: A })), damaged); assert.equal(h.taskOutcomes(b.root, A).isIncomplete, true);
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
        if (how !== 'a folder') assert.equal(fs.readFileSync(b.kept, 'utf8').split('\n')[1].length, body.length, `${how}: whole again`);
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
        fs.rmSync(b.kept, { force: true }); // a first look, not one that has nothing to do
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
  const outcomes = async (url: string) => { const r = await fetch(`${url}/api/tasks/${A}`, { headers: { 'X-Dasks-Actor': 'x@y' } }), j = await r.json() as { outcomes?: OutcomeRecord[]; outcomes_incomplete?: boolean }; return [r.status, j.outcomes?.map((o) => o.job).sort(), ...(j.outcomes_incomplete === undefined ? [] : [j.outcomes_incomplete])]; };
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
    try { assert.deepEqual(await outcomes(s.url), [200, ['a-1', 'a-2'], true]); } finally { await s.stop(); }
  } finally { b.done(); }
});

/** The rows under data/outcomes whose bytes are fetched while `run` runs. */
async function fetched(run: () => unknown): Promise<number> {
  const { q } = sqliteBoard()!, real = { page: q.page.all, row: q.row.get };
  let n = 0;
  q.page.all = function (this: unknown, ...a: unknown[]) { const rows = Reflect.apply(real.page, q.page, a) as { rel: string }[]; n += rows.filter((r) => r.rel.startsWith('data/outcomes/')).length; return rows; } as typeof q.page.all;
  q.row.get = function (this: unknown, ...a: unknown[]) { if (String(a[0]).startsWith('data/outcomes/')) n++; return Reflect.apply(real.row, q.row, a); } as typeof q.row.get;
  try { await run(); } finally { q.page.all = real.page; q.row.get = real.row; }
  return n;
}
/** Starts again, and answers how many outcomes that fetched. What it shows is what a look at every row shows. */
async function startAgain(b: ReturnType<typeof board>, what: string): Promise<number> {
  b.stop(); b.open();
  const h = await restart(b.root), n = await fetched(() => h.outcomesReady(b.root));
  const see = (f: () => OutcomeRecord[]) => { try { return f().map((o) => [o.job, o.version, o.state]); } catch (e) { return damaged(e) ? 'damaged' : String(e); } };
  for (const id of [A, B, 'beta.t-old1', 'beta.t-none']) assert.deepEqual(see(() => { const { outcomes, isIncomplete } = h.taskOutcomes(b.root, id); if (isIncomplete) h.failedRuns(b.root, task({ id })); return outcomes; }), see(() => h.allOutcomes(b.root).filter((o) => o.id === id)), `${what}: ${id}`);
  h.outcomesServed(b.root);
  return n;
}

// Real case: a board with thousands of outcomes restarts for an update, and read every one of them to see that none had changed.
test('sqlite: a start fetches no outcome when nobody wrote to the store since the last stop', async (t) => {
  const b = board(t, 'sqlite');
  try {
    assert.equal(await startAgain(b, 'first'), N + 2);
    assert.equal(await startAgain(b, 'unchanged'), 0);
    b.stop(); for (let i = 0; i < 2; i++) { const reader = new DatabaseSync(b.db); assert.ok(reader.prepare('SELECT COUNT(*) AS n FROM files').get()); reader.close(); }
    assert.equal(await startAgain(b, 'read by another program'), 0);
    // Its own writes are in what it keeps when it stops.
    b.stop(); b.open(); let h = await restart(b.root); await h.outcomesReady(b.root);
    commit([{ rel: ledgerRel('a-2'), content: text(A, 'a-2') }, { rel: 'data/zz.md', content: 'x' }], 'x'); h.outcomesServed(b.root);
    assert.equal(await startAgain(b, 'stopped'), 0);
    // Written to between the start and the first lookup: only that is read.
    b.stop(); b.open(); h = await restart(b.root); commit([{ rel: ledgerRel('a-3'), content: text(A, 'a-3') }], 'x');
    assert.equal(await fetched(() => assert.deepEqual(jobsOf(h, b.root, A).sort(), ['a-1', 'a-2', 'a-3'])), 4, 'the new one, and the three to show');
    // Killed: what it wrote since it last kept its facts is not in them.
    assert.equal(await startAgain(b, 'killed'), N + 4);
    assert.equal(await startAgain(b, 'and then'), 0);
  } finally { b.done(); }
});

test('sqlite: whatever writes to the store while the server is stopped, the next start sees it', async (t) => {
  const b = board(t, 'sqlite'), rel = ledgerRel('a-1'), row = `INTO files (rel, content, mtime_ms, seq) VALUES ('${ledgerRel('a-2')}', '${text(A, 'a-2')}', 0, 0)`;
  const edit = (version: number) => `UPDATE files SET content = '${text(A, 'a-1', { version })}' WHERE rel = '${rel}'`;
  /** The bytes of an outcome changed where they are, with no SQL at all: as an incremental BLOB write leaves them. */
  const inPlace = (from: string, to: string) => {
    assert.equal(from.length, to.length); assert.equal(fs.statSync(`${b.db}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
    const at = fs.readFileSync(b.db).indexOf(from); assert.ok(at > 0);
    const f = fs.openSync(b.db, 'r+'), { atime, mtime } = fs.fstatSync(f); fs.writeSync(f, to, at); fs.futimesSync(f, atime, mtime); fs.closeSync(f);
  };
  try {
    await startAgain(b, 'first');
    const writes: [string, () => void][] = [
      ['bytes changed in place', () => inPlace(text(A, 'a-1'), text(A, 'a-1', { version: 4 }))],
      ['and back', () => inPlace(text(A, 'a-1', { version: 4 }), text(A, 'a-1'))],
      ['an edit with the same change number', () => b.raw(edit(2))],
      ['a new one', () => b.raw(`INSERT ${row}`)],
      ['displaced by another path that takes its rowid', () => b.raw(`INSERT OR REPLACE INTO files (rowid, rel, content, mtime_ms, seq) SELECT rowid, 'data/zz.md', 'x', 0, 0 FROM files WHERE rel = '${ledgerRel('a-2')}'`)],
      ['moved away', () => b.raw(`UPDATE files SET rel = 'data/old.json' WHERE rel = '${rel}'`)],
      ['moved back', () => b.raw(`UPDATE files SET rel = '${rel}' WHERE rel = 'data/old.json'`)],
      ['deleted', () => b.raw(`DELETE FROM files WHERE rel = '${ledgerRel('old-1')}'`)],
      ['no outcome', () => b.raw("UPDATE files SET content = 'x' WHERE rel LIKE 'data/goals/%'")],
      ['damaged', () => b.raw(`UPDATE files SET content = '{' WHERE rel = '${ledgerRel('b-1')}'`)],
      ['still damaged', () => {}],
      ['repaired', () => b.raw(`UPDATE files SET content = '${text(B, 'b-1')}' WHERE rel = '${ledgerRel('b-1')}'`)],
      ['a folder in the place of one', () => b.raw(`INSERT INTO files (rel, content, mtime_ms, seq) VALUES ('${ledgerRel('z')}/x.txt', 'x', 0, 0)`)],
      ['no folder any more', () => b.raw(`DELETE FROM files WHERE rel = '${ledgerRel('z')}/x.txt'`)],
      ['left in the write-ahead log', () => { // as a program that was killed leaves it: the db file itself is as it was
        const db = new DatabaseSync(b.db), was = fs.statSync(b.db, { bigint: true }).ctimeNs; db.exec('PRAGMA wal_autocheckpoint = 0'); db.exec(edit(6));
        const log = fs.readFileSync(`${b.db}-wal`); assert.equal(fs.statSync(b.db, { bigint: true }).ctimeNs, was); fs.linkSync(b.db, `${b.db}.kept`);
        fs.copyFileSync(b.db, `${b.db}.was`); db.close(); fs.rmSync(`${b.db}.kept`); fs.copyFileSync(`${b.db}.was`, b.db); fs.writeFileSync(`${b.db}-wal`, log);
      }],
    ];
    for (const [what, write] of writes) {
      b.stop(); write();
      assert.ok(await startAgain(b, what) >= N, `${what}: read again`);
      if (!/damaged|folder in/.test(what)) assert.equal(await startAgain(b, `${what}, then nothing`), 0, `${what}: and only once`);
    }
    // An older copy of the db put back over it, with the facts of the newer one.
    const older = path.join(b.dir, 'older.db');
    b.stop(); checkedDbCopy(b.db, older); b.raw(edit(8)); await startAgain(b, 'before the restore');
    b.stop(); fs.copyFileSync(older, b.db);
    assert.ok(await startAgain(b, 'an older copy') >= N);
  } finally { b.done(); }
});

test('sqlite: a log that is not empty counts with the db, and nothing is kept while another program is at work', async (t) => {
  const b = board(t, 'sqlite');
  try {
    await startAgain(b, 'first');
    b.stop(); b.open(); let h = await restart(b.root); await h.outcomesReady(b.root);
    const reader = new DatabaseSync(b.db); reader.exec('BEGIN'); reader.prepare('SELECT COUNT(*) AS n FROM files').get(); // the log cannot be emptied under it
    try {
      commit([{ rel: ledgerRel('a-2'), content: text(A, 'a-2') }], 'x');
      const at = performance.now(); h.outcomesServed(b.root); assert.ok(performance.now() - at < 5000, 'nobody waits for it');
      const { stamp } = storeFiles(b.root)!; assert.equal(stamp.split('|').length, 2);
      h = await restart(b.root); assert.equal(await fetched(() => h.outcomesReady(b.root)), 0, 'the same db and the same log');
      commit([{ rel: 'data/zz.md', content: 'x' }], 'x'); assert.notEqual(storeFiles(b.root)!.stamp, stamp);
      h = await restart(b.root); assert.ok(await fetched(() => h.outcomesReady(b.root)) < N / 2, 'more in the log: the rows it leads to');
    } finally { reader.exec('ROLLBACK'); reader.close(); }
    const { db } = sqliteBoard()!; db.exec('BEGIN'); assert.equal(storeFiles(b.root), null, 'inside a transaction'); db.exec('ROLLBACK');
    // A write right after the look could get the same change time: such a stamp is not kept.
    commit([{ rel: 'data/zz.md', content: 'y' }], 'x');
    const written = Number(fs.statSync(`${b.db}-wal`, { bigint: true }).ctimeNs / 1_000_000n), clock = t.mock.method(Date, 'now', () => written + 10);
    assert.equal(storeFiles(b.root)!.isSettled, false); clock.mock.mockImplementation(() => written + 60);
    assert.equal(storeFiles(b.root)!.isSettled, true);
  } finally { b.done(); }
});

test('sqlite: kept facts whose stamp was changed, or that are not all there, are read again', async (t) => {
  const b = board(t, 'sqlite');
  try {
    await startAgain(b, 'first');
    b.stop(); const old = fs.readFileSync(b.kept, 'utf8'); b.put('a-1', text(A, 'a-1', { version: 2 })); await startAgain(b, 'edited');
    const now = JSON.parse(fs.readFileSync(b.kept, 'utf8').split('\n')[0]) as { stamp: string }, head = JSON.parse(old.split('\n')[0]) as { stamp: string };
    assert.ok(now.stamp && head.stamp && now.stamp !== head.stamp);
    b.stop(); fs.writeFileSync(b.kept, `${JSON.stringify({ ...head, stamp: now.stamp })}\n${old.slice(old.indexOf('\n') + 1)}`);
    assert.equal(await startAgain(b, 'the old facts under the new stamp'), N + 2);
    // A look at them inside a transaction of this process sees what may never be: nothing of it is kept.
    b.stop(); b.open(); const h = await restart(b.root); await h.outcomesReady(b.root);
    const { db } = sqliteBoard()!; db.exec('BEGIN'); db.exec("DELETE FROM files WHERE rel LIKE 'data/outcomes/%'");
    assert.equal(h.failedRuns(b.root, task({ id: A })), 0); db.exec('ROLLBACK');
    assert.equal(h.failedRuns(b.root, task({ id: A })), 1); h.outcomesServed(b.root);
    assert.equal(await startAgain(b, 'after a transaction'), 0);
  } finally { b.done(); }
});

// Real case: a program wrote an outcome's bytes in place, which fires no trigger, and a claim over the retry cap went through.
test('sqlite: a write by another program is seen by a running server, whatever it wrote, for the rows on the pages it changed', async (t) => {
  const b = board(t, 'sqlite'), card = task({ id: A });
  try {
    b.put('a-2', text(A, 'a-2', { state: 'done' }));
    const h = await restart(b.root); await h.outcomesReady(b.root);
    assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [1, true]);
    b.raw("UPDATE files SET content = 'x' WHERE rel LIKE 'data/goals/%'");
    assert.ok(await fetched(() => assert.equal(h.failedRuns(b.root, card), 1)) < N / 2);
    b.put('a-2', text(A, 'a-2'));
    assert.deepEqual([h.failedRuns(b.root, card), h.retryAllowed(b.root, card)], [2, false]);
    b.raw(`INSERT OR REPLACE INTO files (rowid, rel, content, mtime_ms, seq) SELECT rowid, 'data/zz.md', 'x', 0, 0 FROM files WHERE rel = '${ledgerRel('a-2')}'`);
    assert.equal(h.failedRuns(b.root, card), 1);
  } finally { b.done(); }
});

test('git: the first look uses the stats of the server\'s first sweep, and hears of all that changed after it', async (t) => {
  const b = board(t, 'git'), sweep = () => dataStamps(b.root, 'outcomes')!.closely;
  try {
    let h = await restart(b.root, sweep()); await h.outcomesReady(b.root); h.outcomesServed(b.root);
    h = await restart(b.root, sweep());
    assert.deepEqual(await costs(t, () => h.outcomesReady(b.root)), { read: 0, stat: 0, parsed: 0 });
    assert.deepEqual([jobsOf(h, b.root, A), jobsOf(h, b.root, B)], [['a-1'], ['b-1']]);

    // Stopped: edited with its size and mtime as they were, new, deleted. Only those that changed are touched.
    b.put('a-1', text(A, 'a-1', { version: 2 })); b.put('a-2', text(A, 'a-2')); b.drop('b-1');
    h = await restart(b.root, sweep());
    const cost = await costs(t, () => h.outcomesReady(b.root));
    assert.deepEqual([cost.read, cost.parsed], [2, 2]);
    assert.deepEqual([h.taskOutcomes(b.root, A).outcomes.map((o) => [o.job, o.version]).sort(), jobsOf(h, b.root, B)], [[['a-1', 2], ['a-2', 1]], []]);

    // Between the sweep and the first look: what is told counts, by name or that nobody knows.
    for (const how of ['by name', 'nobody knows']) {
      const seen = sweep();
      h = await restart(b.root, seen);
      b.put('a-1', text(B, 'a-1')); b.put('b-2', text(B, 'b-2')); b.drop('a-2');
      if (how === 'by name') for (const j of ['a-1', 'b-2', 'a-2']) h.outcomesChanged(b.root, ledgerRel(j)); else h.outcomesChanged(b.root, null);
      await h.outcomesReady(b.root);
      assert.deepEqual([jobsOf(h, b.root, A), jobsOf(h, b.root, B).sort()], [[], ['a-1', 'b-2']], how);
      b.put('a-1', text(A, 'a-1')); b.put('a-2', text(A, 'a-2')); b.drop('b-2'); h.outcomesServed(b.root);
    }
  } finally { b.done(); }
});

test('git: what a sweep did not look at is looked at on its own: links, a folder, a dot file, more files than it takes', async (t) => {
  const b = board(t, 'git'), dir = path.join(b.root, 'data/outcomes'), aside = path.join(b.root, 'aside.json');
  try {
    fs.renameSync(b.file('a-1'), aside); fs.symlinkSync(aside, b.file('a-1'));
    const first = dataStamps(b.root, 'outcomes')!.closely!;
    assert.deepEqual([first.names.length, first.changes.size, first.changes.has(path.basename(b.file('a-1')))], [N + 2, N + 1, false]);
    let h = await restart(b.root, first); await h.outcomesReady(b.root); h.outcomesServed(b.root);
    h = await restart(b.root, dataStamps(b.root, 'outcomes')!.closely);
    const cost = await costs(t, () => h.outcomesReady(b.root));
    assert.deepEqual([cost.read, cost.stat], [0, 1], 'the link');
    fs.writeFileSync(aside, text(A, 'a-1', { version: 3 }));
    h = await restart(b.root, dataStamps(b.root, 'outcomes')!.closely); await h.outcomesReady(b.root);
    assert.deepEqual(h.taskOutcomes(b.root, A).outcomes.map((o) => o.version), [3], 'what it leads to changed');
    for (const make of [() => fs.mkdirSync(path.join(dir, 'x.json')), () => fs.writeFileSync(path.join(dir, '.x.json'), text(A, 'x')), () => fs.symlinkSync('/nowhere', path.join(dir, 'y.json'))]) {
      make();
      h = await restart(b.root, dataStamps(b.root, 'outcomes')!.closely); await h.outcomesReady(b.root);
      assert.equal(h.taskOutcomes(b.root, A).isIncomplete, true);
      for (const f of ['x.json', '.x.json', 'y.json']) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    }
    // No sight of the folder: too many files, or the folder is a link. Then each is looked at, as without a sweep.
    assert.equal(dataStamps(b.root, 'outcomes', 10), null);
    fs.renameSync(dir, `${dir}-real`); fs.symlinkSync(`${dir}-real`, dir);
    assert.equal(dataStamps(b.root, 'outcomes')!.closely, null);
    h = await restart(b.root, null);
    assert.ok((await costs(t, () => h.outcomesReady(b.root))).stat >= N);
    assert.deepEqual(jobsOf(h, b.root, A), ['a-1']);
  } finally { b.done(); }
});

test('two sweeps tell each name that changed, an edit that put the old size and mtime back included', async (t) => {
  const b = board(t, 'git'), sweep = () => dataStamps(b.root, 'outcomes')!, name = (job: string) => path.basename(b.file(job));
  try {
    b.put('a-1', text(A, 'a-1')); // its mtime is one that can be set again, to the ms
    const was = sweep();
    assert.deepEqual(sightChanges(was.closely, sweep().closely), []);
    b.put('a-1', text(A, 'a-1', { version: 2 })); b.put('new', text(A, 'new')); b.drop('b-1');
    const now = sweep(), rel = path.join('outcomes', name('a-1'));
    assert.deepEqual(sightChanges(was.closely, now.closely)!.sort(), ['a-1', 'new', 'b-1'].map(name).sort());
    assert.equal(now.files.get(rel), was.files.get(rel), 'its stamp says nothing');
    assert.deepEqual([sightChanges(null, null), sightChanges(null, now.closely), sightChanges(now.closely, null)], [[], null, null]);
  } finally { b.done(); }
});

// Real case: a board passed 50,000 stored runs, and from then on every restart read all of them again.
test('the facts of a hundred thousand files are kept over a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-facts-')), file = path.join(dir, 'facts.json'), many = 100_000;
  const name = (i: number) => `${String(i).padStart(64, '0')}.json`, facts = (i: number) => ({ id: `beta.t-card-${i}`, job: `beta.t-card-${i}:run-${i}`, at: '2026-01-01T00:00:00+09:00', version: i, run_id: `run-${i}`, state: 'failed', reset_epoch: 0 });
  try {
    const was = new FileMemory<ReturnType<typeof facts>>(), now = new FileMemory<ReturnType<typeof facts>>();
    for (let i = 0; i < many; i++) was.ofBytes(name(i), Buffer.from(String(i)), () => facts(i));
    was.save(file, 'x', 'stamp');
    assert.equal(now.restore(file, 'x'), 'stamp', 'all of them');
    for (const i of [0, 50_001, many - 1]) assert.deepEqual(now.ofBytes(name(i), Buffer.from(String(i)), () => assert.fail('read again')), facts(i));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a sweep of many files lets others run in between, and says what one in a single go says', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-sweep-')), dir = path.join(root, 'data/outcomes');
  try {
    fs.mkdirSync(dir, { recursive: true }); for (let i = 0; i < 2500; i++) fs.writeFileSync(path.join(dir, `${i}.json`), 'x');
    const sweep = sweepStamps(root, 'outcomes'); let step = sweep.next(), steps = 0;
    for (; !step.done; step = sweep.next()) steps++;
    assert.equal(steps, 2); assert.deepEqual(step.value, dataStamps(root, 'outcomes')); assert.equal(step.value!.closely!.changes.size, 2500);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Real case: each question for the user writes the list of the day's questions, and read every outcome ever stored for it.
for (const mode of ['git', 'sqlite'] as const) test(`${mode}: the questions of a day read the texts of those alone`, async (t) => {
  const b = board(t, mode), day = (o: { state: string; at: string }) => o.state === 'needs-user' && o.at.startsWith('2026-02-02');
  try {
    b.put('q-1', text(A, 'q-1', { state: 'needs-user', at: '2026-02-02T00:00:00Z' })); b.put('q-2', text(A, 'q-2', { state: 'needs-user' }));
    const h = await restart(b.root); await h.outcomesReady(b.root);
    assert.equal((await costs(t, () => assert.deepEqual(h.outcomesWhere(b.root, day).map((o) => o.job), ['q-1']))).parsed, 1);
    b.put('old-1', '{'); assert.throws(() => h.outcomesWhere(b.root, day), damaged);
  } finally { b.done(); }
});
