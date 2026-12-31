// Which rows of the board's files table the write-ahead log of the SQLite store says were written since an earlier look, by whom and
// however: every commit of SQLite leaves the pages it changed there, a BLOB written in place too, which no SQL and no trigger tells.
// Only documented formats are read (sqlite.org/fileformat2.html). What cannot be told for certain is null: every row must be read then.
//
// Why the pages are enough: a row's bytes are on its leaf page and, when it is long, on overflow pages that only this row's leaf leads to.
// So a changed row has a changed page. When that is its leaf, the row's name is on it. When it is an overflow page alone, no changed leaf
// leads to it, and nothing explains the page: null. (SQLite gives a row new overflow pages only together with a new leaf; that is not so
// in a file with auto_vacuum, which is not read here.)
import fs from 'node:fs';

/** A place in the log after a commit. The checksum goes over all of the log before it, so no two states of a store share one. */
export interface LogEnd { salt: string; frame: number; sum: string }
type Sum = [number, number];
interface Head { salt: string; first: number; pageSize: number; little: boolean; sum: Sum }
export interface LogChange { /** null: the log holds no commit. */ end: LogEnd | null; /** The changed pages as they are now, null = not known. */ pages: Map<number, Buffer> | null; /** Pages in the db. */ size: number }

const HEAD = 32, FRAME = 24;
const textOf = (s: Sum) => s.map((n) => n.toString(16)).join('-');
function sumOver(bytes: Buffer, from: number, to: number, [a, b]: Sum, little: boolean): Sum {
  const words = new DataView(bytes.buffer, bytes.byteOffset);
  for (let i = from; i < to; i += 8) { a = (a + words.getUint32(i, little) + b) >>> 0; b = (b + words.getUint32(i + 4, little) + a) >>> 0; }
  return [a, b];
}
function readAt(fd: number, at: number, length: number): Buffer {
  const out = Buffer.alloc(length); let n = 0;
  while (n < length) { const got = fs.readSync(fd, out, n, length - n, at + n); if (!got) break; n += got; } // not-board: the db's log
  return out.subarray(0, n);
}
function headOf(fd: number): Head | null {
  const h = readAt(fd, 0, HEAD);
  if (h.length < HEAD) return null;
  const magic = h.readUInt32BE(0), little = magic === 0x377f0682, sum = sumOver(h, 0, 24, [0, 0], little);
  if ((!little && magic !== 0x377f0683) || sum[0] !== h.readUInt32BE(24) || sum[1] !== h.readUInt32BE(28)) return null;
  return { salt: h.toString('hex', 16, 24), first: h.readUInt32BE(16), pageSize: h.readUInt32BE(8), little, sum };
}
const frameAt = (h: Head, frame: number) => HEAD + (frame - 1) * (FRAME + h.pageSize);
const storedSum = (f: Buffer): Sum => [f.readUInt32BE(16), f.readUInt32BE(20)];
/** Is `f` the frame that follows a place with the checksum `sum`, in the log with this salt? */
function follows(f: Buffer, h: Head, salt: string, sum: Sum): Sum | null {
  if (f.length < FRAME + h.pageSize || f.toString('hex', 8, 16) !== salt) return null;
  const now = sumOver(f, FRAME, FRAME + h.pageSize, sumOver(f, 0, 8, sum, h.little), h.little), want = storedSum(f);
  return now[0] === want[0] && now[1] === want[1] ? now : null;
}

/** Where to read on from `was`, null = something may have been written after it that is gone. */
function resume(fd: number, h: Head, was: LogEnd | null): { frame: number; sum: Sum } | null {
  const start = { frame: 0, sum: h.sum };
  if (!was) return start; // there was no log: all of it is new
  const last = readAt(fd, frameAt(h, was.frame), FRAME);
  if (last.length < FRAME || last.toString('hex', 8, 16) !== was.salt || textOf(storedSum(last)) !== was.sum) return null;
  const sum = storedSum(last);
  if (was.salt === h.salt) return { frame: was.frame, sum };
  // The log was started over, once: its frames replace the old ones from the first on, and have not come to `was` yet. All that was written
  // since is in the new one when `was` was the old one's end: then the place after it holds nothing that follows it.
  if (h.first !== (Number.parseInt(was.salt.slice(0, 8), 16) + 1) >>> 0) return null;
  const next = readAt(fd, frameAt(h, was.frame + 1), FRAME + h.pageSize);
  return (next.length && next.length < FRAME + h.pageSize) || follows(next, h, was.salt, sum) ? null : start;
}
/** The most of a log whose pages are kept in memory at once: a longer one is still followed to its end, but its pages are not known. */
const MAX_KEPT = 64 << 20, READ_BYTES = 1 << 20;
/** What the commits after `was` changed; `was` null: there was no log, undefined: nobody looked before. Call it while nobody can write. */
export function readLog(file: string, was: LogEnd | null | undefined, maxKept = MAX_KEPT): LogChange {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return { end: null, pages: was === null ? new Map() : null, size: 0 }; } // not-board: the db's log
  try { // SQLite locks the db and its -shm, never this file: closing it here drops no lock
    const h = headOf(fd), from = h && was !== undefined ? resume(fd, h, was) : null;
    if (!h) return { end: null, pages: was === null ? new Map() : null, size: 0 };
    let { frame, sum } = from ?? { frame: 0, sum: h.sum }, size = 0, end: LogEnd | null = from && was?.salt === h.salt ? was : null;
    const step = FRAME + h.pageSize, most = Math.max(1, Math.floor(READ_BYTES / step)); let open: [number, Buffer][] = [];
    let pages = from && new Map<number, Buffer>(), kept = 0;
    for (let batch = Math.min(16, most); ; batch = Math.min(batch * 2, most)) {
      const part = readAt(fd, frameAt(h, frame + 1), step * batch);
      if (pages && (kept += part.length) > maxKept) { pages = null; open = []; }
      let at = 0;
      for (; at + step <= part.length; at += step) {
        const f = part.subarray(at, at + step), next = follows(f, h, h.salt, sum);
        if (!next) return { end, pages, size };
        frame++; sum = next;
        if (pages) open.push([f.readUInt32BE(0), f.subarray(FRAME)]);
        if (!f.readUInt32BE(4)) continue; // only the last frame of a commit has the db's size
        for (const [n, page] of open) pages?.set(n, page);
        open = []; size = f.readUInt32BE(4); end = { salt: h.salt, frame, sum: textOf(sum) };
      }
      if (part.length < step * batch) return { end, pages, size };
    }
  } finally { fs.closeSync(fd); }
}

/** Is this the first page of a db whose pages are read right here: UTF-8, no bytes reserved, no auto_vacuum? */
export const isPlain = (first: Buffer): boolean => first.length >= 100 && first[20] === 0 && first.readUInt32BE(52) === 0 && first.readUInt32BE(56) === 1;

function varint(b: Buffer, at: number): [value: number, next: number] {
  let v = 0;
  for (let i = 0; i < 8; i++) { const c = b[at + i]; v = v * 128 + (c & 127); if (c < 128) return [v, at + i + 1]; }
  return [v * 256 + b[at + 8], at + 9];
}
const LEAF = 13, OTHER_TREE = [2, 5, 10];
/** The names (rel) on every changed leaf page of a table, whichever table it is, null when a changed page is not explained. A row that is
 *  gone has no name here. `size`: the pages in the db. */
export function namesOn({ pages, size }: { pages: Map<number, Buffer>; size: number }): Set<string> | null {
  const names = new Set<string>(), known = new Set<number>(), rest: number[] = [];
  // An overflow or free page starts with a page number: its first byte is no kind of tree page while the db has fewer pages than this.
  if (size >= 0x02000000) return null;
  const chain = (page: number, each: (p: Buffer) => void = () => {}) => { for (let p = pages.get(page); p && !known.has(page); p = pages.get(page)) { known.add(page); each(p); page = p.readUInt32BE(0); } };
  for (const [n, page] of pages) {
    const top = n === 1 ? 100 : 0, kind = page[top];
    if (n === 1) { if (!isPlain(page)) return null; }
    if (kind > 1 && kind !== LEAF && !OTHER_TREE.includes(kind)) return null;
    if (kind <= 1) rest.push(n);
    if (kind !== LEAF) continue;
    const full = page.length, most = full - 35, least = Math.floor(((full - 12) * 32) / 255) - 23;
    for (let i = 0, count = page.readUInt16BE(top + 3); i < count; i++) {
      const [length, idAt] = varint(page, page.readUInt16BE(top + 8 + 2 * i)), [, at] = varint(page, idAt);
      const fit = least + ((length - least) % (full - 4)), here = length <= most ? length : fit <= most ? fit : least;
      if (!(at + here + (here < length ? 4 : 0) <= full)) return null;
      if (here < length) chain(page.readUInt32BE(at + here));
      const [head, typeAt] = varint(page, at), [type] = varint(page, typeAt);
      if (type < 12) continue; // its first column is a number: a row of another table
      const nameLength = (type - 13) / 2;
      if (!Number.isInteger(nameLength) || head + nameLength > here) return null;
      names.add(page.toString('utf8', at + head, at + head + nameLength));
    }
  }
  const first = pages.get(1);
  if (first) chain(first.readUInt32BE(32), (p) => { for (let i = 0, count = Math.min(p.readUInt32BE(4), p.length / 4 - 2); i < count; i++) known.add(p.readUInt32BE(8 + 4 * i)); });
  return rest.every((n) => known.has(n)) ? names : null;
}
