// The index of stored outcomes: which files a lookup touches, that it always answers as a look at every file would, and that no
// decision on a write trusts what a watcher may not have told yet.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard, commit, importFromDisk, markExported, openSqliteBoard, sqliteBoard } from '../src/lib/board-sqlite.ts';
import { allOutcomes, failedRuns, ledgerRel, type OutcomeRecord, outcomesChanged, outcomesFor, retryAllowed, serveOutcomes, taskOutcomes } from '../src/lib/outcome-history.ts';
import { recordOutcome } from '../src/lib/outcome.ts';
import { HttpError, readTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';

const A = 'beta.t-a', B = 'beta.t-b', NONE = 'beta.t-none';
const text = (id: string, job: string, o: Partial<OutcomeRecord> = {}) => JSON.stringify({ id, job, actor: 'a', at: '2026-01-01T00:00:00Z', version: 1, state: 'failed', note: 'n', evidence: [], ...o });
const damaged = (e: unknown) => e instanceof HttpError && e.status === 503 && /is damaged/.test(e.message);
const jobs = (root: string, id: string) => taskOutcomes(root, id).outcomes.map((o) => o.job);
/** Damage that may be of any card: each is shown, and says so. */
const unsure = (root: string, ids: string[], what?: string) => { for (const id of ids) assert.equal(taskOutcomes(root, id).isIncomplete, true, what); };
const sure = (root: string, id: string, what?: string) => { const { outcomes, isIncomplete } = taskOutcomes(root, id); assert.equal(isIncomplete, false, what); return outcomes.map((o) => o.job); };

/** Every call on data/outcomes or a file of it while `run` runs, as `<call> <name>`. */
function touches(t: TestContext, root: string, run: () => unknown): string[] {
  const dir = path.join(root, 'data/outcomes'), seen: string[] = [];
  const mocks = (['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'openSync'] as const).map((name) => {
    const real = fs[name] as (...a: unknown[]) => unknown;
    return t.mock.method(fs, name, (...a: unknown[]) => { const f = String(a[0]); if (f === dir || f.startsWith(dir + path.sep)) seen.push(`${name} ${path.basename(f)}`); return real(...a); });
  });
  try { run(); } finally { for (const m of mocks) m.mock.restore(); }
  return seen;
}
/** A git board this process serves, with 40 outcomes of other cards. */
function servedBoard() {
  const b = tempRepo([task({ id: A, status: 'doing' }), task({ id: B, status: 'doing' })]), { root } = b;
  const file = (job: string) => path.join(root, ledgerRel(job)), put = (job: string, content: string) => { fs.mkdirSync(path.dirname(file(job)), { recursive: true }); fs.writeFileSync(file(job), content); };
  for (let i = 0; i < 40; i++) put(`old-${i}`, text(`beta.t-old${i}`, `old-${i}`));
  put('a-1', text(A, 'a-1')); put('b-1', text(B, 'b-1'));
  serveOutcomes(root);
  return { ...b, file, put, told: (job: string) => outcomesChanged(root, ledgerRel(job)), name: (job: string) => path.basename(ledgerRel(job)) };
}

// Real case: every open card panel asks for its card again on each change of the board.
test('showing a card looks at no outcome but its own, and at none when it has none', (t) => {
  const b = servedBoard(), input = { job: 'a-2', state: 'failed', note: 'n', evidence: [] };
  try {
    assert.deepEqual(jobs(b.root, A), ['a-1']);
    assert.deepEqual(touches(t, b.root, () => taskOutcomes(b.root, A).outcomes), [`readFileSync ${b.name('a-1')}`]);
    assert.deepEqual(touches(t, b.root, () => taskOutcomes(b.root, NONE).outcomes), []);
    // A write of this process shows at once, and costs the next reader its own files.
    recordOutcome(b.root, A, input, 'job-runner');
    const after = touches(t, b.root, () => assert.deepEqual(jobs(b.root, A), ['a-1', 'a-2']));
    assert.deepEqual([...new Set(after)].sort(), [b.name('a-1'), b.name('a-2')].map((n) => `readFileSync ${n}`).sort());
    // So does what the watcher tells: that file; other files of the board, none.
    b.put('b-1', text(B, 'b-1', { state: 'done' })); b.told('b-1');
    for (const rel of ['data/tasks/beta/t-a.md', 'data/outcomes/.x.tmp', 'data/outcomes/deeper/x.json', 'data/goals']) outcomesChanged(b.root, rel);
    assert.deepEqual(touches(t, b.root, () => taskOutcomes(b.root, NONE).outcomes), [`readFileSync ${b.name('b-1')}`]);
    // Each caller has records of its own.
    const [mine] = taskOutcomes(b.root, A).outcomes; mine.state = 'done'; mine.evidence.push('x');
    assert.deepEqual([taskOutcomes(b.root, A).outcomes[0].state, taskOutcomes(b.root, A).outcomes[0].evidence], ['failed', []]);
  } finally { b.cleanup(); }
});

test('what is told shows: changed, moved to another card, deleted, made again, the whole folder gone; an untold change shows on the next look at all', () => {
  const b = servedBoard();
  try {
    assert.deepEqual([jobs(b.root, A), jobs(b.root, B)], [['a-1'], ['b-1']]);
    b.put('a-1', text(B, 'a-1')); b.told('a-1');
    assert.deepEqual([jobs(b.root, A), jobs(b.root, B)], [[], [b.name('a-1'), b.name('b-1')].sort().map((n) => (n === b.name('a-1') ? 'a-1' : 'b-1'))], 'of one time and version: in the order of their names');
    fs.rmSync(b.file('a-1')); b.told('a-1');
    assert.deepEqual(jobs(b.root, B), ['b-1']);
    b.put('a-1', text(A, 'a-1')); b.put('a-0', text(A, 'a-0', { at: '2025-01-01T00:00:00Z' })); b.told('a-1'); b.told('a-0');
    assert.deepEqual(jobs(b.root, A), ['a-0', 'a-1']);
    // Not told, but one of the card's own: its text is read each time.
    fs.rmSync(b.file('a-0'));
    assert.deepEqual(jobs(b.root, A), ['a-1']);
    b.put('a-1', text(B, 'a-1'));
    assert.deepEqual([jobs(b.root, A), jobs(b.root, B).length], [[], 2]);
    b.put('a-9', text(A, 'a-9'));
    assert.deepEqual(jobs(b.root, A), [], 'a new file nobody told of');
    outcomesChanged(b.root, null);
    assert.deepEqual(jobs(b.root, A), ['a-9']);
    fs.rmSync(path.join(b.root, 'data/outcomes'), { recursive: true }); outcomesChanged(b.root, 'data/outcomes');
    assert.deepEqual(jobs(b.root, A), []);
  } finally { b.cleanup(); }
});

test('a damaged outcome that names no card marks every card until it is whole or gone, whether anybody tells of the repair or not', () => {
  const b = servedBoard();
  try {
    assert.deepEqual(jobs(b.root, A), ['a-1']);
    const breaks: Record<string, () => void> = {
      'cut off': () => b.put('old-1', '{"id":'), 'another job': () => b.put('old-1', text(B, 'old-2')), 'a link to nothing': () => { fs.rmSync(b.file('old-1')); fs.symlinkSync('/nowhere', b.file('old-1')); },
      'links in a loop': () => { fs.rmSync(b.file('old-1')); fs.symlinkSync(b.file('old-1'), b.file('old-1')); }, 'a folder': () => { fs.rmSync(b.file('old-1')); fs.mkdirSync(b.file('old-1')); },
    };
    for (const [how, damage] of Object.entries(breaks)) for (const all of [false, true]) {
      damage(); if (all) outcomesChanged(b.root, null); else b.told('old-1');
      unsure(b.root, [A, NONE, A], how); assert.deepEqual(jobs(b.root, A), ['a-1'], how);
      fs.rmSync(b.file('old-1'), { recursive: true });
      if (!all) assert.deepEqual(sure(b.root, A), ['a-1'], `${how}: gone`);
      b.put('old-1', text('beta.t-old1', 'old-1'));
      assert.deepEqual(sure(b.root, A), ['a-1'], `${how}: whole again`); b.told('old-1');
    }
    // Two at once: repairing one is not enough. And one of the card's own that nobody told of.
    b.put('old-1', 'x'); b.put('old-2', 'x'); b.told('old-1'); b.told('old-2');
    unsure(b.root, [A]);
    b.put('old-1', text('beta.t-old1', 'old-1'));
    unsure(b.root, [A]);
    b.put('old-2', text('beta.t-old2', 'old-2'));
    assert.deepEqual(sure(b.root, A), ['a-1']);
    b.put('a-1', 'x');
    unsure(b.root, [A, NONE], 'found while it was read'); assert.deepEqual(jobs(b.root, A), []);
  } finally { b.cleanup(); }
});

// Real case: another process records a failed run, and the board's watcher has not heard of it when the next claim comes.
test('a decision on a write sees what nobody told of: the retry cap, whose a job is, a replay, damage', () => {
  const b = servedBoard(), card = readTask(b.root, A);
  try {
    assert.deepEqual([jobs(b.root, A), retryAllowed(b.root, card)], [['a-1'], true]);
    for (let i = 2; i < 9; i++) b.put(`a-${i}`, text(A, `a-${i}`));
    assert.deepEqual([jobs(b.root, A), failedRuns(b.root, card), retryAllowed(b.root, card)], [['a-1'], 8, false]);
    b.put('x', text(B, 'x'));
    assert.equal(outcomesFor(b.root, A).cardOfJob('x'), B);
    assert.throws(() => recordOutcome(b.root, A, { job: 'x', state: 'failed', note: 'n', evidence: [] }, 'job-runner'), (e: unknown) => e instanceof HttpError && e.status === 409);
    b.put('x', 'x');
    assert.throws(() => retryAllowed(b.root, card), damaged);
    assert.throws(() => outcomesFor(b.root, A), damaged);
  } finally { b.cleanup(); }
});

// Real case: a claim is refused as another card's record is damaged, and the card panels went on as if nothing was.
test('damage that a decision finds marks every card from then on, told or not, until the repair', () => {
  const b = servedBoard(), card = readTask(b.root, A), finds: Record<string, () => unknown> = {
    'a retry check': () => failedRuns(b.root, card), 'an outcome to record': () => recordOutcome(b.root, A, { job: 'new', state: 'failed', note: 'n', evidence: [] }, 'job-runner'), 'a look at all': () => allOutcomes(b.root),
  };
  try {
    for (const [what, find] of Object.entries(finds)) {
      assert.deepEqual(sure(b.root, A), ['a-1'], what);
      b.put('old-7', '{');
      assert.throws(find, damaged, what);
      unsure(b.root, [A, NONE], what);
      b.put('old-7', text('beta.t-old7', 'old-7'));
    }
    assert.deepEqual(sure(b.root, A), ['a-1']);
    // Of a card that is known: found by another card's decision, which goes on, and shown on its own card alone.
    b.put('old-7', text('beta.t-old7', 'old-7', { at: 'x' })); assert.equal(failedRuns(b.root, card), 1);
    assert.deepEqual([sure(b.root, A), taskOutcomes(b.root, 'beta.t-old7')], [['a-1'], { outcomes: [], isIncomplete: true }]);
  } finally { b.cleanup(); }
});

// Real case: a person gives an outcome to another card by hand: whoever reads it first, all others know it then.
test('a change found by one lookup or decision shows to every card, though nobody told of it', () => {
  const b = servedBoard();
  try {
    assert.deepEqual([jobs(b.root, A), jobs(b.root, B)], [['a-1'], ['b-1']]);
    b.put('a-1', text(B, 'a-1'));
    assert.deepEqual([jobs(b.root, A), jobs(b.root, B).sort()], [[], ['a-1', 'b-1']], 'the card it was of looked');
    b.put('a-1', text(A, 'a-1')); b.put('new', text(A, 'new')); fs.rmSync(b.file('b-1'));
    assert.equal(outcomesFor(b.root, B).cardOfJob('a-1'), A);
    assert.deepEqual([jobs(b.root, A).sort(), jobs(b.root, B)], [['a-1', 'new'], []], 'a decision looked');
    // A decision that damage elsewhere stopped had not seen every change: neither is lost once the damage is repaired.
    const good = fs.readdirSync(path.join(b.root, 'data/outcomes')).sort(), [low, high] = [good[0], good.at(-1)!].map((n) => path.join(b.root, 'data/outcomes', n));
    for (const [moved, broken] of [[low, high], [high, low]]) {
      const was = [moved, broken].map((f) => fs.readFileSync(f, 'utf8')), row = JSON.parse(was[0]);
      fs.writeFileSync(moved, JSON.stringify({ ...row, id: B })); fs.writeFileSync(broken, '{');
      assert.throws(() => failedRuns(b.root, readTask(b.root, B)), damaged);
      unsure(b.root, [B]);
      fs.writeFileSync(broken, was[1]);
      assert.deepEqual(sure(b.root, B), [row.job]);
      fs.writeFileSync(moved, was[0]); outcomesChanged(b.root, null);
    }
  } finally { b.cleanup(); }
});

// Real case: `git checkout` of an older state takes hundreds of outcomes away at once, or a merge leaves many broken.
test('many files gone or damaged at once cost one listing of the folder, not one each', (t) => {
  const b = servedBoard(), old = Array.from({ length: 40 }, (_, i) => `old-${i}`);
  const cost = (run: () => void) => { const seen = touches(t, b.root, run); return [seen.filter((s) => s.startsWith('readdirSync')).length, seen.filter((s) => s.startsWith('readFileSync')).length]; };
  try {
    assert.deepEqual(jobs(b.root, A), ['a-1']);
    for (const j of old.slice(0, 20)) { fs.rmSync(b.file(j)); b.told(j); }
    assert.deepEqual(cost(() => assert.deepEqual(jobs(b.root, A), ['a-1'])), [1, 21]);
    for (const j of old.slice(20)) { b.put(j, '{'); b.told(j); }
    const [lists] = cost(() => unsure(b.root, [A]));
    assert.ok(lists <= 2, `${lists} listings`);
    assert.deepEqual(cost(() => unsure(b.root, [A])), [1, 21], 'each once, for a repair');
    for (const j of old.slice(20)) fs.rmSync(b.file(j));
    assert.deepEqual(cost(() => assert.deepEqual(jobs(b.root, A), ['a-1'])), [1, 21]);
    assert.deepEqual(cost(() => taskOutcomes(b.root, NONE).outcomes), [0, 0]);
    for (let i = 0; i < 20; i++) b.put(`m${i}`, text(A, `m${i}`)); outcomesChanged(b.root, null); assert.equal(jobs(b.root, A).length, 21);
    for (let i = 0; i < 20; i++) fs.rmSync(b.file(`m${i}`)); // the card's own, and nobody tells
    assert.equal(cost(() => assert.deepEqual(jobs(b.root, A), ['a-1']))[0], 1);
  } finally { b.cleanup(); }
});

test('a read that fails once loses no outcome; one that keeps failing is damage', (t) => {
  const b = servedBoard(), real = fs.readFileSync;
  const failing = (times: number, run: () => void) => {
    const mock = t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real>) => { if (String(a[0]) === b.file('a-1') && times-- > 0) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); return real(...a); });
    try { run(); } finally { mock.mock.restore(); }
  };
  try {
    assert.deepEqual(jobs(b.root, A), ['a-1']);
    failing(1, () => assert.deepEqual(jobs(b.root, A), ['a-1']));
    failing(9, () => unsure(b.root, [A]));
    assert.deepEqual(jobs(b.root, A), ['a-1']);
  } finally { b.cleanup(); }
});

test('through any changes, the index answers as a look at every file does', () => {
  const b = servedBoard(), beside = `${b.root}-beside`, seen = { some: 0, none: 0, damaged: 0 };
  fs.symlinkSync(b.root, beside); // the same files, of a board that this process does not serve: what is read there tells the index nothing
  // mulberry32: the low bits of a plain congruential generator repeat, and some of the changes below then never come.
  let seed = 11; const rnd = (n: number) => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % n; };
  const see = (f: () => unknown) => { try { return f(); } catch (e) { return (e as Error).message.replace(/[0-9a-f]{64}/, ''); } };
  try {
    for (const job of ['a-1', 'b-1']) { fs.rmSync(b.file(job)); b.told(job); } // so that a card can have none
    for (let i = 0; i < 1500; i++) {
      const job = `j${rnd(9)}`, op = rnd(12);
      if (op < 7) b.put(job, text([A, B][rnd(2)], job, { at: new Date(1.7e12 + rnd(3) * 1000).toISOString(), version: rnd(2) })); else if (op < 10) fs.rmSync(b.file(job), { force: true }); else if (op === 10 && !rnd(4)) b.put(job, '{');
      if (rnd(40)) b.told(job); else outcomesChanged(b.root, null);
      for (const id of [A, B]) {
        const want = see(() => allOutcomes(beside).filter((o) => o.id === id)), got = taskOutcomes(b.root, id);
        assert.deepEqual(got, Array.isArray(want) ? { outcomes: want, isIncomplete: false } : { ...taskOutcomes(beside, id), isIncomplete: true }, `step ${i}`);
        seen[!Array.isArray(want) ? 'damaged' : want.length ? 'some' : 'none']++;
      }
    }
    for (const [what, n] of Object.entries(seen)) assert.ok(n >= 30, `${what}: only ${n} of 3000`);
  } finally { fs.rmSync(beside); b.cleanup(); }
});

// Real case: an old backup was imported with a folder where an outcome's file belongs, or with a file named data/outcomes.
test('sqlite: a folder in the place of an outcome, or a file in the place of all, stops decisions; a folder of its own does not', () => {
  const card = task({ id: A, status: 'doing' }), code = (e: unknown) => (e as { status?: number }).status ?? (e as NodeJS.ErrnoException).code;
  for (const [rel, stops] of [[`${ledgerRel('x')}/backup.txt`, 503], [`${ledgerRel('x')}/deep/er.json`, 503], ['data/outcomes', 'ENOTDIR'], ['data/outcomes/old/nested.json', null]] as const) for (const primed of [false, true]) {
    const b = tempRepo([card]), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-outcomes-')), told = `${rel}${primed ? ', after a lookup' : ''}`;
    try {
      openSqliteBoard(b.root, path.join(dir, 'board.db'), { create: true }); setBoardBackend('sqlite');
      if (primed) assert.deepEqual([taskOutcomes(b.root, A).outcomes, failedRuns(b.root, card)], [[], 0]);
      commit([{ rel, content: 'x' }], 'import');
      if (stops === 503) unsure(b.root, [A, NONE], told); else if (!stops) sure(b.root, A, told); else assert.throws(() => taskOutcomes(b.root, A), (e) => code(e) === stops, told);
      for (const f of [() => failedRuns(b.root, card), () => outcomesFor(b.root, A), () => allOutcomes(b.root)]) {
        if (stops) assert.throws(f, (e) => code(e) === stops, told); else assert.doesNotThrow(f, told);
      }
      sqliteBoard()!.db.prepare('DELETE FROM files WHERE rel = ?').run(rel);
      assert.deepEqual([taskOutcomes(b.root, A).outcomes, failedRuns(b.root, card)], [[], 0], `${told}: gone`);
    } finally { setBoardBackend('git'); closeSqliteBoard(); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

/** The sqlite store of a board with 40 outcomes, and how many of its statements on files run while `run` does. */
function storedBoard(t: TestContext) {
  const b = tempRepo([task({ id: A, status: 'doing' }), task({ id: B, status: 'doing' })]), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-outcomes-')), db = path.join(dir, 'board.db');
  const head = (...how: string[]) => execFileSync('git', ['-C', b.root, 'rev-parse', ...how, 'HEAD'], { encoding: 'utf8' }).trim();
  const tasks = execFileSync('git', ['-C', b.root, 'ls-files', 'data'], { encoding: 'utf8' }).trim().split('\n').map((rel) => ({ rel, content: fs.readFileSync(path.join(b.root, rel)) }));
  const rows = [...Array.from({ length: 40 }, (_, i) => [`beta.t-old${i}`, `old-${i}`]), [A, 'a-1'], [B, 'b-1']].map(([id, job]) => ({ rel: ledgerRel(job), content: Buffer.from(text(id, job)) }));
  openSqliteBoard(b.root, db, { create: true });
  importFromDisk([...tasks, ...rows], { branch: head('--abbrev-ref'), head: head() });
  setBoardBackend('sqlite');
  const queries = (run: () => unknown) => {
    let n = 0; const { q } = sqliteBoard()!;
    const mocks = ([[q.row, 'get'], [q.gt, 'get'], [q.ge, 'get'], [q.dirStat, 'get'], [q.under, 'all']] as const).map(([st, how]) => { const real = (st[how] as (...a: never[]) => unknown).bind(st); return t.mock.method(st, how as 'get', (...a: never[]) => { n++; return real(...a) as never; }); });
    try { run(); } finally { for (const m of mocks) m.mock.restore(); }
    return n;
  };
  const sql = (s: string, ...a: (string | Buffer)[]) => sqliteBoard()!.db.prepare(s).run(...a);
  return { ...b, db, queries, sql, done: () => { setBoardBackend('git'); closeSqliteBoard(); b.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('sqlite: lookups and retry checks read one card\'s rows or none, also after other writes; a new outcome costs its own row', (t) => {
  const b = storedBoard(t), card = readTask(b.root, A);
  try {
    assert.deepEqual([jobs(b.root, A), failedRuns(b.root, card)], [['a-1'], 1]);
    assert.deepEqual([b.queries(() => taskOutcomes(b.root, A).outcomes), b.queries(() => taskOutcomes(b.root, NONE).outcomes), b.queries(() => [retryAllowed(b.root, card), outcomesFor(b.root, NONE).cardOfJob('b-1')])], [1, 0, 0]);
    for (let i = 0; i < 300; i++) { commit([{ rel: `data/lessons/x${i}.md`, content: 'x' }], 'another file'); if (i % 100 === 0) assert.equal(b.queries(() => failedRuns(b.root, card)), 0); }
    assert.equal(b.queries(() => failedRuns(b.root, card)), 0, '200 writes behind');
    recordOutcome(b.root, A, { job: 'a-2', state: 'failed', note: 'n', evidence: [] }, 'job-runner');
    assert.equal(b.queries(() => assert.equal(failedRuns(b.root, card), 2)), 1);
    assert.deepEqual(jobs(b.root, A), ['a-1', 'a-2']);
  } finally { b.done(); }
});

test('sqlite: every other way a row can change is seen: another connection, direct SQL with the same change number, a rollback, damage, another store', (t) => {
  const b = storedBoard(t), rel = ledgerRel('a-1'), card = readTask(b.root, A), runs = () => failedRuns(b.root, card);
  const put = (o: Partial<OutcomeRecord>) => b.sql('UPDATE files SET content = ? WHERE rel = ?', Buffer.from(text(A, 'a-1', o)), rel);
  try {
    assert.equal(runs(), 1);
    put({ state: 'done' }); assert.equal(runs(), 0, 'the same change number');
    const { db } = sqliteBoard()!;
    db.exec('BEGIN'); put({}); assert.deepEqual([runs(), jobs(b.root, A)], [1, ['a-1']], 'inside the write'); db.exec('ROLLBACK');
    assert.equal(runs(), 0, 'taken back');
    // A commit that fails after its rows were written, then one that takes the same change number.
    const keep = t.mock.method(sqliteBoard()!.q.keep, 'run', () => { throw new Error('disk full'); });
    assert.throws(() => commit([{ rel, content: text(A, 'a-1') }], 'fails'), /disk full/); keep.mock.restore();
    assert.equal(runs(), 0);
    commit([{ rel, content: text(A, 'a-1') }], 'lands'); assert.equal(runs(), 1);
    const other = new DatabaseSync(b.db);
    other.prepare('DELETE FROM files WHERE rel = ?').run(rel);
    assert.deepEqual([runs(), jobs(b.root, A)], [0, []], 'deleted by another process');
    // Its write and one of ours, in either order, before the next lookup.
    other.prepare('INSERT INTO files (rel, content, mtime_ms, seq) VALUES (?, ?, 0, 0)').run(rel, Buffer.from(text(A, 'a-1')));
    commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'ours'); assert.equal(runs(), 1);
    commit([{ rel: 'data/lessons/x.md', content: 'y' }], 'ours');
    other.prepare('DELETE FROM files WHERE rel = ?').run(rel); assert.equal(runs(), 0);
    other.close();
    commit([{ rel: ledgerRel('old-1'), content: 'x' }], 'damage');
    for (const f of [() => runs(), () => outcomesFor(b.root, B)]) assert.throws(f, damaged);
    unsure(b.root, [NONE]);
    commit([{ rel: ledgerRel('old-1'), content: text('beta.t-old1', 'old-1') }], 'repair');
    assert.equal(runs(), 0);
    commit([{ rel, content: text(A, 'a-1') }], 'back'); markExported(1, 'x'); assert.equal(runs(), 1);
    // The same file opened again, changed while it was closed.
    closeSqliteBoard(); setBoardBackend('git');
    const raw = new DatabaseSync(b.db); raw.prepare('UPDATE files SET content = ? WHERE rel = ?').run(Buffer.from(text(A, 'a-1', { state: 'done' })), rel); raw.close();
    openSqliteBoard(b.root, b.db); setBoardBackend('sqlite');
    assert.equal(runs(), 0);
  } finally { b.done(); }
});
