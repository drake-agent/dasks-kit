// Golden-path SHA-256 drift lock for dasks-kit.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface GoldenPathEntry {
  id: string;
  name: string;
  ownerFiles: string[];
  specTest: string;
  invariants: string[];
}

export interface GoldenPathsContract {
  version: number;
  paths: GoldenPathEntry[];
  /** Owner file -> its digest, named with the algorithm it was made with: `sha256:<64 hex>`. */
  ownerHashes: Record<string, string>;
}

export function digestOf(absPath: string): string {
  return `sha256:${createHash('sha256').update(fs.readFileSync(absPath)).digest('hex')}`;
}

export function collectOwnerFiles(contract: GoldenPathsContract): string[] {
  const set = new Set<string>();
  for (const p of contract.paths) {
    for (const f of p.ownerFiles) set.add(f);
  }
  return [...set].sort();
}

export interface DriftResult {
  ok: boolean;
  drifted: { file: string; expected: string | null; actual: string | null; paths: string[] }[];
  stale: string[];
  missingTargets: string[];
}

export function verifyGoldenPathsLock(root: string, contractRel = 'contract/golden-paths.json'): DriftResult {
  const contract = JSON.parse(fs.readFileSync(path.join(root, contractRel), 'utf8')) as GoldenPathsContract;
  const owners = collectOwnerFiles(contract);
  const ownerSet = new Set(owners);
  const pathsByFile = new Map<string, string[]>();
  const missingTargets: string[] = [];

  for (const p of contract.paths) {
    if (!fs.existsSync(path.join(root, p.specTest))) missingTargets.push(`${p.id}: missing specTest ${p.specTest}`);
    for (const f of p.ownerFiles) {
      const list = pathsByFile.get(f) ?? [];
      list.push(p.id);
      pathsByFile.set(f, list);
    }
  }

  const drifted: DriftResult['drifted'] = [];
  for (const rel of owners) {
    const abs = path.join(root, rel);
    const expected = contract.ownerHashes[rel] ?? null;
    const actual = fs.existsSync(abs) ? digestOf(abs) : null;
    // A missing file never passes, also without a digest. A digest without its algorithm, or of another, differs too.
    if (actual === null || expected !== actual) drifted.push({ file: rel, expected, actual, paths: pathsByFile.get(rel) ?? [] });
  }
  const stale = Object.keys(contract.ownerHashes).filter((k) => !ownerSet.has(k)).sort();
  return { ok: drifted.length === 0 && stale.length === 0 && missingTargets.length === 0, drifted, stale, missingTargets };
}

export function updateGoldenPathsLock(root: string, contractRel = 'contract/golden-paths.json'): GoldenPathsContract {
  const contractAbs = path.join(root, contractRel);
  const contract = JSON.parse(fs.readFileSync(contractAbs, 'utf8')) as GoldenPathsContract;
  const nextHashes: Record<string, string> = {};
  for (const rel of collectOwnerFiles(contract)) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) throw new Error(`owner file not found: ${rel}`);
    nextHashes[rel] = digestOf(abs);
  }
  contract.ownerHashes = nextHashes;
  fs.writeFileSync(contractAbs, JSON.stringify(contract, null, 2) + '\n');
  return contract;
}

export function formatDriftFailure(res: DriftResult): string {
  const lines = ['Golden-path spec drift lock failed (contract/golden-paths.json):'];
  for (const d of res.drifted) {
    lines.push(`  - ${d.file} (golden path: ${d.paths.join(', ')})`);
    lines.push(`      expected: ${d.expected ?? '(missing)'}`);
    lines.push(`      actual:   ${d.actual ?? '(deleted)'}`);
  }
  for (const s of res.stale) lines.push(`  - stale hash entry in ownerHashes: ${s}`);
  for (const m of res.missingTargets) lines.push(`  - ${m}`);
  lines.push('Fix: verify test/formal-state-machines.test.ts and run `node scripts/golden-paths-lock.ts --update`.');
  return lines.join('\n');
}

const isMain = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (process.argv.includes('--update')) {
    const updated = updateGoldenPathsLock(root);
    console.log(`golden-paths-lock: updated ${Object.keys(updated.ownerHashes).length} owner hashes in contract/golden-paths.json`);
  } else {
    const res = verifyGoldenPathsLock(root);
    if (!res.ok) {
      console.error(formatDriftFailure(res));
      process.exitCode = 1;
    } else {
      console.log('golden-paths-lock: OK');
    }
  }
}
