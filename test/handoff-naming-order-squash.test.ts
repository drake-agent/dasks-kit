// Which PR takes work done without one when the board's history before it was cut off (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, AGENT, B, board, type Board, ID, PR, squash } from './handoff-board.ts';
import { C, cold, D, files, here, legacyLog, same } from './handoff-naming.ts';
import { updateTask } from '../src/lib/write.ts';

test('commits named without a PR keep their order and go to the PR linked next when the history before them is gone', () => {
  const clean = { verdict: 'clean', open: 0 };
  const away = (b: Board, n: number, sha = '') => { b.outside({ pr: PR(n), ...files(sha) }, same); b.outside({ pr: '', ...files('') }, same); };
  const told = (b: Board, want: string, what: string) => assert.deepEqual([here(b), cold(b)], [want, want], what);
  for (const legacy of [false, true]) for (const step of [0, 60_000]) for (const since of [false, true]) {
    // since: another PR is linked for a moment after the cut, and takes them
    const what = `legacy ${legacy}, step ${step}, linked since ${since}`, two = board({}, step), one = board({}, step);
    const cut = (b: Board) => { if (legacy) legacyLog(b); squash(b.root); if (since) away(b, 3); b.outside({ pr: PR(since ? 3 : 2) }, same); };
    try {
      two.finish(PR(2)); two.link(PR(2), files(B)); two.link(''); away(two, 1); two.evidence(A); two.evidence(C); cut(two);
      told(two, C, `${what}: the later of two`);
      two.review(1, { head: C, ...clean }); two.review(2, { head: A, ...clean }); told(two, C, `${what}: a late review of the earlier`);
      if (since) { two.link(PR(2)); assert.equal(here(two), B, `${what}: not of the PR after`); }

      one.finish(PR(2)); one.link(PR(2), files(B)); one.link(''); one.evidence(''); away(one, 1, D); one.evidence(A); cut(one);
      told(one, A, `${what}: after the list of another PR`);
      one.link(PR(1)); assert.equal(here(one), D, `${what}: that PR`);
      one.link(PR(2)); assert.equal(here(one), since ? B : A, `${what}: the PR before`);
    } finally { two.cleanup(); one.cleanup(); }
  }
});

test('commits named without a PR go to the PR linked by hand before the history was cut off, unless a version came between', () => {
  const clean = { verdict: 'clean', open: 0 };
  for (const [legacy, step] of [[false, 0], [true, 60_000]] as const) for (const how of ['at once', 'after another for a moment', 'at a later version'] as const) {
    const what = `legacy ${legacy}, step ${step}, linked ${how}`, b = board({}, step);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('');
      if (how === 'after another for a moment') { b.outside({ pr: PR(1), ...files(D) }, same); b.outside({ pr: '', ...files('') }, same); }
      b.evidence(A); b.evidence(C);
      if (legacy) legacyLog(b);
      if (how === 'at a later version') { b.outside({ pr: PR(3) }); b.outside({ pr: '' }); b.outside({ pr: PR(2) }); } else b.outside({ pr: PR(2) }, same);
      squash(b.root);
      // PR 3 took them, but nothing is left to tell
      const want = how === 'at a later version' ? B : C;
      assert.deepEqual([here(b), cold(b)], [want, want], what);
      if (want === B) continue;
      b.review(1, { head: C, ...clean }); b.review(2, { head: A, ...clean });
      assert.deepEqual([here(b), cold(b)], [C, C], `${what}: a late review of the earlier`);
      b.outside({ pr: '' }, same); b.outside({ pr: PR(3) }, same); assert.deepEqual([here(b), cold(b)], [undefined, undefined], `${what}: not of the PR after`);
      b.link(PR(2)); assert.equal(here(b), C, `${what}: linked again`);
    } finally { b.cleanup(); }
  }
});

test('a file list committed with the PR link before the history was cut off is newer than work done without a PR', () => {
  for (const by of ['list', 'checks'] as const) for (const step of [0, 60_000]) {
    const b = board({}, step), what = `${by}, step ${step}`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('');
      if (by === 'list') updateTask(b.root, ID, files(A), AGENT, { now: b.now() }); else b.evidence(A);
      b.outside({ pr: PR(2), ...files(D) }, { same: true }); squash(b.root); assert.deepEqual([here(b), cold(b)], [D, D], what);
    } finally { b.cleanup(); }
  }
});

test('work done without a PR stays with the PR that was linked when the history was cut off, not with the one linked after it', () => {
  for (const by of ['list', 'checks'] as const) for (const step of [0, 60_000]) {
    const b = board({}, step), what = `${by}, step ${step}`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files(''));
      if (by === 'list') updateTask(b.root, ID, files(A), AGENT, { now: b.now() }); else b.evidence(A);
      b.outside({ pr: PR(1) }, same); squash(b.root); assert.deepEqual([here(b), cold(b)], [A, A], `${what}: PR 1`);
      b.outside({ pr: '', ...files('') }, same); b.outside({ pr: PR(2) }, same); assert.deepEqual([here(b), cold(b)], [B, B], `${what}: PR 2`);
      b.link(PR(1)); assert.equal(here(b), A, `${what}: PR 1 again`); b.link(PR(2)); assert.equal(here(b), B, `${what}: PR 2 again`);
    } finally { b.cleanup(); }
  }
});
