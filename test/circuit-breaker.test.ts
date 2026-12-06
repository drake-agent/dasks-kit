import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cardFingerprint,
  isBreakerTripped,
  loadBreaker,
  normalizeBodyForFingerprint,
  recordBreakerFailure,
  recordBreakerSuccess,
  shouldIgnoreStop,
  trimBreakerEntries,
  type BreakerEntry,
} from '../src/lib/circuit-breaker.ts';

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-breaker-'));
  return { dir, file: path.join(dir, 'breaker.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('fingerprint: strips runner-appended notes and archive markers on spec-less cards', () => {
  const baseBody = '## Context\nFix the login timeout.\n\n## Notes\n- 2026-12-01 user: keep it small\n';
  const withRunnerNote = baseBody + '- 2026-12-02 10:00 runner@box1: circuit-breaker: parked after 2 failures\n- (4 older notes: archived)\n';
  assert.equal(normalizeBodyForFingerprint(baseBody), normalizeBodyForFingerprint(withRunnerNote));

  const fp1 = cardFingerprint({ status: 'todo', lane: 'claude', title: 'Login fix', body: baseBody, touches: ['src/auth.ts'] });
  const fp2 = cardFingerprint({ status: 'todo', lane: 'claude', title: 'Login fix', body: withRunnerNote, touches: ['src/auth.ts'] });
  assert.equal(fp1, fp2);

  const fpEdited = cardFingerprint({ status: 'todo', lane: 'claude', title: 'Login fix', body: baseBody + '\nExtra requirement\n', touches: ['src/auth.ts'] });
  assert.notEqual(fp1, fpEdited);
});

test('shouldIgnoreStop: ignores rate limits, infra stops, and quick deaths without explicit failure', () => {
  assert.equal(shouldIgnoreStop('claude hit a usage or rate limit'), true);
  assert.equal(shouldIgnoreStop('HTTP 503 service unavailable'), true);
  assert.equal(shouldIgnoreStop('the runner was stopped'), true);
  assert.equal(shouldIgnoreStop('fenced: another run claimed the card'), true);
  assert.equal(shouldIgnoreStop('unknown hiccup', 3000), true);
  assert.equal(shouldIgnoreStop('no commits (RESULT: stopped spec unclear)', 3000), false);
  assert.equal(shouldIgnoreStop('the agent exited 1 with 0 new commit(s)', 45_000), false);
});

test('breaker: trips after threshold failures, posts trip note once, resets on fingerprint change or success', async () => {
  const { file, cleanup } = tempDir();
  try {
    let body = 'Original card body';
    const notes: string[] = [];
    const fp = () => cardFingerprint({ status: 'todo', lane: 'claude', title: 'Card', body, touches: ['src/a.ts'] });

    const r1 = await recordBreakerFailure({
      file, card: 'demo.t-one', reason: 'the agent exited 1 with 0 new commit(s)', elapsedMs: 60_000, threshold: 2,
      getFingerprint: fp,
      postTripNote: async (n) => { notes.push(n); body += `\n- 2026-12-06 runner@box: ${n}`; },
    });
    assert.equal(r1.tripped, false);
    assert.equal(r1.newlyTripped, false);
    assert.equal(notes.length, 0);

    const r2 = await recordBreakerFailure({
      file, card: 'demo.t-one', reason: 'the agent exited 1 with 0 new commit(s)', elapsedMs: 60_000, threshold: 2,
      getFingerprint: fp,
      postTripNote: async (n) => { notes.push(n); body += `\n- 2026-12-06 runner@box: ${n}`; },
    });
    assert.equal(r2.tripped, true);
    assert.equal(r2.newlyTripped, true);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /circuit-breaker: parked after 2 consecutive failed runs/);

    const st = loadBreaker(file);
    assert.equal(isBreakerTripped(st.entries['demo.t-one'], fp()), true);

    body += '\nUpdated acceptance criteria.';
    assert.equal(isBreakerTripped(st.entries['demo.t-one'], fp()), false);

    await recordBreakerSuccess(file, 'demo.t-one');
    assert.equal(loadBreaker(file).entries['demo.t-one'], undefined);
  } finally { cleanup(); }
});

test('breaker: cancel-guard failures expire automatically after cooldown', async () => {
  const { file, cleanup } = tempDir();
  try {
    const t0 = new Date('2026-12-06T00:00:00Z');
    const fp = () => 'abcd1234abcd1234';
    await recordBreakerFailure({ file, card: 'demo.t-dep', reason: 'cancel-guard: not cancelled (open dependency)', elapsedMs: 25_000, threshold: 2, cancelCooldownMs: 60_000, now: t0, getFingerprint: fp });
    const r2 = await recordBreakerFailure({ file, card: 'demo.t-dep', reason: 'cancel-guard: not cancelled (open dependency)', elapsedMs: 25_000, threshold: 2, cancelCooldownMs: 60_000, now: t0, getFingerprint: fp });
    assert.equal(r2.tripped, true);
    assert.equal(r2.entry?.cancel_guard, true);
    assert.equal(isBreakerTripped(r2.entry, fp(), t0.getTime() + 30_000), true);
    assert.equal(isBreakerTripped(r2.entry, fp(), t0.getTime() + 61_000), false);
  } finally { cleanup(); }
});

test('breaker: concurrent RMW updates serialize without losing entries, and trimming preserves tripped cards', async () => {
  const { file, cleanup } = tempDir();
  try {
    await Promise.all([
      recordBreakerFailure({ file, card: 'demo.t-a', reason: 'no commits', elapsedMs: 30_000, getFingerprint: () => '1111111111111111' }),
      recordBreakerFailure({ file, card: 'demo.t-b', reason: 'no commits', elapsedMs: 30_000, getFingerprint: () => '2222222222222222' }),
      recordBreakerFailure({ file, card: 'demo.t-c', reason: 'no commits', elapsedMs: 30_000, getFingerprint: () => '3333333333333333' }),
    ]);
    const st = loadBreaker(file);
    assert.deepEqual(Object.keys(st.entries).sort(), ['demo.t-a', 'demo.t-b', 'demo.t-c']);

    const entries: Record<string, BreakerEntry> = {
      'demo.t-tripped': { card: 'demo.t-tripped', fingerprint: 'a', failures: 2, tripped: true, last_at: '2026-01-01T00:00:00Z', last_reason: 'x' },
      'demo.t-recent1': { card: 'demo.t-recent1', fingerprint: 'b', failures: 1, tripped: false, last_at: '2026-12-01T00:00:00Z', last_reason: 'x' },
      'demo.t-recent2': { card: 'demo.t-recent2', fingerprint: 'c', failures: 1, tripped: false, last_at: '2026-12-02T00:00:00Z', last_reason: 'x' },
    };
    const trimmed = trimBreakerEntries(entries, 2);
    assert.ok('demo.t-tripped' in trimmed);
    assert.ok('demo.t-recent2' in trimmed);
  } finally { cleanup(); }
});
