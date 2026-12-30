// Which commit a card's PR is at is the one named last, in the order the writes were stored: also when a change made by hand
// was undone since, or a write names the same commit again, so that neither the card nor its version, the checks or the
// clock show the order. In git and in the SQLite store, in the process that read the card before and in a new one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { A, AGENT, B, board, type Board, git, ID, inStore, PR, squash, STORES } from './handoff-board.ts';
import { boardBackend, readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { prLogFile } from '../src/lib/pr-links.ts';
import { commitFiles, readTask, serializeTask, updateTask } from '../src/lib/write.ts';

const C = 'c'.repeat(40), D = 'd'.repeat(40), LOG = 'data/pr-links/beta/t-old.json';
const COMMIT = path.resolve(import.meta.dirname, '../src/lib/handoff-commit.ts'), WRITE = path.resolve(import.meta.dirname, '../src/lib/write.ts');
const files = (sha: string) => ({ touches_actual: sha && `${sha[0]}.ts`, touches_sha: sha });
const note = (b: Board) => updateTask(b.root, ID, {}, AGENT, { now: b.now(), appendNote: 'Still on it.' });
const here = (b: Board) => b.read().summary.coverage.commit.current?.sha;
/** As a new process tells it. */
function cold(b: Board): string | undefined {
  const code = `const { commitNow } = await import(process.argv[1]), { readTask } = await import(process.argv[2]);
    process.stdout.write(commitNow(process.argv[3], readTask(process.argv[3], ${JSON.stringify(ID)}))?.sha ?? '')`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', code, COMMIT, WRITE, b.root], { encoding: 'utf8' }) || undefined;
}
const FACTS = path.resolve(import.meta.dirname, '../src/lib/card-handoff.ts');
/** The PR the card's checks were made for, told alike by this process and a new one, whichever PR is linked; they block only on theirs. */
function checksAreOf(b: Board, n: number, what: string): void {
  for (const pr of [2, 1, 2]) {
    b.link(PR(pr)); if (pr === 1) note(b);
    assert.deepEqual([readCardFacts(b.root, ID).evidence?.made_for, b.read().blockers], [PR(n), pr === n ? ['evidence_failed'] : []], `${what}, on ${pr}`);
    if (boardBackend() !== 'git') continue;
    const code = 'const { readCardFacts } = await import(process.argv[1]); process.stdout.write(String(readCardFacts(process.argv[2], process.argv[3]).evidence.made_for))';
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code, FACTS, b.root, ID], { encoding: 'utf8' }), PR(n), `${what}, on ${pr}, cold`);
  }
}
/** Told alike by this process and a new one, and still after later writes and with the PR left and linked again. */
function stays(b: Board, pr: string, want: string, what: string): void {
  const told = (when: string) => {
    assert.equal(here(b), want, `${what}: ${when}`);
    if (boardBackend() === 'git') assert.equal(cold(b), want, `${what}: ${when}, cold`);
  };
  told('at once');
  note(b); b.link(pr, { summary: 'As it is.' }); b.review(1, { head: want, verdict: 'clean', open: 0 }); told('after a note, a summary and a review');
  b.link(PR(8)); assert.equal(here(b), undefined, `${what}: another PR`); b.link(pr); told('linked again');
}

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
  const same = { same: true };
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
    const what = `noted ${noted}, history cut ${cut}`, same = { same: true };
    b.finish(PR(1)); b.link(PR(1), files(A)); b.link(PR(2), files(B)); b.outside({ pr: PR(3) }, same);
    if (noted) note(b);
    if (cut && noted && boardBackend() === 'git') squash(b.root);
    assert.equal(here(b), undefined, `${what}: listed for the other PR`); exportNow();
    b.outside(files(C), same); b.outside(files(B), same); stays(b, PR(3), B, what);
    b.link(PR(2)); assert.equal(here(b), B, `${what}: the other PR`); b.link(PR(1)); assert.equal(here(b), A, `${what}: the first`);
  }, 0);
});

for (const [name, on] of STORES) test(`${name}: a commit named without a PR goes to the first PR linked after it only, also when that was linked by hand for a moment`, () => {
  const same = { same: true };
  for (const by of ['checks', 'list', 'checks replaced since'] as const) for (const warm of [true, false]) on((b, exportNow) => {
    const what = `${by}, read before ${warm}`, read = () => { if (warm) b.read(); };
    b.finish(PR(2)); b.link(PR(2), files(B)); b.link('');
    if (by === 'list') updateTask(b.root, ID, files(A), AGENT, { now: b.now() }); else b.evidence(A);
    read(); b.outside({ pr: PR(1), ...files(A) }, same); exportNow(); read(); b.outside({ pr: '', ...files('') }, same); read();
    const last = by === 'checks replaced since' ? D : B; // named after PR 1 was unlinked again, so of PR 2
    if (last === D) b.evidence(D);
    b.link(PR(2)); stays(b, PR(2), last, what);
    if (by === 'checks') checksAreOf(b, 1, what);
    b.link(PR(1)); assert.equal(here(b), A, `${what}: the first PR`);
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

test('commits named without a PR keep their order and go to the PR linked next when the history before them is gone', () => {
  const same = { same: true }, clean = { verdict: 'clean', open: 0 };
  const older = (b: Board) => { // a board from before the log counted what it named
    const { named: _named, checked: _checked, ...old } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8'));
    commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(old, null, 1) + '\n' }], 'as an older board left it');
  };
  const away = (b: Board, n: number, sha = '') => { b.outside({ pr: PR(n), ...files(sha) }, same); b.outside({ pr: '', ...files('') }, same); };
  const told = (b: Board, want: string, what: string) => assert.deepEqual([here(b), cold(b)], [want, want], what);
  for (const legacy of [false, true]) for (const step of [0, 60_000]) for (const since of [false, true]) {
    // since: another PR is linked for a moment after the cut, and takes them
    const what = `legacy ${legacy}, step ${step}, linked since ${since}`, two = board({}, step), one = board({}, step);
    const cut = (b: Board) => { if (legacy) older(b); squash(b.root); if (since) away(b, 3); b.outside({ pr: PR(since ? 3 : 2) }, same); };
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
  const same = { same: true }, clean = { verdict: 'clean', open: 0 };
  for (const [legacy, step] of [[false, 0], [true, 60_000]] as const) for (const how of ['at once', 'after another for a moment', 'at a later version'] as const) {
    const what = `legacy ${legacy}, step ${step}, linked ${how}`, b = board({}, step);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('');
      if (how === 'after another for a moment') { b.outside({ pr: PR(1), ...files(D) }, same); b.outside({ pr: '', ...files('') }, same); }
      b.evidence(A); b.evidence(C);
      if (legacy) { // as a board from before the log counted what it named left it
        const { named: _named, checked: _checked, ...old } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8'));
        commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(old, null, 1) + '\n' }], 'by an older board');
      }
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
    const b = board({}, step), what = `${by}, step ${step}`, same = { same: true };
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files(''));
      if (by === 'list') updateTask(b.root, ID, files(A), AGENT, { now: b.now() }); else b.evidence(A);
      b.outside({ pr: PR(1) }, same); squash(b.root); assert.deepEqual([here(b), cold(b)], [A, A], `${what}: PR 1`);
      b.outside({ pr: '', ...files('') }, same); b.outside({ pr: PR(2) }, same); assert.deepEqual([here(b), cold(b)], [B, B], `${what}: PR 2`);
      b.link(PR(1)); assert.equal(here(b), A, `${what}: PR 1 again`); b.link(PR(2)); assert.equal(here(b), B, `${what}: PR 2 again`);
    } finally { b.cleanup(); }
  }
});

// Work without a PR, then PR 2 again by hand; squashed after or before that, or not at all.
const same = { same: true };
const list = (b: Board, sha: string) => updateTask(b.root, ID, files(sha), AGENT, { now: b.now() });
const legacyLog = (b: Board) => { // as a board from before the log counted what it named left it
  const { named: _named, checked: _checked, ...old } = JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8'));
  commitFiles(b.root, [{ rel: LOG, content: JSON.stringify(old, null, 1) + '\n' }], 'by an older board');
};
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

test('in a history too long to be read whole, a commit named without a PR still goes to the first PR linked after it only', () => {
  // Real case: a card whose file list was committed by hand more than 500 times, all but the newest of them out of reach
  for (const n of [2, 502]) {
    const b = board({}, 0);
    try {
      b.finish(PR(3)); b.link(PR(3), files(C));
      const cur = readTask(b.root, ID), ref = git(b.root, 'symbolic-ref', 'HEAD'), file = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
      const commits = Array.from({ length: n }, (_, i) => `commit ${ref}\ncommitter T <t@example.com> ${1_800_000_000 + i} +0000\n${file('by hand')}${i ? '' : `from ${ref}^0\n`}M 100644 inline ${cur.file}\n${file(serializeTask({ ...cur, ...files(i % 2 ? C : D), version: String(Number(cur.version) + i + 1) }))}`);
      execFileSync('git', ['-C', b.root, 'fast-import', '--quiet'], { input: commits.join('') }); git(b.root, 'reset', '-q', '--hard');
      assert.equal(Number(git(b.root, 'rev-list', '--count', 'HEAD', '--', cur.file)) > 500, n > 500); assert.equal(here(b), C, `${n} changes`);
      b.link(PR(2), files(B)); b.link('', files('')); b.evidence(A); b.outside({ pr: PR(1), ...files(A) }, same); b.outside({ pr: '', ...files('') }, same);
      b.link(PR(2)); assert.deepEqual([here(b), cold(b), readCardFacts(b.root, ID).evidence?.made_for], [B, B, PR(1)], `${n} changes: PR 2`);
      b.link(PR(1)); assert.equal(here(b), A, `${n} changes: PR 1`);
      b.link('', files('')); note(b); b.evidence(D); b.outside({ pr: PR(2) }, same); assert.deepEqual([here(b), cold(b)], [D, D], `${n} changes: checked at a later version`);
    } finally { b.cleanup(); }
  }
});

test('work without a PR still waits for the next one after board notes and a squash, unless a PR was linked by hand in between', () => {
  // Real case: checks or a file list stored before the PR is opened, some notes on the card, and a squash of the board's history
  for (const by of ['list', 'checks'] as const) for (const legacy of [false, true]) for (const hidden of ['no', 'at another version', 'at one version', 'at one version, between notes'] as const) {
    const what = `${by}, legacy ${legacy}, PR 1 ${hidden}`, how = { same: hidden !== 'at another version' }, b = board({}, 0);
    const away = () => { b.outside({ pr: PR(1), ...(by === 'list' ? files(A) : {}) }, how); b.outside({ pr: '' }, how); };
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); if (by === 'list') list(b, A); else b.evidence(A);
      if (legacy) legacyLog(b);
      if (hidden === 'at one version, between notes') note(b);
      if (hidden !== 'no') away();
      note(b); updateTask(b.root, ID, {}, AGENT, { now: b.now(), beat: true }); note(b); squash(b.root);
      const want = hidden === 'no' ? A : B;
      note(b); b.link(PR(2)); assert.deepEqual([here(b), cold(b)], [want, want], what);
      squash(b.root); assert.deepEqual([here(b), cold(b)], [want, want], `${what}: squashed again`);
      b.link(PR(3)); assert.equal(here(b), undefined, `${what}: another PR`); b.link(PR(2)); assert.equal(here(b), want, `${what}: linked again`);
    } finally { b.cleanup(); }
  }
  // checked again between two squashes
  const twice = board({}, 0);
  try {
    twice.finish(PR(2)); twice.link(PR(2), files(B)); twice.link('', files('')); twice.evidence(C); squash(twice.root); twice.evidence(A); note(twice); squash(twice.root);
    twice.link(PR(2)); assert.deepEqual([here(twice), cold(twice)], [A, A], 'checked and squashed twice');
  } finally { twice.cleanup(); }
  // kept in the SQLite store after such a squash
  for (const by of ['list', 'checks'] as const) inStore((b, exportNow) => { note(b); exportNow(); b.link(PR(2)); assert.equal(here(b), A, `store, ${by}`); }, 0, (b) => {
    b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); if (by === 'list') list(b, A); else b.evidence(A); note(b); squash(b.root);
  });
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

test('new work without a PR waits as of its own write, also after older work of unknown origin was cut off', () => {
  // Real case: a listed commit is cleared by hand, the history squashed and a note added; then the next commit is checked or listed
  for (const by of ['list', 'checks'] as const) for (const cut of ['before the link', 'after the link'] as const) for (const hand of [true, false]) {
    const b = board({}, 0), what = `${by}, cut ${cut}, linked by hand ${hand}`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, C); b.outside(files('')); squash(b.root); note(b);
      if (by === 'list') list(b, A); else b.evidence(A);
      if (cut === 'before the link') squash(b.root);
      if (hand) b.outside({ pr: PR(2) }, same); else b.link(PR(2));
      if (cut === 'after the link') squash(b.root);
      assert.deepEqual([here(b), cold(b)], [A, A], what);
      const heads = (JSON.parse(readFileSync(path.join(b.root, LOG), 'utf8')) as { heads: { pr: string; sha: string }[] }).heads;
      assert.ok(!heads.some((h) => h.pr === PR(2) && h.sha === C), `${what}: the older one stays out`);
    } finally { b.cleanup(); }
  }
});

/** Runs a board write while the card's history cannot be read; the write itself is committed. */
function unreadable(run: () => void): void {
  const real = cp.execFileSync;
  let asked = 0;
  cp.execFileSync = ((cmd: string, args: string[], ...rest: []) => { if (cmd === 'git' && args.includes('log')) { asked++; throw new Error('no history now'); } return real(cmd, args, ...rest); }) as typeof cp.execFileSync;
  syncBuiltinESMExports();
  try { run(); } finally { cp.execFileSync = real; syncBuiltinESMExports(); }
  assert.ok(asked, 'the history was asked');
}

test('a commit stored without a PR while the history could not be read still waits, and does not vouch for an older one', () => {
  // Real case: git times out on a busy Mac just when new checks or a file list are stored, and the history is squashed before the next write
  for (const by of ['list', 'checks'] as const) for (const cut of ['no', 'before the link', 'after the link'] as const) for (const taken of [true, false]) {
    const b = board({}, 0), what = `${by}, cut ${cut}, the older one taken by PR 1 ${taken}`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, C);
      if (taken) { b.outside({ pr: PR(1) }); b.outside({ pr: '' }); }
      unreadable(() => { if (by === 'list') list(b, A); else b.evidence(A); });
      if (cut === 'before the link') squash(b.root);
      b.outside({ pr: PR(2) }, same); if (cut === 'after the link') squash(b.root);
      assert.equal(cold(b), A, what);
      if (cut === 'no') { b.outside({ pr: PR(1) }); assert.equal(cold(b), taken ? C : undefined, `${what}: PR 1`); }
      else { b.outside({ pr: '' }); b.outside({ pr: PR(1) }); assert.equal(cold(b), undefined, `${what}: PR 1, which nothing tells of`); }
      b.outside({ pr: PR(2) }); assert.equal(cold(b), A, `${what}: linked again`);
    } finally { b.cleanup(); }
  }
});

test('checks that wait for a PR name their commit after a squash, before and after the link, but not whose they are', () => {
  // Real case: checks are stored before the PR is opened, the history is squashed, and an agent reads the handoff
  const evidence = (b: Board) => readCardFacts(b.root, ID).evidence?.made_for;
  for (const read of [true, false]) for (const hidden of ['no', 'at another version', 'at one version'] as const) {
    const b = board({}, 0), what = `history read ${read}, PR 1 after them ${hidden}`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, C);
      if (read) b.evidence(A); else unreadable(() => b.evidence(A));
      if (hidden !== 'no') { const how = { same: hidden === 'at one version' }; b.outside({ pr: PR(1) }, how); b.outside({ pr: '' }, how); }
      assert.equal(cold(b), hidden === 'no' ? A : undefined, `${what}: before`); squash(b.root);
      // a PR linked and unlinked at one version leaves the very same files: only its owner is told to be unknown
      const waits = hidden !== 'at another version';
      // this process waits before it asks a history it could not read again
      const told = (want: string | undefined, when: string) => { assert.equal(cold(b), want, `${what}: ${when}, cold`); if (read) assert.equal(here(b), want, `${what}: ${when}`); };
      const blocks = (when: string) => assert.deepEqual([evidence(b), b.read().blockers], [null, ['evidence_failed']], `${what}: ${when}`);
      told(waits ? A : undefined, 'squashed'); blocks('squashed');
      b.outside({ pr: PR(2) }, same); told(waits ? A : B, 'linked'); blocks('linked');
      if (read) { b.link(PR(3)); told(undefined, 'another PR'); blocks('failed checks of an unknown PR go on blocking'); }
    } finally { b.cleanup(); }
  }
});

test('work seen to wait is kept through board notes while the history cannot be read, unless the card changed by hand', () => {
  // Real case: git times out for a minute on a busy Mac while an agent stores work and adds notes; then the history is squashed
  for (const by of ['list', 'checks'] as const) for (const cut of ['no', 'before the link', 'after the link'] as const) for (const hidden of ['no', 'before the work', 'between the notes'] as const) {
    const b = board({}, 0), what = `${by}, cut ${cut}, PR 1 ${hidden}`, away = () => { b.outside({ pr: PR(1) }); b.outside({ pr: '' }); };
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, C); if (hidden === 'before the work') away();
      unreadable(() => { if (by === 'list') list(b, A); else b.evidence(A); note(b); if (hidden === 'between the notes') away(); note(b); });
      if (cut === 'before the link') squash(b.root);
      b.outside({ pr: PR(2) }, same); if (cut === 'after the link') squash(b.root);
      assert.equal(cold(b), hidden === 'between the notes' ? B : A, what);
    } finally { b.cleanup(); }
  }
  // two commits seen to wait at one version keep their order
  const b = board({}, 0);
  try {
    b.finish(PR(2)); b.link(''); b.evidence(C); unreadable(() => { b.evidence(A); note(b); }); squash(b.root); b.outside({ pr: PR(2) }, same);
    b.review(1, { head: A, verdict: 'clean', open: 0 }); b.review(2, { head: C, verdict: 'clean', open: 0 }); assert.equal(cold(b), A, 'a late review of the earlier');
  } finally { b.cleanup(); }
});

test('while the history cannot be read, only work seen to wait at the version the card is at counts, for a link and for a read', () => {
  // Real case: git times out on a busy Mac while an agent stores work and links the PR, or a person linked another PR by hand
  const at = (b: Board) => b.read().summary.coverage.commit.current?.sha;
  for (const by of ['list', 'checks'] as const) for (const hidden of ['no', 'at another version', 'at one version'] as const) for (const older of [true, false]) {
    const b = board({}, 0), what = `${by}, PR 1 ${hidden}, older work ${older}`, moved = hidden === 'at another version';
    const store = () => { if (by === 'list') list(b, A); else b.evidence(A); };
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); if (older) list(b, C); store();
      if (hidden !== 'no') { b.outside({ pr: PR(1) }, { same: !moved }); b.outside({ pr: '' }, { same: !moved }); }
      unreadable(() => {
        assert.equal(at(b), moved ? undefined : A, `${what}: read without a PR`);
        if (moved) assert.ok(b.read().blockers.length === (by === 'checks' ? 1 : 0), `${what}: failed checks go on blocking`);
        b.link(PR(2)); assert.equal(at(b), moved ? B : A, `${what}: linked`);
      });
      if (by === 'checks') assert.equal(readCardFacts(b.root, ID).evidence?.made_for, null, `${what}: whose the checks are is not told`);
      // readable again, the history tells which PR had it first
      const mine = hidden === 'no';
      assert.equal(cold(b), mine ? A : B, `${what}: readable again`);
      b.outside({ pr: PR(1), ...files('') }); assert.equal(cold(b), mine ? undefined : A, `${what}: PR 1`);
    } finally { b.cleanup(); }
  }
  // squashed before it could be read again: new work linked at once stays with its PR
  for (const by of ['list', 'checks'] as const) {
    const b = board({}, 0);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); list(b, C);
      unreadable(() => { if (by === 'list') list(b, A); else b.evidence(A); note(b); b.link(PR(2)); note(b); });
      squash(b.root); assert.equal(cold(b), A, `${by}: squashed`);
    } finally { b.cleanup(); }
  }
});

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

/** PR 2 left at b, then PR 1 linked by the board; by hand, PR 1 gets file list a and is unlinked, with the list left in place. */
function leftBehind(b: Board, how: { same: boolean }): void {
  b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); b.link(PR(1));
  b.outside(files(A), how); b.outside({ pr: '' }, how);
}

test('while the history cannot be read, a file list found after PR 1 was unlinked by hand is not taken for PR 2', () => {
  // Real case: a person edits the card file by hand, and git times out on a busy Mac while an agent adds a note and links the PR
  for (const how of [{ same: false }, same]) for (const notes of [1, 0, 2]) {
    const b = board({}, 0), what = `version kept ${how.same}, ${notes} notes`;
    try {
      leftBehind(b, how);
      unreadable(() => { for (let i = 0; i < notes; i++) note(b); b.link(PR(2)); assert.equal(here(b), B, `${what}: linked`); });
      assert.equal(cold(b), B, `${what}: readable again`);
      b.link(PR(1)); assert.equal(cold(b), A, `${what}: PR 1`);
    } finally { b.cleanup(); }
  }
});

test('while the history cannot be read, a file list found after PR 1 was replaced by hand is not taken for PR 2', () => {
  // Real case: a person edits the card file by hand, and git times out on a busy Mac while an agent adds a note and links the PR
  for (const how of [{ same: false }, same]) for (const notes of [0, 1]) {
    const b = board({}, 0), what = `version kept ${how.same}, ${notes} notes`;
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); b.link(PR(1)); b.outside(files(A), how); b.outside({ pr: PR(2) }, how);
      unreadable(() => { for (let i = 0; i < notes; i++) note(b); assert.equal(here(b), B, `${what}: read`); });
      assert.equal(cold(b), B, `${what}: readable again`);
      b.link(PR(1)); assert.equal(cold(b), A, `${what}: PR 1`);
    } finally { b.cleanup(); }
  }
});

test('while the history cannot be read, work stored after PR 1 was unlinked by hand goes to PR 2, without the list left behind', () => {
  // Real case: a person edits the card file by hand, and git times out on a busy Mac while an agent adds a note and links the PR
  for (const how of [{ same: false }, same]) for (const by of ['list', 'checks'] as const) for (const noted of [false, true]) {
    const b = board({}, 0), what = `version kept ${how.same}, ${by}, noted ${noted}`;
    try {
      leftBehind(b, how);
      unreadable(() => { if (noted) note(b); if (by === 'list') list(b, C); else b.evidence(C); if (noted) note(b); b.link(PR(2)); assert.equal(here(b), C, `${what}: linked`); });
      assert.equal(cold(b), C, `${what}: readable again`);
    } finally { b.cleanup(); }
  }
});

test('while the history cannot be read, a file list made by hand after the board unlinked PR 1 still waits for PR 2', () => {
  // Real case: a person edits the card file by hand, and git times out on a busy Mac while an agent adds a note and links the PR
  const b = board({}, 0);
  try {
    b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); b.link(PR(1)); b.link(''); b.outside(files(A));
    unreadable(() => { note(b); b.link(PR(2)); assert.equal(here(b), A, 'linked'); });
    assert.equal(cold(b), A, 'readable again');
  } finally { b.cleanup(); }
});

test('a file list written by the hand edit that unlinked PR 1 is PR 2\'s once the history can be read again', () => {
  // Real case: a person edits the card file by hand, and git times out on a busy Mac while an agent adds a note and links the PR
  for (const how of [{ same: false }, same]) {
    const b = board({}, 0);
    try {
      b.finish(PR(2)); b.link(PR(2), files(B)); b.link('', files('')); b.link(PR(1)); b.outside({ pr: '', ...files(A) }, how);
      unreadable(() => { note(b); b.link(PR(2)); });
      assert.equal(cold(b), A, `version kept ${how.same}`);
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
