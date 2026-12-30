// updateTask where its rules meet: which refusal wins, what one write stores together, and what a write leaves alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readActivity } from '../src/lib/collab.ts';
import { LIVE_CHECK_LANE } from '../src/lib/done-line.ts';
import { type Task } from '../src/lib/schema.ts';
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
