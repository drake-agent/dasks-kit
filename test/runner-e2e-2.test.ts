// Runner e2e tests (split from test/runner.test.ts so they run in parallel across processes and CI shards).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { until } from './state-support.ts';
import { ROOT, world } from './runner-rig.ts';

describe('runner-e2e-2', { concurrency: 2 }, () => {
test('e2e --once: heartbeats go on while a card builds, so a long build is never released as dead', async () => {
  const w = await world({ FAKE_AGENT: 'slowclaim', DASKS_HEARTBEAT_MS: '300' });
  const runner = w.runnerProc('--once');
  const exited = once(runner, 'exit');
  try {
    // The card timeout includes setup. Keep the fake build alive until we observe three heartbeats.
    await until(() => w.read('claude.args') !== '', 30_000);
    const seen = new Set<string>();
    await until(async () => {
      const m = (await (await fetch(`${w.url}/api/fleet`)).json()).machines[0];
      if (m?.cards.includes(w.card) && (await w.get()).claimed_by === 'runner@testbox') seen.add(m.last_seen);
      return seen.size >= 3;
    }).catch(() => assert.fail(`heartbeats while the card was held: ${seen.size}`));
  } finally {
    runner.kill('SIGTERM');
    await exited;
    await w.stop();
  }
  assert.equal(runner.exitCode, 0);
});

test('e2e no commits: card released with a note naming the reason and the log, one attempt counted', async () => {
  const w = await world({ FAKE_AGENT: 'nocommit' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'todo', r.out);
    assert.equal(t.claimed_by, '');
    assert.match(t.body, /The runner gave the card back: no commits \(RESULT: stopped the spec does not say which file\)\. Log: .*\.dasks\/runs\/beta\.t-build-.*\.log/);
    assert.equal(t.outcomes.length, 1);
    assert.equal(t.outcomes[0].state, 'failed');
    assert.doesNotMatch(w.read('gh.args'), /^pr (create|view)/m, 'no PR');
    assert.equal(w.g(w.proj, 'branch', '--list', 'dasks/*').trim(), '', 'the empty branch is deleted');
  } finally { await w.stop(); }
});

test('e2e skipped: a run that says RESULT: skipped counts no attempt and parks the card until the card changes', async () => {
  const w = await world({ FAKE_AGENT: 'skip' });
  const note = (text: string) => fetch(`${w.url}/api/tasks/${w.card}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'beta-lead', Authorization: `Bearer ${w.token}` }, body: JSON.stringify({ note: text }) });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    let t = await w.get();
    assert.equal(t.status, 'todo', r.out);
    assert.equal(t.outcomes.length, 0, 'a skip is not a failed attempt');
    assert.match(t.body, /The runner gave the card back: skipped: the change is already on main/);
    assert.match(r.out, /beta\.t-build: parked until the card changes/);
    assert.equal(w.state().parked?.[w.card]?.why, 'the change is already on main');
    assert.equal(w.state().history.at(-1).outcome, 'skipped');
    const builds = w.read('claude.args').split('\n').filter(Boolean).length;
    // Unchanged: the next looks leave it, and say so once.
    const r2 = await w.runner('--once');
    assert.match(r2.out, /beta\.t-build: skipped: parked: its last run ended RESULT: skipped \(the change is already on main\)/);
    assert.equal(w.read('claude.args').split('\n').filter(Boolean).length, builds, 'not built again');
    // An outside note is a change: the card is unparked and built.
    assert.equal((await note('main moved; please re-check')).status, 200);
    fs.writeFileSync(path.join(w.fake, 'mode'), 'success');
    const r3 = await w.runner('--once');
    assert.match(r3.out, /beta\.t-build: unparked: the card changed/);
    t = await w.get();
    assert.equal(t.status, 'review', r3.out);
    assert.equal(w.state().parked?.[w.card], undefined);
  } finally { await w.stop(); }
});

test('e2e: a closed PR of an earlier attempt is not reused: a new draft PR is opened for the hand-back', async () => {
  const w = await world({ FAKE_AGENT: 'success', FAKE_PR_OPEN: '1', FAKE_PR_STATE: 'CLOSED' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const gh = w.read('gh.args');
    assert.match(gh, /^pr list --repo github\.com\/example\/proj --head dasks\/beta\.t-build --state all /m);
    assert.match(gh, /^pr create --repo github\.com\/example\/proj --draft /m, 'a new PR, not the closed one');
    assert.equal((await w.get()).status, 'review');
  } finally { await w.stop(); }
});

test('e2e human step: the rest is built, one card note per skipped step, the PR and the card say it is not done', async () => {
  const w = await world({ FAKE_AGENT: 'humanstep' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const t = await w.get();
    assert.equal(t.status, 'review', r.out);
    assert.equal(w.g(w.bare, 'show', 'dasks/beta.t-build:src/a/built.txt').trim(), 'hi', 'the rest of the card was built');
    assert.deepEqual(t.activity.map((a: any) => a.note).filter((n: string) => n?.startsWith('HUMAN-STEP:')), ['HUMAN-STEP: Sign the release build -- needs your certificate', 'HUMAN-STEP: Buy the domain -- costs money']);
    assert.match(w.read('gh.args'), /Not done, skipped for you to do:\n- Sign the release build: needs your certificate\n- Buy the domain: costs money/);
    assert.match(t.summary, /Not done: 2 skipped step\(s\) wait for you/);
    assert.match(t.body, /Do the 2 step\(s\) the runner skipped/);
    assert.equal(w.state().running[w.card], undefined, 'the record is gone once the board confirmed');
  } finally { await w.stop(); }
});

test('e2e human step: a card that is only the human step is never built: its step is noted, no PR, blocked on the user at the retry cap', async () => {
  const w = await world({ FAKE_AGENT: 'humanonly' });
  try {
    assert.equal((await w.runner('--once')).status, 0);
    const first = await w.get();
    assert.equal(first.status, 'todo');
    assert.match(first.body, /no commits \(RESULT: stopped needs the human: Sign the release build\)/);
    assert.equal((await w.runner('--once')).status, 0);
    const t = await w.get();
    assert.equal(t.status, 'blocked-on-user', JSON.stringify(t.outcomes));
    assert.match(t.needs_user, /needs the human: Sign the release build/);
    assert.ok(t.activity.some((a: any) => a.note?.startsWith('HUMAN-STEP: Sign the release build')), 'the step reaches the summary');
    assert.doesNotMatch(w.read('gh.args'), /^pr (create|view)/m, 'no PR');
  } finally { await w.stop(); }
});

test('e2e corrupt state: an unreadable state file is kept aside, no card starts, --status says what to do', async () => {
  const w = await world();
  try {
    const dir = path.join(w.home, '.dasks/runner');
    fs.mkdirSync(dir, { recursive: true });
    const garbage = '{"running": {"beta.t-build": {"pid": 4242, "tool": "claude"'; // cut off mid-write
    fs.writeFileSync(path.join(dir, 'state.json'), garbage);
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    const kept = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'));
    assert.equal(kept.length, 1, r.out);
    assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), garbage, 'kept as found');
    assert.match(r.out, /no new cards until a human resolves it/);
    const t = await w.get();
    assert.equal(t.status, 'todo'); assert.equal(t.claimed_by, '');
    assert.equal(w.read('claude.args'), '', 'no agent started');
    const st = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), '--status'], { env: { ...process.env, HOME: w.home }, encoding: 'utf8' });
    assert.match(st.stdout, /STOPPED: runner state was unreadable and is kept at .*state\.json\.corrupt-.*then delete the file/);
  } finally { await w.stop(); }
});

test('e2e nudge: a Claude build that exits 0 without a RESULT line gets one continue in its session, then goes on', async () => {
  const w = await world({ FAKE_AGENT: 'stall' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /beta\.t-build: claude exited without a RESULT line; one nudge to continue in session [0-9a-f-]{36}/);
    const calls = w.read('claude.args').split('\n').filter((l) => l.startsWith('-p '));
    assert.equal(calls.length, 2, 'the build and one nudge');
    const session = /--session-id ([0-9a-f-]{36})/.exec(calls[0])![1];
    assert.match(calls[1], new RegExp(`^-p --resume ${session} .*ended without a RESULT line`), 'the nudge resumes the same session');
    assert.equal((await w.get()).status, 'review', r.out);
  } finally { await w.stop(); }
});

test('e2e nudge: runner.nudge false gives the card back without one', async () => {
  const w = await world({ FAKE_AGENT: 'stall' });
  w.config((c) => { c.runner.nudge = false; });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /nudge/);
    assert.equal(w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ')).length, 1);
    assert.equal((await w.get()).status, 'todo');
  } finally { await w.stop(); }
});

test('e2e PR-first: a repo over runner.pr_limit starts no new card and says why; --status shows it', async () => {
  const w = await world({ FAKE_PRS: '11' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /proj: 11 open PRs, over runner\.pr_limit 10: no new cards for this repo until some merge or close/);
    assert.match(r.out, /beta\.t-build: skipped: PR-first: 11 open PRs/);
    assert.equal(w.read('claude.args'), '', 'no build started');
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    assert.match(w.read('gh.args'), /^pr list --state open/m);
    const st = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), '--status'], { env: { ...process.env, HOME: w.home }, encoding: 'utf8' });
    assert.match(st.stdout, /held: PR-first: 11 open PRs/);
  } finally { await w.stop(); }
});

test('e2e version mode: a card outside the goal\'s target is skipped with the reason; --status shows it', async () => {
  const w = await world({ VERSION_TARGET: 'beta.m2' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /beta\.t-build: skipped: not in version beta\.m2/);
    assert.equal(w.read('claude.args'), '', 'no build started');
    const t = await w.get();
    assert.equal(t.status, 'todo');
    assert.equal(t.claimed_by, '');
    const st = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), '--status'], { env: { ...process.env, HOME: w.home }, encoding: 'utf8' });
    assert.match(st.stdout, /held: version: beta starts only beta\.m2; 1 other card\(s\) wait/);
  } finally { await w.stop(); }
});

test('e2e PR-first fails open: a gh error is logged once and the card is built', async () => {
  const w = await world({ FAKE_PRS: 'fail' });
  try {
    const r = await w.runner('--once');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /proj: open PRs not counted \(gh pr list failed \(HTTP 401: Bad credentials\)\); PR-first limit not applied/);
    assert.equal((await w.get()).status, 'review', r.out);
  } finally { await w.stop(); }
});
});
