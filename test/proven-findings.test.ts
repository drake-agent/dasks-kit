import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evaluateFindings, summarizeProofRates, validateFindings } from '../src/lib/proven-findings.ts';
import { parseReviewRun } from '../src/lib/review-runs.ts';

const sha256 = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

test('validateFindings: rejects duplicates, control chars, lone surrogates, and unproven test/command entries', () => {
  const valid = validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', line: 12, summary: 'Null crash', proof_kind: 'test', proof_command: 'npm test', proof_output: 'TypeError at src/a.ts:12' },
    { id: 'R2', severity: 'P2', file: 'src/b.ts', summary: 'Cleanup', proof_kind: 'unproven' },
  ]);
  assert.equal(valid.length, 2);

  assert.throws(() => validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'One', proof_kind: 'unproven' },
    { id: 'R1', severity: 'P1', file: 'src/b.ts', summary: 'Two', proof_kind: 'unproven' },
  ]), /duplicated/);

  assert.throws(() => validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'One', proof_kind: 'test' },
  ]), /requires a non-empty proof_output/);

  assert.throws(() => validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'Bad\u0007bell', proof_kind: 'unproven' },
  ]), /control characters/);

  assert.throws(() => validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'Bad \ud800 surrogate', proof_kind: 'unproven' },
  ]), /lone surrogate/);
});

test('evaluateFindings: shadow records would_downgrade; enforce downgrades unproven P1 while keeping proven & tagged blockers', () => {
  const findings = validateFindings([
    { id: 'R1', severity: 'P1', file: 'src/a.ts', summary: 'Proven bug', proof_kind: 'command', proof_output: 'AssertionError' },
    { id: 'R2', severity: 'P1', file: 'src/b.ts', summary: 'Speculative', proof_kind: 'unproven' },
    { id: 'R3', severity: 'P2', file: 'src/c.ts', summary: 'Auth bypass', tag: 'security', proof_kind: 'unproven' },
    { id: 'R4', severity: 'P3', file: 'src/d.ts', summary: 'Minor nit', proof_kind: 'unproven' },
  ]);

  const shadow = evaluateFindings(findings, 'shadow');
  assert.equal(shadow.proven_blocking, 2);
  assert.equal(shadow.unproven_blocking, 1);
  assert.equal(shadow.effective_blocking, 3);
  assert.deepEqual(shadow.would_downgrade, ['R2']);
  assert.deepEqual(shadow.downgraded, []);

  const enforce = evaluateFindings(findings, 'enforce');
  assert.equal(enforce.proven_blocking, 2);
  assert.equal(enforce.effective_blocking, 2);
  assert.deepEqual(enforce.downgraded, ['R2']);
});

test('summarizeProofRates: prototype-safe against __proto__ and constructor reviewer names', () => {
  const summary = summarizeProofRates([
    { reviewer: '__proto__', findings: [{ id: 'R1', severity: 'P1', file: 'a.ts', summary: 'x', proof_kind: 'unproven' }] },
    { reviewer: 'constructor', findings: [{ id: 'R1', severity: 'P1', file: 'a.ts', summary: 'x', proof_kind: 'test', proof_output: 'fail' }] },
  ]);
  const byName = Object.fromEntries(summary.map((r) => [r.reviewer, r]));
  assert.equal(byName['__proto__'].proof_rate, 0);
  assert.equal(byName['constructor'].proof_rate, 1);
});

test('parseReviewRun: shadow keeps open verdict; enforce downgrades unproven-only review to clean', () => {
  const answer = 'Review with one unproven P1.\n';
  const baseBody = {
    pass: 1,
    head: 'a'.repeat(40),
    base: 'main',
    merge_base: 'b'.repeat(40),
    tier: 'normal',
    mode: 'simple',
    reviewer: 'reviewer-a',
    impl: 'claude',
    verdict: 'open',
    open: 1,
    noted: 0,
    at: '2026-12-06T00:00:00Z',
    log_sha256: sha256(answer),
    answer,
    findings: [{ id: 'R1', severity: 'P1', file: 'src/x.ts', summary: 'Unproven concern', proof_kind: 'unproven' }],
  };

  const shadowRow = parseReviewRun(baseBody, { provenMode: 'shadow' });
  assert.equal(shadowRow.verdict, 'open');
  assert.equal(shadowRow.open, 1);
  assert.deepEqual((shadowRow.proof_summary as any).would_downgrade, ['R1']);

  const enforceRow = parseReviewRun(baseBody, { provenMode: 'enforce' });
  assert.equal(enforceRow.verdict, 'clean');
  assert.equal(enforceRow.open, 0);
  assert.deepEqual((enforceRow.proof_summary as any).downgraded, ['R1']);
});
