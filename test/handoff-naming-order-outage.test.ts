// Work stored while the card's history cannot be read, and what is told of it then and after (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, B, board, type Board, ID, PR, squash } from './handoff-board.ts';
import { C, cold, files, here, list, note, same, unreadable } from './handoff-naming.ts';
import { readCardFacts } from '../src/lib/card-handoff.ts';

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
