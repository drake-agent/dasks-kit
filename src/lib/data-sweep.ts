// The git-store server's stat sweep of data/ (docs/storage.md "Outside edits"). macOS FSEvents can drop file events on a
// busy machine, so the file watcher alone could leave an outside edit (a hand edit, another process's commit) unseen
// until the 10-minute full reload. The server compares a stat of every watched file under data/ every 2 s and reports
// each file that changed since the last sweep or watcher event through its usual reload path. Stat only, no reads.
import path from 'node:path';
import * as boardFiles from './board-files.ts';

/** The most files a sweep stats; past it the sweep stops (the watcher and the 10-minute reload still run). */
export const SWEEP_MAX_FILES = 50_000;

/** Files the watcher and the sweep skip: temp files, dot files and folders, decisions/ (the ledger). `f` is relative to
 *  data/ in the platform's separators, as fs.watch names it. */
export function unwatched(f: string): boolean {
  return f.endsWith('.tmp') || f.startsWith('.') || f.includes(`${path.sep}.`) || f === 'decisions' || f.startsWith(`decisions${path.sep}`);
}

/** A file's stamp: changes with every write (mtime, size, inode), not with a mode or extended-attribute change. */
export function stampOf(file: string): string | null {
  try { const s = boardFiles.statSync(file); return s.isFile() ? `${s.mtimeMs}:${s.size}:${s.ino}` : null; } catch { return null; }
}

/** Every watched file under <root>/data -> its stamp (keys relative to data/, platform separators), or null when there
 *  are more than `max` files (the sweep is then skipped, never half done: a file it did not reach is not "removed"). */
export function dataStamps(root: string, max = SWEEP_MAX_FILES): Map<string, string> | null {
  const out = new Map<string, string>();
  let over = false;
  const walk = (dir: string, rel: string) => {
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[] = [];
    try { entries = boardFiles.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (over) return;
      const r = rel ? path.join(rel, e.name) : e.name;
      if (unwatched(r)) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) {
        if (out.size >= max) { over = true; return; }
        const s = stampOf(path.join(dir, e.name));
        if (s) out.set(r, s);
      }
    }
  };
  walk(path.join(root, 'data'), '');
  return over ? null : out;
}
