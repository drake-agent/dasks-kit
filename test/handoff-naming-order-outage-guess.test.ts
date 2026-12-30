// What the log could only guess while the card's history could not be read (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { A, B, board, type Board, ID, PR, squash } from './handoff-board.ts';
import { cold, D, files, list, note, same, unreadable } from './handoff-naming.ts';
import { prLogFile } from '../src/lib/pr-links.ts';
import { commitFiles, readTask, serializeTask } from '../src/lib/write.ts';

test('what the log guessed while the history could not be read gives way to the history, for each PR and for good', () => {
  // Real case: a person edits the file list and the PR line of a card by hand, and git times out while the board links the next PR
  type Case = [string, (b: Board, how: { same: boolean }) => void, number, string | undefined, string | undefined];
  const cases: Case[] = [ // what came before the outage; the PR that had the list; the commits of PR 2 and of that PR
    ['listed by the board, then PR 1 for a moment', (b, how) => { list(b, A); b.outside({ pr: PR(1) }, how); b.outside({ pr: '' }, how); }, 1, undefined, A],
    ['listed by hand, then PR 1 for a moment', (b, how) => { b.link(PR(3)); b.link(''); b.outside(files(A), how); b.outside({ pr: PR(1) }, how); b.outside({ pr: '' }, how); }, 1, undefined, A],
    ['listed by hand on PR 1, which is then unlinked', (b, how) => { b.link(PR(2), files(B)); b.link(PR(1)); b.outside(files(A), how); b.outside({ pr: '' }, how); }, 1, B, A],
    ['the same, and PR 2 has no commit', (b, how) => { b.link(PR(1)); b.outside(files(A), how); b.outside({ pr: '' }, how); }, 1, undefined, A],
  ];
  for (const [before, start, owner, two, one] of cases) for (const same of [true, false]) for (const by of ['board', 'hand'] as const) for (const relisted of [false, true]) {
    const b = board({}, 0), what = `${before}, version kept ${same}, linked by ${by}, listed again ${relisted}`;
    try {
      start(b, { same });
      unreadable(() => {
        if (by === 'board') b.link(PR(2)); else { b.outside({ pr: PR(2) }, { same }); note(b); }
        if (relisted) list(b, A); // the board says it is PR 2's own now
      });
      const want = relisted ? A : two, at = (pr: number, sha: string | undefined, when: string) => { assert.equal(cold(b), sha, `${what}: PR ${pr}, ${when}`); };
      at(2, want, 'readable again'); note(b); at(2, want, 'noted');
      b.outside({ pr: PR(owner), ...files('') }); at(owner, one, 'linked'); b.outside({ pr: PR(2) }); at(2, want, 'linked again');
    } finally { b.cleanup(); }
  }
});

test('a guess of the log stands when the history that could tell is squashed before it was read again; what it knew to be unknown is not guessed', () => {
  // Real case: the same, and the board's history is squashed before the next write
  const cases: [string, (b: Board) => void, string][] = [
    ['listed without a PR, then PR 1 for a moment at one version', (b) => { b.link(''); list(b, A); b.outside({ pr: PR(1) }, same); b.outside({ pr: '' }, same); }, A],
    ['listed by hand on PR 1, which is then unlinked', (b) => { b.link(PR(1)); b.outside(files(A)); b.outside({ pr: '' }); }, B],
  ];
  for (const [what, start, want] of cases) {
    const b = board({}, 0);
    try {
      b.link(PR(2), files(B)); start(b); unreadable(() => b.link(PR(2))); squash(b.root);
      assert.equal(cold(b), want, what);
    } finally { b.cleanup(); }
  }
});

test('a PR change written while git could not tell is completed once it can', () => {
  const b = board({}, 0);
  try {
    b.finish(PR(2)); b.link(PR(2), files(D)); b.link(PR(1), files(A));
    b.outside({ pr: PR(2), ...files(B) }, { same: true }); b.outside({ pr: PR(1), ...files(A) }, { same: true });
    const repo = path.join(b.root, '.git'), away = path.join(b.root, 'not-git'), cur = readTask(b.root, ID);
    const next = { ...cur, version: String(Number(cur.version) + 1), pr: PR(2), ...files('') };
    fs.renameSync(repo, away);
    const [log] = prLogFile(b.root, cur, { next });
    fs.renameSync(away, repo);
    commitFiles(b.root, [{ rel: cur.file, content: serializeTask(next) }, log], 'linked while git could not tell');
    assert.equal(cold(b), B);
  } finally { b.cleanup(); }
});
