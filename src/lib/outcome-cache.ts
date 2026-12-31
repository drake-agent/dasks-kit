// Remembers a little of what was read from each board file of a folder, for as long as the file is the very one it was read from: on
// disk its stamp says so (changeOf), in the sqlite store only its bytes do (contentKey). It can be kept in a file of its own, so that
// a restart reads again only what was written meanwhile. That file is no board data: it can be deleted, damaged or out of date at any
// time, and costs then one look at every file. A stamp of the whole store saves that look too.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { changeOf } from './board-files.ts';
import { codeOf, fieldsOf, isFields, messageOf, parseJson } from './unknown.ts';

/** A file written less than this before it was read is read again: a disk whose clock ticks slowly can give the next write the same
 *  time. Git treats its index entries the same way ("racily clean"). */
const SETTLED_MS = 2000;
/** The most files remembered of a folder (the others are read each time), and the largest file it is kept in: an outcome takes some 400 bytes. */
const MAX_FILES = 300_000, MAX_BYTES = 256 << 20;
/** The most folders remembered: a server has one board. */
const MAX_DIRS = 4;

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('base64');

/** Values are small frozen copies: nobody can change what the next reader gets. */
export class FileMemory<T extends object> {
  readonly #known = new Map<string, { key: string; value: Readonly<T> }>();
  #saved = '';
  #stamp = '';
  #unsaved = false;

  #put(name: string, key: string, value: T): Readonly<T> {
    const kept = Object.freeze(value);
    if (this.#known.has(name) || this.#known.size < MAX_FILES) { this.#known.set(name, { key, value: kept }); this.#unsaved = true; }
    return kept;
  }
  /** What was read of this file on disk, when it is still the same one, undefined = read it. `seen`: its change stamp, for one who just
   *  looked at it. */
  get(name: string, file: string, seen?: string): Readonly<T> | undefined {
    const e = this.#known.get(name);
    return e && (seen ?? changeOf(file)?.stamp) === e.key ? e.value : undefined;
  }
  /** Reads a file on disk with `read`, and remembers `keep` of it when it did not change meanwhile. */
  load<R>(name: string, file: string, read: () => R, keep: (row: R) => T): R {
    const at = Date.now(), before = changeOf(file), row = read(), after = changeOf(file);
    if (before && before.stamp === after?.stamp && at - before.changed > SETTLED_MS) this.#put(name, before.stamp, keep(row));
    return row;
  }
  /** What was made of these very bytes, else `make` of them, remembered. */
  ofBytes(name: string, bytes: Uint8Array, make: () => T): Readonly<T> {
    const key = `sha256:${sha256(bytes)}`, e = this.#known.get(name);
    return e?.key === key ? e.value : this.#put(name, key, make());
  }
  /** Forgets every file but these: they are all there are. */
  keepOnly(names: { has(name: string): boolean }): void {
    for (const name of this.#known.keys()) if (!names.has(name)) { this.#known.delete(name); this.#unsaved = true; }
  }

  /** Is it just these values, each the one that was made here? */
  isJust(all: ReadonlyMap<string, T>): boolean { return all.size === this.#known.size && [...all].every(([name, value]) => this.#known.get(name)?.value === value); }
  values(): Map<string, Readonly<T>> { return new Map([...this.#known].map(([name, e]) => [name, e.value])); }

  /** Takes up what `save` left in `file`. `about` names what it is of and how it was read: of anything else, or not whole, it is
   *  nothing. Answers the stamp it was saved with when all of it is taken up and nothing else is known, else ''. */
  restore(file: string, about: string): string {
    const wasEmpty = !this.#known.size;
    try {
      const st = fs.lstatSync(file); // not-board: run/, derived
      if (!st.isFile() || st.size > MAX_BYTES) return '';
      const text = fs.readFileSync(file, 'utf8'), end = text.indexOf('\n'), body = text.slice(end + 1); // not-board: run/, derived
      const head = parseJson(text.slice(0, end));
      if (!isFields(head) || head.about !== about || typeof head.stamp !== 'string' || head.sha256 !== sha256(`${head.stamp}\n${body}`)) return '';
      const all = Object.entries(fieldsOf(parseJson(body)));
      for (const [name, e] of all) {
        if (this.#known.size >= MAX_FILES) break;
        if (!this.#known.has(name) && Array.isArray(e) && typeof e[0] === 'string' && isFields(e[1])) this.#known.set(name, { key: e[0], value: Object.freeze(e[1] as T) });
      }
      this.#saved = file; this.#stamp = head.stamp;
      return wasEmpty && this.#known.size === all.length ? head.stamp : '';
    } catch (e) { if (codeOf(e) !== 'ENOENT') console.error(`${path.basename(file)}: not used, everything is read again (${messageOf(e).split('\n')[0]})`); return ''; }
  }
  /** Keeps it in `file`, when it says anything new: whole or not at all, for this user only. A failure costs the next start its time.
   *  `stamp`: while the whole store has this one, each value holds; '' = look at each. */
  save(file: string, about: string, stamp = ''): void {
    if (!this.#unsaved && this.#saved === file && this.#stamp === stamp) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const body = JSON.stringify(Object.fromEntries([...this.#known].map(([name, e]) => [name, [e.key, e.value]])));
      if (body.length > MAX_BYTES / 2) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.rmSync(tmp, { force: true }); // not-board: run/, derived
      fs.writeFileSync(tmp, `${JSON.stringify({ about, stamp, sha256: sha256(`${stamp}\n${body}`) })}\n${body}`, { mode: 0o600, flag: 'wx' }); // not-board: run/, derived
      fs.renameSync(tmp, file); // not-board: run/, derived
      this.#unsaved = false; this.#saved = file; this.#stamp = stamp;
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* the folder cannot be written either */ } // not-board: run/, derived
      console.error(`${path.basename(file)}: not saved, the next start reads everything again (${messageOf(e).split('\n')[0]})`);
    }
  }
}
/** One memory for each folder asked for, the last few of them. */
export function fileMemories<T extends object>(): (dir: string) => FileMemory<T> {
  const dirs = new Map<string, FileMemory<T>>();
  return (dir) => {
    const m = dirs.get(dir) ?? new FileMemory<T>();
    dirs.delete(dir); dirs.set(dir, m); // last used, last out
    if (dirs.size > MAX_DIRS) dirs.delete(dirs.keys().next().value!);
    return m;
  };
}
