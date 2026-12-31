// Runner e2e tests (split from test/runner.test.ts so they run in parallel across processes and CI shards).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { until } from './state-support.ts';
import { originOnGitHub, ROOT, world } from './runner-rig.ts';

describe('runner-e2e-3', { concurrency: 2 }, () => {
test('e2e timeout: the agent and its child processes are killed, the card released, an attempt counted', async () => {
  const w = await world({ FAKE_AGENT: 'hang' });
  try {
    const t0 = Date.now();
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.ok(Date.now() - t0 < 45_000, 'stopped at the limit');
    const pid = Number(w.read('grandchild.pid'));
    assert.ok(pid > 0);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5000);
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    assert.match(t.body, /gave the card back: timeout: (card timeout|hard limit)/);
    assert.equal(t.outcomes.length, 1);
  } finally { await w.stop(); }
});

test('e2e rate limit: backoff recorded, card released, no attempt counted, the next look skips the tool', async () => {
  const w = await world({ FAKE_AGENT: 'ratelimit' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    assert.equal(t.outcomes.length, 0, 'no attempt counted');
    assert.match(t.body, /usage or rate limit/);
    const state = JSON.parse(fs.readFileSync(path.join(w.home, '.dasks/runner/state.json'), 'utf8'));
    assert.ok(Date.parse(state.backoff.claude) > Date.now() + 50 * 60_000);
    const again = await w.runner('--once');
    assert.match(again.out, /skipped: claude backs off until/);
    assert.equal(w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ')).length, 1, 'claude was not started again');
  } finally { await w.stop(); }
});

test('e2e: off unless enabled; a project without a repo is skipped with one line; one runner per Mac', async () => {
  const w = await world({ FAKE_AGENT: 'success' });
  try {
    w.config((c) => { delete c.runner.enabled; });
    const off = await w.runner('--once');
    assert.equal(off.status, 0, off.out);
    assert.match(off.out, /runner is off/);
    w.config((c) => { c.runner.enabled = true; delete c.projects[0].repo; });
    const norepo = await w.runner('--once');
    assert.equal(norepo.out.split('\n').filter((l) => l.includes('skipped: project beta has no repo')).length, 1, norepo.out);
    assert.equal(w.read('claude.args'), '', 'no agent ran');
    assert.equal((await w.get()).status, 'todo');
    fs.mkdirSync(path.join(w.home, '.dasks/runner'), { recursive: true });
    fs.writeFileSync(path.join(w.home, '.dasks/runner/lock'), String(process.pid));
    const locked = await w.runner('--once');
    assert.equal(locked.status, 1);
    assert.match(locked.out, /another runner is running on this machine \(pid \d+\)/);
  } finally { await w.stop(); }
});

test('e2e crash with commits: the attempt fails, no PR, the commits stay on the branch and go to origin for the next attempt', async () => {
  const w = await world({ FAKE_AGENT: 'crash' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo', r.out);
    assert.match(t.body, /gave the card back: the agent exited 3 with 1 new commit\(s\)/);
    assert.match(t.body, /Work saved: branch dasks\/beta\.t-build on origin @ /, 'its commits went to origin too');
    assert.equal(t.outcomes.length, 1);
    assert.ok(t.outcomes[0].run_id, 'the outcome names its run');
    assert.doesNotMatch(w.read('gh.args'), /^pr (create|view)/m, 'no PR for a failed attempt');
    assert.equal(w.g(w.proj, 'branch', '--list', 'dasks/*').trim(), 'dasks/beta.t-build', 'commits kept for the next attempt');
  } finally { await w.stop(); }
});

test('e2e without gitleaks: the card is built but nothing is pushed', async () => {
  const w = await world({ FAKE_AGENT: 'success', NO_GITLEAKS: '1' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.match(t.body, /gitleaks is not installed/);
    assert.doesNotMatch(w.read('gh.args'), /^pr (create|view)/m, 'no PR');
    assert.throws(() => w.g(w.bare, 'rev-parse', '--verify', 'dasks/beta.t-build'), 'nothing pushed');
  } finally { await w.stop(); }
});

test('e2e stopped build: uncommitted edits become a WIP commit on origin, a secret-shaped file stays out, the note says where', async () => {
  const w = await world({ FAKE_AGENT: 'dirtyhang' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    assert.match(t.body, /gave the card back: timeout: /);
    const tip = w.g(w.bare, 'rev-parse', 'dasks/beta.t-build').trim();
    assert.ok(t.body.includes(`Work saved: branch dasks/beta.t-build on origin @ ${tip.slice(0, 7)}, with a WIP commit`), t.body);
    assert.match(t.outcomes[0].note, /Work saved: branch dasks\/beta\.t-build on origin/);
    assert.match(w.g(w.bare, 'log', '-1', '--format=%s', tip), /^beta\.t-build: wip: .*timeout/);
    assert.deepEqual(w.g(w.bare, 'ls-tree', '-r', '--name-only', tip).trim().split('\n'), ['README.md', 'src/a/half.txt']);
    assert.ok(w.read('gitleaks.args').includes(`--log-opts origin/main..${tip}`), 'the scan read the WIP commit before the push');
    assert.equal(w.g(w.bare, 'rev-parse', 'main').trim(), w.mainBefore, 'the default branch never moves');
    assert.doesNotMatch(w.read('gh.args'), /^pr (create|view)/m, 'no PR for WIP');
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e gitleaks exit 0 that scanned nothing (its git log failed): the build is not pushed and no PR is opened', async () => {
  const w = await world({ FAKE_AGENT: 'success', FAKE_REVIEW: 'clean' });
  try {
    fs.writeFileSync(path.join(w.fake, 'noscan'), '');
    await w.runner('--once');
    const t = await w.get();
    assert.notEqual(t.status, 'review');
    assert.match(t.body, /gitleaks flagged the new commits \(or failed\); nothing was pushed/);
    assert.equal(w.g(w.bare, 'for-each-ref', 'refs/heads/dasks').trim(), '', 'nothing on origin');
    assert.doesNotMatch(w.read('gh.args'), /^pr create/m);
  } finally { await w.stop(); }
});

test('e2e gitleaks finding: nothing is pushed, the note says so, the changes wait on a local ref off the branch', async () => {
  const w = await world({ FAKE_AGENT: 'dirty' });
  try {
    fs.writeFileSync(path.join(w.fake, 'leak'), '');
    await w.runner('--once');
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.match(t.body, /Work not pushed: gitleaks flagged the new commits \(or failed\), so nothing left this Mac/);
    const kept = /kept only on testbox, at (refs\/dasks\/kept\/\S+), off the branch/.exec(t.body)?.[1];
    assert.ok(kept, t.body);
    assert.equal(w.g(w.bare, 'for-each-ref', 'refs/heads/dasks').trim(), '', 'nothing on origin');
    assert.equal(w.g(w.proj, 'show', `${kept}:src/a/half.txt`).trim(), 'half');
    assert.equal(w.g(w.proj, 'branch', '--list', 'dasks/*').trim(), '', 'the flagged commit is not on the branch the next run would take');
  } finally { await w.stop(); }
});

test('e2e without gitleaks: a stopped build pushes nothing, says so, and keeps the WIP commit on the local branch', async () => {
  const w = await world({ FAKE_AGENT: 'dirty', NO_GITLEAKS: '1' });
  try {
    await w.runner('--once');
    const t = await w.get();
    assert.match(t.body, /Work not pushed: gitleaks is not installed\. 1 commit\(s\) stay on local branch dasks\/beta\.t-build on testbox, the last one a WIP commit/);
    assert.equal(w.g(w.bare, 'for-each-ref', 'refs/heads/dasks').trim(), '');
    assert.equal(w.g(w.proj, 'show', 'dasks/beta.t-build:src/a/half.txt').trim(), 'half');
  } finally { await w.stop(); }
});

test('e2e continue: the next run, from another clone, starts on the saved branch and its prompt says so', async () => {
  const w = await world({ FAKE_AGENT: 'dirty' });
  try {
    await w.runner('--once');
    const saved = w.g(w.bare, 'rev-parse', 'dasks/beta.t-build').trim();
    const other = path.join(w.tmp, 'other-clone');
    w.g(w.tmp, 'clone', '-q', w.bare, other); originOnGitHub(other, w.bare);
    w.config((c) => { c.projects[0].repo = other; });
    fs.writeFileSync(path.join(w.fake, 'mode'), 'resume');
    fs.rmSync(path.join(w.fake, 'claude.args'));
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /continuing from origin's dasks\/beta\.t-build/);
    assert.equal(w.read('resume.files').trim(), 'half.txt', 'the saved edits were in the worktree when the agent started');
    assert.match(w.read('resume.log'), /^beta\.t-build: wip: /m);
    assert.ok(w.read('claude.args').includes(`You are continuing: an earlier run of this card stopped before it finished and this worktree starts from its work (origin's dasks/beta.t-build @ ${saved.slice(0, 7)})`));
    const t = await w.get();
    assert.equal(t.status, 'review', r.out);
    w.g(w.bare, 'merge-base', '--is-ancestor', saved, 'dasks/beta.t-build');   // a fast-forward, not a rewrite
    assert.match(w.g(w.bare, 'log', '-1', '--format=%s', 'dasks/beta.t-build'), /^card: finish/);
  } finally { await w.stop(); }
});
});

test('e2e: files the build left uncommitted beside its commits are set aside when the PR is open', async () => {
  const w = await world({ FAKE_AGENT: 'leftover' });
  try {
    const r = await w.runner('--once');
    assert.equal((await w.get()).status, 'review', r.out);
    const trees = path.join(w.home, '.dasks/worktrees'), left = fs.readdirSync(trees).filter((n) => n.startsWith(w.card));
    assert.equal(left.length, 1, r.out);
    assert.match(left[0], /\.kept-\d+$/);
    assert.equal(fs.readFileSync(path.join(trees, left[0], 'notes.txt'), 'utf8'), 'later\n');
    assert.match(r.out, /notes\.txt is in no commit/);
    const { outcome, detail, pr } = w.state().history.at(-1);
    assert.deepEqual([outcome, pr], ['review', 'https://github.com/example/proj/pull/7']);
    assert.match(detail, /^built src\/a\/built\.txt and more .* The worktree was not removed: /);
    assert.ok(detail.length > 300, 'longer than a detail alone may be, and whole');
    assert.ok(detail.endsWith(` at ${fs.realpathSync(path.join(trees, left[0]))}.`), detail);
  } finally { await w.stop(); }
});

for (const stuck of [false, true]) test(`e2e: a new run never deletes what an earlier one left in its worktree: ${stuck ? 'it cannot be set aside, so no build starts' : 'it is set aside and the build goes on'}`, async () => {
  const w = await world();
  const trees = path.join(w.home, '.dasks/worktrees'), dir = path.join(trees, w.card);
  try {
    fs.mkdirSync(trees, { recursive: true });
    fs.writeFileSync(path.join(w.home, '.dasks/worktrees/.metadata_never_index'), '');
    w.g(w.proj, 'worktree', 'add', '-q', '-b', `dasks/${w.card}`, dir, 'origin/main');
    if (stuck) {
      // A locked worktree needs repair after a filesystem move. Simulate Git refusing that repair.
      w.g(w.proj, 'worktree', 'lock', dir);
      fs.writeFileSync(path.join(w.fake, 'git'), `#!/bin/sh
if [ "$1 $2" = "worktree repair" ]; then echo "repair unavailable" >&2; exit 1; fi
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, 'half.txt'), 'staged version');
      w.g(dir, 'add', 'half.txt');
    }
    fs.writeFileSync(path.join(dir, 'half.txt'), 'half done');
    const r = await w.runner('--once'), t = await w.get();
    assert.equal(t.status, stuck ? 'todo' : 'review', r.out);
    const at = stuck ? w.card : fs.readdirSync(trees).find((n) => n.startsWith(`${w.card}.kept-`));
    assert.equal(fs.readFileSync(path.join(trees, at!, 'half.txt'), 'utf8'), 'half done');
    if (stuck) {
      assert.match(t.body, /could not set up the worktree/);
      assert.match(r.out, /repair unavailable/);
      assert.equal(w.g(dir, 'show', ':half.txt'), 'staged version');
      assert.equal(w.read('claude.args'), '', 'no agent ran');
    }
  } finally { await w.stop(); }
});
