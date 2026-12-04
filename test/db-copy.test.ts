// A checked copy of the SQLite board db before a risky step (docs/storage.md "Copies before a risky step"): before a
// schema migration and before the runner moves the kit to a new version. The copy is one file whose integrity_check
// said ok, or the step stops with nothing changed; old copies and their leftover side files are pruned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { task, tempRepo } from './helpers.ts';
import { useBoardStore } from '../src/lib/board-store-open.ts';
import { setBoardBackend } from '../src/lib/board-files.ts';
import * as store from '../src/lib/board-sqlite.ts';
import { boardSchema, migrateBoard, SCHEMA_REL, SCHEMA_VERSION } from '../src/lib/migrate.ts';
import * as selfUpdate from '../src/lib/self-update.ts';

const CLI = path.resolve(import.meta.dirname, '../bin/board-store.ts');
const git = (root: string, ...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim();
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-dbcopy-'));
const cli = (root: string, cfg: string, ...a: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...a, '--root', root], { encoding: 'utf8', env: { ...process.env, DASKS_CONFIG: cfg } });
function config(store?: { mode: string; sqlite_path: string }): string {
  const f = path.join(tmpDir(), 'config.json');
  fs.writeFileSync(f, JSON.stringify({ server: { hosts: ['127.0.0.1'], port: 4747 }, ...(store ? { store } : {}) }));
  return f;
}
/** Bytes over the second page of a db file: the copy no longer holds a sound b-tree, whatever SQLite says about it. */
const corrupt = (file: string) => {
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(4096, 0xa5), 0, 4096, 4096); } finally { fs.closeSync(fd); }
};
const checkOf = (file: string) => {
  const d = new DatabaseSync(file, { readOnly: true });
  try { return [String((d.prepare('PRAGMA journal_mode').get() as any).journal_mode), (d.prepare('PRAGMA integrity_check').all() as any[]).map((r) => r.integrity_check)]; } finally { d.close(); }
};
/** A WAL db with a few pages and a write still in its -wal file (another connection keeps it open). */
function liveDb(dir: string): { file: string; db: DatabaseSync } {
  const file = path.join(dir, 'board.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (k INTEGER PRIMARY KEY, v TEXT);');
  const put = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (let i = 0; i < 300; i++) put.run(`row ${i} `.repeat(10));
  return { file, db };
}

test('checkedDbCopy: a live WAL db becomes ONE file in journal mode delete whose integrity_check is ok, with every row', () => {
  const dir = tmpDir();
  const { file, db } = liveDb(dir);
  try {
    assert.ok(fs.existsSync(file + '-wal'), 'the source has a -wal file');
    const dest = path.join(dir, 'copy.db');
    store.checkedDbCopy(file, dest);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('copy')), ['copy.db'], 'one file: no -wal, -shm or temp file');
    assert.deepEqual(checkOf(dest), ['delete', ['ok']]);
    const c = new DatabaseSync(dest, { readOnly: true });
    try { assert.equal(Number((c.prepare('SELECT COUNT(*) AS n FROM t').get() as any).n), 300); } finally { c.close(); }
    // the same from an open connection (the server's own)
    const dest2 = path.join(dir, 'copy2.db');
    store.checkedDbCopy(db, dest2);
    assert.deepEqual(checkOf(dest2), ['delete', ['ok']]);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checkedDbCopy: a copy that fails integrity_check throws with sqlite\'s words and leaves no file behind', () => {
  const dir = tmpDir();
  const { file, db } = liveDb(dir);
  try {
    const dest = path.join(dir, 'copy.db');
    assert.throws(() => store.checkedDbCopy(file, dest, { afterCopy: corrupt }), /the copy of .* failed \((integrity_check on the copy said|database disk image is malformed|file is not a database)/);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('copy')), [], 'no copy, temp file or side file');
    assert.throws(() => store.checkedDbCopy(path.join(dir, 'missing.db'), dest), /failed/);
    assert.ok(!fs.existsSync(dest));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pruneCopies keeps the newest N copies, removes older ones, every leftover -shm/-wal and a dead process\'s temp file', () => {
  const dir = tmpDir();
  try {
    const name = (i: number) => `2026-01-0${i}T00-00-00-000Z-pre-update.db`;
    for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(dir, name(i)), 'x');
    fs.writeFileSync(path.join(dir, name(1) + '-shm'), 'x'); fs.writeFileSync(path.join(dir, name(1) + '-wal'), 'x');
    fs.writeFileSync(path.join(dir, name(7) + '-shm'), 'x'); // beside a kept copy: still a leftover
    fs.writeFileSync(path.join(dir, `${name(8)}.999999999.tmp`), 'x'); // a killed copy (no such pid)
    fs.writeFileSync(path.join(dir, `${name(8)}.999999999.tmp-wal`), 'x');
    fs.writeFileSync(path.join(dir, 'unrelated.db-shm'), 'x');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    store.pruneCopies(dir, selfUpdate.PRE_UPDATE_RE, 5);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['notes.txt', 'unrelated.db-shm', ...[3, 4, 5, 6, 7].map(name)].sort());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** A sqlite-mode board at schema 0, opened in this process. */
function oldSqliteBoard() {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-one' })]);
  fs.rmSync(path.join(root, SCHEMA_REL)); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'a board from before schema versions');
  const db = path.join(tmpDir(), 'board.db');
  const cfg = config({ mode: 'sqlite', sqlite_path: db });
  const r = cli(root, cfg, 'import');
  assert.equal(r.status, 0, r.stderr);
  const env = process.env.DASKS_CONFIG;
  process.env.DASKS_CONFIG = cfg;
  assert.equal(useBoardStore(root), 'sqlite');
  const backups = path.join(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'dasks-backups');
  return { root, db, backups, done: () => { store.closeSqliteBoard(); setBoardBackend('git'); if (env === undefined) delete process.env.DASKS_CONFIG; else process.env.DASKS_CONFIG = env; cleanup(); } };
}

test('migrate (sqlite store): the db copy is one checked file; old copies beyond five and their side files are pruned', () => {
  const b = oldSqliteBoard();
  try {
    fs.mkdirSync(b.backups, { recursive: true });
    const old = (i: number) => `2026-01-0${i}T00-00-00-000Z-schema-0.db`;
    for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(b.backups, old(i)), 'x');
    fs.writeFileSync(path.join(b.backups, old(1) + '-shm'), 'x'); fs.writeFileSync(path.join(b.backups, old(6) + '-wal'), 'x');
    const m = migrateBoard(b.root, new Date('2026-02-01T00:00:00.000Z'));
    assert.equal(m.to, SCHEMA_VERSION);
    assert.equal(path.basename(m.backup), '2026-02-01T00-00-00-000Z-schema-0.db');
    assert.deepEqual(checkOf(m.backup), ['delete', ['ok']]);
    assert.deepEqual(fs.readdirSync(b.backups).sort(), [old(3), old(4), old(5), old(6), path.basename(m.backup)].sort());
  } finally { b.done(); }
});

test('migrate (sqlite store): a db copy that fails integrity_check stops before any step; the board is unchanged', () => {
  const b = oldSqliteBoard();
  try {
    const seq = store.headSeq();
    assert.throws(() => migrateBoard(b.root, new Date(), { afterCopy: corrupt }), /failed .*the board was not migrated/);
    assert.equal(boardSchema(b.root), 0);
    assert.equal(store.headSeq(), seq, 'no write to the store');
    assert.deepEqual(fs.existsSync(b.backups) ? fs.readdirSync(b.backups) : [], [], 'no copy left');
  } finally { b.done(); }
});

test('self-update: a sqlite-mode board on this Mac gets a checked db copy before the kit moves; a failed check holds the update', () => {
  const dir = tmpDir();
  const root = path.join(dir, 'data'); fs.mkdirSync(root);
  const { file, db } = liveDb(dir);
  const env = process.env.DASKS_CONFIG;
  try {
    process.env.DASKS_CONFIG = config({ mode: 'git', sqlite_path: file });
    assert.deepEqual(selfUpdate.boardDbCopy(root), { copy: null }, 'git store: nothing to copy');
    process.env.DASKS_CONFIG = config({ mode: 'sqlite', sqlite_path: path.join(dir, 'none.db') });
    assert.deepEqual(selfUpdate.boardDbCopy(root), { copy: null }, 'no db on this Mac: nothing to copy');
    process.env.DASKS_CONFIG = config({ mode: 'sqlite', sqlite_path: file });
    const backups = path.join(dir, 'backups');
    for (let i = 0; i < 7; i++) {
      const c = selfUpdate.boardDbCopy(root, new Date(Date.UTC(2026, 0, 1, 0, i)));
      assert.equal(c.error, undefined); assert.ok(c.copy && fs.existsSync(c.copy));
    }
    assert.deepEqual(fs.readdirSync(backups).sort(), [2, 3, 4, 5, 6].map((i) => `2026-01-01T00-0${i}-00-000Z-pre-update.db`));
    assert.deepEqual(checkOf(path.join(backups, '2026-01-01T00-06-00-000Z-pre-update.db')), ['delete', ['ok']]);
    const bad = selfUpdate.boardDbCopy(root, new Date(Date.UTC(2026, 0, 2)), { afterCopy: corrupt });
    assert.equal(bad.copy, null); assert.match(bad.error!, /failed/);
    assert.equal(fs.readdirSync(backups).length, 5, 'a failed copy leaves nothing and prunes nothing');
  } finally {
    db.close(); fs.rmSync(dir, { recursive: true, force: true });
    if (env === undefined) delete process.env.DASKS_CONFIG; else process.env.DASKS_CONFIG = env;
  }
});
