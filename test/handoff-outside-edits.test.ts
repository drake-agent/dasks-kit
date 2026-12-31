// A card whose PR or file list was changed outside the board, by a plain commit of its file: whose its reviews and checks are
// then, and which commit it is at (src/lib/pr-recovery.ts). In git and in the SQLite store, in the process that read
// the card before and in a new one, and across the board's own later writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { A, AGENT, B, board, type Board, BOTH, BOUND, CTX, git, ID, PR, squash, STORES } from './handoff-board.ts';
import { boardBackend, readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { prLogFile } from '../src/lib/pr-links.ts';
import { commitFiles, readTask, serializeTask, updateTask } from '../src/lib/write.ts';

const C = 'c'.repeat(40), LOG = 'data/pr-links/beta/t-old.json';
const FACTS = path.resolve(import.meta.dirname, '../src/lib/card-handoff.ts');
interface PrLogFile { links: { version: number; pr: string }[] }
const links = (b: Board) => (JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8')) as PrLogFile).links.map((l) => [l.version, l.pr]);
const files = (sha: string) => ({ touches_actual: `${sha[0]}.ts`, touches_sha: sha });
const list = (b: Board, sha: string) => updateTask(b.root, ID, files(sha), AGENT, { now: b.now() });
const note = (b: Board, text = 'Still on it.') => updateTask(b.root, ID, {}, AGENT, { now: b.now(), appendNote: text });
const at = (b: Board) => b.read().summary.coverage.commit.current?.sha[0];

interface Origins { evidence: string | null | undefined; reviews: (string | null | undefined)[]; head: string | undefined }
const origins = (b: Board): Origins => { const f = readCardFacts(b.root, ID); return { evidence: f.evidence?.made_for, reviews: f.reviewRuns.map((r) => r.made_for), head: f.pr_head?.sha }; };
/** The same as a process that never read the board tells it. The git store only: the SQLite one is opened by this process. */
function cold(b: Board): Origins {
  const code = `const { readCardFacts } = await import(process.argv[1]); const f = readCardFacts(process.argv[2], ${JSON.stringify(ID)});
    process.stdout.write(JSON.stringify({ evidence: f.evidence?.made_for, reviews: f.reviewRuns.map((r) => r.made_for), head: f.pr_head?.sha }))`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, FACTS, b.root], { encoding: 'utf8', ...BOUND }));
}
/** Told alike by this process and a new one. */
function both(b: Board, want: Partial<Origins>, what: string): void {
  for (const [who, got] of [['here', origins(b)], ...(boardBackend() === 'git' ? [['cold', cold(b)]] : [])] as [string, Origins][])
    for (const k of Object.keys(want) as (keyof Origins)[]) assert.deepEqual(got[k], want[k], `${what}, ${who}: ${k}`);
}
/** The `git log` runs of `run`. */
function lookups(b: Board, run: () => void): number {
  const trace = path.join(b.root, 'trace.log'); fs.rmSync(trace, { force: true }); process.env.GIT_TRACE = trace;
  try { run(); } finally { delete process.env.GIT_TRACE; }
  return fs.existsSync(trace) ? (fs.readFileSync(trace, 'utf8').match(/built-in: git log/g) ?? []).length : 0;
}

for (const [name, on] of STORES) {
  test(`${name}: work from before two links made by hand is of the first of them`, () => {
    for (const readBefore of [false, true]) for (const same of [false, true]) on((b, exportNow) => {
      const what = `read before ${readBefore}, version kept ${same}`;
      b.review(); b.evidence(); if (readBefore) assert.deepEqual(b.read().blockers, BOTH);
      b.outside({ status: 'review', pr: PR(1) }, { same }); exportNow(); if (readBefore) assert.deepEqual(b.read().blockers, BOTH);
      b.outside({ pr: PR(2) }, { same });
      assert.deepEqual([b.read().blockers, b.read().next], [[], 'review'], what);
      // checks name the card's version only: without a new one for the link, the stamp tells
      both(b, { evidence: PR(1), reviews: [PR(1)] }, what);
    });
  });

  test(`${name}: linking the first of them again on the board brings that work back for good`, () => on((b, exportNow) => {
    b.review(); b.evidence(); b.outside({ status: 'review', pr: PR(1) }); b.outside({ pr: PR(2) }); exportNow();
    b.link(PR(1));
    assert.deepEqual([b.read().blockers, b.read().next], [BOTH, 'fix_findings']);
    assert.deepEqual(links(b).slice(-3), [[2, PR(1)], [3, PR(2)], [4, PR(1)]], 'the board keeps the links it did not make');
    both(b, { evidence: PR(1), reviews: [PR(1)], head: A }, 'back');
    b.link(PR(2)); assert.deepEqual(b.read().blockers, []);
    b.link(''); assert.deepEqual(b.read().blockers, []);
    b.link(PR(1)); note(b); assert.deepEqual(b.read().blockers, BOTH, 'after more writes');
    both(b, { evidence: PR(1), reviews: [PR(1)] }, 'later');
  }));

  test(`${name}: an old card read before its first link is read again when it was linked by hand`, () => {
    for (const stamp of [{ card_pr: '', card_version: 1 }, { card_version: 1 }, {}]) on((b, exportNow) => {
      const what = JSON.stringify(stamp);
      b.old.review(1, stamp); b.old.evidence();
      for (let i = 0; i < 2; i++) assert.deepEqual(b.read().blockers, BOTH, what);
      b.outside({ pr: PR(1) }); exportNow(); assert.deepEqual(b.read().blockers, BOTH, what);
      b.outside({ pr: PR(2) }); assert.deepEqual(b.read().blockers, [], what);
      both(b, { evidence: PR(1), reviews: [PR(1)] }, what);
      b.link(PR(1)); assert.deepEqual(b.read().blockers, BOTH, `${what}: back`);
    });
  });

  test(`${name}: a log that holds only a part of the links, or none, does not hide the stored ones`, () => {
    const partial = [
      { v: 1, card: ID, links: [{ version: 0, pr: '' }], heads: [] }, { v: 1, card: ID, links: [], heads: [] },
      { v: 1, card: ID, whole: true, links: [{ version: 1, pr: '' }, { version: 3, pr: PR(2) }], heads: [] }, // as a write after links made by hand left it
    ];
    for (const log of partial) for (const stamp of [{}, { card_pr: '', card_version: 1 }]) on((b, exportNow) => {
      const what = JSON.stringify([log.links, stamp]);
      b.old.review(1, stamp); commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(log) }], 'log');
      b.outside({ pr: PR(1) }); exportNow(); b.outside({ pr: PR(2) });
      assert.deepEqual(b.read().blockers, [], what); both(b, { reviews: [PR(1)] }, what);
      b.link(PR(3)); b.link(PR(1)); assert.deepEqual(b.read().blockers, ['review_open'], `${what}: back`);
      both(b, { reviews: [PR(1)] }, `${what}: back`);
    });
  });

  test(`${name}: a file list committed by hand moves the PR to its commit, and the board's later writes move it on`, () => {
    for (const step of [0, 60_000]) on((b, exportNow) => {
      b.finish(PR(1)); list(b, A); assert.equal(at(b), 'a');
      b.outside(files(B)); exportNow();
      assert.equal(at(b), 'b'); both(b, { head: B }, 'by hand');
      note(b); b.link(PR(1), { summary: 'At B.' });
      assert.deepEqual([at(b), b.read().summary.coverage.commit.status], ['b', 'current']); both(b, { head: B }, 'kept');
      b.review(1, { head: A, verdict: 'clean', open: 0 });
      assert.deepEqual([at(b), b.read().summary.coverage.review.status], ['b', 'stale'], 'a late review of the commit it left');
      b.evidence(C); assert.equal(at(b), 'c'); both(b, { head: C }, 'checked since');
      list(b, A); assert.equal(at(b), 'a', 'listed again on the board');
      b.outside(files(C)); assert.equal(at(b), 'c', 'by hand to a commit known from checks');
      b.link(PR(2)); assert.equal(at(b), undefined); b.link(PR(1)); assert.equal(at(b), 'c', 'and back');
    }, step);
  });

  test(`${name}: a file list that says the same again after the board wrote another is news each time`, () => {
    for (const step of [0, 60_000]) on((b, exportNow) => {
      b.finish(PR(1)); b.link(PR(1), files(A));
      for (let round = 1; round <= 3; round++) {
        b.outside(files(B)); if (round === 2) exportNow();
        for (let i = 0; i < 2; i++) assert.equal(at(b), 'b', `round ${round}: by hand`);
        both(b, { head: B }, `round ${round}`);
        if (round === 2) { b.evidence(C); note(b); assert.equal(at(b), 'c'); b.outside(files(A)); b.outside(files(B)); assert.equal(at(b), 'b', 'changed and put back after checks'); both(b, { head: B }, 'put back'); }
        b.link(PR(1), files(A)); assert.equal(at(b), 'a', `round ${round}: on the board`);
      }
      b.outside(files(B)); assert.equal(at(b), 'b'); b.evidence(A); assert.equal(at(b), 'a', 'checked last'); both(b, { head: A }, 'checked last');
      note(b); assert.equal(at(b), 'a');
      // the same for the link
      for (let round = 1; round <= 2; round++) { b.outside({ pr: PR(2), touches_actual: '', touches_sha: '' }); assert.equal(at(b), undefined); b.link(PR(1)); assert.equal(at(b), 'a', `link, round ${round}`); }
    }, step);
  });

  test(`${name}: checks and reviews that came after a file list made by hand keep their order`, () => on((b) => {
    const clean = { verdict: 'clean', open: 0 };
    b.finish(PR(1)); list(b, A); b.outside(files(B)); b.evidence(A);
    assert.equal(at(b), 'a', 'A was checked after B was listed');
    both(b, { head: A }, 'checked last');
    b.outside(files(C)); b.review(1, { head: C, ...clean }); b.review(2, { head: B, ...clean });
    b.link(PR(1), { summary: 'At C.' });
    assert.deepEqual([at(b), b.read().summary.coverage.review.status], ['c', 'stale'], 'B was left before');
  }));

  test(`${name}: a PR linked and unlinked by hand still takes the work from before it`, () => on((b, exportNow) => {
    b.review(); b.evidence(); note(b);
    b.outside({ pr: PR(1) }); exportNow(); b.outside({ pr: '' });
    assert.deepEqual(b.read().blockers, []); both(b, { evidence: PR(1), reviews: [PR(1)] }, 'unlinked');
    note(b); b.link(PR(2)); assert.deepEqual(b.read().blockers, [], 'not of the next one');
    b.link(PR(1)); assert.deepEqual(b.read().blockers, BOTH);
  }));

  test(`${name}: work made before a PR linked by hand is set aside as soon as that PR is unlinked, whatever the version says`, () => {
    for (const same of [true, false]) for (const kind of ['today', 'version only', 'no version'] as const) on((b, exportNow) => {
      const what = `${kind}, version kept ${same}`;
      if (kind === 'today') { b.review(); b.evidence(); } else { b.old.review(1, kind === 'version only' ? { card_version: 1 } : {}); b.old.evidence(); }
      assert.deepEqual(b.read().blockers, BOTH, what);
      b.outside({ pr: PR(1) }, { same }); exportNow(); b.outside({ pr: '' }, { same });
      for (let i = 0; i < 2; i++) { assert.deepEqual(b.read().blockers, [], what); note(b); }
      both(b, { evidence: PR(1), reviews: [PR(1)] }, what);
      b.review(2, { head: B }); assert.deepEqual(b.read().blockers, ['review_open'], `${what}: newer work waits for the next PR`);
      b.outside({ pr: PR(2) }, { same: true }); b.outside({ pr: '' }, { same: true }); assert.deepEqual(b.read().blockers, [], `${what}: and is set aside with it`);
      b.link(PR(2)); assert.deepEqual(b.read().blockers, ['review_open']); both(b, { evidence: PR(1), reviews: [PR(1), PR(2)] }, what);
    });
  });

  test(`${name}: a file list changed and put back by hand names its commit again, after checks or a review of another`, () => {
    const clean = { verdict: 'clean', open: 0 };
    for (const same of [true, false]) for (const by of ['checks', 'review', 'old checks'] as const) for (const step of [0, 60_000]) on((b, exportNow) => {
      const what = `${by}, version kept ${same}, step ${step}`, old = by === 'old checks';
      if (old) { b.old.finish(PR(1)); b.old.edit(files(A)); b.old.evidence(B); } else { b.finish(PR(1)); list(b, A); }
      if (by === 'checks') b.evidence(B);
      if (by === 'review') { b.review(1, { head: A, ...clean }); b.review(2, { head: B, ...clean }); }
      assert.equal(at(b), 'b', what); note(b); assert.equal(at(b), 'b', what);
      b.outside(files(C), { same }); exportNow(); b.outside(files(A), { same });
      for (let i = 0; i < 2; i++) { assert.equal(at(b), 'a', what); note(b); }
      both(b, { head: A }, what);
      if (by === 'review') b.review(3, { head: B, ...clean }); else b.evidence(B);
      assert.equal(at(b), 'b', `${what}: and moves on again`);
      b.outside(files(C), { same: true }); b.outside(files(A), { same: true }); assert.equal(at(b), 'a', `${what}: and back again`);
      b.link(PR(2)); b.link(PR(1)); assert.equal(at(b), 'a', `${what}: kept when the PR was left`);
    }, step);
  });

  test(`${name}: a PR linked and unlinked by hand at one version takes the work from before it, when the board links the next`, () => {
    for (const kind of ['today', 'version only', 'no version'] as const) for (const warm of [false, true]) on((b, exportNow) => {
      const what = `${kind}, read before ${warm}`, read = () => { if (warm) b.read(); };
      if (kind === 'today') { b.review(); b.evidence(); } else { b.old.review(1, kind === 'version only' ? { card_version: 1 } : {}); b.old.evidence(); }
      read(); b.outside({ pr: PR(1) }, { same: true }); exportNow(); b.outside({ pr: '' }, { same: true }); read();
      for (const n of [2, 1, 2, 1]) {
        b.link(PR(n), { summary: `On ${n}.` });
        assert.deepEqual([b.read().blockers, at(b)], n === 1 ? [BOTH, 'a'] : [[], undefined], `${what}, on ${n}`);
        both(b, { evidence: PR(1), reviews: [PR(1)] }, `${what}, on ${n}`);
      }
      b.link(PR(2)); b.review(2, { head: B }); assert.deepEqual(b.read().blockers, ['review_open'], `${what}: its own review`);
    });
  });

  test(`${name}: work that names a version but no PR goes by the order it was stored in when links by hand kept that version`, () => {
    for (const stamp of [{}, { card_version: 1 }]) for (const readBefore of [false, true]) on((b, exportNow) => {
      const what = `${JSON.stringify(stamp)}, read before ${readBefore}`;
      b.old.review(1, stamp); b.old.evidence(); if (readBefore) assert.deepEqual(b.read().blockers, BOTH);
      b.outside({ pr: PR(1) }, { same: true }); exportNow(); if (readBefore) assert.deepEqual(b.read().blockers, BOTH);
      b.outside({ pr: PR(2) }, { same: true });
      assert.deepEqual(b.read().blockers, [], what); both(b, { evidence: PR(1), reviews: [PR(1)] }, what);
      b.link(PR(1)); note(b); assert.deepEqual(b.read().blockers, BOTH, `${what}: back`); both(b, { evidence: PR(1), reviews: [PR(1)], head: A }, `${what}: back`);
      b.review(2, { head: B }); b.link(PR(2)); assert.deepEqual(b.read().blockers, []);
      both(b, { evidence: PR(1), reviews: [PR(1), PR(1)] }, `${what}: and a newer review, by its stamp`);
      b.evidence(B); both(b, { evidence: PR(2), reviews: [PR(1), PR(1)] }, `${what}: and newer checks`);
    });
    // made between the two links, or between two times without a PR
    for (const old of [true, false]) on((b, exportNow) => {
      b.outside({ pr: PR(1) }, { same: true });
      if (old) { b.old.review(1, { card_version: 1 }); b.old.evidence(); } else { b.outside({ pr: '' }, { same: true }); b.review(); b.evidence(); }
      exportNow(); b.outside({ pr: PR(2) }, { same: true });
      const want = old ? PR(1) : PR(2); both(b, { evidence: want, reviews: [want] }, `between, old ${old}`);
      b.link(PR(3)); both(b, { evidence: want, reviews: [want] }, `between, old ${old}, replaced`);
    });
    on((b, exportNow) => {
      b.review(); b.evidence(); b.outside({ pr: PR(1) }, { same: true }); exportNow(); b.outside({ pr: '' }, { same: true }); b.outside({ pr: PR(2) }, { same: true });
      both(b, { evidence: PR(1), reviews: [PR(1)] }, 'linked, unlinked and linked at one version');
      b.link(PR(1)); assert.deepEqual(b.read().blockers, BOTH);
    });
  });

  const REAL = 'Real case: a person edits only the pr line of a card file and commits it';
  /** PR 1 listed at a, with an open review and a failed check of a; then PR 2 listed at b. */
  const onSecond = (b: Board) => { b.finish(PR(1)); list(b, A); b.review(); b.evidence(); b.link(PR(2)); list(b, B); assert.deepEqual([at(b), b.read().blockers], ['b', []]); };

  test(`${REAL} (${name}): the PR it returns to is at its own commit, now and after the board's later writes`, () => {
    for (const same of [false, true]) for (const step of [0, 60_000]) on((b, exportNow) => {
      const what = `version kept ${same}, step ${step}`;
      onSecond(b); exportNow(); b.outside({ pr: PR(1) }, { same });
      for (let i = 0; i < 2; i++) assert.deepEqual([at(b), b.read().blockers], ['a', BOTH], what);
      both(b, { head: A, evidence: PR(1), reviews: [PR(1)] }, what);
      note(b); assert.deepEqual([at(b), b.read().blockers], ['a', BOTH], `${what}: noted`); both(b, { head: A }, `${what}: noted`);
      for (let round = 1; round <= 2; round++) {
        b.link(PR(2)); assert.deepEqual([at(b), b.read().blockers], ['b', []], `${what}: on PR 2, round ${round}`);
        b.link(PR(1)); assert.deepEqual([at(b), b.read().blockers], ['a', BOTH], `${what}: on PR 1, round ${round}`);
      }
      both(b, { head: A }, `${what}: relinked`);
    }, step);
  });

  test(`${REAL} (${name}): the file list stays with its PR while the card has none`, () => {
    for (const same of [false, true]) for (const noted of [false, true]) on((b, exportNow) => {
      const what = `version kept ${same}, noted ${noted}`;
      onSecond(b); b.outside({ pr: '' }, { same }); exportNow(); assert.equal(at(b), undefined, `${what}: unlinked`);
      if (noted) { note(b); assert.equal(at(b), undefined, `${what}: unlinked, noted`); }
      b.outside({ pr: `${PR(1)}/files` }, { same });
      assert.deepEqual([at(b), b.read().blockers], ['a', BOTH], what); both(b, { head: A }, what);
      b.link(PR(2)); assert.equal(at(b), 'b', what); b.link(PR(1)); assert.equal(at(b), 'a', what);
    });
  });

  test(`${REAL} (${name}): a PR never linked before has no commit until a file list is written for it`, () => {
    for (const same of [false, true]) for (const sha of [B, C]) for (const noted of [false, true]) on((b, exportNow) => {
      const what = `version kept ${same}, then ${sha[0]}, noted ${noted}`;
      onSecond(b); b.outside({ pr: PR(3) }, { same }); exportNow();
      assert.equal(at(b), undefined, what); both(b, { head: undefined }, what);
      if (noted) { note(b); assert.equal(at(b), undefined, `${what}: noted`); }
      list(b, sha); assert.equal(at(b), sha[0], `${what}: listed`); both(b, { head: sha }, `${what}: listed`);
      note(b); b.link(PR(1)); assert.equal(at(b), 'a', what); b.link(PR(3)); assert.equal(at(b), sha[0], `${what}: and back`);
      // the same commit written for PR 3 is its own from then on, whatever the card file alone shows
      list(b, B); b.outside({ pr: PR(1) }, { same }); assert.equal(at(b), 'a', what); b.outside({ pr: PR(3) }, { same }); assert.equal(at(b), 'b', what);
    });
  });

  test(`${REAL} (${name}): a file list written for the PR and put back in a later commit is still found after a board write`, () => {
    for (const same of [false, true]) for (const step of [0, 60_000]) on((b, exportNow) => {
      const what = `version kept ${same}, step ${step}`;
      onSecond(b); b.outside({ pr: PR(3) }, { same }); note(b); assert.equal(at(b), undefined, what); exportNow();
      b.outside({ pr: PR(1), touches_sha: C }); b.outside({ pr: PR(3), touches_sha: B });
      for (let i = 0; i < 2; i++) assert.equal(at(b), 'b', what);
      both(b, { head: B }, what); note(b); both(b, { head: B }, `${what}: noted`);
      b.link(PR(1)); assert.equal(at(b), 'c', `${what}: PR 1`); b.link(PR(3)); assert.equal(at(b), 'b', `${what}: and back`);
      // the same while the card has no PR: the list is then of the next one linked
      b.link(PR(2)); list(b, B); b.outside({ pr: '' }, { same }); note(b); assert.equal(at(b), undefined, `${what}: unlinked`);
      b.outside({ pr: PR(1), touches_sha: C }); b.outside({ pr: '', touches_sha: B });
      b.link(PR(4)); assert.equal(at(b), 'b', `${what}: PR 4`); both(b, { head: B }, `${what}: PR 4`);
    }, step);
  });

  test(`${REAL} (${name}): controls, a file list changed with the PR or after it, or written before any PR, does count`, () => {
    for (const same of [false, true]) {
      on((b) => { onSecond(b); b.outside({ pr: PR(1), touches_sha: C }, { same }); assert.deepEqual([at(b), b.read().blockers], ['c', BOTH], 'together'); both(b, { head: C }, 'together'); });
      on((b, exportNow) => { onSecond(b); b.outside({ pr: PR(1) }, { same }); exportNow(); b.outside({ touches_sha: C }, { same }); assert.deepEqual([at(b), b.read().blockers], ['c', BOTH], 'after'); both(b, { head: C }, 'after'); });
      on((b, exportNow) => { list(b, A); exportNow(); b.outside({ pr: PR(1) }, { same }); assert.equal(at(b), 'a', 'before any PR'); both(b, { head: A }, 'before any PR'); });
    }
  });

  test(`${REAL} (${name}): the first PR takes work done before any PR in the order it was done, also when linked only for a moment`, () => {
    for (const same of [false, true]) {
      on((b, exportNow) => { list(b, B); b.evidence(); exportNow(); b.outside({ pr: PR(1) }, { same }); assert.equal(at(b), 'a', 'checks newer than the list'); note(b); assert.equal(at(b), 'a', 'noted'); });
      on((b, exportNow) => { list(b, A); b.outside({ pr: PR(3) }, { same }); exportNow(); b.outside({ pr: '' }, { same }); b.link(PR(2)); assert.equal(at(b), undefined, 'the list went to PR 3'); });
    }
  });
}

test('old work committed together with a link is placed only when its version tells on which side', () => {
  const together = (b: Board, version: number, same: boolean) => {
    const cur = readTask(b.root, ID), bundle = { card: ID, card_version: version, ci_sha: A, checks: [{ name: 'unit', status: 'fail' }], recorded_at: '2026-12-01T01:00:00Z' };
    const row = { pass: 1, head: A, verdict: 'open', open: 1, noted: 0, card_version: version };
    commitFiles(b.root, [{ rel: cur.file, content: serializeTask({ ...cur, pr: PR(2), version: same ? cur.version : String(Number(cur.version) + 1) }) },
      { rel: 'data/evidence/beta/t-old.json', content: JSON.stringify(bundle) }, { rel: 'data/review-runs/beta/t-old.jsonl', content: JSON.stringify(row) + '\n' }], 'by hand');
  };
  for (const [version, same, want] of [[2, false, PR(1)], [3, false, PR(2)], [2, true, null]] as const) {
    const b = board();
    try {
      b.outside({ pr: PR(1) }); together(b, version, same); b.outside({ pr: PR(3) });
      both(b, { evidence: want, reviews: [want] }, `version ${version}, kept ${same}`);
      assert.deepEqual(b.read().blockers, want ? [] : BOTH);
    } finally { b.cleanup(); }
  }
});

test('at the first link, waiting work is of that PR only when the stored versions show that no other came between', () => {
  for (const lose of ['squashed', 'cut before the work', 'unreadable'] as const) for (const old of [false, true]) {
    if (lose === 'unreadable' && old) continue; // nothing tells of old work then, linked or not
    const b = board(), what = `${lose}, old ${old}`;
    try {
      if (lose === 'cut before the work') { note(b); squash(b.root); }
      if (old) { b.old.review(1, { card_version: Number(readTask(b.root, ID).version) }); b.old.evidence(); } else { b.review(); b.evidence(); }
      if (lose !== 'cut before the work') { b.outside({ pr: PR(1) }, { same: true }); b.outside({ pr: '' }, { same: true }); }
      if (lose === 'squashed') squash(b.root);
      const want = lose === 'cut before the work' ? PR(2) : null;
      if (lose === 'unreadable') {
        const repo = path.join(b.root, '.git'), away = path.join(b.root, 'not-git'), cur = readTask(b.root, ID);
        fs.renameSync(repo, away);
        const next = { ...cur, version: '2', pr: PR(2) }, [log] = prLogFile(b.root, cur, { next });
        fs.renameSync(away, repo);
        commitFiles(b.root, [{ rel: cur.file, content: serializeTask(next) }, log], 'linked while git could not tell');
        // until it can, the commit goes by the log, which saw it wait at this very version; the history then gives it to PR 1
        assert.deepEqual([origins(b).reviews, origins(b).head, b.read().blockers], [[null], A, BOTH], what);
        assert.deepEqual(cold(b), { evidence: PR(1), reviews: [PR(1)] }, `${what}: readable again`);
        continue;
      }
      b.link(PR(2)); both(b, { evidence: want, reviews: [want] }, what); assert.deepEqual(b.read().blockers, BOTH, what);
      b.link(PR(3)); assert.deepEqual(b.read().blockers, want ? [] : BOTH, `${what}: replaced`);
    } finally { b.cleanup(); }
  }
});

test('old checks edited since keep the PR they were made on; new ones of the same version are of theirs', () => {
  const b = board();
  try {
    b.old.evidence(); b.outside({ pr: PR(1) }, { same: true });
    const rel = 'data/evidence/beta/t-old.json', bundle = JSON.parse(readFileSync(path.join(b.root, rel), 'utf8'));
    both(b, { evidence: PR(1) }, 'before'); b.old.evidence(B); both(b, { evidence: PR(1) }, 'new ones on it');
    const again = JSON.parse(readFileSync(path.join(b.root, rel), 'utf8'));
    commitFiles(b.root, [{ rel, content: JSON.stringify({ ...again, summary: 'x' }) }], 'by hand'); both(b, { evidence: PR(1) }, 'edited');
    b.outside({ pr: PR(2) }, { same: true }); both(b, { evidence: PR(1) }, 'replaced');
    commitFiles(b.root, [{ rel, content: JSON.stringify(again) }], 'by hand'); both(b, { evidence: PR(1) }, 'edited on the second');
    commitFiles(b.root, [{ rel, content: JSON.stringify({ ...bundle, recorded_at: '2026-12-02T01:00:00Z' }) }], 'by hand'); both(b, { evidence: PR(2) }, 'made on the second');
  } finally { b.cleanup(); }
});

test('old work of a version that links by hand kept stays unknown when no history tells the order', () => {
  for (const lose of ['squashed', 'unreadable'] as const) {
    const b = board();
    try {
      b.old.review(1, { card_version: 1 }); b.old.evidence(); if (lose === 'unreadable') b.read();
      b.outside({ pr: PR(1) }, { same: true }); b.outside({ pr: PR(2) }, { same: true });
      if (lose === 'squashed') squash(b.root); else fs.renameSync(path.join(b.root, '.git'), path.join(b.root, 'not-git'));
      both(b, { evidence: null, reviews: [null] }, lose); assert.deepEqual(b.read().blockers, BOTH);
      if (lose === 'squashed') { b.link(PR(3)); both(b, { evidence: null, reviews: [null] }, 'linked since'); assert.deepEqual(b.read().blockers, BOTH); }
    } finally { b.cleanup(); }
  }
});

test('git is asked nothing for ordinary cards and writes, once for a change by hand, and once per board commit while a card is open', () => {
  const b = board(), other = () => commitFiles(b.root, [{ rel: 'data/x.txt', content: String(b.now()) }], 'another card');
  const beat = () => updateTask(b.root, ID, {}, AGENT, { now: b.now(), beat: true }), reads = () => { for (let i = 0; i < 4; i++) b.read(); };
  try {
    b.review(); b.evidence(); // the first of them reads what came before the log
    assert.equal(lookups(b, () => { for (let i = 0; i < 3; i++) { note(b); b.read(); } }), 4, 'writes and reads, while a commit waits for a PR: once per commit of the board');
    assert.equal(lookups(b, reads), 0, 'no more reads, while it waits');
    assert.equal(lookups(b, () => { other(); reads(); other(); reads(); }), 2, 'once per commit');
    assert.equal(lookups(b, () => { other(); b.link(PR(1), { summary: 'Linked.' }); }), 1, 'the first link');
    assert.equal(lookups(b, () => { list(b, A); }), 1, 'its first file list');
    assert.equal(lookups(b, () => {
      for (let i = 0; i < 3; i++) { note(b); b.read(); beat(); b.read(); other(); b.read(); }
      list(b, A); b.review(2, { head: A }); b.evidence(A); reads();
      list(b, B); reads(); // the last review and checks are of a commit the PR left
    }), 0, 'a linked card, at its file list');
    b.evidence(C);
    assert.equal(lookups(b, () => { for (let i = 0; i < 3; i++) { note(b); beat(); } }), 0, 'writes, while checks are ahead of the file list');
    assert.equal(lookups(b, () => { reads(); other(); reads(); }), 2, 'reads, once per commit');
    assert.equal(lookups(b, () => { list(b, C); }), 0, 'the file list follows, read before at this commit');
    assert.equal(lookups(b, () => { reads(); other(); reads(); }), 0, 'and closes it');
    for (const pr of ['', PR(1), PR(3), PR(1)]) assert.equal(lookups(b, () => { other(); b.link(pr); }), 1, `a write that changes the PR, to ${pr}`);
    assert.equal(lookups(b, () => { for (let i = 0; i < 3; i++) { note(b); beat(); } }), 0, 'writes, without a file list');
    assert.equal(lookups(b, () => { reads(); other(); reads(); }), 2, 'reads without one, once per commit');
    b.outside({ pr: PR(2), ...files(A) });
    assert.equal(lookups(b, reads), 1, 'one change by hand');
    assert.equal(lookups(b, () => { note(b); for (let i = 0; i < 3; i++) { note(b); b.read(); } }), 0, 'taken in by the next write');
    assert.deepEqual(links(b).at(-1), [Number(readTask(b.root, ID).version) - 4, PR(2)]);
  } finally { b.cleanup(); }
});

test('a change by hand that is not committed yet counts, and is read again once it is', () => {
  const b = board();
  try {
    b.review(); b.evidence(); b.outside({ pr: PR(1) });
    const file = path.join(b.root, readTask(b.root, ID).file), text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace(PR(1), PR(2)).replace(/^version:.*$/m, 'version: 3'));
    assert.equal(lookups(b, () => { for (let i = 0; i < 4; i++) assert.deepEqual(b.read().blockers, []); }), 1);
    git(b.root, 'commit', '-qam', 'by hand'); assert.deepEqual(b.read().blockers, []);
    both(b, { evidence: PR(1), reviews: [PR(1)] }, 'committed');
  } finally { b.cleanup(); }
});

test('links made by hand that no history can tell leave the work before them unknown: it keeps blocking', () => {
  for (const lose of ['squashed', 'unreadable'] as const) for (const written of [false, true]) {
    const b = board(), what = `${lose}, written ${written}`;
    try {
      b.review(); b.evidence(); b.outside({ pr: PR(1) }); b.outside({ pr: PR(2) });
      const repo = path.join(b.root, '.git'), away = path.join(b.root, 'not-git');
      if (lose === 'squashed') squash(b.root); else fs.renameSync(repo, away);
      assert.deepEqual([origins(b).reviews, b.read().blockers], [[null], BOTH], what);
      if (lose === 'squashed') {
        if (written) { b.link(PR(3)); note(b); }
        both(b, { evidence: null, reviews: [null] }, what); assert.deepEqual(b.read().blockers, BOTH, what);
      } else { fs.renameSync(away, repo); assert.deepEqual(cold(b).reviews, [PR(1)], `${what}: readable again`); }
    } finally { b.cleanup(); }
  }
});

test('a link taken back with the card file is no link: the work waits for the next one', () => {
  const b = board();
  try {
    b.review(); b.evidence(); const before = git(b.root, 'rev-parse', 'HEAD');
    b.outside({ pr: PR(1) }); assert.deepEqual(b.read().blockers, BOTH);
    git(b.root, 'checkout', '-q', before, '--', readTask(b.root, ID).file); git(b.root, 'commit', '-qm', 'put back');
    both(b, { evidence: '', reviews: [''] }, 'put back');
    updateTask(b.root, ID, { pr: PR(2), pr_summary: 'A PR' }, AGENT, { now: b.now(), context: CTX });
    both(b, { evidence: PR(2), reviews: [PR(2)] }, 'linked');
  } finally { b.cleanup(); }
});
