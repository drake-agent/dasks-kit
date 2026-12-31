// Remembers what was read from the files of a folder, for as long as the disk says that none was written since. Only for files on disk:
// the sqlite store is not cached (outcome-history.ts), as a change number read inside a write that is rolled back is given again.
import fs from 'node:fs';

/** A file written less than this before it was read is read again: a disk whose clock ticks slowly can give the next write the same
 *  time. Git treats its index entries the same way ("racily clean"). */
const SETTLED_MS = 2000;
/** The most folders remembered (a server has one board), and files in one; a larger folder is read as if there were no cache. */
const MAX_DIRS = 4, MAX_FILES = 50_000;

interface Entry<T> { stamp: string; value: Readonly<T> }
export interface Remembered<T> {
  /** What was read of this file, when it is still the same one, undefined = read it. */
  get(file: string): Readonly<T> | undefined;
  /** Reads a file with `read`, and remembers `keep` of it when it did not change meanwhile. */
  load<R>(file: string, read: () => R, keep: (row: R) => T): R;
  /** Every file was seen: those that were not are forgotten. */
  done(): void;
}
/** Changes with every write, replacement and metadata edit: no program can set a file's change time (ctime), as it can the mtime. */
function stampOf(file: string): { stamp: string; changed: number } | null {
  const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? { stamp: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'), changed: Number(s.ctimeMs) } : null;
}
/** Values are small frozen copies: nobody can change what the next reader gets. */
export function fileCache<T extends object>() {
  const dirs = new Map<string, Map<string, Entry<T>>>();
  return (dir: string): Remembered<T> => {
    const known = dirs.get(dir), next = new Map<string, Entry<T>>();
    return {
      get(file) {
        const e = known?.get(file);
        if (!e || stampOf(file)?.stamp !== e.stamp) return undefined;
        next.set(file, e);
        return e.value;
      },
      load(file, read, keep) {
        const at = Date.now(), before = stampOf(file), row = read(), after = stampOf(file);
        if (before && before.stamp === after?.stamp && at - before.changed > SETTLED_MS) next.set(file, { stamp: before.stamp, value: Object.freeze(keep(row)) });
        return row;
      },
      done() {
        dirs.delete(dir); // last used, last out
        if (next.size && next.size <= MAX_FILES) dirs.set(dir, next);
        if (dirs.size > MAX_DIRS) dirs.delete(dirs.keys().next().value!);
      },
    };
  };
}
