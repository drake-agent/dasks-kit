// Real case: the runner died, or lost gh's answer, right after GitHub had opened the draft PR. The card went back as not built, the PR
// stayed behind linked to nothing, and the next run built the card again. Each case here ends a real runner with kill -9 at one step,
// with a real board, a bare origin and a fake GitHub that keeps its PRs, then starts another one.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseContext } from '../src/lib/collab.ts';
import { acquireLease, closeLeasesDb, releaseLease } from '../src/lib/leases-store.ts';
import { finishRun, nextStep, staysParked } from '../src/lib/run-recovery.ts';
import { type FlowEnv } from '../src/lib/flow-env.ts';
import { settle } from '../src/lib/run-end.ts';
import { pushesTo } from '../src/lib/run-git.ts';
import { type GhResult, isCut, isRejected, originRepo, prUrlIn } from '../src/lib/runner-prs.ts';
import { emptyState, parseRunnerState, type PublishIntent, type RunRecord } from '../src/lib/runner-state.ts';
import { groupAlive } from '../src/lib/supervise.ts';
import { isSameProcess, procStartSec } from '../src/lib/write-commit.ts';
import { world } from './runner-rig.ts';
import { until } from './state-support.ts';

type World = Awaited<ReturnType<typeof world>>;
interface Pr { url: string; state: string; isDraft: boolean; body: string; baseRefName: string; headRefName: string; headRepositoryOwner: { login: string } }
const BRANCH = 'dasks/beta.t-build', PR7 = 'https://github.com/example/proj/pull/7';
const prs = (w: World): Pr[] => JSON.parse(w.read('prs.json') || '[]');
const setPrs = (w: World, fn: (all: Pr[]) => void) => { const all = prs(w); fn(all); fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify(all)); };
const fault = (w: World, ...lines: string[]) => (lines.length ? fs.writeFileSync(path.join(w.fake, 'ghfault'), lines.join('\n')) : fs.rmSync(path.join(w.fake, 'ghfault'), { force: true }));
const builds = (w: World) => w.read('claude.args').split('\n').filter((l) => l.startsWith('-p ') && l.includes('--session-id')).length;
const ghWrites = (w: World) => w.read('gh.args').split('\n').filter((l) => /^pr (?:create|edit|ready|close)/.test(l)).map((l) => l.split(' ')[1]);
const stateFile = (w: World) => path.join(w.home, '.dasks/runner/state.json');
const editRecord = (w: World, fn: (r: RunRecord) => void) => { const s = w.state(); fn(s.running[w.card]); fs.writeFileSync(stateFile(w), JSON.stringify(s)); };
const count = (rows: { action: string }[], action: string) => rows.filter((a) => a.action === action).length;
/** origin notes each push, and ends the runner after one when `kill` is there. */
function watchPushes(w: World) {
  fs.writeFileSync(path.join(w.bare, 'hooks/post-receive'), `#!/bin/sh\ncat >> "${w.fake}/pushes"\n[ -f "${w.fake}/killpush" ] && rm "${w.fake}/killpush" && kill -9 $(cat "${w.home}/.dasks/runner/lock")\nexit 0\n`, { mode: 0o755 });
  return () => w.read('pushes').split('\n').filter((l) => l.endsWith(`refs/heads/${BRANCH}`)).length;
}
/** The board behind a proxy; `act` may end the runner before or after a call lands, or answer in the board's place. */
async function between(w: World, act: (method: string, url: string) => 'before' | 'after' | 'refuse' | null) {
  const kill = () => { try { process.kill(Number(fs.readFileSync(path.join(w.home, '.dasks/runner/lock'), 'utf8')), 'SIGKILL'); } catch { /* gone */ } };
  const proxy = http.createServer((req, res) => {
    const what = act(req.method!, req.url!);
    if (what === 'before') { kill(); req.resume(); res.destroy(); return; }
    if (what === 'refuse') { req.resume(); req.on('end', () => { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{"error":"Too Many Requests"}'); }); return; }
    req.pipe(http.request(w.url + req.url, { method: req.method, headers: { ...req.headers, host: new URL(w.url).host } }, (r) => {
      if (what === 'after') { r.resume(); r.on('end', () => { kill(); res.destroy(); }); } else { res.writeHead(r.statusCode!, r.headers); r.pipe(res); }
    }));
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const client = path.join(w.home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ ...JSON.parse(fs.readFileSync(client, 'utf8')), url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` }), { mode: 0o600 });
  return () => { proxy.closeAllConnections(); proxy.close(); };
}
const teamPost = (w: World, route: string, body: unknown, actor = 'codex@other') => fetch(`${w.url}/api/tasks/${w.card}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}`, 'X-Dasks-Actor': actor }, body: JSON.stringify(body) });

/** Built once, pushed once, one PR, handed back once with it, nothing left to do. */
async function handedBackOnce(w: World, pushes: () => number, out: string) {
  const card = await w.get();
  assert.deepEqual([card.status, card.pr, card.claimed_by, w.state().running], ['review', PR7, '', {}], out);
  assert.deepEqual([builds(w), pushes(), prs(w).length], [1, 1, 1], `built, pushed and opened once: ${out}`);
  assert.deepEqual([count(card.activity, 'claim'), count(card.activity, 'finish'), count(card.activity, 'release')], [1, 1, 1], out);
  assert.deepEqual(w.state().history.map((h: { outcome: string; pr: string }) => [h.outcome, h.pr]), [['review', PR7]]);
}

describe('runner-recovery', { concurrency: 3 }, () => {
for (const [when, how] of [['right after the push', 'push'], ['before it asks for the PR', 'list kill'], ['before gh opens the PR', 'create kill'], ['after gh opened the PR', 'create killed']] as const)
  test(`e2e: the runner is killed ${when}: the next start goes on from there, with no second build, push or PR`, async () => {
    const w = await world(), pushes = watchPushes(w);
    try {
      if (how === 'push') fs.writeFileSync(path.join(w.fake, 'killpush'), ''); else fault(w, how);
      const first = await w.runner('--once'), r: RunRecord = w.state().running[w.card];
      assert.equal(first.status, null, `killed: ${first.out}`);
      assert.deepEqual([r.phase, r.pid, r.publish?.tip, r.publish?.creating ?? false], ['pushing', 0, w.g(w.bare, 'rev-parse', BRANCH).trim(), how.startsWith('create')]);
      const next = await w.runner('--once');
      assert.match(next.out, /recovered after a runner restart/);
      await handedBackOnce(w, pushes, next.out);
      assert.ok(prs(w)[0].isDraft);
    } finally { await w.stop(); }
  });

for (const [verb, when] of [['finish', 'before'], ['finish', 'after'], ['release', 'before'], ['release', 'after']] as const)
  test(`e2e: the runner is killed ${when} the ${verb} lands: the hand-back ends once`, async () => {
    const w = await world({ FAKE_AGENT: 'humanstep' }), pushes = watchPushes(w);
    let on = true;
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith(`/${verb}`) ? (on = false, when) : null));
    try {
      const first = await w.runner('--once');
      assert.equal(first.status, null, first.out);
      assert.equal(nextStep(w.state().running[w.card]), 'hand-back');
      const next = await w.runner('--once');
      await handedBackOnce(w, pushes, next.out);
      assert.equal((await w.get()).body.split('HUMAN-STEP: Buy the domain').length - 1, 1, 'a step for a person is noted once');
    } finally { close(); await w.stop(); }
  });

test('e2e: gh opens the PR and its answer is lost: it is found at once', async () => {
  const w = await world(), pushes = watchPushes(w);
  try { fault(w, 'create lost'); const r = await w.runner('--once'); await handedBackOnce(w, pushes, r.out); } finally { await w.stop(); }
});

test('e2e: gh opens the PR, then answers nothing any more: not "there is none"; the run waits, over restarts, and ends when gh is back', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fault(w, 'create gone');
    for (let i = 0; i < 2; i++) {
      const r = await w.runner('--once');
      assert.match(r.out, /not published yet \(.*error connecting to api\.github\.com\); will retry/);
      assert.deepEqual([w.state().running[w.card]?.publish?.creating, (await w.get()).claimed_by, ghWrites(w)], [true, 'runner@testbox', ['create']], r.out);
    }
    fault(w);
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
  } finally { await w.stop(); }
});

for (const how of ['the error names it', 'only the list can show it'] as const) test(`e2e: gh opens the PR, its answer is lost, and GitHub's list does not show it yet; ${how}: no card goes back and nothing is built again; it is handed back once it is seen`, async () => {
  const w = await world(), pushes = watchPushes(w), isNamed = how === 'the error names it';
  try {
    fault(w, 'create lost', 'list empty', ...(isNamed ? [] : ['view down']));
    const first = await w.runner('--once');
    assert.deepEqual([(await w.get()).status, w.state().running[w.card]?.publish?.creating, w.state().history], ['doing', true, []], first.out);
    if (!isNamed) { // asked again, GitHub says that it already exists: that is no refusal either
      fault(w, 'list empty', 'view down');
      const again = await w.runner('--once');
      assert.match(again.out, /not published yet \(gh pr create: a pull request for branch .* already exists/);
      fault(w);
    } else fault(w, 'list empty');
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
  } finally { await w.stop(); }
});

test('e2e: GitHub refuses to open the PR: the card goes back at once; the same words after a lost answer prove nothing', async () => {
  const w = await world();
  try {
    fault(w, 'create refused');
    const r = await w.runner('--once');
    assert.match((await w.get()).body, /push or PR failed: gh pr create: .*No commits between main/, r.out);
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
  const v = await world();
  try {
    fault(v, 'create lost', 'list empty'); await v.runner('--once');
    fault(v, 'create refused', 'list empty'); const r = await v.runner('--once');
    assert.ok(v.state().running[v.card]?.publish, r.out);
  } finally { await v.stop(); }
});

test('e2e: an answer that is not whole does not say that there is no PR', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const whole = prs(w), { body: _body, ...half } = whole[0];
    fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify([half]));
    const r = await w.runner('--once');
    assert.match(r.out, /not published yet \(gh pr list: the answer is not whole\)/);
    fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify(whole));
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
  } finally { await w.stop(); }
});

/** A person's commit on the branch, from a clone of their own. */
function personCommits(w: World): string {
  const clone = path.join(w.tmp, 'person');
  w.g(w.tmp, 'clone', '-q', '-b', BRANCH, w.bare, clone);
  w.g(clone, '-c', 'user.name=p', '-c', 'user.email=p@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'mine'); w.g(clone, 'push', '-q', 'origin', BRANCH);
  return w.g(w.bare, 'rev-parse', BRANCH).trim();
}
test('e2e: a person commits on the PR\'s branch while the runner is dead: the PR is handed back, but its head is not called reviewed', async () => {
  const w = await world();
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const tip = w.g(w.bare, 'rev-parse', BRANCH).trim(), theirs = personCommits(w), next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr, w.g(w.bare, 'rev-parse', BRANCH).trim()], ['review', PR7, theirs], next.out);
    for (const text of [card.summary, card.body]) assert.ok(text.includes(`not reviewed as it is now: the PR is at ${theirs.slice(0, 7)}, the review read ${tip.slice(0, 7)}`), text);
    assert.doesNotMatch(card.body, /Merge when the checks are green/);
  } finally { await w.stop(); }
});

// Real case: the clone's origin was gone for good, and the card of an open PR stayed in work for ever.
test('e2e: origin never answers again: a day after the push the known PR is handed back, saying that nobody could look at it', async () => {
  for (const when of [new Date(Date.now() - 25 * 3600_000).toISOString(), 'no time']) {
    const w = await world();
    let on = true;
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? (on = false, 'before') : null));
    try {
      await w.runner('--once');
      const tip = w.g(w.bare, 'rev-parse', BRANCH).trim().slice(0, 7); fs.renameSync(w.bare, `${w.bare}.away`);
      const soon = await w.runner('--once'); assert.equal((await w.get()).status, 'doing', soon.out);
      editRecord(w, (r) => { r.publish!.at = when; });
      const late = await w.runner('--once'), card = await w.get();
      assert.deepEqual([card.status, card.pr, card.claimed_by, w.state().running], ['review', PR7, '', {}], late.out);
      for (const text of [card.summary, card.body]) assert.ok(text.includes(`origin did not say where the PR's branch is; the review read ${tip}: `), text);
    } finally { close(); await w.stop(); }
  }
});

// Real case: the same before the first hand-back: gh still showed the runner's PR, and the card went back to be built again without it.
test('e2e: origin never answers again after the PR was opened, and gh does: a day after the push the PR is handed back all the same', async () => {
  const w = await world();
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const tip = w.g(w.bare, 'rev-parse', BRANCH).trim().slice(0, 7); fs.renameSync(w.bare, `${w.bare}.away`);
    const soon = await w.runner('--once');
    assert.deepEqual([(await w.get()).status, nextStep(w.state().running[w.card])], ['doing', 'publish'], soon.out);
    editRecord(w, (r) => { r.publish!.at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
    const late = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr, card.claimed_by, w.state().running, prs(w).length, builds(w)], ['review', PR7, '', {}, 1, 1], late.out);
    for (const text of [card.summary, card.body]) assert.ok(text.includes(`origin did not say where the PR's branch is; the review read ${tip}: `), text);
  } finally { await w.stop(); }
});

// Real case: the runner died as it sent the finish, and somebody pushed to the PR's branch before it was started again.
test('e2e: the same between two tries of the hand-back: it waits for origin, says so once over more tries, and a hand-back that landed is not sent again', async () => {
  const w = await world(), count = (rows: { action: string }[]) => rows.filter((a) => a.action === 'finish').length;
  let at: 'before' | 'after' | 'refuse' | null = 'before';
  const close = await between(w, (method, url) => (method === 'POST' && url.endsWith('/finish') ? at : null));
  try {
    const first = await w.runner('--once'), { phase, handback } = w.state().running[w.card];
    assert.deepEqual([first.status, phase, handback.pr], [null, 'handing-back', PR7], first.out);
    const tip = w.g(w.bare, 'rev-parse', BRANCH).trim(), theirs = personCommits(w), said = `not reviewed as it is now: the PR is at ${theirs.slice(0, 7)}, the review read ${tip.slice(0, 7)}`;
    at = null; fs.renameSync(w.bare, `${w.bare}.away`);
    const away = await w.runner('--once');
    assert.match(away.out, /not handed back yet \(origin does not say where dasks\/beta\.t-build is\); will retry/);
    assert.deepEqual([(await w.get()).status, !!w.state().running[w.card].handback], ['doing', true]);
    fs.renameSync(`${w.bare}.away`, w.bare);
    at = 'refuse'; await w.runner('--once'); await w.runner('--once');
    assert.equal(w.state().running[w.card].handback.review_note.split('not reviewed as it is now').length - 1, 1);
    at = 'after'; const landed = await w.runner('--once'), there = await w.get(); // it lands, and the runner dies before it knows
    assert.deepEqual([landed.status, there.status, there.pr, there.claimed_by], [null, 'review', PR7, 'runner@testbox'], landed.out);
    for (const text of [there.summary, there.body]) assert.ok(text.includes(said), text);
    for (const line of `${there.summary}\n${there.body}`.split('\n')) assert.ok(line.split('not reviewed as it is now').length <= 2, line);
    assert.doesNotMatch(there.body, /Merge when the checks are green/);
    at = null; const last = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.summary, card.claimed_by, count(card.activity), builds(w), w.state().running], ['review', there.summary, '', 1, 1, {}], last.out);
    assert.equal(w.g(w.bare, 'rev-parse', BRANCH).trim(), theirs);
  } finally { close(); await w.stop(); }
});

for (const edit of [{ summary: 'This is a team summary', pr: 'https://github.com/example/proj/pull/44' }, { summary: 'Only the summary' }] as { summary: string; pr?: string }[])
  test(`e2e: the team sets ${Object.keys(edit).join(' and ')} on the card while the runner is dead, before the first hand-back: it stays`, async () => {
    const w = await world();
    try {
      assert.ok((await teamPost(w, '', { summary: 'From an earlier run', pr: 'https://github.com/example/proj/pull/3' })).ok);
      fault(w, 'create killed'); await w.runner('--once');
      const r = await teamPost(w, '', edit); assert.ok(r.ok, await r.text());
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([card.status, card.summary, card.pr], ['review', edit.summary, edit.pr ?? PR7], next.out);
      assert.match(card.body, /The runner's draft PR is https:\/\/github\.com\/example\/proj\/pull\/7\. Kept as edited meanwhile: /);
    } finally { await w.stop(); }
  });

test('e2e: publishing is given up with the board away and another run on the branch, or the PR was closed and its branch deleted: nothing is pushed again, the files stay here', async () => {
  const w = await world({ FAKE_AGENT: 'leftover' });
  let on = false;
  const close = await between(w, () => (on ? 'refuse' : null));
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const took = await teamPost(w, '/claim', { who: 'codex@other', force: true }); assert.ok(took.ok, await took.text());
    const theirs = personCommits(w), pushes = watchPushes(w);
    editRecord(w, (r) => { r.publish!.at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
    on = true; const r = await w.runner('--once'); on = false;
    assert.match(w.state().running[w.card].pending.reason, /gave up publishing after a day: the board does not say who holds the card/, r.out);
    await w.runner('--once');
    assert.deepEqual([w.g(w.bare, 'rev-parse', BRANCH).trim(), pushes(), (await w.get()).claimed_by, w.state().running], [theirs, 0, 'codex@other', {}]);
    const kept = fs.readdirSync(path.join(w.home, '.dasks/worktrees')).filter((n) => n.includes('.kept-'));
    assert.equal(fs.readFileSync(path.join(w.home, '.dasks/worktrees', kept[0], 'notes.txt'), 'utf8'), 'later\n');
  } finally { close(); await w.stop(); }
  const v = await world({ FAKE_AGENT: 'leftover' });
  try {
    fault(v, 'create killed'); await v.runner('--once');
    setPrs(v, (all) => { all[0].state = 'CLOSED'; }); v.g(v.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`);
    v.config((c) => { c.runner.enabled = false; });
    const r = await v.runner('--once');
    assert.equal(v.g(v.bare, 'for-each-ref', `refs/heads/${BRANCH}`).trim(), '', `the branch they deleted stays deleted: ${r.out}`);
    assert.match((await v.get()).summary, /Review: the PR was closed meanwhile: the PR's branch is gone from origin; /);
    assert.ok(fs.readdirSync(path.join(v.home, '.dasks/worktrees')).some((n) => n.includes('.kept-')));
  } finally { await v.stop(); }
});

test('e2e: an earlier run\'s PR goes back to draft and the answer is lost: seen, and not sent again; a PR that is a draft is not asked to be one', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck', FAKE_PR_OPEN: '1' });
  try {
    fault(w, 'ready lost');
    const r = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.spec_state, card.outcomes.length, ghWrites(w)], ['review', 'blocked', 0, ['ready']], r.out);
  } finally { await w.stop(); }
  const v = await world({ FAKE_REVIEW: 'stuck', FAKE_PR_OPEN: '1' });
  try {
    fault(v, 'ready lost', 'view down'); const r = await v.runner('--once');
    assert.deepEqual([(await v.get()).status, !!v.state().running[v.card]?.publish], ['doing', true], r.out);
    fault(v); const next = await v.runner('--once'), card = await v.get();
    assert.deepEqual([card.status, card.spec_state, card.outcomes.length, ghWrites(v)], ['review', 'blocked', 0, ['ready']], next.out);
  } finally { await v.stop(); }
});

test('e2e: gh gives no answer for a day: the card goes back, naming why', async () => {
  const w = await world();
  try {
    fault(w, 'create gone'); await w.runner('--once');
    editRecord(w, (r) => { r.publish!.at = new Date(Date.now() - 25 * 3600_000).toISOString(); });
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const r = await w.runner('--once');
    assert.match((await w.get()).body, /gave up publishing after a day: .*error connecting/, r.out);
    assert.deepEqual(w.state().running, {});
  } finally { await w.stop(); }
});

test('e2e: gh refuses the first list, before any PR was asked for: nothing can be there, so the card goes back at once', async () => {
  const w = await world();
  try {
    fault(w, 'list down');
    const r = await w.runner('--once');
    assert.deepEqual([(await w.get()).status, w.state().running, ghWrites(w)], ['todo', {}, []], r.out);
    assert.match((await w.get()).body, /push or PR failed: gh pr list: error connecting/);
  } finally { await w.stop(); }
});

test('e2e: a person makes the PR ready and rewrites it while the runner is dead: it is handed back as they left it', async () => {
  const w = await world({ FAKE_REVIEW: 'followup' }), pushes = watchPushes(w);
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const mark = /<!-- dasks-runner-pr: .* -->/.exec(prs(w)[0].body)![0], body = `My own words\n${mark}`;
    setPrs(w, (all) => { all[0].isDraft = false; all[0].body = body; });
    await handedBackOnce(w, pushes, (await w.runner('--once')).out);
    assert.deepEqual([prs(w)[0].body, prs(w)[0].isDraft, ghWrites(w)], [body, false, ['create']]);
  } finally { await w.stop(); }
});

// Real case: a person closed the runner's draft PR while the runner was dead. The card was built again and got a second PR, or came to
// review as if the PR were open.
for (const [fate, change, when] of [['closed', { state: 'CLOSED' }, 'before'], ['moved to another base', { baseRefName: 'next' }, 'before'], ['merged', { state: 'MERGED' }, 'during'], ['closed', { state: 'CLOSED' }, 'during']] as const)
  test(`e2e: the runner's PR is ${fate} by a person while the runner is dead, ${when} the hand-back: that PR is handed back, and the card says so first`, async () => {
    const w = await world(), pushes = watchPushes(w);
    let on = when === 'during';
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? (on = false, 'before') : null));
    try {
      if (!on) fault(w, 'create killed');
      const first = await w.runner('--once'); assert.equal(nextStep(w.state().running[w.card]), when === 'during' ? 'hand-back' : 'publish', first.out);
      setPrs(w, (all) => { Object.assign(all[0], change); });
      const next = await w.runner('--once'), card = await w.get(), context = parseContext(card.body)!;
      await handedBackOnce(w, pushes, next.out);
      assert.ok(card.summary.includes(`\nReview: the PR was ${fate} meanwhile: `), card.summary);
      assert.ok(context.what!.startsWith(`The runner's PR for this card was ${fate} meanwhile: `), context.what);
      assert.doesNotMatch(card.body, /Merge when the checks are green/);
      assert.equal(/merge it or ask/.test(context.do!), fate === 'moved to another base', context.do);
      assert.deepEqual(ghWrites(w), ['create']);
    } finally { close(); await w.stop(); }
  });

// Real case: whoever closed the PR had also rewritten its text, the mark with it, and the runner opened a second one.
for (const [made, isOurs] of [['since', true], ['before', false]] as const)
  test(`e2e: a closed PR of the reviewed commit without the mark, made ${made} the runner went to publish: ${isOurs ? 'it is the run\'s, and no second one is opened' : 'it is not the run\'s, which opens its own'}`, async () => {
    const w = await world(), pushes = watchPushes(w);
    try {
      fault(w, 'create killed'); await w.runner('--once');
      setPrs(w, (all) => { Object.assign(all[0], { state: 'CLOSED', body: 'Not this way' }, isOurs ? {} : { createdAt: '2026-01-01T00:00:00Z' }); });
      const next = await w.runner('--once');
      if (isOurs) { await handedBackOnce(w, pushes, next.out); assert.match((await w.get()).summary, /Review: the PR was closed meanwhile: /); }
      else assert.deepEqual([prs(w).length, (await w.get()).pr], [2, prs(w)[1].url], next.out);
    } finally { await w.stop(); }
  });

// Real case: origin was pointed at another repo while the runner was dead, and the reviewed build went there.
for (const hasPlace of [true, false])
  test(`e2e: origin pushes elsewhere after a restart, and the record ${hasPlace ? 'says where it was for: nothing is pushed or opened, and the work stays here' : 'of an older runner does not say where it was for: it goes on'}`, async () => {
    const w = await world(), pushes = watchPushes(w), other = path.join(w.tmp, 'other.git');
    try {
      fs.writeFileSync(path.join(w.fake, 'killpush'), ''); await w.runner('--once');
      const { tip, to } = w.state().running[w.card].publish; assert.equal(to, w.bare);
      if (!hasPlace) editRecord(w, (r) => { delete r.publish!.to; });
      w.g(w.tmp, 'clone', '-q', '--bare', w.bare, other); w.g(other, 'update-ref', '-d', `refs/heads/${BRANCH}`);
      w.g(w.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`); w.g(w.proj, 'remote', 'set-url', '--push', 'origin', other);
      w.config((c) => { c.runner.enabled = false; });
      const next = await w.runner('--once'), card = await w.get(), there = w.g(other, 'for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}`).trim();
      if (!hasPlace) { assert.equal(there, tip, next.out); return; }
      assert.deepEqual([there, pushes(), ghWrites(w), card.status, card.claimed_by, w.state().running], ['', 1, [], 'todo', '', {}], next.out);
      assert.match(card.body, /origin no longer pushes to where it did at the review, so nothing more was pushed and dasks\/beta\.t-build stays on this Mac/);
      assert.equal(w.g(w.proj, 'rev-parse', BRANCH).trim(), tip);
    } finally { await w.stop(); }
  });

test('e2e: PRs of others: one from a fork with the same branch name is not the run\'s; one a person opened on the branch is linked and never written to', async () => {
  const w = await world({ FAKE_REVIEW: 'followup' }), theirs = 'https://github.com/example/proj/pull/9';
  const open = (o: Partial<Pr> = {}): Pr => ({ url: theirs, state: 'OPEN', isDraft: false, body: 'Mine', baseRefName: 'main', headRefName: BRANCH, headRepositoryOwner: { login: 'example' }, headRepository: { name: 'proj' }, ...o }) as Pr;
  try {
    fault(w, 'create kill'); await w.runner('--once');
    // From a stranger's fork, from a fork that is gone, and of our own branch but into another repo, as gh's default for a fork would show.
    fs.writeFileSync(path.join(w.fake, 'prs.json'), JSON.stringify([open({ headRepositoryOwner: { login: 'stranger' } }), open({ headRepositoryOwner: null, headRepository: null } as object), open({ url: 'https://github.com/other/base/pull/9' })]));
    const next = await w.runner('--once');
    assert.equal(prs(w).length, 4, `none of them is taken for ours: ${next.out}`);
    assert.equal((await w.get()).pr, prs(w)[3].url);
  } finally { await w.stop(); }
  const v = await world({ FAKE_REVIEW: 'followup' });
  try {
    fault(v, 'create kill'); await v.runner('--once');
    fs.writeFileSync(path.join(v.fake, 'prs.json'), JSON.stringify([open()]));
    const next = await v.runner('--once');
    assert.deepEqual([(await v.get()).pr, prs(v), ghWrites(v)], [theirs, [open()], ['create']], next.out);
  } finally { await v.stop(); }
});

test('e2e: a person commits on the branch after the push: no PR is opened over commits nobody reviewed, and theirs stay', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fault(w, 'list kill'); await w.runner('--once');
    const clone = path.join(w.tmp, 'person'), tip = w.g(w.bare, 'rev-parse', BRANCH).trim();
    w.g(w.tmp, 'clone', '-q', '-b', BRANCH, w.bare, clone);
    w.g(clone, '-c', 'user.name=p', '-c', 'user.email=p@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'mine'); w.g(clone, 'push', '-q', 'origin', BRANCH);
    const theirs = w.g(w.bare, 'rev-parse', BRANCH).trim();
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const next = await w.runner('--once');
    assert.match((await w.get()).body, new RegExp(`has commits after the reviewed ${tip.slice(0, 7)}`), next.out);
    assert.deepEqual([w.g(w.bare, 'rev-parse', BRANCH).trim(), pushes(), ghWrites(w)], [theirs, 2, []]);
  } finally { await w.stop(); }
});

test('e2e: another run takes the card while the runner is dead: nothing more is pushed or opened, and the newer claim stays', async () => {
  const w = await world(), pushes = watchPushes(w);
  try {
    fs.writeFileSync(path.join(w.fake, 'killpush'), ''); await w.runner('--once');
    const took = await teamPost(w, '/claim', { who: 'codex@other', force: true });
    assert.ok(took.ok, await took.text());
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.claimed_by, card.status, pushes(), ghWrites(w), w.state().running], ['codex@other', 'doing', 1, [], {}], next.out);
    assert.match(w.state().history.at(-1).detail, /^fenced: /);
  } finally { await w.stop(); }
});

// Real case: a record had lost its run id, and the runner went on with it over the claim of another one.
for (const [isTaken, phase] of [[true, 'pushing'], [false, 'pushing'], [true, 'handing-back'], [false, 'handing-back']] as const)
  test(`e2e: a record (${phase}) that names no run, and ${isTaken ? 'another runner holds the card' : 'the card is still under this runner\'s name'}: nothing more is pushed or opened, and the card stays as it is`, async () => {
    const w = await world(), pushes = watchPushes(w);
    let on = phase === 'handing-back';
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/finish') ? (on = false, 'before') : null));
    try {
      if (!on) fs.writeFileSync(path.join(w.fake, 'killpush'), '');
      const first = await w.runner('--once'), asked = ghWrites(w); assert.equal(w.state().running[w.card].phase, phase, first.out);
      if (isTaken) { const took = await teamPost(w, '/claim', { who: 'runner@second', force: true }); assert.ok(took.ok, await took.text()); }
      editRecord(w, (r) => { delete (r as Partial<RunRecord>).run_id; });
      const before = await w.get(), next = await w.runner('--once'), after = await w.get();
      assert.deepEqual([after.version, after.claimed_by, after.run_id, after.body], [before.version, before.claimed_by, before.run_id, before.body], next.out);
      assert.deepEqual([pushes(), ghWrites(w), w.state().running], [1, asked, {}], next.out);
    } finally { close(); await w.stop(); }
  });

// Real case: a commit landed in the worktree right after the review had read it, and was pushed as reviewed.
test('e2e: a commit made after the review read the branch is not published: the PR is at the reviewed commit, and the new one stays on this Mac', async () => {
  const w = await world();
  let reviewed = '', later = '';
  const close = await between(w, (method, url) => {
    if (!reviewed && method === 'POST' && url.endsWith('/review-runs')) {
      const { dir } = w.state().running[w.card]; reviewed = w.g(dir, 'rev-parse', 'HEAD').trim();
      w.g(dir, '-c', 'user.name=p', '-c', 'user.email=p@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'later'); later = w.g(dir, 'rev-parse', 'HEAD').trim();
    }
    return null;
  });
  try {
    const r = await w.runner('--once'), card = await w.get(), { passes } = await (await fetch(`${w.url}/api/tasks/${w.card}/review-runs`)).json() as { passes: { head: string }[] };
    assert.deepEqual([card.status, card.pr, passes.map((p) => p.head)], ['review', PR7, [reviewed]], r.out);
    assert.deepEqual([w.g(w.bare, 'rev-parse', BRANCH).trim(), w.g(w.proj, 'rev-parse', BRANCH).trim()], [reviewed, later]);
    assert.doesNotMatch(card.summary, /not reviewed as it is now/);
  } finally { close(); await w.stop(); }
});

// Real case: a teammate linked their PR while the secret scan ran, and the hand-back wrote over it.
test('e2e: the team edits the card during the scan: the edit stays', async () => {
  const w = await world(), edit = { summary: 'Set while the scan ran', pr: 'https://github.com/example/proj/pull/55' };
  try {
    fs.writeFileSync(path.join(w.fake, 'edit.json'), JSON.stringify(edit));
    fs.writeFileSync(path.join(w.fake, 'onscan'), `#!/bin/sh\nrm "$0"\ncurl -sf -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer ${w.token}' -H 'X-Dasks-Actor: codex@other' -d @"$FAKE_DIR/edit.json" ${w.url}/api/tasks/${w.card} > "$FAKE_DIR/edited"\n`, { mode: 0o755 });
    const r = await w.runner('--once'), card = await w.get();
    assert.equal(JSON.parse(w.read('edited')).pr, edit.pr);
    assert.deepEqual([card.status, card.summary, card.pr], ['review', edit.summary, edit.pr], r.out);
  } finally { await w.stop(); }
});

test('e2e: killed after the PR of a build that stopped at the review limit: the card is blocked all the same, once, and the PR stays a draft', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck' }), pushes = watchPushes(w);
  try {
    fault(w, 'create killed'); await w.runner('--once');
    const reviews = w.read('codex.args').split('cross-model reviewer').length;
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.spec_state, card.pr, prs(w).length, prs(w)[0].isDraft, pushes()], ['review', 'blocked', PR7, 1, true, 1], next.out);
    assert.equal(w.read('codex.args').split('cross-model reviewer').length, reviews, 'no third pass');
    const { messages } = await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json() as { messages: { text: string }[] };
    assert.equal(messages.filter((m) => /stays a draft/.test(m.text)).length, 1);
  } finally { await w.stop(); }
});

// Real case: the message at the review limit said that the PR stays a draft, though a person had closed it.
test('e2e: the PR of a build that stopped at the review limit is closed while the runner is dead: the card is blocked, and the message says that it was closed', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck' });
  try {
    fault(w, 'create killed'); await w.runner('--once');
    setPrs(w, (all) => { all[0].state = 'CLOSED'; });
    const next = await w.runner('--once'), card = await w.get();
    const { messages } = await (await fetch(`${w.url}/api/tasks/${w.card}/messages`)).json() as { messages: { text: string }[] };
    assert.deepEqual([card.status, card.spec_state, card.pr, prs(w).length], ['review', 'blocked', PR7, 1], next.out);
    assert.equal(messages.filter((m) => m.text.includes(`${PR7} was closed meanwhile and the card is blocked.`)).length, 1, JSON.stringify(messages));
  } finally { await w.stop(); }
});

test('e2e: killed while an earlier run\'s open PR goes back to draft: the next start ends that, on the same PR', async () => {
  const w = await world({ FAKE_REVIEW: 'stuck', FAKE_PR_OPEN: '1' }), pushes = watchPushes(w);
  try {
    fault(w, 'ready killed'); await w.runner('--once');
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.spec_state, card.pr, prs(w).length, prs(w)[0].isDraft, pushes(), builds(w)], ['review', 'blocked', PR7, 1, true, 1, 1], next.out);
    assert.ok(!ghWrites(w).includes('create'));
  } finally { await w.stop(); }
});

test('e2e: a record of an older runner that was pushing proves nothing: the card goes back, no PR; a stored pid of a run past its agents is left alone', async () => {
  const w = await world(), bystander = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  try {
    fault(w, 'create kill'); await w.runner('--once');
    editRecord(w, (r) => { delete r.publish; r.pid = bystander.pid!; });
    fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
    const next = await w.runner('--once');
    assert.match((await w.get()).body, /the runner restarted mid-run/, next.out);
    assert.deepEqual([prs(w).length, ghWrites(w), bystander.exitCode, bystander.signalCode], [0, ['create'], null, null], 'its process is somebody else\'s by now');
  } finally { bystander.kill('SIGKILL'); await w.stop(); }
});

// Real case: the Mac restarted after a runner had died in a build, and the next runner ended a program that had got the agent's pid.
for (const [whose, says] of [['the agent\'s', null], ['a later process\'s', /process \d+ is left alone: it is not the agent of this run any more/]] as const)
  test(`e2e: the runner is killed while its agent works, and the stored pid is ${whose}: ${says ? 'the process is left alone, and the log says so' : 'the agent is ended'}`, async () => {
    const w = await world({ FAKE_AGENT: 'slowclaim' }), bystander = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }), first = w.runnerProc('--once'), gone = once(first, 'exit');
    let agent = 0;
    try {
      await until(() => w.read('claude.args') !== '' && w.state().running[w.card].pid > 0, 15000);
      first.kill('SIGKILL'); await gone;
      const r: RunRecord = w.state().running[w.card]; agent = r.pid;
      assert.equal(r.phase, 'building'); assert.equal(isSameProcess(agent, r.pid_start!), true, 'its start is stored with it');
      if (says) editRecord(w, (x) => { x.pid = bystander.pid!; x.pid_start = procStartSec(bystander.pid!) - 4; });
      w.config((c) => { c.runner.enabled = false; });
      const next = await w.runner('--once');
      assert.deepEqual([groupAlive(agent), groupAlive(bystander.pid!), w.state().running], [!!says, true, {}], next.out);
      if (says) assert.match(next.out, says); else assert.doesNotMatch(next.out, /left alone/);
      assert.match((await w.get()).body, /the runner restarted mid-run/);
    } finally { first.kill('SIGKILL'); if (agent) try { process.kill(-agent, 'SIGKILL'); } catch { /* ended */ } bystander.kill('SIGKILL'); await w.stop(); }
  });

// Real case: a record of an older runner had only the pid of an agent that was still at work. The worktree was removed under it, and what
// the agent wrote from then on was lost.
for (const isLate of [false, true])
  test(`e2e: nobody can tell whether the stored pid is the agent's, ${isLate ? 'for a day: the card goes back, and its worktree stays and is built in by nobody' : 'and it ends within the day: nothing is done with the card before, and its work is saved then'}`, async () => {
    const w = await world({ FAKE_AGENT: 'slowclaim' }), first = w.runnerProc('--once'), gone = once(first, 'exit');
    let agent = 0;
    const end = async () => { try { process.kill(-agent, 'SIGKILL'); } catch { /* ended */ } await until(() => !groupAlive(agent), 5000); };
    try {
      await until(() => w.read('claude.args') !== '' && w.state().running[w.card].pid > 0, 15000);
      first.kill('SIGKILL'); await gone;
      const { pid, dir }: RunRecord = w.state().running[w.card]; agent = pid;
      editRecord(w, (x) => { delete x.pid_start; if (isLate) x.unclear_since = new Date(Date.now() - 25 * 3600_000).toISOString(); });
      fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([groupAlive(agent), fs.existsSync(dir), builds(w)], [true, true, 1], next.out);
      assert.match(next.out, new RegExp(`process ${agent} may still be the agent of this run, at work in .*stop it \\(kill -TERM -${agent}\\)`));
      fs.writeFileSync(path.join(dir, 'late.txt'), 'late\n'); // the agent writes on
      if (!isLate) {
        assert.deepEqual([card.status, card.claimed_by, nextStep(w.state().running[w.card])], ['doing', 'runner@testbox', 'give-up'], next.out);
        const since = w.state().running[w.card].unclear_since;
        await w.runner('--once'); assert.equal(w.state().running[w.card].unclear_since, since, 'counted from the first look');
        w.config((c) => { c.runner.enabled = false; }); await end();
        const last = await w.runner('--once');
        assert.deepEqual([(await w.get()).claimed_by, w.g(w.bare, 'show', `${BRANCH}:late.txt`), fs.existsSync(dir)], ['', 'late\n', false], last.out);
        return;
      }
      assert.deepEqual([card.status, card.claimed_by, w.state().running, w.state().writers], ['todo', '', {}, { [w.card]: { dir, pid: agent } }], next.out);
      assert.ok(card.body.includes(`The worktree stays on testbox at ${dir}, as it is: process ${agent} may still write in it.`), card.body);
      const again = await w.runner('--once');
      assert.match(again.out, new RegExp(`skipped: process ${agent} may still write in its worktree at `));
      assert.deepEqual([(await w.get()).version, fs.readFileSync(path.join(dir, 'late.txt'), 'utf8')], [card.version, 'late\n'], 'no claim and no note on every look');
      fs.chmodSync(path.dirname(dir), 0); // a look at the folder that fails does not say that it is gone
      try { const blind = await w.runner('--once'); assert.deepEqual([w.state().writers, builds(w)], [{ [w.card]: { dir, pid: agent } }, 1], blind.out); }
      finally { fs.chmodSync(path.dirname(dir), 0o755); }
      await end(); const built = await w.runner('--once'), all = path.dirname(dir), kept = fs.readdirSync(all).find((n) => n.includes('.kept-'))!;
      assert.deepEqual([builds(w), w.state().writers, fs.readFileSync(path.join(all, kept, 'late.txt'), 'utf8')], [2, {}, 'late\n'], built.out);
    } finally { first.kill('SIGKILL'); if (agent) await end(); await w.stop(); }
  });

// Real case: a cloud delegate held the card's lease for a moment, the board refused the release, and the runner forgot a card that stayed
// claimed by it.
test('e2e: the board refuses the release for as long as a lease is on the card: the record stays, and the card is given back once it is gone', async () => {
  const w = await world({ FAKE_AGENT: 'skip' });
  let lease_id = '';
  const lease = { kind: 'card', key: w.card, holder: 'cloud@other' };
  const close = await between(w, (method, url) => { if (!lease_id && method === 'POST' && url.endsWith('/release')) ({ lease_id } = acquireLease(w.root, { ...lease, ttl_s: 600 }).lease); return null; });
  try {
    const first = await w.runner('--once'), held = await w.get();
    assert.match(first.out, /release failed \(.* -> 409 .*; will retry\)/);
    assert.deepEqual([held.status, held.claimed_by, !!w.state().running[w.card]?.pending, w.state().history], ['doing', 'runner@testbox', true, []], first.out);
    releaseLease(w.root, { ...lease, lease_id });
    const next = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.claimed_by, w.state().running, w.state().history.map((h: { outcome: string }) => h.outcome)], ['todo', '', {}, ['skipped']], next.out);
  } finally { closeLeasesDb(w.root); close(); await w.stop(); }
});

for (const [mode, outcome] of [['skip', 'skipped'], ['ratelimit', 'rate-limited']] as const) for (const when of ['before', 'after'] as const)
  test(`e2e: killed ${when} the release of a run that ended ${outcome}: the history still says so${mode === 'skip' ? ', and the card stays parked' : ''}`, async () => {
    const w = await world({ FAKE_AGENT: mode });
    let on = true;
    const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/release') ? (on = false, when) : null));
    try {
      const first = await w.runner('--once');
      assert.equal(first.status, null, first.out);
      const next = await w.runner('--once'), card = await w.get();
      assert.deepEqual([w.state().history.map((h: { outcome: string }) => h.outcome), w.state().running, card.claimed_by, builds(w)], [[outcome], {}, '', 1], next.out);
      assert.equal(count(card.activity, 'release'), 1);
      if (mode === 'skip') assert.match(w.state().parked[w.card].why, /already on main/);
    } finally { close(); await w.stop(); }
  });

/** A claimed card as a parked build left it: the record of the claim and an entry in parked.json. */
async function parkedWorld() {
  const w = await world({ DASKS_RUNNER_ALARM_MS: '200' });
  const claimed = await (await teamPost(w, '/claim', { who: 'runner@testbox' }, 'runner@testbox')).json() as { run_id: string; attempt: string };
  const record = { tool: 'claude', run_id: claimed.run_id, attempt: Number(claimed.attempt), job: 'runner-parked', machine: 'testbox', since: new Date().toISOString(), deadline: '', log: path.join(w.tmp, 'x.log'), touches: [], repo: w.proj, dir: path.join(w.tmp, 'gone'), branch: BRANCH, base: 'origin/main', start_sha: '', pid: 0, phase: 'building' } as unknown as RunRecord;
  const file = path.join(w.home, '.dasks/runner/parked.json'), entry = { card: w.card, session: 's', alarm: 'a-0000000a', resumes: 0, state: 'parked', at: record.since, title: 'T', record };
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify([entry]));
  fs.writeFileSync(path.join(w.fake, 'mode'), 'skip');
  return { w, record, entry, file, parked: () => JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[] };
}
test('e2e: a parked build\'s alarm is gone and the board refuses the release for now: it is kept as a running record, and the next start ends it once', async () => {
  const { w, parked } = await parkedWorld();
  let on = true;
  const close = await between(w, (method, url) => (on && method === 'POST' && url.endsWith('/release') ? 'refuse' : null)), p = w.runnerProc();
  try {
    await until(() => parked().length === 0, 15000);
    assert.match(w.state().running[w.card].pending.reason, /alarm a-0000000a is gone/);
    assert.equal((await w.get()).claimed_by, 'runner@testbox');
    const gone = once(p, 'exit'); p.kill('SIGKILL'); await gone; on = false;
    const next = await w.runner('--once'), card = await w.get();
    assert.match(card.body, /The runner gave the card back: alarm a-0000000a is gone before a resume/, next.out);
    assert.equal(card.activity.filter((a: { action: string; note?: string }) => a.action === 'release' && /alarm a-0000000a/.test(a.note ?? '')).length, 1);
    assert.equal(w.state().running[w.card], undefined);
  } finally { p.kill('SIGKILL'); close(); await w.stop(); }
});

test('e2e: killed between the park and the end of its run\'s record: the build stays parked with its claim; between a resume and the end of its entry: the card goes back, once', async () => {
  for (const state of ['parked', 'acked']) {
    const { w, record, entry, file, parked } = await parkedWorld();
    try {
      fs.writeFileSync(file, JSON.stringify([{ ...entry, state }])); fs.writeFileSync(stateFile(w), JSON.stringify({ ...emptyState(), running: { [w.card]: record } }));
      const r = await w.runner('--once'), card = await w.get();
      if (state === 'parked') assert.deepEqual([parked().length, w.state().running, card.claimed_by, w.state().history.at(-1).outcome], [1, {}, 'runner@testbox', 'parked'], r.out);
      else { assert.deepEqual([parked(), w.state().running], [[], {}], r.out); assert.match(card.body, /the runner restarted mid-run/); }
    } finally { await w.stop(); }
  }
});
});

const CARD = 'web.t-one';
const RECORD: RunRecord = { tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'mini', since: '2026-01-01T00:00:00Z', deadline: '', log: 'l', touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0, phase: 'building' };
const DRAFT = { title: 'T', summary: 'S', review_note: 'N', open: [] };
const INTENT: PublishIntent = { at: '2026-01-01T00:00:00Z', tip: 'a'.repeat(40), base: 'main', title: 't', body: 'b', mark: 'm', follow_ups: [], draft: DRAFT };

test('origin\'s repo is read from every form of its URL, and only that repo\'s PRs count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-origin-')), git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q'); git('remote', 'add', 'origin', 'x'); git('config', 'url.https://github.com/.insteadOf', 'hub:');
    const withLogin = new URL('https://github.com/example/proj'); withLogin.username = 'someone'; withLogin.password = 'word';
    for (const url of ['https://github.com/Example/Proj.git', withLogin.href, 'git@github.com:example/proj.git', 'ssh://git@ssh.github.com:443/example/proj.git', 'hub:example/proj.git']) {
      git('remote', 'set-url', 'origin', url);
      assert.equal(originRepo(dir)?.prs, 'https://github.com/example/proj/pull/', url);
      assert.equal(originRepo(dir)?.arg.toLowerCase(), 'github.com/example/proj', url);
    }
    git('remote', 'set-url', 'origin', 'https://git.example.com/team/proj.git'); assert.equal(originRepo(dir)?.arg, 'git.example.com/team/proj');
    for (const url of ['/srv/git/proj.git', 'file:///srv/git/proj.git', '../proj', 'https://github.com/proj']) { git('remote', 'set-url', 'origin', url); assert.equal(originRepo(dir), null, url); }
    git('remote', 'set-url', 'origin', 'https://github.com/example/proj'); const repo = originRepo(dir)!;
    assert.equal(prUrlIn('already exists:\nhttps://github.com/Example/proj/pull/12\n', repo), 'https://github.com/Example/proj/pull/12');
    for (const other of ['https://github.com/other/base/pull/9', 'https://github.com/example/proj-2/pull/9', 'https://github.com/example/proj/pull/9/files', 'https://evil.test/example/proj/pull/9', 'https://github.com/example/proj/pull/0']) assert.equal(prUrlIn(other, repo), '', other);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('where origin pushes to is read without the login in its URL, and is the push URL when there is one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-origin-')), git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  try {
    git('init', '-q'); assert.equal(pushesTo(dir), ''); git('remote', 'add', 'origin', 'x');
    const withLogin = new URL('https://github.com/example/proj.git'); withLogin.username = 'someone'; withLogin.password = 'word';
    for (const [url, to] of [[withLogin.href, 'https://github.com/example/proj.git'], ['git@github.com:example/proj.git', 'github.com:example/proj.git'], ['/srv/a@b/proj.git', '/srv/a@b/proj.git']]) { git('remote', 'set-url', 'origin', url); assert.equal(pushesTo(dir), to); }
    git('remote', 'set-url', '--push', 'origin', '/srv/other.git'); assert.equal(pushesTo(dir), '/srv/other.git');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the start of a process is read whatever the language of its dates', () => {
  const was = process.env.LC_ALL;
  try { for (const lang of ['ko_KR.UTF-8', 'de_DE.UTF-8']) { process.env.LC_ALL = lang; assert.ok(Math.abs(procStartSec(process.pid) - (Date.now() / 1000 - process.uptime())) < 5, lang); } }
  finally { if (was === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = was; }
});

test('only GitHub\'s own no is a refusal; a cut line, "already exists" and "not now" are not', () => {
  const said = (stderr: string, status: number | null = 1) => ({ status, stderr, stdout: '' }) as unknown as GhResult;
  for (const no of ['pull request create failed: GraphQL: No commits between main and x (createPullRequest)', 'HTTP 401: Bad credentials (https://api.github.com/graphql)', 'To get started with GitHub CLI, please run:  gh auth login', 'GraphQL: Resource not accessible by personal access token']) assert.ok(isRejected(said(no)), no);
  for (const open of ['unexpected EOF', 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout', 'HTTP 502: Bad Gateway', 'GraphQL: Something went wrong while executing your query', 'HTTP 403: You have exceeded a secondary rate limit', 'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/example/proj/pull/7', ''])
    assert.ok(!isRejected(said(open)), open);
  assert.ok(!isRejected(said('HTTP 401', null)));
  assert.deepEqual(['unexpected EOF', 'HTTP 502: Bad Gateway', 'error connecting to api.github.com', 'GraphQL: Resource not accessible', ''].map((s) => isCut(said(s))), [true, true, true, false, false]);
});

test('one next step for every record: a known PR first, then the decision to give back, then what is on its way out', () => {
  const pending = { reason: 'r', count: false }, handback = { ...DRAFT, pr: PR7 };
  assert.deepEqual([{}, { publish: INTENT }, { publish: INTENT, pending }, { publish: INTENT, pending, handback }, { pending }].map(nextStep), ['give-up', 'publish', 'release', 'hand-back', 'release']);
  assert.deepEqual([staysParked({ state: 'parked' }, RECORD), staysParked({ state: 'acked' }, RECORD), staysParked({ state: 'parked' }, { ...RECORD, pending })], [true, false, false]);
});

test('the state file keeps every part of a decision; a part of the wrong type is damage, one that is absent is not', () => {
  const full = { ...emptyState(), writers: { [CARD]: { dir: '/w', pid: 7 } }, running: { [CARD]: { ...RECORD, unclear_since: 't', saved: '', publish: { ...INTENT, to: '/srv/proj.git', creating: true, updated: PR7, card: { pr: '', summary: 's' } }, pending: { reason: 'r', count: true, outcome: 'skipped' as const, lost: true, note: 'n', told_breaker: true, writer: 7 } } } };
  assert.deepEqual(parseRunnerState(JSON.parse(JSON.stringify(full))), { state: full, problems: [] });
  assert.deepEqual(parseRunnerState({ running: { [CARD]: { ...RECORD, pending: { reason: 'r', count: false } } } }).problems, []);
  for (const bad of [{ publish: { ...INTENT, tip: '' } }, { publish: { ...INTENT, draft: {} } }, { publish: { ...INTENT, creating: 'yes' } }, { publish: { ...INTENT, to: 1 } }, { pid_start: '1' }, { unclear_since: 1 }, { pending: { reason: 'r', count: false, writer: 'x' } }, { refused_at: 1 }, { publish: { ...INTENT, card: { pr: 1 } } }, { pending: { reason: 'r', count: false, outcome: 'won' } }, { pending: { reason: 'r', count: false, lost: 1 } }])
    assert.equal(parseRunnerState({ running: { [CARD]: { ...RECORD, ...bad } } }).problems.length, 1, JSON.stringify(bad));
});

test('a release that was not confirmed ends after a restart as it was decided: outcome, note, and one count in the breaker', async () => {
  for (const [opts, count, want] of [[{ outcome: 'spec-ready', note: 'claim: #j closed (runner spec). done' }, false, 'spec-ready'], [{ outcome: 'spec-draft', note: 'n' }, false, 'spec-draft'], [{}, true, 'released']] as const) {
    let state = { ...emptyState(), running: { [CARD]: { ...RECORD, ...(count ? {} : { kind: 'spec' as const }) } as RunRecord } } as ReturnType<typeof emptyState>, up = false, held = true;
    const notes: string[] = [], broke: string[] = [];
    const env = { actor: 'runner@mini', log: () => {}, which: () => null, stopping: () => false, graceMs: 1, onFailure: async (c: string) => { broke.push(c); },
      update: (fn: (s: typeof state) => void) => { fn(state); state = parseRunnerState(JSON.parse(JSON.stringify(state))).state; return state; },
      api: async (method: string, route: string, body?: { note?: string }) => {
        if (route.endsWith('/release')) { notes.push(body!.note!); if (!up) throw new Error('board down'); held = false; }
        return { id: CARD, status: held && !route.endsWith('/outcome') ? 'doing' : 'todo', claimed_by: held ? 'runner@mini' : '', run_id: 'run-1' };
      } } as unknown as FlowEnv;
    assert.equal(await settle(env, CARD, state.running[CARD], 'why', count, opts), false);
    up = true;
    assert.equal(await finishRun(env, CARD, state.running[CARD]), true);
    assert.deepEqual([notes.length, notes[0] === notes[1], state.history.map((h) => h.outcome), state.running, broke], [2, true, [want], {}, count ? [CARD] : []]);
  }
});
