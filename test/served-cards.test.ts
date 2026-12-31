// The cache of served cards (src/routes/served-cards.ts) on its own, without a board or a server: what it keeps, and every
// change that must make it build again. The same over HTTP: test/read-cache.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from '../src/lib/schema.ts';
import { servedCardCache } from '../src/routes/served-cards.ts';
import { task } from './helpers.ts';

interface Card { id: string; build: number }
function board(ids = ['beta.t-one', 'beta.t-two']) {
  const at = { version: 1, tasks: ids.map((id): Task => task({ id })), handsOff: false, specFailed: false, ms: 1_000_000, stalled: {} as Record<string, number>, done: null as number | null };
  const calls = { serve: 0, done: 0, stall: 0 };
  let during = () => {};
  const cache = servedCardCache<Card>({
    boot: 'b00t', store: 'git', version: () => at.version, tasks: () => at.tasks, handsOff: () => at.handsOff, specFailed: () => at.specFailed,
    stall: (t) => { calls.stall++; return at.stalled[t.id] ?? null; }, serve: (t) => { calls.serve++; during(); return { id: t.id, build: calls.serve }; },
    lastDone: () => { calls.done++; return at.done; }, now: () => new Date(at.ms),
  });
  return { at, calls, cache, whileServing: (fn: () => void) => { during = fn; } };
}

test('one build per read key: the same map until an input moves, then a new one', () => {
  const { at, calls, cache } = board();
  const first = cache.all();
  assert.deepEqual([...first.values()].map((c) => c.id), ['beta.t-one', 'beta.t-two']);
  assert.equal(cache.all(), first);
  assert.equal(calls.serve, 2);
  const moves: [string, () => void][] = [['a write', () => { at.version++; }], ['hands-off on', () => { at.handsOff = true; }], ['hands-off off', () => { at.handsOff = false; }], ['the spec index fails', () => { at.specFailed = true; }],
    ['a card stalls', () => { at.stalled['beta.t-one'] = 5; at.ms += 1000; }], ['it stalls a minute longer', () => { at.stalled['beta.t-one'] = 6; at.ms += 1000; }]];
  let last = first;
  for (const [what, move] of moves) {
    const key = cache.readKey();
    move();
    assert.notEqual(cache.readKey(), key, what);
    assert.equal(cache.warm(), null, `${what}: the old build is not current`);
    const next = cache.all();
    assert.notEqual(next, last, what);
    assert.equal(cache.warm(), next, what);
    last = next;
  }
  const served = calls.serve;
  at.ms += 60_000;
  assert.equal(cache.all(), last, 'time alone changes nothing');
  assert.equal(calls.serve, served);
});

test('warm never builds; a build an input moved under is answered but not kept', () => {
  const { at, calls, cache, whileServing } = board();
  assert.equal(cache.warm(), null);
  assert.equal(calls.serve, 0);
  whileServing(() => { at.version = 2; });
  const mixed = cache.all();
  assert.equal(mixed.size, 2);
  assert.equal(cache.warm(), null, 'it may mix two versions');
  whileServing(() => {});
  assert.notEqual(cache.all(), mixed);
});

test('noteInputs: tells once per moved switch, never on the first look or for a write', () => {
  const { at, cache } = board();
  let told = 0;
  const look = () => { cache.noteInputs(() => { told++; at.version++; }); return told; };
  assert.deepEqual([look(), look()], [0, 0]);
  at.version++;
  assert.equal(look(), 0);
  at.handsOff = true;
  assert.deepEqual([look(), look()], [1, 1]);
  at.handsOff = false; at.specFailed = true;
  assert.deepEqual([look(), look()], [2, 2]);
});

test('lastDone: read once per card and version, also when there is none', () => {
  const { at, calls, cache } = board();
  assert.deepEqual([cache.lastDone('beta.t-one'), cache.lastDone('beta.t-one'), calls.done], [null, null, 1]);
  cache.lastDone('beta.t-two');
  assert.equal(calls.done, 2);
  at.done = 7;
  assert.equal(cache.lastDone('beta.t-one'), null, 'the board writes no activity without a new version');
  at.version++;
  assert.deepEqual([cache.lastDone('beta.t-one'), calls.done], [7, 3]);
});

test('stallKey: empty without a stall, looked up at most once per second and version', () => {
  const { at, calls, cache } = board();
  assert.equal(cache.stallKey(), '');
  at.stalled['beta.t-two'] = 3;
  assert.equal(cache.stallKey(), '', 'the same second');
  assert.equal(calls.stall, 2);
  at.ms += 1000;
  const key = cache.stallKey();
  assert.match(key, /^[0-9a-f]{12}$/);
  at.stalled = {}; at.version++;
  assert.equal(cache.stallKey(), '', 'a write in the same second is seen');
});

test('two caches share nothing', () => {
  const a = board(), b = board(['beta.t-three']);
  a.cache.all();
  assert.equal(b.cache.warm(), null);
  assert.deepEqual([...b.cache.all().values()].map((c) => c.id), ['beta.t-three']);
  assert.equal(a.cache.warm()?.size, 2);
});
