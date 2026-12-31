// Another program holds the SQLite store's write lock: the server, which answers nobody while it waits, gives up soon and says "try
// again" in the words its clients know; a program that does one thing waits longer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BOARD_BUSY, client } from '../mcp/board-client.mjs';
import { setBoardBackend } from '../src/lib/board-files.ts';
import { closeSqliteBoard, commit, openSqliteBoard, waitAtMost } from '../src/lib/board-sqlite.ts';
import { withRepoLock } from '../src/lib/write-commit.ts';
import { task, tempRepo } from './helpers.ts';
import { serve } from './state-support.ts';

const ID = 'beta.t-a', ME = 'codex@desktop', CLI = path.resolve(import.meta.dirname, '../bin/board-store.ts');
function store() {
  const { root, cleanup } = tempRepo([task({ id: ID, status: 'doing' })]), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-busy-')), db = path.join(home, 'board.db');
  const settings = { store: { mode: 'sqlite', sqlite_path: db } }, cfg = path.join(home, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify(settings));
  const env = { DASKS_HOME: home, DASKS_ROOT: root, DASKS_CONFIG: cfg };
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'import', '--root', root], { env: { ...process.env, ...env }, stdio: 'pipe' });
  return { root, home, db, env, settings, done: () => { cleanup(); fs.rmSync(home, { recursive: true, force: true }); } };
}

// Real case: a repair script kept a transaction open, and every page and agent of the board waited 15 seconds for each write.
test('server: a write waits about two seconds for another program, then answers 503; its clients send it again and it is made once', async () => {
  const b = store(), s = await serve(b.root, { DASKS_HOME: b.home }, 'src/server.ts', b.settings), other = new DatabaseSync(b.db);
  try {
    other.exec('BEGIN IMMEDIATE');
    const at = performance.now(), write = s.post(`/api/tasks/${ID}`, { note: 'lost' }, ME), read = fetch(`${s.url}/api/tasks/${ID}`), r = await write, waited = performance.now() - at;
    assert.deepEqual([r.status, r.headers.get('retry-after'), (await r.json()).error], [503, '2', BOARD_BUSY]);
    assert.ok(waited > 1500 && waited < 6000, `${Math.round(waited)} ms`);
    assert.equal((await read).status, 200, 'a read waits for no lock of its own');

    const sent = client({ url: s.url, actor: ME }).update(ID, { note: 'made once' });
    setTimeout(() => other.exec('COMMIT'), 3000);
    assert.equal((await sent).id, ID);
    const { activity } = await (await fetch(`${s.url}/api/tasks/${ID}`)).json() as { activity: { note?: string }[] };
    assert.deepEqual(activity.map((a) => a.note), ['made once']);
  } finally { other.close(); await s.stop(); b.done(); }
});

test('a program of its own waits longer; opening a store takes the short wait back', async () => {
  const b = store(), other = new DatabaseSync(b.db), limit = () => { const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }; return timeout; };
  let { db } = openSqliteBoard(b.root, b.db); setBoardBackend('sqlite');
  try {
    assert.equal(limit(), 15_000);
    waitAtMost(100); assert.equal(limit(), 100);
    commit([{ rel: 'data/lessons/x.md', content: 'x' }], 'x'); assert.equal(limit(), 100, 'after a look at the log');
    other.exec('BEGIN IMMEDIATE');
    assert.throws(() => withRepoLock(b.root, () => assert.fail('nothing may be read')), (e: { status?: number }) => e.status === 503);
    other.exec('ROLLBACK');
    ({ db } = openSqliteBoard(b.root, b.db)); assert.equal(limit(), 15_000);
  } finally { other.close(); setBoardBackend('git'); closeSqliteBoard(); b.done(); }
});
