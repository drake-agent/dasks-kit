// Which commit a card's PR is at (handoff-naming-order.test.ts), and whose its checks are, when the same checks are sent again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { A, B, board, ID, PR, squash, STORES } from './handoff-board.ts';
import { C, checksAreOf, cold, files, here, LOG, note, same, stays } from './handoff-naming.ts';
import { boardBackend, readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { commitFiles } from '../src/lib/write.ts';

// At another version the version tells, whatever the clock.
const TIMES = [[0, true], [60_000, true], [0, false]] as const;
for (const [name, on] of STORES) for (const [step, same] of TIMES) {
  const kind = `${name}, step ${step}, version kept ${same}`;

  test(`${kind}: the same checks sent again after a file list changed and put back by hand name their commit again`, () => {
    for (const warm of [true, false]) on((b, exportNow) => {
      const what = `read before ${warm}`;
      b.finish(PR(1)); b.link(PR(1), files(A)); b.evidence(B);
      for (let round = 1; round <= 2; round++) {
        b.outside(files(C), { same }); if (round === 2) exportNow(); b.outside(files(A), { same });
        if (warm) assert.equal(here(b), A, `${what}, round ${round}: put back`);
        b.evidence(B); assert.equal(here(b), B, `${what}, round ${round}`);
      }
      stays(b, PR(1), B, what);
    }, step);
  });
}

for (const [name, on] of STORES) test(`${name}: checks sent again after a PR was linked and unlinked by hand are of the next PR, those not sent again of that one`, () => {
  for (const sha of [B, '']) for (const again of [true, false]) for (const warm of [true, false]) on((b, exportNow) => {
    const what = `commit ${sha && 'b'}, again ${again}, read before ${warm}`, read = () => { if (warm) b.read(); };
    b.evidence(sha); read(); b.outside({ pr: PR(1) }, same); exportNow(); b.outside({ pr: '' }, same); read();
    if (again) b.evidence(sha); else note(b);
    read(); checksAreOf(b, again ? 2 : 1, what);
  }, 0);
  // an older log put back by hand records no checks
  on((b, exportNow) => {
    b.evidence(A); const log = readFileSync(path.join(b.root, LOG), 'utf8'); b.evidence(B);
    b.outside({ pr: PR(1) }, same); exportNow(); b.outside({ pr: '' }, same); commitFiles(b.root, [{ rel: LOG, content: log }], 'by hand');
    checksAreOf(b, 1, 'an older log');
  }, 0);
});

for (const [name, on] of STORES) test(`${name}: checks without a commit sent twice in one second on a linked PR are taken both times, and leave it at its commit`, () => {
  for (const [head, by] of [['', 'none'], [A, 'list'], [B, 'checks']] as const) on((b, exportNow) => {
    const what = `head by ${by}`, counted = () => JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8')).checked ?? 0;
    b.finish(PR(1)); if (by === 'list') b.link(PR(1), files(A)); if (by === 'checks') b.evidence(B);
    const before = counted(), first = b.evidence(''); exportNow();
    assert.deepEqual(b.evidence(''), first, `${what}: the same reply`); assert.equal('ci_sha' in first, false, what);
    assert.equal(counted(), before + 2, `${what}: both counted`);
    const told = (when: string) => {
      assert.deepEqual([here(b), readCardFacts(b.root, ID).evidence?.made_for, b.read().blockers], [head || undefined, PR(1), ['evidence_failed']], `${what}: ${when}`);
      if (boardBackend() === 'git') assert.equal(cold(b), head || undefined, `${what}: ${when}, cold`);
    };
    told('at once'); b.link(PR(2)); assert.deepEqual(b.read().blockers, [], `${what}: another PR`); b.link(PR(1)); told('linked again');
  }, 0);
});

test('the same checks sent twice in one second are taken both times', () => {
  const b = board({}, 0);
  try { b.finish(PR(1)); b.evidence(B); b.evidence(B); assert.equal(here(b), B); } finally { b.cleanup(); }
});

test('the log still tells the order of checks sent again when the history before it is gone', () => {
  const b = board({}, 0), away = () => { b.outside(files(C), { same: true }); b.outside(files(A), { same: true }); };
  try {
    b.finish(PR(1)); b.link(PR(1), files(A)); b.evidence(B); away(); b.evidence(B);
    squash(b.root); assert.deepEqual([here(b), cold(b)], [B, B]);
    away(); assert.deepEqual([here(b), cold(b)], [A, A], 'put back since');
    b.evidence(B); stays(b, PR(1), B, 'and checked again');
  } finally { b.cleanup(); }
});
