// A released doing card with a GitHub PR: open and ready → review (PR kept); draft, closed or unreadable → todo.
// A PR sub page URL (/files, /commits) counts as the card's PR link everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { readTask, updateTask } from '../src/lib/write.ts';
import { cardPr } from '../src/lib/pr-status.ts';
import { buildTriage } from '../src/lib/triage.ts';
import { prFilesRoute } from '../src/lib/touches-actual.ts';
import { task, tempRepo } from './helpers.ts';

const SERVER = path.resolve(import.meta.dirname, '../src/server.ts');
const PR = 'https://github.com/example-org/proj/pull/12';
const doing = (id: string, pr: string) => task({ id, status: 'doing', claimed_by: 'a@x', claimed_at: '2026-10-10T10:00:00+09:00', pr, updated: new Date().toISOString() } as any);

function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); s.on('error', rej); });
}
async function startServer(root: string, gh: string): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const cfgFile = path.join(root, 'test-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ server: { hosts: ['127.0.0.1'], port } }));
  const proc = spawn(process.execPath, [SERVER], { env: { ...process.env, DASKS_ROOT: root, DASKS_CONFIG: cfgFile, DASKS_PORT: '', DASKS_GH: gh }, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return { url, proc }; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill(); throw new Error('server did not start');
}

test('cardPr: the plain URL, a sub page, a query or a fragment is the PR; #0, another host or a space is not', () => {
  for (const v of [PR, `${PR}/files`, `${PR}/commits/abc`, `${PR}?w=1`, `${PR}#issuecomment-1`, ` ${PR} `]) assert.equal(cardPr(v), PR, v);
  for (const v of ['', 'https://github.com/o/r/pull/0', 'https://example.com/o/r/pull/3', `${PR}/files extra`, 'RESULT.md', 'https://github.com/o/r/issues/3']) assert.equal(cardPr(v), null, v);
  assert.equal(prFilesRoute(`${PR}/files`), 'repos/example-org/proj/pulls/12/files?per_page=100');
  const tri = buildTriage([{ id: 'beta.t-a', title: 'A', goal: 'beta', priority: 'p2', updated: '2026-10-10T10:00:00Z', pr: `${PR}/files` }], (pr) => (pr === PR ? { ok: true, at: '', state: 'OPEN', head: 'h', ci: 'green', updated_at: '' } : undefined), () => [], new Date(), 7);
  assert.equal(tri.total, 1, 'a /files link stays on the review triage');
  assert.equal(Object.values(tri.buckets).flat()[0].ci, 'green', 'its status is read under the plain URL');
});

test('updateTask: a release with the PR read ready goes to review with its PR; another PR or none goes to todo', () => {
  const { root, cleanup } = tempRepo([doing('beta.t-ready', `${PR}/files`), doing('beta.t-other', PR), doing('beta.t-none', PR)]);
  try {
    const r = updateTask(root, 'beta.t-ready', {}, 'a@x', { claim: { op: 'release', who: 'a@x', prReady: PR } });
    assert.equal(r.status, 'review');
    assert.equal(r.pr, `${PR}/files`, 'PR kept');
    assert.equal(r.claimed_by ?? '', '');
    const o = updateTask(root, 'beta.t-other', {}, 'a@x', { claim: { op: 'release', who: 'a@x', prReady: 'https://github.com/example-org/proj/pull/13' } });
    assert.equal(o.status, 'todo');
    const n = updateTask(root, 'beta.t-none', {}, 'a@x', { claim: { op: 'release', who: 'a@x' } });
    assert.equal(n.status, 'todo');
  } finally { cleanup(); }
});

test('server release route: open and ready → review; draft, closed or a failing gh → todo', async () => {
  const cases: [string, string, string, string][] = [
    ['beta.t-open', `${PR}/files`, '{"state":"OPEN","isDraft":false}', 'review'],
    ['beta.t-draft', PR, '{"state":"OPEN","isDraft":true}', 'todo'],
    ['beta.t-closed', PR, '{"state":"CLOSED","isDraft":false}', 'todo'],
    ['beta.t-broken', PR, 'FAIL', 'todo'],
    ['beta.t-lists', PR, '{"state":["OPEN"],"isDraft":false}', 'todo'],
    ['beta.t-nolink', 'https://example.com/o/r/pull/3', '{"state":"OPEN","isDraft":false}', 'todo'],
  ];
  for (const [id, pr, answer, want] of cases) {
    const { root, cleanup } = tempRepo([doing(id, pr)]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-gh-'));
    const gh = path.join(dir, 'gh');
    fs.writeFileSync(gh, answer === 'FAIL' ? '#!/bin/sh\necho "HTTP 502" >&2\nexit 1\n' : `#!/bin/sh\necho '${answer}'\n`, { mode: 0o755 });
    const s = await startServer(root, gh);
    try {
      const r = await fetch(`${s.url}/api/tasks/${id}/release`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'a@x' }, body: JSON.stringify({}) });
      assert.equal(r.status, 200, `${id}: ${await r.text()}`);
      const t = readTask(root, id);
      assert.equal(t.status, want, id);
      assert.equal(t.claimed_by ?? '', '', id);
      assert.equal(t.pr, pr, `${id}: PR kept`);
    } finally { s.proc.kill(); cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
