// Stored spec versions and job outcomes that are damaged: truncated by hand, another record's file in their place, a field of
// the wrong type. They are never served as valid, never written over, and the error names the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertTouchesFree } from '../src/lib/claim-guard.ts';
import { committedSpecIndex } from '../src/lib/spec-facts.ts';
import { jobOutcomes, recordJobOutcome } from '../src/lib/job-outcome.ts';
import { failedRuns, recordOutcome } from '../src/lib/outcome.ts';
import { ledgerRel, taskOutcomes } from '../src/lib/outcome-history.ts';
import { prepareSpecWrite, readSpec, specPaths, writeSpec } from '../src/lib/specs.ts';
import { HttpError, readTask } from '../src/lib/write.ts';
import { allShown, task, tempRepo } from './helpers.ts';
import { serve } from './state-support.ts';

const ID = 'beta.t-spec', SHA = 'a'.repeat(64);
const text = (background = 'b') => `id: ${ID}\ngoal: beta\nrole: builder\ntier: 1\nrepo: o/r\nbranch: human/${ID}\nlane: none\ndeadline: 2026-11-01\nsize: big\ndepends_on: none\nimpl: claude\nreview: codex\ntouches: src/a\n`
  + `done_when: the board shows it\ndone_at: pr\npass_checks:\n  - npm test is green\n  - GET returns the text\n  - over the cap is 413\n\n## Background\n${background}\n\n## Why\nw\n\n## Context pack\n- docs/x.md\n\n## Tests\n- test/x.test.ts\n\n## Acceptance tests\n1. It works.\n\n## Oracle\nabc\n`;
const errorOf = (fn: () => unknown): HttpError | null => { try { fn(); return null; } catch (e) { assert.ok(e instanceof HttpError, String(e)); return e; } };
const commit = (root: string) => { execFileSync('git', ['-C', root, 'add', '-A']); execFileSync('git', ['-C', root, 'commit', '-qm', 'by hand']); };
/** Every file under data/, to show that a refused write changed none. */
const dataOf = (root: string) => Object.fromEntries(fs.readdirSync(path.join(root, 'data'), { recursive: true, encoding: 'utf8' }).filter((f) => fs.statSync(path.join(root, 'data', f)).isFile()).map((f) => [f, fs.readFileSync(path.join(root, 'data', f), 'utf8')]));

// Real case: an imported card has `run_id: ""`. The kit before stored that empty id in a record named by its job, and one such record
// made every read of the outcomes a 503.
test('an outcome of a card with an empty run id reads, counts and replays by its job, as older kits stored it and as this one does', () => {
  const t = task({ id: ID, status: 'doing' }), { root, cleanup } = tempRepo([t]);
  try {
    const card = path.join(root, t.file), at = (job: string) => path.join(root, ledgerRel(job));
    fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace(/^---\n/, '---\nrun_id: ""\n')); commit(root);
    const input = { job: 'job-1', state: 'failed', note: 'test failed', evidence: [] };
    const first = recordOutcome(root, ID, input, 'job-runner'), row = JSON.parse(fs.readFileSync(at('job-1'), 'utf8'));
    assert.deepEqual([row.job, row.run_id, failedRuns(root, first)], ['job-1', 'implicit:job-1', 1]);
    const { run_id: _, ...without } = row;
    for (const old of [{ ...row, run_id: '' }, without]) {
      fs.writeFileSync(at('job-1'), JSON.stringify(old));
      const before = dataOf(root);
      assert.deepEqual([allShown(taskOutcomes(root, ID)).length, failedRuns(root, first)], [1, 1]);
      assert.equal(recordOutcome(root, ID, input, 'job-runner').version, first.version, 'the same outcome again is a replay');
      assert.equal(errorOf(() => recordOutcome(root, ID, { ...input, note: 'another' }, 'job-runner'))?.status, 409);
      assert.deepEqual(dataOf(root), before);
    }
    fs.writeFileSync(at('job-1'), JSON.stringify({ ...row, run_id: '' }));
    const second = recordOutcome(root, ID, { ...input, job: 'job-2' }, 'job-runner');
    assert.equal(failedRuns(root, second), 2, 'an old record and a new one are two runs');
    // Empty is no name for another record's file, and a named run is never found by its job.
    for (const bad of [{ ...row, run_id: '', job: 'job-3' }, { ...row, run_id: 'run-1' }, { ...row, run_id: 'implicit:job-2' }, { ...row, run_id: null }]) {
      fs.writeFileSync(at('job-1'), JSON.stringify(bad));
      assert.equal(errorOf(() => failedRuns(root, second))?.status, 503, String(bad.run_id));
    }
  } finally { cleanup(); }
});

// Real case: a malformed state hid a failed run, and a mismatched job let its next submission overwrite the record.
test('a damaged card outcome cannot change retry counts or be overwritten by a replay', () => {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing' })]);
  try {
    const input = { job: 'job-1', state: 'failed', note: 'test failed', evidence: [] };
    const result = recordOutcome(root, ID, input, 'job-runner');
    const file = path.join(root, ledgerRel(input.job)), good = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(failedRuns(root, result), 1);
    for (const bad of [{ state: ['failed'] }, { job: 'job-2' }, { id: 'beta.t-other' }, { reset_epoch: '0' }, { cause: ['quota'] }, { response: { id: ID } }]) {
      fs.writeFileSync(file, JSON.stringify({ ...good, ...bad }));
      const before = dataOf(root);
      assert.equal(errorOf(() => failedRuns(root, result))?.status, 503, JSON.stringify(bad));
      assert.equal(errorOf(() => recordOutcome(root, ID, { ...input, note: 'again' }, 'job-runner'))?.status, 503);
      assert.deepEqual(dataOf(root), before);
    }
  } finally { cleanup(); }
});

function specBoard(versions = 1) {
  const { root, cleanup } = tempRepo([task({ id: ID, goal: 'beta' })]);
  for (let v = 0; v < versions; v++) writeSpec(root, ID, { text: text(`v${v + 1}`), expected: v, note: '' }, 'author@box');
  const meta = path.join(root, specPaths(ID).meta(versions)), good: Record<string, unknown> = JSON.parse(fs.readFileSync(meta, 'utf8'));
  return { root, cleanup, meta, good };
}
const damagedSpecs = (good: Record<string, unknown>): [string, unknown][] => {
  const without = (k: string) => Object.fromEntries(Object.entries(good).filter(([x]) => x !== k));
  return [
    ['cut off', '{"version":'], ['empty', ''], ['null', null], ['a list', [good]], ['another version', { ...good, version: 2 }], ['a version as text', { ...good, version: '1' }], ['no version', without('version')],
    ['no writer', without('by')], ['a writer list', { ...good, by: ['author@box'] }], ['an empty writer', { ...good, by: '' }], ['no time', { ...good, at: 'soon' }], ['no note', without('note')], ['a short hash', { ...good, sha256: 'abc' }],
    ['no section authors', without('section_authors')], ['one author missing', { ...good, section_authors: { oracle: null } }], ['an author without a name', { ...good, section_authors: { acceptance_tests: { sha256: SHA }, oracle: null } }],
    ['authors as text', { ...good, section_authors: { acceptance_tests: 'author@box', oracle: null } }], ['warnings as text', { ...good, warnings: 'x' }],
  ];
};
const put = (file: string, v: unknown) => fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v));

test('a damaged spec record is a 503 that names it, for a read and for a write, which changes nothing', () => {
  const { root, cleanup, meta, good } = specBoard();
  try {
    for (const [what, bad] of damagedSpecs(good)) {
      put(meta, bad);
      const before = dataOf(root);
      for (const fn of [() => readSpec(root, ID), () => readSpec(root, ID, 1), () => writeSpec(root, ID, { text: text('new'), expected: 1, note: '' }, 'author@box'), () => prepareSpecWrite(root, ID, { text: text('new'), expected: 1, note: '' }, 'user')]) {
        const e = errorOf(fn);
        assert.equal(e?.status, 503, what);
        assert.match(e!.message, /version 1 of the spec of beta\.t-spec is damaged/, what);
      }
      assert.deepEqual(dataOf(root), before, what);
    }
    put(meta, good);
    assert.equal(writeSpec(root, ID, { text: text('new'), expected: 1, note: '' }, 'author@box').metadata.version, 2, 'repaired: it goes on');
  } finally { cleanup(); }
});

test('a spec version whose files are not all there is no "no spec", and nothing is stored over what is left', () => {
  const { root, cleanup, meta } = specBoard(2), p = specPaths(ID);
  const write = (expected: number) => errorOf(() => writeSpec(root, ID, { text: text('new'), expected, note: '' }, 'author@box'));
  try {
    const kept = fs.readFileSync(path.join(root, p.text(2)), 'utf8'), record = fs.readFileSync(meta, 'utf8');
    fs.rmSync(path.join(root, p.text(2)));
    assert.match(errorOf(() => readSpec(root, ID))!.message, /is damaged \(its text is missing\)/);
    assert.equal(write(2)?.status, 503);
    fs.writeFileSync(path.join(root, p.text(2)), kept); fs.rmSync(meta);
    assert.equal(readSpec(root, ID).metadata.version, 1);
    assert.equal(write(1)?.status, 503, 'the text of version 2 is still there');
    assert.equal(fs.readFileSync(path.join(root, p.text(2)), 'utf8'), kept);
    fs.writeFileSync(meta, record); fs.rmSync(path.join(root, p.meta(1)));
    assert.equal(errorOf(() => readSpec(root, ID, 1))?.status, 404, 'a version that is not there');
    assert.equal(readSpec(root, ID).metadata.version, 2);
    fs.rmSync(path.join(root, p.versions), { recursive: true });
    assert.equal(write(0)?.status, 503, 'the versions are gone, the current text is not');
    assert.equal(fs.readFileSync(path.join(root, p.current), 'utf8'), kept);
  } finally { cleanup(); }
});

test('what older kits and people stored still reads: text put in place by hand, no warnings list, more fields', () => {
  const { root, cleanup, meta, good } = specBoard();
  try {
    const { warnings: _w, ...older } = good;
    put(meta, { ...older, from_a_newer_kit: 1 });
    fs.writeFileSync(path.join(root, specPaths(ID).text(1)), text('edited by hand'));
    const s = readSpec(root, ID);
    assert.deepEqual([s.text, s.metadata.version, s.metadata.by, Object.keys(s.metadata)], [text('edited by hand'), 1, 'author@box', ['version', 'by', 'at', 'note', 'sha256']]);
    assert.equal(writeSpec(root, ID, { text: text('next'), expected: 1, note: '' }, 'other@box').section_authors.oracle?.by, 'author@box', 'an unchanged section keeps its author');
  } finally { cleanup(); }
});

// Real case: a hand-edited record for the wrong version must not leave a reviewed card in the ready list.
test('the committed index drops a damaged spec from ready and recovers on repair', () => {
  const { root, cleanup } = tempRepo([task({ id: ID, goal: 'beta', spec_state: 'ready' })]);
  try {
    writeSpec(root, ID, { text: text(), expected: 0, note: '' }, 'author@box');
    const file = path.join(root, specPaths(ID).meta(1));
    const good = JSON.parse(fs.readFileSync(file, 'utf8'));
    const read = () => committedSpecIndex(root).facts.get(ID)!;
    const card = path.join(root, 'data/tasks/beta/t-spec.md');
    fs.writeFileSync(card, fs.readFileSync(card, 'utf8').replace(/^spec_state:.*$/m, 'spec_state: ready'));
    commit(root);
    assert.equal(read().spec_state, 'ready');
    put(file, { ...good, version: 7 }); commit(root);
    assert.notEqual(read().spec_state, 'ready');
    assert.equal(read().spec_by, null);
    put(file, good); commit(root);
    assert.equal(read().spec_state, 'ready');
  } finally { cleanup(); }
});

test('a damaged spec record does not free the paths its text names', () => {
  const { root, cleanup } = tempRepo([task({ id: ID, goal: 'beta', status: 'doing', claimed_by: 'a@box' }), task({ id: 'beta.t-other', goal: 'beta', body: '\ntouches: src/a\n' })]);
  try {
    writeSpec(root, ID, { text: text(), expected: 0, note: '' }, 'author@box');
    const claim = () => errorOf(() => assertTouchesFree(root, readTask(root, 'beta.t-other'), [readTask(root, ID)], []));
    assert.equal(claim()?.status, 409);
    for (const bad of ['{"version":', { version: 9 }]) { put(path.join(root, specPaths(ID).meta(1)), bad); assert.equal(claim()?.status, 409); }
  } finally { cleanup(); }
});

const JOB = 'review-1', RUN = 'run-1', INPUT = { run_id: RUN, state: 'done', note: 'reviewed', evidence: ['https://github.com/o/r/pull/1'] };
const jobFile = (root: string, job = JOB, run = RUN) => path.join(root, 'data/job-outcomes', `${createHash('sha256').update(JSON.stringify([job, run])).digest('hex')}.json`);

test('a damaged job outcome is a 503 on its list and on a replay, and is not written over', () => {
  const { root, cleanup } = tempRepo();
  try {
    const good = recordJobOutcome(root, JOB, INPUT, 'codex@box'), file = jobFile(root);
    const bad: [string, unknown][] = [['cut off', '{"job":'], ['null', null], ['a list', [good]], ['another job', { ...good, job: 'review-2' }], ['another run', { ...good, run_id: 'run-2' }], ['no such state', { ...good, state: 'ok' }], ['a state list', { ...good, state: ['done'] }],
      ['no note', { ...good, note: undefined }], ['evidence as text', { ...good, evidence: 'x' }], ['evidence of numbers', { ...good, evidence: [1] }], ['a handoff object', { ...good, handoff: {} }], ['decisions as text', { ...good, decisions: 'x' }], ['about of objects', { ...good, about: [{}] }],
      ['no actor', { ...good, actor: '' }], ['no time', { ...good, at: 5 }], ['a time in words', { ...good, at: 'soon' }]];
    for (const [what, v] of bad) {
      put(file, v);
      const before = dataOf(root);
      for (const fn of [() => jobOutcomes(root, JOB), () => recordJobOutcome(root, JOB, INPUT, 'codex@box'), () => recordJobOutcome(root, JOB, { ...INPUT, note: 'other' }, 'codex@box')]) {
        const e = errorOf(fn);
        assert.equal(e?.status, 503, what);
        assert.match(e!.message, /job outcome data\/job-outcomes\/[0-9a-f]{64}\.json is damaged/, what);
      }
      assert.deepEqual(dataOf(root), before, what);
    }
    put(file, { ...good, from_a_newer_kit: 1 });
    assert.equal(recordJobOutcome(root, JOB, INPUT, 'codex@box').at, good.at, 'the same payload replays the stored record');
    assert.equal(errorOf(() => recordJobOutcome(root, JOB, { ...INPUT, note: 'other' }, 'codex@box'))?.status, 409);
    const full = recordJobOutcome(root, JOB, { ...INPUT, run_id: 'run-2', state: 'failed', evidence: [], handoff: 'h', decisions: ['d'], learned: ['l'], about: [ID] }, 'codex@box');
    assert.deepEqual(jobOutcomes(root, JOB).find((o) => o.run_id === 'run-2'), full);
  } finally { cleanup(); }
});

test('server: damaged records answer 503 with the reason on every route that needs them; the rest of the board is served', async () => {
  const { root, cleanup, meta, good } = specBoard();
  recordJobOutcome(root, JOB, INPUT, 'codex@box');
  put(meta, { ...good, version: 7 }); put(jobFile(root), { job: 'other' });
  commit(root);
  const s = await serve(root), at = `${s.url}/api/tasks/${ID}`;
  try {
    const before = dataOf(root);
    const send = (method: string, url: string, body: unknown) => fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'author@box' }, body: JSON.stringify(body) });
    const answers = {
      spec: await fetch(`${at}/spec`), version: await fetch(`${at}/spec?version=1`), put: await send('PUT', `${at}/spec`, { text: text('new'), expected_spec_version: 1 }), claim: await send('POST', `${at}/claim`, {}),
      jobs: await fetch(`${s.url}/api/jobs/${JOB}/outcomes`), replay: await send('POST', `${s.url}/api/jobs/${JOB}/outcome`, INPUT),
    };
    for (const [what, r] of Object.entries(answers)) {
      const { error } = await r.json();
      assert.deepEqual([r.status, /is damaged/.test(error), r.headers.has('retry-after')], [503, true, true], `${what}: ${error}`);
    }
    assert.deepEqual(dataOf(root), before);
    assert.equal((await fetch(at)).status, 200);
    assert.equal((await (await fetch(`${s.url}/api/tasks`)).json()).length, 1);
  } finally { await s.stop(); cleanup(); }
});
