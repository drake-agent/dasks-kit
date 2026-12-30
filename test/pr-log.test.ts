// The PR log's own rules, without a board: whose a commit and a file list are after a write (src/lib/pr-log.ts), what an older
// or foreign log reads as, and what is found again from the card's history or while it cannot be read (src/lib/pr-recovery.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterWrite, asLogged, type BoardWrite, type CardState, createdLog, endsAt, NO_LOG, otherListOf, parsePrLog, type PrLog, prLogText, UNKNOWN_PR } from '../src/lib/pr-log.ts';
import { recovered, recoveredAlone } from '../src/lib/pr-recovery.ts';
import { type Change, replay } from '../src/lib/pr-replay.ts';
import { task } from './helpers.ts';

const ID = 'beta.t-old', A = 'a'.repeat(40), B = 'b'.repeat(40);
const PR1 = 'https://github.com/acme/app/pull/1', PR2 = 'https://github.com/acme/app/pull/2';
const card = (version: number, pr = '', sha = ''): CardState => ({ version, pr, sha });
const NEW = createdLog(task({ id: ID, version: '1' }));
/** The log after these writes, each stored and read again. */
const written = (log: PrLog, ...writes: BoardWrite[]) => writes.reduce((l, w) => parsePrLog(ID, prLogText(ID, afterWrite(asLogged(l), w))), log);
const commits = (log: { heads: PrLog['heads'] }) => log.heads.map((h) => [h.pr, h.sha[0]]);
const lists = (before: CardState, after: CardState): BoardWrite => ({ before, after, names: { sha: after.sha, source: 'touches_sha' } });
const checks = (at: CardState, sha: string): BoardWrite => ({ before: at, after: at, names: { sha, source: 'evidence' }, checkedAt: '2026-12-01T01:00:00+00:00' });

test('a commit is of the PR it was named on, and work without a PR goes to the next one linked', () => {
  // Real case: checks are stored before the PR is opened, then a second PR replaces the first
  const waiting = written(NEW, checks(card(1), A));
  assert.deepEqual([commits(waiting), waiting.seen], [[['', 'a']], 1]);
  const first = written(waiting, { before: card(1), after: card(2, PR1) });
  assert.deepEqual([commits(first), first.seen], [[[PR1, 'a']], undefined]);
  const second = written(first, lists(card(2, PR1), card(3, PR2, B)));
  assert.deepEqual([commits(second), second.links.map((l) => [l.version, l.pr])], [[[PR1, 'a'], [PR2, 'b']], [[1, ''], [2, PR1], [3, PR2]]]);
  assert.deepEqual([second.named, second.checked, second.whole], [2, 1, true]);
});

test('a file list stays with the PR it was written for until a write lists one again', () => {
  // Real case: the board links another PR and sends no file list, then the runner stores the same head for it
  const listed = written(NEW, lists(card(1), card(2, PR1, A)));
  assert.deepEqual([listed.list, otherListOf(listed)], [{ sha: A, pr: PR1 }, undefined]);
  assert.equal(JSON.parse(prLogText(ID, listed)).listed_for, undefined, 'the file names an owner only when it is not the linked PR');
  const moved = written(listed, { before: card(2, PR1, A), after: card(3, PR2, A) });
  assert.deepEqual([moved.list, otherListOf(moved), commits(moved)], [{ sha: A, pr: PR1 }, PR1, [[PR1, 'a']]]);
  const again = written(moved, lists(card(3, PR2, A), card(4, PR2, A)));
  assert.deepEqual([again.list, otherListOf(again), commits(again)], [{ sha: A, pr: PR2 }, undefined, [[PR1, 'a'], [PR2, 'a']]]);
  assert.equal(otherListOf(written(moved, { before: card(3, PR2, A), after: card(4, PR1, A) })), undefined, 'linked again, it is its own');
});

test('a log is of one card, in a known format; format 1 is whole only as the card was created with it', () => {
  // Real case: boards written by older kits, and a log file copied to another card by hand
  const v1 = { v: 1, card: ID, whole: true, links: [{ version: 1, pr: '' }], heads: [] as unknown[] };
  assert.deepEqual([parsePrLog(ID, JSON.stringify(v1)).whole, parsePrLog(ID, JSON.stringify(v1)).list], [true, undefined]);
  assert.equal(parsePrLog(ID, JSON.stringify({ ...v1, heads: [{ pr: '', sha: A }] })).whole, false);
  for (const text of [null, '', '{', '[]', JSON.stringify({ ...v1, card: 'beta.t-other' }), JSON.stringify({ ...v1, v: 3 }), JSON.stringify({ ...v1, links: null })]) assert.equal(parsePrLog(ID, text), NO_LOG);
  const log = written(NEW, lists(card(1), card(2, PR1, A)));
  assert.equal(prLogText(ID, parsePrLog(ID, prLogText(ID, log))), prLogText(ID, log), 'read and stored again, it is the same file');
});

test('a whole log is taken as it is only while it ends at the card', () => {
  const log = written(NEW, lists(card(1), card(2, PR1, A)));
  assert.equal(endsAt(log, card(9, `${PR1}/files`, A)), true, 'the version may move on, and the link be written another way');
  assert.equal(endsAt(log, card(3, PR2, A)), false);
  assert.equal(endsAt(log, card(3, PR1, B)), false);
  assert.equal(endsAt(NO_LOG, card(1)), false);
});

test('while the history cannot be read, a commit goes to a PR linked by hand only at the version it was seen to wait at', () => {
  // Real case: git times out after a person linked the PR in the card file
  const waiting = written(NEW, checks(card(1), A));
  assert.deepEqual(commits(recoveredAlone(waiting, card(1, PR1))), [[PR1, 'a']]);
  const later = recoveredAlone(waiting, card(3, PR1));
  assert.deepEqual([commits(later), later.whole, later.links.at(-1)], [[], false, { version: 3, pr: PR1, gap: true }], 'another PR may have taken it');
  const listed = written(NEW, lists(card(1), card(2, '', A)));
  assert.equal(recoveredAlone(listed, card(4, PR1, A)).otherList, UNKNOWN_PR, 'nor is the file list known to be its own');
  const onFirst = written(NEW, { before: card(1), after: card(2, PR1) });
  for (const pr of ['', PR2]) assert.deepEqual([recoveredAlone(onFirst, card(4, pr, A)).otherList, commits(recoveredAlone(onFirst, card(4, pr, A)))], [UNKNOWN_PR, []], 'a list first seen after PR 1 may be PR 1\'s');
  assert.deepEqual(commits(recoveredAlone(onFirst, card(3, PR1, A))), [[PR1, 'a']], 'on PR 1 still, it is its own');
});

test('the history tells of a PR linked by hand for a moment, and overrules what the log took for the next one', () => {
  // Real case: a person links PR 1 in the card file and takes it back; the board then links PR 2
  const text = (c: CardState) => `---\nid: ${ID}\nversion: ${c.version}\npr: "${c.pr}"\ntouches_sha: "${c.sha}"\n---\n`;
  const versions = [card(1), card(2, '', A), card(2, PR1, A), card(2, '', A)];
  const log = written(NEW, lists(versions[0], versions[1]));
  const changes: Change[] = versions.map((c, i) => ({ write: String(i), file: 'card', added: !i, text: text(c), was: i ? text(versions[i - 1]) : null }));
  changes.splice(2, 0, { write: '1', file: 'log', added: true, text: prLogText(ID, log) });
  const now = recovered(log, replay(ID, changes), versions[3], []);
  assert.deepEqual([commits(now), now.otherList, now.whole], [[[PR1, 'a']], PR1, true]);
  const linked = afterWrite(now, { before: versions[3], after: card(3, PR2, A) });
  assert.deepEqual([commits(linked), linked.list], [[[PR1, 'a']], { sha: A, pr: PR1 }], 'PR 2 gets neither the commit nor the list');
});
