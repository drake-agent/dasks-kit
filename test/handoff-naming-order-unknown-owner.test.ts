// A file list or a commit another PR may have taken is no PR's own until it is written for one (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, B, board, type Board, inStore, PR, squash } from './handoff-board.ts';
import { C, cold, files, here, legacyLog, list, note, same } from './handoff-naming.ts';
import { boardBackend } from '../src/lib/board-files.ts';

for (const cut of ['after the link', 'before the link', 'before the link, and again after it', 'no'] as const)
  test(`a file list made without a PR and kept while PR 1 was linked for a moment is not taken for PR 2, history cut off: ${cut}`, () => {
    // Real case: a person edits only the pr line of a card file, commits it each time, and then squashes the board's history
    for (const legacy of [false, true]) for (const noted of [false, true]) {
      const name = `legacy ${legacy}, noted ${noted}`;
      const setup = (b: Board) => {
        b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, A); if (legacy) legacyLog(b);
        b.outside({ pr: PR(1) }); b.outside({ pr: '' });
        if (cut.startsWith('before')) squash(b.root);
        if (noted) { note(b); b.read(); }
        b.outside({ pr: PR(2) }, same); if (cut.includes('after')) squash(b.root);
      };
      const told = (b: Board) => {
        const at = (want: string | undefined, what: string) => { assert.equal(here(b), want, `${name}: ${what}`); if (boardBackend() === 'git') assert.equal(cold(b), want, `${name}: ${what}, cold`); };
        at(B, 'linked'); note(b); b.link(PR(2), { summary: 'As it is.' }); at(B, 'written since');
        b.outside({ pr: PR(3) }, same); at(undefined, 'nor of a PR linked by hand later'); b.outside({ pr: PR(2) }, same); at(B, 'and back');
        b.link(PR(3)); at(undefined, 'nor by the board'); b.link(PR(2)); at(B, 'linked again');
      };
      const b = board({}, 0); try { setup(b); told(b); } finally { b.cleanup(); }
      if (cut.includes('after')) inStore((x) => told(x), 0, setup);
    }
  });

test('a file list of unknown origin becomes the PR\'s own once it is written for it, by hand or by the board', () => {
  // Real case: after such a squash the runner stores the list of the PR's head again, or a person commits a new one
  for (const [what, write, want] of [
    ['the same by the board', (b: Board) => list(b, A), A], ['another by the board', (b: Board) => list(b, C), C], ['another by hand', (b: Board) => b.outside(files(C), same), C],
  ] as const) {
    const b = board({}, 0);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, A); b.outside({ pr: PR(1) }); b.outside({ pr: '' }); b.outside({ pr: PR(2) }, same); squash(b.root);
      assert.equal(here(b), B, what); write(b); assert.deepEqual([here(b), cold(b)], [want, want], what);
      note(b); b.link(PR(1)); b.link(PR(2)); assert.equal(here(b), want, `${what}: linked again`);
    } finally { b.cleanup(); }
  }
});

test('a commit another PR may have taken goes to no PR, also when the history is cut off again', () => {
  // Real case: a board is squashed again after a manual link and a note.
  for (const by of ['list', 'checks'] as const) {
    const b = board({}, 0), told = (want: string | undefined, what: string) => assert.deepEqual([here(b), cold(b)], [want, want], `${by}: ${what}`);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); if (by === 'list') list(b, A); else b.evidence(A);
      b.outside({ pr: PR(1) }); b.outside({ pr: '' }); squash(b.root);
      b.outside({ pr: PR(2) }, same); squash(b.root); told(B, 'cut twice');
      note(b); squash(b.root); told(B, 'cut after a note');
      b.link(PR(3)); squash(b.root); told(undefined, 'a PR without a commit'); b.link(PR(2)); told(B, 'linked again');
      b.link(PR(2), files(A)); told(A, 'listed for it');
    } finally { b.cleanup(); }
  }
});
