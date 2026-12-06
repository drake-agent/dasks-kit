// Real case: editing a golden-path owner file in dasks-kit without re-verifying formal proofs and updating
// contract/golden-paths.json lets production code silently drift from its invariants.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('every golden-path owner file matches its recorded SHA-256 in contract/golden-paths.json', () => {
  const res = verifyGoldenPathsLock(ROOT);
  assert.equal(res.ok, true, formatDriftFailure(res));
});

test('every golden-path owner file is protected in risk-paths.txt', () => {
  const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract/golden-paths.json'), 'utf8')) as GoldenPathsContract;
  const risk = parseRiskPaths(fs.readFileSync(path.join(ROOT, 'risk-paths.txt'), 'utf8'));
  const unprotected = collectOwnerFiles(contract).filter((f) => !risk.has(f));
  assert.deepEqual(unprotected, [], `Unprotected golden-path owner files:\n  ${unprotected.join('\n  ')}`);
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
