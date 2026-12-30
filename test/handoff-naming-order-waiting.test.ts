// Work without a PR goes to the first PR linked after it, and waits through the board's own writes until then
// (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { A, AGENT, B, board, git, ID, inStore, PR, squash, STORES } from './handoff-board.ts';
import { C, checksAreOf, cold, D, files, here, legacyLog, list, LOG, note, same, stays } from './handoff-naming.ts';
import { readFileSync } from '../src/lib/board-files.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';
import { readTask, serializeTask, updateTask } from '../src/lib/write.ts';

for (const [name, on] of STORES) test(`${name}: a commit named without a PR goes to the first PR linked after it only, also when that was linked by hand for a moment`, () => {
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
