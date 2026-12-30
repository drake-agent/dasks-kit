// A file list left on the card by a PR unlinked or replaced by hand, found while the card's history cannot be read
// (handoff-naming-order.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { A, B, board, type Board, PR } from './handoff-board.ts';
import { C, cold, files, here, list, note, same, unreadable } from './handoff-naming.ts';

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
