import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

/** A row as SQLite returns it: a column is null, a number, text or bytes, whatever the schema says. */
export type Row = Record<string, SQLOutputValue>;
/** The row a write just stored, read back. */
export function stored(row: Row | undefined): Row {
  if (!row) throw new Error('a row just written is not in the database');
  return row;
}

export function runtimeDb(name: string, schema: string, migrate?: (db: DatabaseSync) => void) {
  const dbs = new Map<string, DatabaseSync>();
  const fileOf = (root: string) => path.join(root, 'run', name);

  function closeFile(file: string) {
    const db = dbs.get(file);
    if (!db) return;
    try { db.close(); } catch { /* best effort */ }
    dbs.delete(file);
  }

  function close(root?: string) {
    if (root) closeFile(fileOf(root));
    else for (const file of dbs.keys()) closeFile(file);
  }

  function openDb(root: string, create: boolean): DatabaseSync | null {
    const file = fileOf(root);
    const existing = dbs.get(file);
    if (existing && fs.existsSync(file)) return existing; // not-board: runtime SQLite
    if (existing) closeFile(file);
    if (!create && !fs.existsSync(file)) return null; // not-board: runtime SQLite
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // not-board: runtime SQLite
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec(schema);
      migrate?.(db);
    } catch (error) {
      db.close();
      throw error;
    }
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    dbs.set(file, db);
    return db;
  }

  return { openDb, close };
}
