// Which commit a card's PR is at is the one named last, in the order the writes were stored: also when a change made by hand
// was undone since, or a write names the same commit again, so that neither the card nor its version, the checks or the
// clock show the order. In git and in the SQLite store, in the process that read the card before and in a new one.
// Here: a file list or a PR changed by hand and put back. The other handoff-naming-order-*.test.ts files each take one more
// way the order can hide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, B, PR, STORES } from './handoff-board.ts';
import { C, D, files, here, stays } from './handoff-naming.ts';

// At another version the version tells, whatever the clock.
const TIMES = [[0, true], [60_000, true], [0, false]] as const;
for (const [name, on] of STORES) for (const [step, same] of TIMES) {
  const kind = `${name}, step ${step}, version kept ${same}`;

  test(`${kind}: a file list made and cleared by hand leaves the PR at the commit it named`, () => {
    for (const [listed, warm] of [[true, true], [true, false], [false, true]]) on((b, exportNow) => {
      const what = `listed before ${listed}, read before ${warm}`;
      b.finish(PR(1)); if (listed) b.link(PR(1), files(A)); b.evidence(B); if (warm) assert.equal(here(b), B, what);
      b.outside(files(C), { same }); exportNow(); b.outside(files(''), { same });
      stays(b, PR(1), C, what);
      b.evidence(B); assert.equal(here(b), B, `${what}: and checked again`);
    }, step);
  });

  test(`${kind}: a PR linked by hand for a moment is at the commit it was at then, once the board links it`, () => {
    for (const [older, warm] of [[true, false], [false, true]]) on((b, exportNow) => {
      const what = `linked before ${older}, read before ${warm}`;
      b.finish(PR(1)); if (older) { b.link(PR(2), files(D)); b.link(PR(1)); } b.link(PR(1), files(A));
      b.outside({ pr: PR(2), ...files(B) }, { same }); exportNow(); b.outside({ pr: PR(1), ...files(A) }, { same });
      if (warm) assert.equal(here(b), A, what);
      b.link(PR(2)); stays(b, PR(2), B, what);
      b.link(PR(1)); assert.equal(here(b), A, `${what}: the first one`);
    }, step);
  });
}
