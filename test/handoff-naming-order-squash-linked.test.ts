// A PR linked by hand after work without one is at the same commit whether the history was cut off or not
// (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, B, board, type Board, inStore, PR, squash } from './handoff-board.ts';
import { cold, files, here, legacyLog, list, note, same } from './handoff-naming.ts';
import { boardBackend } from '../src/lib/board-files.ts';

const BEFORE: [string, (b: Board) => void, string, string][] = [
  // what was done without a PR; the list committed with PR 2; the commit PR 2 is at
  ['checks at the version of a note', (b) => { note(b); b.evidence(A); }, '', A],
  ['a file list after checks without a commit', (b) => { b.evidence(''); list(b, A); }, '', A],
  ['checks, and the old file list put back with the link', (b) => b.evidence(A), B, B],
  ['checks, then PR 1 for a moment at other versions', (b) => { b.evidence(A); b.outside({ pr: PR(1) }); b.outside({ pr: '' }); }, '', B],
  ['a file list, then PR 1 for a moment at other versions', (b) => { list(b, A); b.outside({ pr: PR(1), ...files('') }); b.outside({ pr: '' }); }, '', B],
  ['a file list kept while PR 1 was linked for a moment at other versions', (b) => { list(b, A); b.outside({ pr: PR(1) }); b.outside({ pr: '' }); }, '', B],
  ['checks, then PR 1 with a file list of their commit, kept since', (b) => { b.evidence(A); b.outside({ pr: PR(1), ...files(A) }); b.outside({ pr: '' }); }, '', B],
];
for (const [what, work, listed, want] of BEFORE) test(`a PR linked by hand after ${what} is at the same commit whether its history was cut off or not`, () => {
  for (const legacy of [false, true]) for (const cut of ['no', 'before the link', 'after the link'] as const) {
    const name = `legacy ${legacy}, cut ${cut}`;
    const setup = (b: Board) => {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); work(b); if (legacy) legacyLog(b);
      if (cut === 'before the link') squash(b.root);
      b.outside({ pr: PR(2), ...(listed ? files(listed) : {}) }, same); if (cut === 'after the link') squash(b.root);
    };
    const told = (b: Board) => {
      assert.equal(here(b), want, name); if (boardBackend() === 'git') assert.equal(cold(b), want, `${name}, cold`);
      note(b); assert.equal(here(b), want, `${name}: noted`);
      b.link(PR(3)); assert.equal(here(b), undefined, `${name}: another PR`); b.link(PR(2)); assert.equal(here(b), want, `${name}: linked again`);
    };
    const b = board({}, 0); try { setup(b); told(b); } finally { b.cleanup(); }
    if (cut === 'after the link') inStore((x) => told(x), 0, setup);
  }
});
