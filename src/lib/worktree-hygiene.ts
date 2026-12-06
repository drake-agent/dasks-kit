import fs from 'node:fs';
import path from 'node:path';

export const NO_INDEX_FILE = '.metadata_never_index';

export interface NoIndexResult {
  dir: string;
  status: 'created' | 'exists' | 'skipped' | 'error';
  error?: string;
}

export function ensureNoIndex(dirs: readonly string[]): NoIndexResult[] {
  const results: NoIndexResult[] = [];
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

  for (const rawDir of dirs) {
    const dir = path.resolve(rawDir);
    try {
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          results.push({ dir, status: 'skipped', error: 'target is a symlink or not a directory' });
          continue;
        }
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
        fs.mkdirSync(dir, { recursive: true });
      }
      const marker = path.join(dir, NO_INDEX_FILE);
      try {
        const fd = fs.openSync(marker, flags, 0o644);
        fs.closeSync(fd);
        results.push({ dir, status: 'created' });
      } catch (e: any) {
        if (e?.code === 'EEXIST') {
          results.push({ dir, status: 'exists' });
        } else if (e?.code === 'ELOOP') {
          results.push({ dir, status: 'skipped', error: 'marker path is a symlink' });
        } else {
          throw e;
        }
      }
    } catch (e: any) {
      results.push({ dir, status: 'error', error: e?.message ?? String(e) });
    }
  }
  return results;
}
