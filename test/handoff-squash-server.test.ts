// The commit a card's handoff shows, asked over HTTP from a running board whose git history is squashed while it stays up,
// and asked again after a restart. The rules themselves are tested in handoff-naming-order*.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { A, AGENT, B, board, type Board, ID, PR, squash } from './handoff-board.ts';
import { readTask } from '../src/lib/write.ts';

const SERVER = path.resolve(import.meta.dirname, '../src/server.ts');
const C = 'c'.repeat(40);
const files = (sha: string) => ({ touches_actual: sha && `${sha[0]}.ts`, touches_sha: sha });
const same = { same: true };

/** The board's server, and what an agent sends it. Changes by hand go through `b.outside`. */
interface Live {
  b: Board;
  link: (pr: string, more?: Record<string, string>) => Promise<void>;
  list: (sha: string) => Promise<void>;
  checks: (sha: string) => Promise<void>;
  note: () => Promise<void>;
  /** The handoff's commit, now and once the server is started again on the same board. */
  shows: (want: string | undefined, what: string) => Promise<void>;
}

/** Runs one journey on a new board with PR 2 at b and unlinked. */
async function journey(run: (live: Live) => Promise<void>): Promise<void> {
  const b = board(), home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-squash-')), cfg = path.join(home, 'config.json');
  const port = await new Promise<number>((done) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => done(port)); }); });
  fs.writeFileSync(cfg, JSON.stringify({ server: { hosts: ['127.0.0.1'], port } }));
  const url = `http://127.0.0.1:${port}`, env = { ...process.env, DASKS_HOME: home, DASKS_ROOT: b.root, DASKS_CONFIG: cfg, DASKS_PORT: '', DASKS_SECRETS_DIR: path.join(home, 'secrets'), DASKS_URL: url, DASKS_TOKEN: '', DASKS_MACHINE: '' };
  let proc: ChildProcess | undefined;
  const stop = () => new Promise<void>((done) => { if (!proc || proc.exitCode !== null || proc.signalCode !== null) return done(); proc.once('exit', () => done()); proc.kill(); });
  const start = async () => {
    let err = '';
    const p = proc = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr!.on('data', (d) => { err += d; });
    for (const until = Date.now() + 60_000; Date.now() < until && p.exitCode === null; await new Promise((r) => setTimeout(r, 50))) {
      try { if ((await fetch(`${url}/api/health`)).ok) return; } catch { /* starting */ }
    }
    throw new Error(`the server did not start: ${err}`);
  };
  const post = async (route: string, body: unknown) => {
    const r = await fetch(`${url}/api/tasks/${ID}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': AGENT }, body: JSON.stringify(body) });
    assert.ok(r.ok, `POST ${route || 'card'}: ${r.status} ${await r.text()}`);
  };
  /** The server sees a change by hand a moment later: asked until it serves the card as it is stored. */
  const shown = async (): Promise<string | undefined> => {
    const want = readTask(b.root, ID);
    for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      const r = await fetch(`${url}/api/tasks/${ID}`), t = await r.json();
      assert.equal(r.status, 200, JSON.stringify(t));
      if (String(t.version) === String(want.version) && (t.pr ?? '') === (want.pr ?? '') && (t.touches_sha ?? '') === (want.touches_sha ?? '')) return t.work_summary.coverage.commit.current?.sha;
    }
    throw new Error('the server never served the card as it is stored');
  };
  const link: Live['link'] = (pr, more = {}) => post('', { pr, pr_summary: pr && 'A PR', ...more });
  try {
    await start();
    await link(PR(2), files(B)); assert.equal(await shown(), B, 'PR 2 starts at b');
    await link('', files(''));
    await run({
      b, link,
      list: (sha) => post('', files(sha)),
      checks: (sha) => post('/evidence', { ci_sha: sha, checks: [{ name: 'unit', status: 'pass' }] }),
      note: () => post('', { note: 'Still on it.' }),
      shows: async (want, what) => {
        assert.equal(await shown(), want, what);
        await stop(); await start();
        assert.equal(await shown(), want, `${what}, after a restart`);
      },
    });
  } finally { await stop(); b.cleanup(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

test('a running board shows the newest commit after a list was cleared by hand and the history squashed twice', { concurrency: 4 }, async (t) => {
  // Real case: an agent stores work before its PR is opened, a person tidies the card file by hand, and the board's history is
  // squashed for size before the next agent reads the handoff
  const variants = (['list', 'checks'] as const).flatMap((by) => (['before', 'after'] as const).flatMap((cut) => (['hand', 'board'] as const).map((linker) => ({ by, cut, linker }))));
  await Promise.all(variants.map(({ by, cut, linker }) => t.test(`a by ${by}, second squash ${cut} the link, linked by ${linker}`, () => journey(async ({ b, link, list, note, shows, ...live }) => {
    await list(C); b.outside(files('')); squash(b.root);
    await note(); await (by === 'list' ? list(A) : live.checks(A));
    if (cut === 'before') squash(b.root);
    if (linker === 'hand') b.outside({ pr: PR(2) }, same); else await link(PR(2));
    if (cut === 'after') squash(b.root);
    await shows(A, 'PR 2 is at a, not at b or the cleared c');
  }))));
});

test('a running board keeps new work through two squashes for the first PR linked after it', { concurrency: 2 }, async (t) => {
  // Real case: work is stored between two squashes, and the card then moves to another PR and back
  await Promise.all((['list', 'checks'] as const).map((by) => t.test(`c by ${by}`, () => journey(async ({ b, link, shows, ...live }) => {
    squash(b.root); await live[by](C); squash(b.root);
    await link(PR(2)); await shows(C, 'PR 2 takes c');
    await link(PR(3)); await shows(undefined, 'PR 3 has no commit');
    await link(PR(2)); await shows(C, 'PR 2 is still at c');
  }))));
});

test('a running board leaves out a commit another PR may have taken between two card versions', () => journey(async ({ b, list, shows }) => {
  // Real case: a person links and unlinks another PR in the card file before the squash hides who took the listed commit
  await list(A); b.outside({ pr: PR(1) }); b.outside({ pr: '' }); squash(b.root);
  b.outside({ pr: PR(2) }, same);
  await shows(B, 'PR 2 stays at its last proven commit');
}));
