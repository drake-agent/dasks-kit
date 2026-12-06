import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RUNNER_POLICY, resolveRunnerConfig, sanitizePolicyPatch } from '../src/lib/runner-config.ts';
import { ensureNoIndex, NO_INDEX_FILE } from '../src/lib/worktree-hygiene.ts';

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-rcfg-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('runner-config: defaults, default/host layering, prototype safety, and fail-closed 503 on corrupt config', () => {
  const { dir, cleanup } = tempDir();
  try {
    const def = resolveRunnerConfig(dir);
    assert.equal(def.host, 'default');
    assert.equal(def.source, 'default');
    assert.deepEqual(def.breaker, DEFAULT_RUNNER_POLICY.breaker);

    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      runner: { max_parallel: 3, split_heavy_queue: false },
      runners: {
        default: { split_heavy_queue: true, proven_review_mode: 'enforce', breaker: { enabled: true, threshold: 3 } },
        hosts: {
          'worker-a': { max_parallel: 4, hold_import_overlap: false },
        },
      },
    }));

    const base = resolveRunnerConfig(dir, 'worker-b');
    assert.equal(base.source, 'default');
    assert.equal(base.max_parallel, 3);
    assert.equal(base.split_heavy_queue, true);
    assert.equal(base.proven_review_mode, 'enforce');
    assert.equal(base.breaker.threshold, 3);

    const hostA = resolveRunnerConfig(dir, 'worker-a');
    assert.equal(hostA.source, 'host');
    assert.equal(hostA.max_parallel, 4);
    assert.equal(hostA.hold_import_overlap, false);
    assert.equal(hostA.proven_review_mode, 'enforce');

    assert.throws(() => resolveRunnerConfig(dir, '__proto__'), (e: any) => e.status === 400);
    assert.throws(() => resolveRunnerConfig(dir, 'constructor'), (e: any) => e.status === 400);

    assert.deepEqual(sanitizePolicyPatch({ max_parallel: -5, proven_review_mode: 'bogus', breaker: { threshold: 999 } }), {});

    fs.writeFileSync(path.join(dir, 'config.json'), '{not-valid-json');
    assert.throws(() => resolveRunnerConfig(dir), (e: any) => e.status === 503);
  } finally { cleanup(); }
});

test('worktree-hygiene: creates .metadata_never_index idempotently and refuses symlinks', () => {
  const { dir, cleanup } = tempDir();
  try {
    const wt = path.join(dir, 'worktrees');
    const runs = path.join(dir, 'runs');
    const first = ensureNoIndex([wt, runs]);
    assert.deepEqual(first.map((r) => r.status), ['created', 'created']);
    assert.equal(fs.existsSync(path.join(wt, NO_INDEX_FILE)), true);

    const second = ensureNoIndex([wt, runs]);
    assert.deepEqual(second.map((r) => r.status), ['exists', 'exists']);

    const real = path.join(dir, 'real');
    fs.mkdirSync(real);
    const linkDir = path.join(dir, 'link-dir');
    fs.symlinkSync(real, linkDir);
    const symDirRes = ensureNoIndex([linkDir]);
    assert.equal(symDirRes[0].status, 'skipped');
    assert.equal(fs.existsSync(path.join(real, NO_INDEX_FILE)), false);

    const trapDir = path.join(dir, 'trap');
    const outside = path.join(dir, 'outside.txt');
    fs.mkdirSync(trapDir);
    fs.symlinkSync(outside, path.join(trapDir, NO_INDEX_FILE));
    const symMarkerRes = ensureNoIndex([trapDir]);
    assert.ok(symMarkerRes[0].status === 'exists' || symMarkerRes[0].status === 'skipped');
    assert.equal(fs.existsSync(outside), false);
  } finally { cleanup(); }
});
