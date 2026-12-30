// Real case: editing a golden-path owner file in dasks-kit without re-verifying formal proofs and updating
// contract/golden-paths.json lets production code silently drift from its invariants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectOwnerFiles,
  formatDriftFailure,
  updateGoldenPathsLock,
  verifyGoldenPathsLock,
  type GoldenPathsContract,
} from '../scripts/golden-paths-lock.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function parseRiskPaths(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split('\n')) {
    const clean = raw.replace(/#.*/, '').trim();
    if (clean) out.add(clean);
  }
  return out;
}

test('every golden-path owner file matches its recorded digest in contract/golden-paths.json', () => {
  const res = verifyGoldenPathsLock(ROOT);
  assert.equal(res.ok, true, formatDriftFailure(res));
});

test('every golden-path owner file is protected in risk-paths.txt', () => {
  const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract/golden-paths.json'), 'utf8')) as GoldenPathsContract;
  const risk = parseRiskPaths(fs.readFileSync(path.join(ROOT, 'risk-paths.txt'), 'utf8'));
  const unprotected = collectOwnerFiles(contract).filter((f) => !risk.has(f));
  assert.deepEqual(unprotected, [], `Unprotected golden-path owner files:\n  ${unprotected.join('\n  ')}`);
});

/** A throwaway root with one owner file and its fresh lock. */
function lockedRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daskskit-digest-')), file = path.join(dir, 'contract/golden-paths.json'), core = path.join(dir, 'src/lib/core.ts');
  for (const d of ['src/lib', 'contract', 'test']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(core, 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'test/spec.test.ts'), '// spec\n');
  const write = (c: GoldenPathsContract) => fs.writeFileSync(file, JSON.stringify(c));
  write({ version: 1, paths: [{ id: 'sample', name: 'Sample', ownerFiles: ['src/lib/core.ts'], specTest: 'test/spec.test.ts', invariants: ['v===1'] }], ownerHashes: {} });
  return { dir, core, write, good: updateGoldenPathsLock(dir) };
}

test('every recorded digest names its algorithm', () => {
  const { ownerHashes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract/golden-paths.json'), 'utf8')) as GoldenPathsContract;
  assert.ok(Object.keys(ownerHashes).length > 0);
  for (const [file, digest] of Object.entries(ownerHashes)) assert.match(digest, /^sha256:[0-9a-f]{64}$/, file);
});

test('negative self-test: a digest without its algorithm, of another one, changed or absent breaks the lock', () => {
  const r = lockedRoot();
  try {
    const bytes = fs.readFileSync(r.core), hex = createHash('sha256').update(bytes).digest('hex'), digest = r.good.ownerHashes['src/lib/core.ts'];
    assert.equal(digest, `sha256:${hex}`);
    assert.equal(verifyGoldenPathsLock(r.dir).ok, true);
    const flipped = `${hex.slice(0, -1)}${hex.endsWith('0') ? '1' : '0'}`;
    for (const bad of [hex, `sha512:${hex}`, `sha512:${createHash('sha512').update(bytes).digest('hex')}`, `SHA256:${hex}`, `sha256:${hex.slice(0, -1)}`, `sha256:${flipped}`, 'sha256:', '']) {
      r.write({ ...r.good, ownerHashes: { 'src/lib/core.ts': bad } });
      assert.equal(verifyGoldenPathsLock(r.dir).ok, false, bad);
    }
    r.write({ ...r.good, ownerHashes: {} });
    assert.deepEqual(verifyGoldenPathsLock(r.dir).drifted, [{ file: 'src/lib/core.ts', expected: null, actual: digest, paths: ['sample'] }]);
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('negative self-test: a missing owner file breaks the lock with its digest and without one, and cannot be recorded', () => {
  const r = lockedRoot();
  try {
    fs.rmSync(r.core);
    for (const ownerHashes of [r.good.ownerHashes, {}]) {
      r.write({ ...r.good, ownerHashes });
      const res = verifyGoldenPathsLock(r.dir);
      assert.deepEqual([res.ok, res.drifted.map((d) => d.file)], [false, ['src/lib/core.ts']]);
      assert.match(formatDriftFailure(res), /actual: {3}\(deleted\)/);
    }
    assert.throws(() => updateGoldenPathsLock(r.dir), /owner file not found: src\/lib\/core\.ts/);
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('negative self-test: mutating a modeled owner file by 1 byte breaks the drift lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daskskit-drift-'));
  try {
    fs.mkdirSync(path.join(dir, 'src/lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'contract'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/lib/core.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'test/spec.test.ts'), '// spec\n');
    const contract: GoldenPathsContract = {
      version: 1,
      paths: [{ id: 'sample', name: 'Sample', ownerFiles: ['src/lib/core.ts'], specTest: 'test/spec.test.ts', invariants: ['v===1'] }],
      ownerHashes: {},
    };
    fs.writeFileSync(path.join(dir, 'contract/golden-paths.json'), JSON.stringify(contract, null, 2));
    updateGoldenPathsLock(dir);
    assert.equal(verifyGoldenPathsLock(dir).ok, true);

    fs.writeFileSync(path.join(dir, 'src/lib/core.ts'), 'export const v = 2;\n');
    const broken = verifyGoldenPathsLock(dir);
    assert.equal(broken.ok, false);
    assert.equal(broken.drifted[0].file, 'src/lib/core.ts');
    assert.match(formatDriftFailure(broken), /golden-paths-lock\.ts --update/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
