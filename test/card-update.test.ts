// updateTask where its rules meet: which refusal wins, what one write stores together, and what a write leaves alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { showsEdit, showsUnblocked } from '../public/write-replies.js';
import { readActivity } from '../src/lib/collab.ts';
import { LIVE_CHECK_LANE } from '../src/lib/done-line.ts';
import { resetAttempts } from '../src/lib/outcome.ts';
import { SPEC_STATES, type Task } from '../src/lib/schema.ts';
import { blockSpec, unblockSpec } from '../src/lib/spec-state.ts';
import { writeSpec } from '../src/lib/specs.ts';
import { HttpError, readTask, type TaskPatch, updateTask, type UpdateOpts } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';

const ID = 'beta.t-smpl', ME = 'claude-code@desktop', PR = 'https://github.com/example-org/proj/pull/12', SHA = 'a'.repeat(40);
const CONTEXT = { what: 'What it is.', why: 'Why it is.', do: 'Decide.', rec: 'Merge.', after: 'It lands.' };
const LIVE_SPEC = `id: ${ID}\ngoal: beta\nrole: builder\ntier: 1\nrepo: example-org/proj\nbranch: human/${ID}\nlane: none\ndeadline: 2026-11-01\nsize: small\n`
  + 'depends_on: none\nimpl: claude\nreview: codex\ndone_when: the page answers\ndone_at: live\npass_checks:\n  - it answers\n  - it is quick\n  - it is green\n'
  + '\n## Background\nText.\n\n## Why\nBecause.\n\n## Tests\n- test/x.test.ts\n';
const NOW = new Date('2026-11-02T09:00:00Z');

/** A board of cards, with what one write does to it: the refusal it gives, or the files its commit holds. */
function board(...cards: Partial<Task>[]) {
  const { root, cleanup } = tempRepo(cards.map((c) => task(c)));
  const git = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' }).trim();
  const update = (patch: TaskPatch, opts: UpdateOpts = {}, actor = ME) => updateTask(root, ID, patch, actor, { now: NOW, ...opts });
  const refusal = (patch: TaskPatch, opts: UpdateOpts = {}, actor = ME): HttpError => {
    const head = git('rev-parse', 'HEAD');
    let refused: unknown;
    try { update(patch, opts, actor); } catch (e) { refused = e; }
    assert.ok(refused instanceof HttpError, `not refused: ${JSON.stringify(patch)}`);
    assert.equal(git('rev-parse', 'HEAD'), head, 'a refused write commits nothing');
    assert.equal(git('status', '--porcelain'), '', 'and leaves no file behind');
    return refused;
  };
  return {
    root, cleanup, update, refusal, git,
    commits: () => Number(git('rev-list', '--count', 'HEAD')),
    lastCommit: () => ({ subject: git('log', '-1', '--format=%s'), files: git('show', '--name-only', '--format=', 'HEAD').split('\n') }),
  };
}

test('the first broken rule answers: stale run, spec gate, retry lane, version, status, holder', () => {
  const b = board({ id: ID, status: 'doing', claimed_by: 'codex@laptop', claimed_at: NOW.toISOString(), run_id: 'run-2', version: '4' });
  try {
    const gate = () => { throw new HttpError(503, 'the spec index is not ready'); };
    const all: UpdateOpts = { run: 'run-1', specGate: gate, claim: { op: 'claim', who: ME }, expectedVersion: 1, ifStatus: 'todo' };
    assert.equal(b.refusal({ lane: 'failed-terminal' }, all).data?.rule, 'stale-run');
    assert.equal(b.refusal({ lane: 'failed-terminal' }, { ...all, run: undefined }).status, 503);
    assert.equal(b.refusal({ lane: 'failed-terminal' }, { ...all, run: undefined, specGate: undefined }).data?.rule, 'retry-cap');
    assert.match(b.refusal({}, { ...all, run: undefined, specGate: undefined }).message, /^version conflict: task is at version 4, you sent 1/);
    assert.match(b.refusal({}, { claim: all.claim, ifStatus: ['todo', 'review'] }).message, /^status is "doing", expected todo\|review/);
    assert.match(b.refusal({}, { claim: all.claim }).message, /^task is held by codex@laptop since /);
  } finally { b.cleanup(); }
});

test('the spec gate is asked only by a write that takes the card', () => {
  const b = board({ id: ID, owner: ME });
  try {
    let asked = 0;
    const specGate = () => { asked++; };
    b.update({ priority: 'p1' }, { specGate });
    assert.equal(asked, 0);
    b.update({ status: 'doing' }, { specGate });
    assert.equal(asked, 1);
    b.update({ status: 'doing', priority: 'p2' }, { specGate });
    assert.equal(asked, 1, 'a card already doing is not taken again');
    b.update({}, { specGate, claim: { op: 'claim', who: ME } });
    assert.equal(asked, 2);
  } finally { b.cleanup(); }
});

test('the status gate judges the card as the write leaves it, and its refusal stores nothing', () => {
  const b = board({ id: ID, status: 'doing', claimed_by: ME, claimed_at: NOW.toISOString() });
  try {
    const seen: string[] = [];
    const refused = b.refusal({ status: 'review', pr: PR, pr_summary: 'Adds it.' }, {
      context: CONTEXT, appendNote: 'ready',
      statusGate: (cur, next) => { seen.push(cur.status, next.status, next.pr ?? ''); assert.match(next.body, /ready/); throw new HttpError(409, 'not yet'); },
    });
    assert.equal(refused.message, 'not yet');
    assert.deepEqual(seen, ['doing', 'review', PR]);
    b.update({ priority: 'p1' }, { statusGate: () => assert.fail('no status change: the gate is not asked') });
  } finally { b.cleanup(); }
});

test('done on a live card without a check waits in review; the writer\'s own context wins and its options are left alone', () => {
  const b = board({ id: ID, status: 'review', pr: PR });
  try {
    writeSpec(b.root, ID, { text: LIVE_SPEC, expected: 0, note: '' }, 'helper');
    const warnings: string[] = [], opts: UpdateOpts = { warnings, context: { do: 'Open the page.' } };
    const waits = b.update({ status: 'done' }, opts);
    assert.equal(waits.status, 'review');
    assert.equal(waits.lane, LIVE_CHECK_LANE);
    assert.match(waits.pr_summary, /^PR https:\S+ merged; the end state still needs its check/);
    assert.match(waits.body, /Do: Open the page\./);
    assert.match(waits.body, /Merged, but its spec says done_at: live: the page answers/);
    assert.match(warnings.join('\n'), /waits in review/);
    assert.deepEqual(opts.context, { do: 'Open the page.' });

    const closed = b.update({ status: 'done', result: `checked: the page answers @ ${SHA}` });
    assert.equal(closed.status, 'done');
    assert.equal(closed.lane, 'none', 'done leaves the live-check lane');
  } finally { b.cleanup(); }
});

test('another PR drops the old file list, unless the write brings its own', () => {
  const b = board({ id: ID, status: 'doing', pr: PR, pr_summary: 'x', touches_actual: 'a.ts', touches_sha: SHA });
  try {
    const kept = b.update({ pr: `${PR}/files` }, { exempt: [ME] });
    assert.equal(kept.touches_actual, 'a.ts', 'a sub page is the same PR');
    const own = b.update({ pr: PR.replace('12', '13'), touches_actual: ['b.ts'], touches_sha: 'b'.repeat(40) }, { exempt: [ME] });
    assert.equal(own.touches_actual, 'b.ts');
    const dropped = b.update({ pr: PR.replace('12', '14') }, { exempt: [ME] });
    assert.equal(dropped.touches_actual ?? '', '');
    assert.equal(dropped.touches_sha ?? '', '');
  } finally { b.cleanup(); }
});

test('one claim is one commit: the card, its activity, its claim history and the caller\'s own file', () => {
  const b = board({ id: ID });
  try {
    const before = b.commits();
    const t = b.update({}, { claim: { op: 'claim', who: ME }, action: 'claim', appendNote: 'on it', extraFiles: (next) => [{ rel: 'data/extra/beta.json', content: JSON.stringify({ run: next.run_id, version: next.version }) }] });
    assert.equal(b.commits(), before + 1);
    const { subject, files } = b.lastCommit();
    assert.match(subject, /^claude-code@desktop: beta\.t-smpl status todo -> doing, claimed by claude-code@desktop, note/);
    assert.ok(files.includes('data/tasks/beta/t-smpl.md') && files.includes('data/activity/beta/t-smpl.jsonl') && files.includes('data/extra/beta.json'), files.join());
    assert.ok(files.some((f) => /claim/.test(f)), files.join());
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(b.root, 'data/extra/beta.json'), 'utf8')), { run: t.run_id, version: '1' }, 'the extra file is made from the card as stored');
    b.refusal({ priority: 'p0' }, { extraFiles: () => { throw new HttpError(409, 'the record is taken'); } });
    assert.equal(readTask(b.root, ID).priority, 'p2');
  } finally { b.cleanup(); }
});

test('a run is started by a take-over and kept by the holder; a second start in one second still moves started_at', () => {
  const b = board({ id: ID });
  try {
    const first = b.update({}, { claim: { op: 'claim', who: ME } });
    assert.equal(first.attempt, '1');
    assert.equal(b.update({}, { claim: { op: 'claim', who: ME } }).run_id, first.run_id, 'the holder claims again: the same run');
    const second = b.update({}, { claim: { op: 'claim', who: 'codex@laptop', force: true } }, 'codex@laptop');
    assert.notEqual(second.run_id, first.run_id);
    assert.equal(second.attempt, '2');
    assert.equal(Date.parse(second.started_at ?? '') - Date.parse(first.started_at ?? ''), 1000);
    const back = b.update({}, { claim: { op: 'release', who: 'codex@laptop' } }, 'codex@laptop');
    assert.deepEqual([back.status, back.claimed_by ?? '', back.claimed_at ?? ''], ['todo', '', '']);
    const again = b.update({}, { claim: { op: 'claim', who: 'codex@laptop' }, run: second.run_id }, 'codex@laptop');
    assert.deepEqual([again.run_id, again.attempt], [second.run_id, '2'], 'a claim that names its run continues it');
  } finally { b.cleanup(); }
});

test('a write that changes nothing is no commit; a reset or an extra file is one even so', () => {
  const b = board({ id: ID, title_ko: '샘플' });
  try {
    const before = b.commits();
    const same = b.update({ priority: 'p2', title_ko: '샘플', touches_actual: '', now: '' });
    assert.equal(b.commits(), before);
    assert.equal(Number(same.version ?? 0), 0);
    b.update({}, { extraFiles: [{ rel: 'data/extra/a.json', content: '{}' }] });
    assert.equal(b.commits(), before + 1);
    const reset = b.update({}, { resetAttempts: { reason: 'try again' } });
    assert.equal(b.commits(), before + 2);
    assert.deepEqual([reset.reset_epoch, reset.attempt, reset.version], ['1', '0', '2']);
  } finally { b.cleanup(); }
});

test('updated moves with progress only: not with a translation, a file list, a rename or an alive beat', () => {
  const b = board({ id: ID, status: 'doing', claimed_by: ME, claimed_at: '2026-10-10T10:00:00+09:00' });
  try {
    const { updated } = readTask(b.root, ID), rows = () => readActivity(b.root, ID).length;
    assert.equal(b.update({ title_ko: '샘플' }).updated, updated);
    assert.equal(b.update({ touches_actual: 'a.ts', touches_sha: SHA }).updated, updated);
    const renamed = b.update({ title: 'Sample two' }, { housekeeping: true });
    assert.deepEqual([renamed.updated, renamed.title_ko ?? ''], [updated, ''], 'a new title drops the old translation');
    assert.deepEqual(readActivity(b.root, ID).map((a) => a.action), ['i18n', 'edit', 'rename']);

    const before = rows(), beat = b.update({}, { beat: true, now: new Date(NOW.getTime() + 60_000) });
    assert.deepEqual([beat.updated, rows()], [updated, before], 'a beat writes the card only');
    assert.notEqual(beat.claim_seen, renamed.claim_seen);
    assert.notEqual(b.update({ priority: 'p1' }).updated, updated);
  } finally { b.cleanup(); }
});

test('a full card moves its older notes to the archive in the same commit, and keeps the block it is given', () => {
  const notes = Array.from({ length: 40 }, (_, i) => `- 2026-10-10 10:${String(i).padStart(2, '0')} helper: ${'n'.repeat(180)} ${i}`).join('\n');
  const b = board({ id: ID, status: 'doing', claimed_by: ME, claimed_at: NOW.toISOString(), body: `\n## Context\nx\n\n## Notes\n${notes}\n` });
  try {
    const before = b.commits();
    const t = b.update({}, { appendNote: 'the build failed', appendBlock: { heading: 'Failure', lines: ['line one', 'line two'] } });
    assert.equal(b.commits(), before + 1);
    assert.match(t.body, /older notes: /);
    assert.match(t.body, /the build failed/);
    assert.match(t.body, /## Failure\n```\nline one\nline two\n```/);
    const archived = b.lastCommit().files.filter((f) => !/tasks\/beta\/t-smpl\.md$|activity\/beta\/t-smpl\.jsonl$/.test(f));
    assert.ok(archived.some((f) => fs.readFileSync(path.join(b.root, f), 'utf8').includes('n'.repeat(180))), archived.join());
  } finally { b.cleanup(); }
});

// publicTask exposes the file's revision as a number on both the GET and POST routes.
const wireCard = (card: Task) => ({ ...card, version: Number(card.version || 0) });

// Real case: an old copy of the card answered a save, and the page took it for the save. What the page takes as its own change
// (public/write-replies.js) is held here to what a write really returns.
test('the page knows its edit by the card a write returns: the text as typed, or nothing to change; an old copy never', () => {
  const b = board({ id: ID });
  try {
    const typed = ['  spaced  ', 'two  spaces', 'a: b # c', 'null', '12', 'e\u0301', 'a\r\nb', 'a\n\nb\n', '\n lead', 'trail  \nnext', ''];
    const edits = [...typed.map((needs_user) => ({ needs_user })), { title: ' My  title ', owner: ' mina ' }, { lane: 'codex', priority: 'p0' }, { status: 'doing' }, { status: 'done', owner: 'alex' }, { status: 'cancelled' }];
    for (const sent of edits) {
      const old = readTask(b.root, ID), now = b.update(sent, { expectedVersion: Number(old.version || 0), reopen: true }, 'user');
      const what = JSON.stringify(sent), shows = (card: object) => showsEdit(card, ID, old.version, { ...sent, expected_version: 1, reopen: true });
      assert.equal(shows(wireCard(now)), true, what);
      for (const [name, card] of Object.entries({ 'the old card': old, 'only the id': { id: ID }, 'a newer card without the edit': { ...old, version: 99 }, 'no version': { ...now, version: undefined }, 'an older version': { ...now, version: Number(old.version || 0) - 1 }, 'another card': { ...now, id: 'beta.t-other' } }))
        assert.equal(shows(card), false, `${what}: ${name}`);
      for (const k of Object.keys(sent)) for (const none of [undefined, null]) assert.equal(shows({ ...wireCard(now), [k]: none }), false, `${what}: ${k} is ${none}`);
    }
    const now = readTask(b.root, ID), sent = { title: now.title }, same = b.update(sent, {}, 'user');
    assert.equal(same.version, now.version);
    assert.equal(showsEdit(wireCard(same), ID, Number(now.version), sent), true, 'nothing to change');
    for (const version of [null, true, '1', [1], 1.5, Number.MAX_SAFE_INTEGER + 1])
      assert.equal(showsEdit({ ...same, version }, ID, 0, sent), false, 'a malformed version cannot confirm an edit');
    assert.equal(showsEdit(wireCard(same), ID, Number(now.version), { ...sent, note: 'and a note' }), false, 'a note always makes a version');
  } finally { b.cleanup(); }
});

test('the page knows a close the board stores otherwise: to be checked where it runs, or out of the retry lane', () => {
  const live = board({ id: ID, status: 'review', pr: PR }), capped = board({ id: ID, lane: 'failed-terminal' });
  try {
    writeSpec(live.root, ID, { text: LIVE_SPEC, expected: 0, note: '' }, 'helper');
    const before = readTask(live.root, ID), sent = { status: 'done', lane: 'codex', note: 'ok' }, waits = live.update({ status: 'done', lane: 'codex' }, { appendNote: 'ok' }, 'user');
    assert.deepEqual([waits.status, waits.lane], ['review', LIVE_CHECK_LANE]);
    assert.equal(showsEdit(wireCard(waits), ID, before.version, sent), true);
    assert.equal(showsEdit({ ...before, version: 99 }, ID, before.version, sent), false, 'review alone is no close');
    assert.equal(showsEdit(wireCard(waits), ID, before.version, { status: 'cancelled' }), false);

    const old = readTask(capped.root, ID), closed = capped.update({ status: 'cancelled', lane: 'codex' }, {}, 'user');
    assert.deepEqual([closed.status, closed.lane], ['cancelled', 'none']);
    assert.equal(showsEdit(wireCard(closed), ID, old.version, { status: 'cancelled', lane: 'codex' }), true);
    assert.equal(showsEdit({ ...old, version: 99, lane: 'none' }, ID, old.version, { status: 'cancelled', lane: 'codex' }), false);
  } finally { live.cleanup(); capped.cleanup(); }
});

test('the page knows a reset of the attempts and a lifted Spec block by the newer card', () => {
  const b = board({ id: ID, lane: 'failed-terminal', attempt: '3' });
  try {
    const capped = readTask(b.root, ID), reset = resetAttempts(b.root, ID, 'again', 'user');
    const sent = { status: 'todo', note: 'again' };
    assert.deepEqual([showsEdit(wireCard(reset), ID, capped.version, sent), showsEdit(wireCard(capped), ID, capped.version, sent)], [true, false]);
    writeSpec(b.root, ID, { text: LIVE_SPEC, expected: 0, note: '' }, 'helper');
    const blocked = blockSpec(b.root, ID, { expected_version: Number(readTask(b.root, ID).version), expected_spec_version: 1, block_note: 'Wrong page: it is the other one.' }, 'user');
    const lifted = unblockSpec(b.root, ID, { expected_version: Number(blocked.version), expected_spec_version: 1 }, 'user');
    const shows = (card: Partial<ReturnType<typeof wireCard>>) => showsUnblocked(card, ID, blocked.version);
    assert.deepEqual([blocked.spec_state, shows(wireCard(lifted)), shows(wireCard(blocked)), shows({ id: ID })], ['blocked', true, false, false]);
    for (const state of SPEC_STATES) assert.equal(shows({ ...wireCard(lifted), spec_state: state }), state !== 'blocked', state);
    for (const state of [undefined, null, '', 'lifted', true, ['ready']]) assert.equal(shows({ ...wireCard(lifted), spec_state: state } as object), false, `${JSON.stringify(state)} says nothing`);
  } finally { b.cleanup(); }
});
