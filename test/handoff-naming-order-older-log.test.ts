// Which commit a card's PR is at (handoff-naming-order.test.ts) when its log is an older one, or the list on the card another PR's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { A, B, board, PR, squash, STORES } from './handoff-board.ts';
import { C, cold, files, here, LOG, note, same, stays } from './handoff-naming.ts';
import { boardBackend, readFileSync } from '../src/lib/board-files.ts';
import { commitFiles } from '../src/lib/write.ts';

for (const [name, on] of STORES) test(`${name}: an older log put back by hand does not take back the commit of checks recorded since`, () => {
  for (const by of ['list', 'checks', 'list after the same checks'] as const) for (const warm of [true, false]) on((b, exportNow) => {
    const what = `${by} in the old log, read before ${warm}`;
    b.finish(PR(1)); b.link(PR(1), files(A)); if (by === 'checks') b.evidence(A);
    if (by === 'list after the same checks') { b.evidence(B); b.link(PR(1), files(A)); }
    const log = readFileSync(path.join(b.root, LOG), 'utf8');
    b.evidence(B); if (warm) assert.equal(here(b), B, what);
    exportNow(); commitFiles(b.root, [{ rel: LOG, content: log }], 'by hand');
    stays(b, PR(1), B, what);
    b.link(PR(1), files(C)); assert.equal(here(b), C, `${what}: a newer file list`);
  }, 0);
  // a file list newer than the checks stands
  on((b, exportNow) => {
    b.finish(PR(1)); b.link(PR(1), files(A)); const log = readFileSync(path.join(b.root, LOG), 'utf8');
    b.evidence(B); b.link(PR(1), files(C)); exportNow(); commitFiles(b.root, [{ rel: LOG, content: log }], 'by hand');
    stays(b, PR(1), C, 'a newer list');
  }, 0);
});

for (const [name, on] of STORES) test(`${name}: a file list left behind by another PR becomes the PR's own once it was changed and put back by hand`, () => {
  for (const noted of [true, false]) for (const cut of [true, false]) on((b, exportNow) => {
    const what = `noted ${noted}, history cut ${cut}`;
    b.finish(PR(1)); b.link(PR(1), files(A)); b.link(PR(2), files(B)); b.outside({ pr: PR(3) }, same);
    if (noted) note(b);
    if (cut && noted && boardBackend() === 'git') squash(b.root);
    assert.equal(here(b), undefined, `${what}: listed for the other PR`); exportNow();
    b.outside(files(C), same); b.outside(files(B), same); stays(b, PR(3), B, what);
    b.link(PR(2)); assert.equal(here(b), B, `${what}: the other PR`); b.link(PR(1)); assert.equal(here(b), A, `${what}: the first`);
  }, 0);
});

test('a log from before the board counted what it named reads as before, and counts from the next naming on', () => {
  const b = board({}, 0);
  try {
    b.finish(PR(1)); b.link(PR(1), files(A)); b.evidence(B);
    const { named, ...old } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8'));
    assert.equal(named, 2);
    commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(old, null, 1) + '\n' }], 'as an older board left it'); squash(b.root);
    b.outside(files(C), { same: true }); b.outside(files(A), { same: true }); assert.deepEqual([here(b), cold(b)], [A, A]);
    b.evidence(B); stays(b, PR(1), B, 'checked again');
  } finally { b.cleanup(); }
});
