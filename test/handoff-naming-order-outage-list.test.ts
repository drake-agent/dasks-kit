// A file list made by hand while the card's history cannot be read (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { A, B, board, type Board, ID, PR, squash } from './handoff-board.ts';
import { C, cold, D, files, here, list, LOG, note, unreadable } from './handoff-naming.ts';
import { readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { commitFiles } from '../src/lib/write.ts';

test('a file list made by hand without a PR waits through board writes while the history cannot be read, and the history then tells who took it', () => {
  // Real case: a person commits a file list to the card file, and git times out while an agent adds a note, stores work or links the PR
  for (const before of ['a PR', 'checks'] as const) for (const act of ['note', 'link', 'list', 'checks'] as const) for (const taken of ['no', 'at one version', 'at another version'] as const) {
    const b = board({}, 0), what = `after ${before}, ${act}, taken by PR 1 ${taken}`, newer = act === 'list' || act === 'checks', how = { same: taken === 'at one version' };
    const at = (want: string | undefined, when: string) => assert.equal(b.read().summary.coverage.commit.current?.sha, want, `${what}: ${when}`);
    try {
      if (before === 'a PR') { b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); } else b.evidence(D);
      b.outside(files(A)); if (taken !== 'no') { b.outside({ pr: PR(1) }, how); b.outside({ pr: '' }, how); }
      unreadable(() => {
        at(A, 'found'); if (act === 'note') note(b); if (act === 'list') list(b, C); if (act === 'checks') b.evidence(C);
        at(newer ? C : A, 'written'); note(b); b.link(PR(2)); at(newer ? C : A, 'linked');
      });
      const left = before === 'a PR' ? B : undefined; // what PR 2 was at before
      assert.equal(cold(b), newer ? C : taken === 'no' ? A : left, `${what}: readable again`);
      b.outside({ pr: PR(1), ...files('') }); assert.equal(cold(b), taken === 'no' ? undefined : A, `${what}: PR 1`);
    } finally { b.cleanup(); }
  }
  // older work another PR may have taken is not kept with it
  const b = board({}, 0);
  try {
    b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); b.evidence(C); b.outside({ pr: PR(1) }); b.outside({ pr: '', ...files(A) });
    unreadable(() => { note(b); b.link(PR(2)); }); squash(b.root); assert.equal(cold(b), A);
    const { heads } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8')) as { heads: { sha: string }[] };
    assert.ok(!heads.some((h) => h.sha === C)); assert.equal(readCardFacts(b.root, ID).evidence?.made_for, null); assert.deepEqual(b.read().blockers, ['evidence_failed']);
  } finally { b.cleanup(); }
});

/** How a card without a PR got its file list by hand: with a log of the board, before it had one, or with one of format 1. */
const LISTED_BY_HAND: [string, (b: Board) => void][] = [
  ['logged', (b) => { b.finish(PR(1)); b.link('', files('')); b.outside(files(A)); }],
  ['logged, after older work', (b) => { b.finish(PR(1)); b.link('', files('')); list(b, C); b.outside(files(A)); }],
  ['no log yet', (b) => { b.outside(files(A)); }],
  ['format 1', (b) => {
    commitFiles(b.root, [{ rel: LOG, content: JSON.stringify({ v: 1, card: ID, links: [{ version: 1, pr: '' }], heads: [] }) + '\n' }], 'as an older board left it');
    b.outside(files(A));
  }],
];

test('while the history cannot be read, a file list made by hand waits for a PR through board writes that change neither', () => {
  // Real case: git times out on a busy Mac after an agent wrote the file list into the card file; the board then adds a note or a review
  for (const [how, start] of LISTED_BY_HAND) for (const by of ['note', 'review'] as const) for (const squashed of [false, true]) {
    const b = board({}, 0), what = `${how}, ${by}, squashed ${squashed}`;
    try {
      start(b);
      unreadable(() => {
        assert.equal(here(b), A, `${what}: read`);
        if (by === 'note') note(b); else b.review();
        assert.equal(here(b), A, `${what}: written`);
        note(b); note(b); assert.equal(here(b), A, `${what}: noted`);
        b.link(PR(2)); assert.equal(here(b), A, `${what}: linked`);
      });
      if (squashed) squash(b.root);
      assert.equal(cold(b), A, `${what}: readable again`);
    } finally { b.cleanup(); }
  }
});

test('while the history cannot be read, work the board stores after a file list made by hand goes to the next PR', () => {
  // Real case: the same, and the agent then stores newer work on the board and opens the PR
  for (const [how, start] of LISTED_BY_HAND) for (const by of ['list', 'checks'] as const) for (const noted of [false, true]) for (const squashed of [false, true]) {
    const b = board({}, 0), what = `${how}, ${by}, noted ${noted}, squashed ${squashed}`;
    try {
      start(b);
      unreadable(() => {
        if (noted) note(b);
        if (by === 'list') list(b, B); else b.evidence(B);
        if (noted) note(b);
        b.link(PR(2)); assert.equal(here(b), B, `${what}: linked`);
      });
      if (squashed) squash(b.root);
      assert.equal(cold(b), B, `${what}: readable again`);
    } finally { b.cleanup(); }
  }
});
