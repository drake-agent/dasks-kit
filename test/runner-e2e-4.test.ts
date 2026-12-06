// Runner e2e tests (split from test/runner.test.ts so they run in parallel across processes and CI shards).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { until } from './state-support.ts';
import { ROOT, world } from './runner-rig.ts';

describe('runner-e2e-4', { concurrency: 2 }, () => {
test('e2e failed save: a push that cannot work still hands the card back, and the note says the work is local', async () => {
  const w = await world({ FAKE_AGENT: 'dirtybroken' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    assert.equal(t.outcomes.length, 1);
    assert.match(t.body, /Work not pushed: git push failed .*1 commit\(s\) stay on local branch dasks\/beta\.t-build on testbox/);
    assert.equal(w.g(w.proj, 'show', 'dasks/beta.t-build:src/a/half.txt').trim(), 'half');
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e: the recovery record is saved right after the claim and a restart gives the card back', async () => {
  const w = await world({ FAKE_AGENT: 'slowclaim' });
  try {
    const p = w.runnerProc('--once');
    await until(() => Boolean(w.state()?.running?.['beta.t-build']?.run_id), 15000);
    const rec = w.state().running['beta.t-build'];
    assert.match(rec.job, /^runner-[0-9a-f-]{36}$/, 'a UUID job id');
    assert.equal(rec.machine, 'testbox', 'the machine name comes from the stored connection');
    assert.equal(rec.run_id, (await w.get()).run_id, 'the claim\'s run is recorded');
    p.kill('SIGKILL');
    await new Promise((r) => p.once('exit', r));
    assert.equal((await w.get()).claimed_by, 'runner@testbox');
    const again = await w.runner('--once');
    assert.match(again.out, /recovered after a runner restart/, again.out);
    const t = await w.get();
    assert.equal(t.claimed_by, '');
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e run fencing: the agent gets its run id; once another run claims the card the build is stopped, nothing is pushed or handed back', async () => {
  const w = await world({ FAKE_AGENT: 'fencehang', DASKS_RUNNER_LIVE_MS: '300' });
  try {
    const p = w.runnerProc('--once');
    let out = ''; p.stdout!.on('data', (d) => { out += d; }); p.stderr!.on('data', (d) => { out += d; });
    await until(() => w.read('run.env').trim() !== '', 30000);
    const mine = (await w.get()).run_id;
    assert.equal(w.read('run.env').trim(), `${mine} beta.t-build`, 'DASKS_RUN_ID and DASKS_RUN_CARD reach the agent');
    const r = await fetch(`${w.url}/api/tasks/beta.t-build/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'other@box', Authorization: `Bearer ${w.token}` }, body: JSON.stringify({ force: true }) });
    assert.equal(r.status, 200);
    const theirs = (await r.json() as any).run_id;
    await new Promise((res) => p.once('exit', res));
    assert.match(out, /fenced off/, out);
    assert.match(out, /released \(fenced: another run claimed the card\)/, out);
    const t = await w.get();
    assert.equal(t.claimed_by, 'other@box', 'the newer claim stays');
    assert.equal(t.run_id, theirs);
    assert.doesNotMatch(w.read('gh.args'), /pr create/, 'no PR');
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e run fencing: a claim that lands during the secret scan stops the push: no branch on origin, no PR, the newer claim stays', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    // The scan is where the runner makes no board request; another run claims the card right then.
    fs.writeFileSync(path.join(w.fake, 'claim.headers'), `Content-Type: application/json\nX-Dasks-Actor: other@box\nAuthorization: Bearer ${w.token}\n`);
    fs.writeFileSync(path.join(w.fake, 'onscan'), `#!/bin/bash\n[ -f "$FAKE_DIR/claimed" ] && exit 0\ncurl -s -o "$FAKE_DIR/claimed" -X POST -H @"$FAKE_DIR/claim.headers" -d '{"force":true}' ${w.url}/api/tasks/beta.t-build/claim\n`, { mode: 0o755 });
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.ok(w.read('claimed').includes('other@box'), w.read('claimed'));
    const t = await w.get();
    assert.equal(t.claimed_by, 'other@box', 'the newer claim stays');
    assert.equal(t.run_id, JSON.parse(w.read('claimed')).run_id);
    assert.doesNotMatch(w.read('gh.args'), /pr create/, 'no PR');
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/dasks/beta.t-build'], { cwd: w.bare }).status, 1, 'nothing pushed');
    assert.match(r.out, /fenced: another run claimed the card/, r.out);
  } finally { await w.stop(); }
});

test('e2e: a release during the secret scan (the run_id stays, the claim is gone) also stops the push', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    fs.writeFileSync(path.join(w.fake, 'rel.headers'), `Content-Type: application/json\nX-Dasks-Actor: other@box\nAuthorization: Bearer ${w.token}\n`);
    fs.writeFileSync(path.join(w.fake, 'onscan'), `#!/bin/bash\n[ -f "$FAKE_DIR/released" ] && exit 0\ncurl -s -o "$FAKE_DIR/released" -X POST -H @"$FAKE_DIR/rel.headers" -d '{"force":true}' ${w.url}/api/tasks/beta.t-build/release\n`, { mode: 0o755 });
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.claimed_by, '', w.read('released'));
    assert.doesNotMatch(w.read('gh.args'), /pr create/, 'no PR');
    assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/dasks/beta.t-build'], { cwd: w.bare }).status, 1, 'nothing pushed');
  } finally { await w.stop(); }
});

test('e2e loop: an idle runner keeps polling until it is stopped', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    w.config((c) => { c.runner.enabled = false; });
    const p = w.runnerProc();
    let exited = false; p.once('exit', () => { exited = true; });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(exited, false, 'still running between looks');
    p.kill('SIGTERM');
    const code = await new Promise((r) => { if (exited) r(p.exitCode); else p.once('exit', (c) => r(c)); });
    assert.equal(code, 0);
  } finally { await w.stop(); }
});

test('board: a release names its run; an older run cannot release a newer claim', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    const call = async (route: string, body: unknown, actor = 'runner@testbox') => {
      const r = await fetch(w.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor, Authorization: `Bearer ${w.token}` }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const first = await call('/api/tasks/beta.t-build/claim', { who: 'runner@testbox' });
    assert.equal(first.status, 200);
    const second = await call('/api/tasks/beta.t-build/claim', { who: 'runner@other', force: true }, 'runner@other');
    assert.notEqual(second.body.run_id, first.body.run_id);
    const stale = await call('/api/tasks/beta.t-build/release', { run_id: first.body.run_id });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.rule, 'run');
    assert.equal((await w.get()).claimed_by, 'runner@other', 'the newer claim stays');
    assert.equal((await call('/api/tasks/beta.t-build/release', { run_id: second.body.run_id }, 'runner@other')).status, 200);
  } finally { await w.stop(); }
});

test('board: an exclusive claim is refused while a card with overlapping touches is worked in the same repo', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    const call = async (route: string, body: unknown, actor: string) => {
      const r = await fetch(w.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': actor, Authorization: `Bearer ${w.token}` }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const made = await call('/api/tasks', { id: 'beta.t-other', goal: 'beta', title: 'Other', milestone: 'beta.m1', lane: 'claude', body: 'touches: src/a/x.ts\n' }, 'claude-code@testbox');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await call('/api/tasks/beta.t-other/claim', { who: 'runner@two' }, 'runner@two')).status, 200);
    const refused = await call('/api/tasks/beta.t-build/claim', { who: 'runner@one', exclusive_touches: true }, 'runner@one');
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.rule, 'touches');
    assert.equal(refused.body.with, 'beta.t-other');
    assert.equal((await call('/api/tasks/beta.t-build/claim', { who: 'runner@one' }, 'runner@one')).status, 200, 'a plain claim is not checked');
    // an exclusive claim that is free names the doing cards beside it, for the runner's code map warning
    assert.equal((await call('/api/tasks', { id: 'beta.t-near', goal: 'beta', title: 'Near', milestone: 'beta.m1', lane: 'claude', body: 'touches: lib/n.ts\n' }, 'claude-code@testbox')).status, 201);
    const near = await call('/api/tasks/beta.t-near/claim', { who: 'runner@three', exclusive_touches: true }, 'runner@three');
    assert.equal(near.status, 200, JSON.stringify(near.body));
    assert.deepEqual(near.body.beside.find((b: any) => b.id === 'beta.t-other'), { id: 'beta.t-other', touches: ['src/a/x.ts'] });
  } finally { await w.stop(); }
});
});
