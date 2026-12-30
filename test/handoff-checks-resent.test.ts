// The same checks sent again, within one second and at one card version, are the same file: the PR they are for is still the one
// linked after they were sent last, not one linked by hand and taken back before that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, AGENT, type Board, ID, PR, STORES } from './handoff-board.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { writeEvidence } from '../src/lib/evidence.ts';

const madeFor = (b: Board) => readCardFacts(b.root, ID).evidence?.made_for;
const send = (b: Board, sha: string) => writeEvidence(b.root, ID, { ...(sha ? { ci_sha: sha } : {}), checks: [{ name: 'unit', status: 'fail' }] }, AGENT, { now: b.now() });

for (const [name, on] of STORES) for (const sha of [A, '']) for (const warm of [true, false])
  test(`${name}, ${sha ? 'with' : 'without'} a commit, read before ${warm}: checks sent again after a PR was linked for a moment are for the next one`, () => on((b, exportNow) => {
    send(b, sha);
    for (const n of [1, 3]) {
      b.outside({ pr: PR(n) }, { same: true }); exportNow(); b.outside({ pr: '' }, { same: true });
      if (warm) assert.equal(madeFor(b), PR(1), 'not sent again yet');
      if (n === 1) continue;
      send(b, sha);
      if (warm) assert.equal(madeFor(b), '', 'sent again, no PR since');
    }
    b.link(PR(2));
    assert.equal(madeFor(b), PR(2));
    assert.ok(b.read().blockers.includes('evidence_failed'));
  }, 0));
