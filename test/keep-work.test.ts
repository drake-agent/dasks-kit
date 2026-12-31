// Saving a stopped build and finding it again, on real git repos with a bare remote. The whole flow is in runner.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { clearWorktree, keepLocal, pickStart, saveWork, type SaveInput } from '../src/lib/keep-work.ts';
import { BoardError, type FlowEnv } from '../src/lib/flow-env.ts';
import { settle } from '../src/lib/run-end.ts';
import { publish } from '../src/lib/run-publish.ts';
import { storedPasses } from '../src/lib/run-review.ts';
import { emptyState, type RunRecord } from '../src/lib/runner-state.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';
import { world as runnerWorld } from './runner-rig.ts';

const BRANCH = 'dasks/web.t-one', CARD = 'web.t-one', BASE = 'origin/main';
const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

function world(wt = 'wt') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-keep-'));
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
  const bare = path.join(tmp, 'remote.git'), repo = path.join(tmp, 'repo'), other = path.join(tmp, 'other'), dir = path.join(tmp, wt);
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(tmp, 'clone', '-q', bare, repo);
  g(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\n');
  g(repo, 'add', '-A'); g(repo, ...id, 'commit', '-qm', 'init'); g(repo, 'push', '-q', 'origin', 'main');
  g(tmp, 'clone', '-q', bare, other);
  const commit = (cwd: string, file: string, text: string, msg = 'work') => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
    g(cwd, 'add', '-A'); g(cwd, ...id, 'commit', '-qm', msg);
    return g(cwd, 'rev-parse', 'HEAD');
  };
  const input = (over: Partial<SaveInput> = {}): SaveInput => ({ repo, dir, branch: BRANCH, base: BASE, card: CARD, machine: 'box', reason: 'timeout: card timeout', gitleaks: path.join(tmp, 'gitleaks'), ...over });
  // Like the real one, a clean run says how many commits it read (an exit 0 without it is not a clean scan).
  fs.writeFileSync(path.join(tmp, 'gitleaks'), '#!/bin/bash\necho "INF 1 commits scanned." >&2\nexit 0\n', { mode: 0o755 });
  // the card worktree, as the run sets it up
  const worktree = () => g(repo, 'worktree', 'add', '-q', '-b', BRANCH, dir, BASE);
  const onOrigin = () => { const r = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`], { cwd: bare, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : ''; };
  return { tmp, g, bare, repo, other, dir, commit, input, worktree, onOrigin, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

// Real case: a developer stages a dependency fix on a side branch or stashes it before returning to a clean checkout.
for (const kind of ['branch', 'stash']) test(`an ignored clone with a clean worktree still owns its local ${kind}`, async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, '.gitignore', 'vendor/\n');
    const dep = path.join(w.dir, 'vendor/dep');
    w.g(w.dir, 'clone', '-q', w.bare, dep);
    if (kind === 'branch') {
      w.g(dep, 'checkout', '-qb', 'side');
      w.commit(dep, 'README.md', 'mine');
      w.g(dep, 'checkout', '-q', 'main');
    } else {
      fs.writeFileSync(path.join(dep, 'README.md'), 'mine');
      w.g(dep, ...id, 'stash', 'push', '-q');
    }
    assert.equal(w.g(dep, 'status', '--porcelain'), '');
    const note = await clearWorktree(w.input());
    const kept = fs.readdirSync(w.tmp).find(n => n === 'wt' || n.startsWith('wt.kept-'));
    assert.ok(kept && note.includes(kept), note);
    assert.equal(w.g(path.join(w.tmp, kept, 'vendor/dep'), 'show', `${kind === 'branch' ? 'side' : 'refs/stash'}:README.md`), 'mine');
  } finally { w.done(); }
});

// Real case: an interrupted build mixes public edits with ignored scratch files explicitly added to the local index.
test('a WIP push saves the ordinary edit and leaves both kinds of ignored additions on this machine', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, '.gitignore', 'out/\n');
    fs.mkdirSync(path.join(w.dir, 'out'));
    for (const name of ['forced', 'intent']) fs.writeFileSync(path.join(w.dir, 'out', name), name);
    w.g(w.dir, 'add', '-f', 'out/forced');
    w.g(w.dir, 'add', '-f', '-N', 'out/intent');
    fs.writeFileSync(path.join(w.dir, 'README.md'), 'ordinary');
    const saved = await saveWork(w.input());
    await clearWorktree(w.input());
    assert.equal(w.g(w.bare, 'show', `${BRANCH}:README.md`), 'ordinary', saved);
    assert.equal(w.g(w.bare, 'ls-tree', '-r', '--name-only', BRANCH, 'out'), '');
    const kept = fs.readdirSync(w.tmp).find(n => n.startsWith('wt.kept-'));
    assert.ok(kept && saved.includes(kept), saved);
    for (const name of ['forced', 'intent']) assert.equal(fs.readFileSync(path.join(w.tmp, kept, 'out', name), 'utf8'), name);
  } finally { w.done(); }
});

test('pickStart: no saved branch starts from the default branch', async () => {
  const w = world();
  try {
    const s = await pickStart(w.repo, BRANCH, BASE, CARD);
    assert.deepEqual([s.from, s.sha, s.aside], ['base', w.g(w.repo, 'rev-parse', BASE), undefined]);
  } finally { w.done(); }
});

test('pickStart: a branch only origin has is found from another clone', async () => {
  const w = world();
  try {
    w.worktree();
    const tip = w.commit(w.dir, 'a.txt', 'a');
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    assert.deepEqual(await pickStart(w.other, BRANCH, BASE, CARD), { from: 'origin', sha: tip });
  } finally { w.done(); }
});

test('pickStart: a local branch ahead of origin stays; one behind origin moves up to it', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, 'a.txt', 'a');
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    const ahead = w.commit(w.dir, 'b.txt', 'b');
    assert.deepEqual(await pickStart(w.repo, BRANCH, BASE, CARD), { from: 'local', sha: ahead });
    w.g(w.other, 'fetch', '-q', 'origin');
    w.g(w.other, 'branch', '-q', BRANCH, `origin/${BRANCH}`);
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    assert.deepEqual(await pickStart(w.other, BRANCH, BASE, CARD), { from: 'origin', sha: ahead });
  } finally { w.done(); }
});

test('pickStart: split from origin, origin wins and the local tip is kept under its own ref', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, 'a.txt', 'a');
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    const mine = w.commit(w.dir, 'mine.txt', 'mine');
    w.g(w.other, 'fetch', '-q', 'origin');
    w.g(w.other, 'checkout', '-q', '-b', BRANCH, `origin/${BRANCH}`);
    const theirs = w.commit(w.other, 'theirs.txt', 'theirs');
    w.g(w.other, 'push', '-q', 'origin', BRANCH);
    const s = await pickStart(w.repo, BRANCH, BASE, CARD);
    assert.deepEqual([s.from, s.sha], ['origin', theirs]);
    assert.equal(w.g(w.repo, 'rev-parse', s.aside!), mine);
  } finally { w.done(); }
});

// Real case: an interrupted ref write left a lock while the card's branch advanced independently on two machines.
test('pickStart: a failed backup stops a reset of the only branch holding local work', async () => {
  const w = world();
  try {
    w.worktree();
    const mine = w.commit(w.dir, 'mine.txt', 'mine');
    w.g(w.repo, 'worktree', 'remove', w.dir);
    w.g(w.other, 'checkout', '-q', '-b', BRANCH);
    const theirs = w.commit(w.other, 'theirs.txt', 'theirs');
    w.g(w.other, 'push', '-q', 'origin', BRANCH);
    const lock = path.join(w.repo, '.git', 'refs', 'dasks', 'kept', CARD, mine.slice(0, 7) + '.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '');
    await assert.rejects(pickStart(w.repo, BRANCH, BASE, CARD), /cannot keep local tip/);
    assert.equal(w.g(w.repo, 'rev-parse', BRANCH), mine);
    fs.unlinkSync(lock);
    const next = await pickStart(w.repo, BRANCH, BASE, CARD);
    assert.equal(next.sha, theirs);
    assert.equal(w.g(w.repo, 'rev-parse', next.aside!), mine);
    assert.deepEqual(await pickStart(w.repo, BRANCH, BASE, CARD), next);
  } finally { w.done(); }
});

test('pickStart: a squash-merged branch is not usable, here or on origin', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, 'a.txt', 'a');
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    w.commit(w.repo, 'a.txt', 'a', 'squashed');
    w.g(w.repo, 'push', '-q', 'origin', 'main');
    w.g(w.repo, 'fetch', '-q', 'origin');
    const s = await pickStart(w.repo, BRANCH, BASE, CARD);
    assert.equal(s.from, 'base');
    assert.equal(s.sha, w.g(w.repo, 'rev-parse', 'main'));
  } finally { w.done(); }
});

test('pickStart: a branch deleted on origin is not revived from a stale tracking ref; a failed fetch falls back to local', async () => {
  const w = world();
  try {
    w.worktree();
    const tip = w.commit(w.dir, 'a.txt', 'a');
    w.g(w.repo, 'push', '-q', 'origin', BRANCH);
    w.g(w.other, 'fetch', '-q', 'origin');
    w.g(w.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`);
    assert.equal((await pickStart(w.other, BRANCH, BASE, CARD)).from, 'base', 'origin no longer has it');
    w.g(w.repo, 'remote', 'set-url', 'origin', '/nonexistent/remote.git');
    assert.deepEqual(await pickStart(w.repo, BRANCH, BASE, CARD), { from: 'local', sha: tip });
  } finally { w.done(); }
});

test('saveWork: staged, changed and new paths all go in; a second run names the same place; files stay on disk', async () => {
  const w = world();
  try {
    w.worktree();
    fs.writeFileSync(path.join(w.dir, 'staged.txt'), 's'); w.g(w.dir, 'add', 'staged.txt');
    fs.appendFileSync(path.join(w.dir, 'README.md'), 'two\n');
    fs.writeFileSync(path.join(w.dir, 'new.txt'), 'n');
    const first = await saveWork(w.input());
    const tip = w.onOrigin();
    assert.equal(first, `Work saved: branch ${BRANCH} on origin @ ${tip.slice(0, 7)}, with a WIP commit of the uncommitted changes.`);
    assert.deepEqual(w.g(w.bare, 'ls-tree', '-r', '--name-only', tip).split('\n'), ['README.md', 'new.txt', 'staged.txt']);
    assert.match(w.g(w.bare, 'show', `${tip}:README.md`), /two/);
    assert.ok(fs.existsSync(path.join(w.dir, 'new.txt')));
    assert.match(await saveWork(w.input()), new RegExp(`^Work saved: branch ${BRANCH} on origin @ ${tip.slice(0, 7)}\\.`));
    assert.equal(w.onOrigin(), tip);
  } finally { w.done(); }
});

test('saveWork: a gitleaks exit 0 that scanned nothing (its git log failed) is not clean: nothing is pushed', async () => {
  const w = world();
  try {
    w.worktree();
    fs.writeFileSync(path.join(w.dir, 'new.txt'), 'n');
    const noscan = path.join(w.tmp, 'gitleaks-noscan');
    fs.writeFileSync(noscan, '#!/bin/bash\necho "ERR [git] fatal: bad revision" >&2\necho "INF 0 commits scanned." >&2\nexit 0\n', { mode: 0o755 });
    assert.match(await saveWork(w.input({ gitleaks: noscan })), /^Work not pushed: gitleaks flagged the new commits \(or failed\)/);
    assert.equal(w.onOrigin(), '', 'nothing left this Mac');
    const silent = path.join(w.tmp, 'gitleaks-silent');
    fs.writeFileSync(silent, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    assert.match(await saveWork(w.input({ gitleaks: silent })), /^Work not pushed: gitleaks flagged/, 'no scan count at all is no scan either');
    assert.equal(w.onOrigin(), '');
    // A clean run that counts 0 commits (a delete-only commit adds no line to scan) is still clean.
    const zero = path.join(w.tmp, 'gitleaks-zero');
    fs.writeFileSync(zero, '#!/bin/bash\necho "INF 0 commits scanned." >&2\nexit 0\n', { mode: 0o755 });
    assert.match(await saveWork(w.input({ gitleaks: zero })), /^Work saved: /);
  } finally { w.done(); }
});

test('saveWork: nothing to save adds nothing to the note and pushes nothing', async () => {
  const w = world();
  try {
    w.worktree();
    assert.equal(await saveWork(w.input()), '');
    assert.equal(w.onOrigin(), '');
    assert.equal(await saveWork(w.input({ branch: 'dasks/web.t-none' })), '', 'nor does a run with no branch');
  } finally { w.done(); }
});

test('saveWork: secret-shaped names stay out, also when staged, and the note counts them', async () => {
  const w = world();
  try {
    w.worktree();
    fs.mkdirSync(path.join(w.dir, 'conf'));
    for (const f of ['.env', 'conf/.env.local', 'conf/tls.pem', 'conf/id_rsa']) fs.writeFileSync(path.join(w.dir, f), 'x');
    w.g(w.dir, 'add', '-A');
    fs.writeFileSync(path.join(w.dir, 'ok.txt'), 'ok');
    assert.match(await saveWork(w.input()), /4 changed file\(s\) left out of the WIP commit/);
    assert.deepEqual(w.g(w.bare, 'ls-tree', '-r', '--name-only', w.onOrigin()).split('\n'), ['README.md', 'ok.txt']);
  } finally { w.done(); }
});

test('saveWork: a detached worktree and an oversized change are refused, and earlier commits still go', async () => {
  const w = world();
  try {
    w.worktree();
    const tip = w.commit(w.dir, 'a.txt', 'a');
    w.g(w.dir, 'checkout', '-q', '--detach');
    fs.writeFileSync(path.join(w.dir, 'b.txt'), 'b');
    const note = await saveWork(w.input());
    assert.ok(note.startsWith(`Work saved: branch ${BRANCH} on origin @ ${tip.slice(0, 7)}. Uncommitted changes not saved: the worktree is not on ${BRANCH}. The uncommitted files stay on box at `), note);
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(w.dir, `f${i}`), 'x');
    assert.match(await saveWork(w.input()), /Uncommitted changes not saved: 1001 changed paths, over the limit of 1000/);
    assert.equal(w.onOrigin(), tip);
  } finally { w.done(); }
});

test('saveWork: unresolved conflicts are not committed', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, 'a.txt', 'mine');
    w.g(w.repo, 'checkout', '-q', '-b', 'side', 'main');
    w.commit(w.repo, 'a.txt', 'theirs');
    spawnSync('git', ['merge', 'side'], { cwd: w.dir });
    const note = await saveWork(w.input());
    assert.match(note, /Uncommitted changes not saved: the worktree has unresolved merge conflicts/);
    assert.doesNotMatch(w.g(w.bare, 'log', '--format=%s', w.onOrigin()), /wip:/);
    const aside = /stay on box at (\S+)\./.exec(note)?.[1] ?? '';
    assert.ok(aside && fs.existsSync(path.join(aside, 'a.txt')), note);
    assert.match(fs.readFileSync(path.join(aside, 'a.txt'), 'utf8'), /<<<<<<</, 'the conflict is kept as it was');
    assert.equal(fs.existsSync(w.dir), false);
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);   // the next run can still take the branch
  } finally { w.done(); }
});

test('saveWork: a worktree git will not move is set aside all the same, and the branch stays free', async () => {
  const w = world();
  try {
    w.worktree();
    w.commit(w.dir, 'a.txt', 'mine');
    w.g(w.repo, 'worktree', 'lock', w.dir);   // git refuses to move a locked worktree
    w.g(w.dir, 'checkout', '-q', '--detach');
    fs.writeFileSync(path.join(w.dir, 'b.txt'), 'keep me');
    const note = await saveWork(w.input());
    const aside = /stay on box at (\S+)\.$/.exec(note)?.[1] ?? '';
    assert.ok(aside, note);
    assert.equal(fs.readFileSync(path.join(aside, 'b.txt'), 'utf8'), 'keep me');
    assert.equal(fs.existsSync(w.dir), false);
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
  } finally { w.done(); }
});

test('storedPasses: an unreadable answer is null, so no pass starts; a card with none is an empty list', async () => {
  const log = () => {};
  const failing = (status: number) => ({ log, api: async () => { throw new BoardError(status, 'nope', { error: 'not found' }); } });
  assert.equal(await storedPasses(failing(503), 'web.t-one'), null);
  assert.equal(await storedPasses(failing(404), 'web.t-one'), null);
  assert.deepEqual(await storedPasses({ log, api: async () => ({ passes: [] }) }, 'web.t-one'), []);
  assert.deepEqual(await storedPasses({ log, api: async () => ({ passes: [{ pass: 1 }] }) }, 'web.t-one'), [{ pass: 1 }]);
});

// Real case: a commit landed on the branch while the secret scan ran, and went to origin with the scanned ones.
test('saveWork: a commit made during the scan is not pushed: only the scanned one leaves this Mac', async () => {
  const w = world();
  try {
    w.worktree();
    const scanned = w.commit(w.dir, 'a.txt', 'a');
    fs.writeFileSync(path.join(w.tmp, 'gitleaks'), `#!/bin/bash\ngit -C "${w.dir}" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m later\necho "INF 1 commits scanned." >&2\n`, { mode: 0o755 });
    assert.match(await saveWork(w.input()), new RegExp(`Work saved: branch ${BRANCH} on origin @ ${scanned.slice(0, 7)}`));
    assert.equal(w.onOrigin(), scanned);
    assert.equal(w.g(w.repo, 'log', '-1', '--format=%s', BRANCH), 'later', 'the later one stays on the local branch');
  } finally { w.done(); }
});

test('saveWork: never the default branch, never a force-push', async () => {
  const w = world();
  try {
    w.worktree();
    w.g(w.dir, 'checkout', '-q', '-b', 'other-branch', BRANCH);
    w.commit(w.dir, 'x.txt', 'x');
    assert.match(await saveWork(w.input({ branch: 'other-branch' })), /Work not pushed: refusing to push other-branch/);
    w.g(w.dir, 'checkout', '-q', BRANCH);
    w.commit(w.dir, 'a.txt', 'a');
    w.g(w.other, 'fetch', '-q', 'origin');
    w.g(w.other, 'checkout', '-q', '-b', BRANCH, 'origin/main');
    const theirs = w.commit(w.other, 'z.txt', 'z');
    w.g(w.other, 'push', '-q', 'origin', BRANCH);
    assert.match(await saveWork(w.input()), /Work not pushed: git push failed .*1 commit\(s\) stay on local branch/);
    assert.equal(w.onOrigin(), theirs, 'a split branch is left as it is');
  } finally { w.done(); }
});

test('settle: a run that lost the card to a later run pushes nothing; a run that still holds it saves, and a board that fails stops neither', async () => {
  const w = world();
  try {
    w.worktree();
    fs.writeFileSync(path.join(w.dir, 'a.txt'), 'a');
    const record = (): RunRecord => ({ tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'box', since: '', deadline: '', log: 'l', touches: [], repo: w.repo, dir: w.dir, branch: BRANCH, base: BASE, start_sha: '', pid: 0, phase: 'building' });
    const notes: string[] = [];
    const flow = (current: () => any): FlowEnv => {
      const state = emptyState();
      return {
        update: (fn: (x: typeof state) => void) => { fn(state); return state; }, log: () => {}, which: () => path.join(w.tmp, 'gitleaks'),
        api: async (method: string, _route: string, body: any) => { if (method === 'GET') return current(); notes.push(body?.note ?? ''); return { id: CARD, status: 'todo', claimed_by: '' }; },
      } as unknown as FlowEnv;
    };
    const keep = { ...record(), dir: path.join(w.tmp, 'gone') };
    assert.equal(await settle(flow(() => ({ id: CARD, run_id: 'run-2' })), CARD, keep, 'the runner restarted mid-run', false), true);
    assert.equal(w.onOrigin(), '', 'the later run owns the branch');
    assert.equal(keep.saved, '');
    assert.doesNotMatch(notes.join(), /Work (saved|not)/);
    const mine = record();
    assert.equal(await settle(flow(() => { throw new Error('board down'); }), CARD, mine, 'timeout: card timeout', false), true);
    assert.match(notes.at(-1)!, /Work saved: branch /);
    assert.ok(w.onOrigin());
  } finally { w.done(); }
});

test('publish: when the board cannot say who holds the card, nothing leaves this Mac, even when it can again a moment later', async () => {
  for (const [first, reason] of [[null, /could not confirm with the board/], [{ id: CARD, status: 'doing', run_id: 'run-1', claimed_by: 'runner@other' }, /^fenced: /]] as const) {
    const w = world();
    try {
      w.worktree();
      w.commit(w.dir, 'a.txt', 'a');
      fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
      const r: RunRecord = { tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'box', since: '', deadline: '', log: 'l', touches: [], repo: w.repo, dir: w.dir, branch: BRANCH, base: BASE, start_sha: '', pid: 0, phase: 'building' };
      const state = { ...emptyState(), running: { [CARD]: r } }, held = { id: CARD, status: 'doing', run_id: 'run-1', claimed_by: 'runner@box' };
      let reads = 0;
      const env = { actor: 'runner@box', stopping: () => false, update: (fn: (x: typeof state) => void) => { fn(state); return state; }, log: () => {}, which: () => path.join(w.tmp, 'gitleaks'),
        api: async (method: string) => { if (method !== 'GET') return { id: CARD, status: 'todo', claimed_by: '' }; if (reads++) return held; if (!first) throw new Error('board down'); return first; } } as unknown as FlowEnv;
      const review = { note: '', open: [], followUps: [], blocked: false, fixTexts: [] };
      assert.equal(await publish(env, CARD, r, { title: 'T', built: 'it', review, humanSteps: [] }), true, 'the run is over');
      assert.equal(w.onOrigin(), '', 'neither the build nor the save of its work is pushed');
      assert.ok(w.g(w.repo, 'rev-parse', BRANCH), 'the commits stay on the local branch');
      assert.match(state.history.at(-1)!.detail, reason);
      assert.deepEqual(state.running, {});
    } finally { w.done(); }
  }
});

const realGitleaks = spawnSync('sh', ['-c', 'command -v gitleaks'], { encoding: 'utf8' }).stdout.trim();
test('saveWork with the real gitleaks: a token in an uncommitted file is caught before the branch moves', { skip: !realGitleaks && 'gitleaks is not installed' }, async () => {
  const w = world();
  try {
    w.worktree();
    const token = 'ghp_' + 'aB3dE6gH9kL2nP5qR8tU1wX4zC7fJ0mS3vY6';
    fs.writeFileSync(path.join(w.dir, 'conf.txt'), `github_token = "${token}"\n`);
    assert.match(await saveWork(w.input({ gitleaks: realGitleaks })), /gitleaks flagged/);
    assert.equal(w.onOrigin(), '');
    fs.writeFileSync(path.join(w.dir, 'conf.txt'), 'harmless\n');
    assert.match(await saveWork(w.input({ gitleaks: realGitleaks })), /^Work saved: /);
  } finally { w.done(); }
});

test('saveWork with the real gitleaks: a token added only in a merge commit is caught (merges are scanned by their first-parent diff)', { skip: !realGitleaks && 'gitleaks is not installed' }, async () => {
  const w = world();
  try {
    w.worktree();
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    w.g(w.dir, 'checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(w.dir, 'side.txt'), 'side\n'); w.g(w.dir, 'add', 'side.txt'); w.g(w.dir, ...id, 'commit', '-qm', 'side');
    w.g(w.dir, 'checkout', '-q', BRANCH);
    fs.writeFileSync(path.join(w.dir, 'mine.txt'), 'mine\n'); w.g(w.dir, 'add', 'mine.txt'); w.g(w.dir, ...id, 'commit', '-qm', 'mine');
    w.g(w.dir, 'merge', '-q', '--no-ff', '--no-commit', 'side');
    const token = 'ghp_' + 'aB3dE6gH9kL2nP5qR8tU1wX4zC7fJ0mS3vY6';
    fs.writeFileSync(path.join(w.dir, 'conf.txt'), `github_token = "${token}"\n`); w.g(w.dir, 'add', 'conf.txt');
    w.g(w.dir, ...id, 'commit', '-qm', 'merge side');
    assert.match(await saveWork(w.input({ gitleaks: realGitleaks })), /gitleaks flagged/);
    assert.equal(w.onOrigin(), '', 'nothing left this Mac');
  } finally { w.done(); }
});

test('settle: a run that lost the card keeps its uncommitted files on this Mac (set aside, never pushed); a clean worktree is just removed', async () => {
  const w = world();
  try {
    w.worktree();
    fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
    const r: RunRecord = { tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'box', since: '', deadline: '', log: 'l', touches: [], repo: w.repo, dir: w.dir, branch: BRANCH, base: BASE, start_sha: '', pid: 0, phase: 'building' };
    const state = emptyState();
    const env = { update: (fn: (x: typeof state) => void) => { fn(state); return state; }, log: () => {}, which: () => path.join(w.tmp, 'gitleaks'),
      api: async () => ({ id: CARD, run_id: 'run-2', claimed_by: '' }) } as unknown as FlowEnv;
    assert.equal(await settle(env, CARD, r, 'fenced: another run claimed the card', false), true);
    assert.equal(w.onOrigin(), '', 'nothing pushed: the later run owns the branch');
    assert.ok(!fs.existsSync(w.dir), 'the card worktree is gone');
    const aside = fs.readdirSync(w.tmp).filter((n) => n.startsWith('wt.kept-'));
    assert.equal(aside.length, 1, `set aside: ${fs.readdirSync(w.tmp).join(', ')}`);
    assert.equal(fs.readFileSync(path.join(w.tmp, aside[0], 'half.txt'), 'utf8'), 'half done', 'the uncommitted file survives');
    assert.match(r.saved ?? '', /stay on box at /);
  } finally { w.done(); }
});

/** A runner of run-1 whose board answers only once `up` is set, and then shows the card on run `holder`; `restarted` is the record as a new process reads it. */
function runnerFor(w: ReturnType<typeof world>, holder = 'run-1', gitleaks: string | null = path.join(w.tmp, 'gitleaks')) {
  const state = emptyState(), board = { up: false }, lines: string[] = [];
  const env = {
    update: (fn: (x: typeof state) => void) => { fn(state); return state; }, log: (l: string) => { lines.push(l); }, which: () => gitleaks, machine: 'box', actor: 'x', fenced: () => holder !== 'run-1',
    api: async (method: string) => { if (!board.up) throw new Error('board down'); return method === 'GET' ? { id: CARD, status: 'doing', run_id: holder, claimed_by: 'x' } : { id: CARD, status: 'todo', claimed_by: '' }; },
  } as unknown as FlowEnv;
  const record = (over: Partial<RunRecord> = {}): RunRecord => ({ tool: 'claude', run_id: 'run-1', attempt: 1, job: 'j', machine: 'box', since: '', deadline: '', log: 'l', touches: [], repo: w.repo, dir: w.dir, branch: BRANCH, base: BASE, start_sha: '', pid: 0, phase: 'building', ...over });
  const restarted = (): RunRecord => JSON.parse(JSON.stringify(state.running[CARD]));
  return { state, board, lines, env, record, restarted, start: (r: RunRecord) => { state.running[CARD] = r; return r; } };
}
/** A world whose worktree can be moved nowhere: any longer name is past the file system's limit, for git and for a rename. */
const stuckWorld = () => world('w'.repeat(250));
const asides = (w: ReturnType<typeof world>) => fs.readdirSync(w.tmp).filter((n) => n.includes('.kept-'));

for (const [who, holder, said] of [['a run that lost its card', 'run-2', /could not be set aside/], ['a run that still holds it, its save refused', 'run-1', /Uncommitted changes not saved: .*could not be set aside/]] as const)
  test(`settle: ${who} keeps files it could not set aside through an unconfirmed release and a restart`, async () => {
    const w = stuckWorld();
    try {
      w.worktree();
      if (holder === 'run-1') w.g(w.dir, 'checkout', '-q', '--detach'); // no WIP commit off the card branch
      fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
      const run = runnerFor(w, holder);
      assert.equal(await settle(run.env, CARD, run.start(run.record()), 'timeout', false), false, 'the board is down');
      assert.match(run.state.running[CARD].saved ?? '', said);
      run.board.up = true;
      assert.equal(await settle(run.env, CARD, run.restarted(), 'timeout', false), true);
      assert.equal(fs.readFileSync(path.join(w.dir, 'half.txt'), 'utf8'), 'half done');
      assert.equal(run.state.running[CARD], undefined, 'the card is given back all the same');
      assert.match(run.lines.join('\n'), /The worktree was not removed: half\.txt is in no commit/);
    } finally { w.done(); }
  });

test('settle: a record of an earlier version, whatever it says was saved, never costs files: they are set aside now', async () => {
  for (const saved of ['', 'Work saved: branch dasks/web.t-one on origin @ 1234567.', 'Work not saved: disk full.']) {
    const w = world();
    try {
      w.worktree();
      fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
      const run = runnerFor(w);
      run.board.up = true;
      run.start(run.record({ saved, pending: { reason: 'timeout', count: false } }));
      assert.equal(await settle(run.env, CARD, run.restarted(), 'timeout', false), true);
      assert.equal(asides(w).length, 1, saved);
      assert.equal(fs.readFileSync(path.join(w.tmp, asides(w)[0], 'half.txt'), 'utf8'), 'half done');
      assert.match(run.state.history.at(-1)!.detail, /half\.txt is in no commit/);
    } finally { w.done(); }
  }
});

test('settle: work that is in a commit frees the worktree after a restart: pushed, kept off a flagged branch, or without a scanner', async () => {
  const flagged = '#!/bin/bash\nexit 1\n';
  for (const how of ['pushed', 'flagged', 'no scanner'] as const) {
    const w = world();
    try {
      w.worktree();
      w.commit(w.dir, 'old.txt', 'old');
      fs.rmSync(path.join(w.dir, 'old.txt')); // a deletion nobody staged is part of the WIP commit too
      fs.writeFileSync(path.join(w.dir, 'README.md'), 'two\n');
      fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
      if (how === 'flagged') fs.writeFileSync(path.join(w.tmp, 'gitleaks'), flagged);
      const run = runnerFor(w, 'run-1', how === 'no scanner' ? null : undefined);
      assert.equal(await settle(run.env, CARD, run.start(run.record()), 'timeout', false), false);
      run.board.up = true;
      assert.equal(await settle(run.env, CARD, run.restarted(), 'timeout', false), true);
      assert.equal(fs.existsSync(w.dir), false, `${how}: ${run.lines.join(' | ')}`);
      assert.deepEqual(asides(w), [], how);
      const at = how === 'flagged' ? w.g(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/dasks/kept/') : BRANCH;
      assert.equal(w.g(w.repo, 'show', `${at}:half.txt`), 'half done', how);
    } finally { w.done(); }
  }
});

test('settle: a branch is deleted only when git says it has nothing beyond its base', async () => {
  for (const [base, stays] of [[BASE, false], ['origin/gone', true]] as const) {
    const w = world();
    try {
      w.worktree();
      if (stays) w.commit(w.dir, 'a.txt', 'a');
      const run = runnerFor(w);
      run.board.up = true;
      await settle(run.env, CARD, run.start(run.record({ base, saved: '' })), 'timeout', false);
      assert.equal(fs.existsSync(w.dir), false);
      assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`], { cwd: w.repo }).status === 0, stays, base);
    } finally { w.done(); }
  }
});

test('clearWorktree: what no commit has is set aside; what is saved or ignored goes with the worktree; a repo inside keeps it in place', async () => {
  const repoIn = (w: ReturnType<typeof world>, p: string) => { w.g(w.dir, 'init', '-q', p); w.commit(path.join(w.dir, p), 'n.txt', 'nested'); };
  const cases: [string, boolean | 'in place', (w: ReturnType<typeof world>) => void][] = [
    ['nothing changed', false, () => {}],
    ['a file only touched', false, (w) => { fs.utimesSync(path.join(w.dir, 'README.md'), 1, 1); }],
    ['an ignored file', false, (w) => { w.commit(w.dir, '.gitignore', 'out/\n'); fs.mkdirSync(path.join(w.dir, 'out')); fs.writeFileSync(path.join(w.dir, 'out/x'), 'x'); }],
    ['a clone whose commits its remote has', 'in place', (w) => { w.g(w.dir, 'clone', '-q', w.bare, 'dep'); w.g(w.dir, 'add', 'dep'); w.g(w.dir, ...id, 'commit', '-qm', 'dep'); }],
    ['an ignored file added on purpose', true, (w) => { w.commit(w.dir, '.gitignore', 'out/\n'); fs.mkdirSync(path.join(w.dir, 'out')); fs.writeFileSync(path.join(w.dir, 'out/x'), 'x'); w.g(w.dir, 'add', '-f', 'out/x'); }],
    ['a change hidden from git status', true, (w) => { w.g(w.dir, 'update-index', '--assume-unchanged', 'README.md'); fs.writeFileSync(path.join(w.dir, 'README.md'), 'two\n'); }],
    ['a commit no branch holds', true, (w) => { w.g(w.dir, 'checkout', '-q', '--detach'); w.commit(w.dir, 'a.txt', 'a'); }],
    ['a repo inside, committed as a pointer only', 'in place', (w) => { repoIn(w, 'dep'); w.g(w.dir, 'add', 'dep'); w.g(w.dir, ...id, 'commit', '-qm', 'dep'); }],
    ['a worktree git no longer knows', true, (w) => { fs.rmSync(path.join(w.repo, '.git/worktrees'), { recursive: true }); }],
  ];
  for (const [name, keeps, change] of cases) {
    const w = world();
    try {
      w.worktree();
      change(w);
      const note = await clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' });
      assert.equal(fs.existsSync(w.dir), keeps === 'in place', `${name}: ${note}`);
      assert.equal(asides(w).length, keeps === true ? 1 : 0, `${name}: ${note}`);
      assert.equal(note !== '', !!keeps, `${name}: ${note}`);
      if (keeps === 'in place') assert.match(note, /the repo at dep\/\.git .*It stays at /, name);
    } finally { w.done(); }
  }
});

// Real case: while a release waits, a different checkout occupies the old worktree path.
test('clearWorktree: a Git refusal to remove another checkout preserves its local commits', async () => {
  const w = world();
  try {
    const tip = w.commit(w.other, 'local.txt', 'only in the replacement checkout');
    const note = await clearWorktree({ repo: w.repo, dir: w.other, card: CARD, machine: 'box' });
    assert.equal(w.g(w.other, 'rev-parse', 'HEAD'), tip);
    assert.match(note, /could not be removed/);
  } finally { w.done(); }
});

test('clearWorktree: a folder inside another repo is not judged by that repo', async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.repo, '.git/info/exclude'), 'wt/\n');
    w.dir = path.join(w.repo, 'wt');
    fs.mkdirSync(w.dir);
    fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done');
    assert.match(await clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' }), /no git worktree/);
    const aside = fs.readdirSync(w.repo).find((n) => n.startsWith('wt.kept-'));
    assert.equal(fs.readFileSync(path.join(w.repo, aside!, 'half.txt'), 'utf8'), 'half done');
  } finally { w.done(); }
});

// Real case: a file was staged, then edited further; the WIP commit has the later text, and only the index the staged one.
const stage = (w: ReturnType<typeof world>, staged: string, onDisk: string) => {
  fs.writeFileSync(path.join(w.dir, 'README.md'), staged);
  w.g(w.dir, 'add', 'README.md');
  fs.writeFileSync(path.join(w.dir, 'README.md'), onDisk);
};
// Two worktrees git will not move: a locked one, and one with a submodule, whose index a prune drops once the folder moved.
const FIXED = {
  '': () => {},
  ' (locked)': (w: ReturnType<typeof world>) => { w.g(w.repo, 'worktree', 'lock', w.dir); },
  ' (with a submodule)': (w: ReturnType<typeof world>) => {
    w.g(w.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', w.bare, 'sub');
    w.g(w.dir, ...id, 'commit', '-qm', 'submodule');
  },
};
for (const [how, fix] of Object.entries(FIXED)) {
  const keptIn = (w: ReturnType<typeof world>) => { assert.equal(asides(w).length, 1); assert.equal(fs.existsSync(w.dir), false); return path.join(w.tmp, asides(w)[0]); };
  test(`staged text the WIP commit does not have stays staged in the worktree set aside${how}`, async () => {
    const w = world();
    try {
      w.worktree();
      fix(w);
      stage(w, 'staged', 'further edits');
      await saveWork(w.input({ gitleaks: null }));
      assert.equal(w.g(w.repo, 'show', `${BRANCH}:README.md`), 'further edits', 'the WIP commit is made as before');
      assert.match(await clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' }), /a staged version of README\.md is in no commit/);
      const aside = keptIn(w);
      w.g(w.repo, 'worktree', 'prune'); // as every later cleanup does
      assert.equal(w.g(aside, 'show', ':README.md'), 'staged');
      assert.equal(fs.readFileSync(path.join(aside, 'README.md'), 'utf8'), 'further edits');
      w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH); // the next run can still take the branch
    } finally { w.done(); }
  });
  test(`settle: a version staged while the release waited is kept, though the file on disk is as committed${how}`, async () => {
    const w = world();
    try {
      w.worktree();
      fix(w);
      const run = runnerFor(w);
      assert.equal(await settle(run.env, CARD, run.start(run.record()), 'timeout', false), false);
      stage(w, 'staged later', 'one\n');
      run.board.up = true;
      assert.equal(await settle(run.env, CARD, run.restarted(), 'timeout', false), true);
      assert.equal(w.g(keptIn(w), 'show', ':README.md'), 'staged later');
    } finally { w.done(); }
  });
  test(`settle: a run that lost its card keeps what it staged${how}`, async () => {
    const w = world();
    try {
      w.worktree();
      fix(w);
      stage(w, 'staged', 'further edits');
      const run = runnerFor(w, 'run-2');
      run.board.up = true;
      assert.equal(await settle(run.env, CARD, run.start(run.record()), 'fenced', false), true);
      assert.equal(w.g(keptIn(w), 'show', ':README.md'), 'staged');
    } finally { w.done(); }
  });
}

const clear = (w: ReturnType<typeof world>) => ({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' });
const locks = (w: ReturnType<typeof world>) => w.g(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('locked'));

// Real case: the Mac restarts during a cleanup; the kept files must be named in the card's note by whichever step comes first.
test('saveWork and keepLocal: a move the runner did not live to end is ended, and the note says where the files are', async () => {
  for (const next of ['saveWork', 'keepLocal'] as const) {
    const w = world();
    try {
      w.worktree();
      stage(w, 'staged', 'further edits');
      const aside = `${w.dir}.kept-1`;
      w.g(w.repo, 'worktree', 'lock', '--reason', 'dasks runner: setting this worktree aside', w.dir);
      fs.renameSync(w.dir, aside);
      const note = next === 'saveWork' ? await saveWork(w.input()) : await keepLocal(w.repo, w.dir, 'box');
      assert.ok(note.includes(`The uncommitted files stay on box at ${aside}.`), note);
      assert.equal(await clearWorktree(clear(w)), '', 'said once');
      assert.deepEqual([w.g(aside, 'show', ':README.md'), locks(w)], ['staged', []]);
      w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    } finally { w.done(); }
  }
});

// Real case: a cleanup stopped right after its lock, and the files were committed or thrown away before the next one.
test('clearWorktree: the lock of a move that never began does not hold a worktree with nothing to keep; a person\'s does', async () => {
  for (const reason of ['dasks runner: setting this worktree aside', 'on a USB disk']) {
    const w = world();
    try {
      w.worktree();
      w.g(w.repo, 'worktree', 'lock', '--reason', reason, w.dir);
      const note = await clearWorktree(clear(w)), person = reason === 'on a USB disk';
      assert.equal(fs.existsSync(w.dir), person, note);
      if (person) { assert.match(note, /could not be removed: .*lock/); assert.deepEqual(locks(w), [`locked ${reason}`]); }
    } finally { w.done(); }
  }
});

test('clearWorktree: a move that fails leaves the worktree on its branch, without a lock', async () => {
  const w = stuckWorld();
  try {
    w.worktree();
    stage(w, 'staged', 'further edits');
    assert.match(await clearWorktree(clear(w)), /could not be set aside .* It stays at /);
    assert.deepEqual([w.g(w.dir, 'symbolic-ref', 'HEAD'), w.g(w.dir, 'show', ':README.md'), locks(w)], [`refs/heads/${BRANCH}`, 'staged', []]);
  } finally { w.done(); }
});

test('clearWorktree: after a WIP commit an index that holds nothing more frees the worktree; a staged file gone from disk does not', async () => {
  const cases: [string, boolean, (w: ReturnType<typeof world>) => void][] = [
    ['nothing staged', false, (w) => { fs.writeFileSync(path.join(w.dir, 'README.md'), 'two\n'); }],
    ['staged as on disk', false, (w) => { stage(w, 'two\n', 'two\n'); fs.writeFileSync(path.join(w.dir, 'new.txt'), 'n'); w.g(w.dir, 'add', 'new.txt'); }],
    ['a staged deletion', false, (w) => { w.g(w.dir, 'rm', '-q', 'README.md'); }],
    ['a file only announced (add -N)', false, (w) => { fs.writeFileSync(path.join(w.dir, 'new.txt'), 'n'); w.g(w.dir, 'add', '-N', 'new.txt'); }],
    ['a staged file gone from disk', true, (w) => { stage(w, 'staged', ''); fs.rmSync(path.join(w.dir, 'README.md')); }],
  ];
  for (const [name, keeps, change] of cases) {
    const w = world();
    try {
      w.worktree();
      change(w);
      const saved = await saveWork(w.input({ gitleaks: null })), note = await clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' });
      assert.match(saved, /WIP commit/, name);
      assert.equal(asides(w).length, keeps ? 1 : 0, `${name}: ${note}`);
      assert.equal(fs.existsSync(w.dir), false, `${name}: ${note}`);
    } finally { w.done(); }
  }
});

/** A card's cleanup in its own process, as a runner that can be killed, with `bin` first on its PATH. */
function cleanupProcess(o: Parameters<typeof clearWorktree>[0], bin: string) {
  const code = `import { clearWorktree } from ${JSON.stringify(path.resolve(import.meta.dirname, '../src/lib/keep-work.ts'))}; console.log(await clearWorktree(${JSON.stringify(o)}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  return { signal: r.signal, out: r.stdout + r.stderr };
}

/** A worktree with a submodule whose last commit was never pushed, and README.md staged as "staged" but saved as "on disk". */
function heldWorld() {
  const w = world();
  w.worktree();
  FIXED[' (with a submodule)'](w);
  const sub = w.commit(path.join(w.dir, 'sub'), 'n.txt', 'only here', 'never pushed');
  stage(w, 'staged', 'on disk');
  const bin = path.join(w.tmp, 'bin'), real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(bin);
  /** `git` as the cleanup sees it: `script` runs first, with the real one as $GIT and the cleanup as $PPID. */
  const wrap = (script: string) => fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nGIT='${real}'\n${script}\nexec "$GIT" "$@"\n`, { mode: 0o755 });
  const cleanup = (card = CARD, dir = w.dir) => cleanupProcess({ repo: w.repo, dir, card, machine: 'box' }, bin);
  const lock = () => /^locked ?(.*)$/m.exec(w.g(w.repo, 'worktree', 'list', '--porcelain'))?.[1];
  const versions = () => {
    assert.equal(asides(w).length, 1, fs.readdirSync(w.tmp).join(', '));
    const at = path.join(w.tmp, asides(w)[0]);
    assert.equal(fs.readFileSync(path.join(at, 'README.md'), 'utf8'), 'on disk');
    assert.equal(w.g(at, 'show', ':README.md'), 'staged');
    return at;
  };
  /** Both versions and the submodule's commit are in the kept folder, and the branch is free at the old path. */
  const isKept = (lockReason?: string) => {
    const at = versions();
    assert.equal(w.g(path.join(at, 'sub'), 'rev-parse', 'HEAD'), sub);
    assert.equal(w.g(path.join(at, 'sub'), 'show', 'HEAD:n.txt'), 'only here');
    assert.equal(lock(), lockReason);
    w.g(w.repo, 'worktree', 'prune');
    assert.equal(w.g(at, 'show', ':README.md'), 'staged');
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
  };
  return { ...w, wrap, cleanup, lock, versions, isKept };
}
const KILL_AT_REPAIR = 'if [ "$1 $2" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi';

// Real case: two cards of one repo end at the same time, and the other one's cleanup prunes while this folder is moved.
test('clearWorktree: a prune by another process between the rename and the repair loses nothing', () => {
  const w = heldWorld();
  try {
    w.wrap('if [ "$1 $2" = "worktree repair" ]; then "$GIT" worktree prune; fi');
    const r = w.cleanup();
    assert.match(r.out, /The uncommitted files stay on box at /);
    w.isKept();
  } finally { w.done(); }
});

// Real case: the Mac restarts during a cleanup, and another card of the repo is cleaned up first.
test('clearWorktree: killed before the repair, only the same card\'s next cleanup finishes the move', () => {
  const w = heldWorld();
  try {
    w.wrap(KILL_AT_REPAIR);
    assert.equal(w.cleanup().signal, 'SIGKILL');
    assert.equal(fs.existsSync(w.dir), false);
    w.wrap('');
    const lock = w.lock(), list = w.g(w.repo, 'worktree', 'list', '--porcelain');
    assert.ok(lock);
    const two = path.join(w.tmp, 'wt-two');
    w.g(w.repo, 'worktree', 'add', '-q', '-b', 'dasks/web.t-two', two, BASE);
    assert.equal(w.cleanup('web.t-two', two).out.trim(), '');
    assert.equal(w.g(w.repo, 'worktree', 'list', '--porcelain'), list, 'the unfinished move is left as it was');
    assert.match(w.cleanup().out, /The uncommitted files stay on box at /);
    w.isKept();
  } finally { w.done(); }
});

// Real case: the Mac restarts during a cleanup, at each other step of the move.
for (const [when, script] of [
  ['after the lock, before the rename', 'if [ "$1 $2" = "worktree lock" ]; then "$GIT" "$@"; kill -9 $PPID; exit 0; fi'],
  ['after the repair, before the branch is free', 'if [ "$1 $2" = "worktree repair" ]; then "$GIT" "$@"; kill -9 $PPID; exit 0; fi'],
  ['before the unlock', 'if [ "$1 $2" = "worktree unlock" ]; then kill -9 $PPID; exit 1; fi'],
] as const) test(`clearWorktree: killed ${when}, the next cleanup finishes the move`, () => {
  const w = heldWorld();
  try {
    w.wrap(script);
    assert.equal(w.cleanup().signal, 'SIGKILL');
    w.wrap('');
    w.cleanup();
    w.isKept();
  } finally { w.done(); }
});

// Real case: a person locked the worktree, and the Mac restarts during its cleanup or does not.
for (const killed of [false, true]) test(`clearWorktree: a person's lock and its reason stay${killed ? ' through a killed cleanup' : ''}`, () => {
  const w = heldWorld();
  try {
    w.g(w.repo, 'worktree', 'lock', '--reason', 'mine, do not touch', w.dir);
    if (killed) { w.wrap(KILL_AT_REPAIR); assert.equal(w.cleanup().signal, 'SIGKILL'); }
    w.wrap('');
    w.cleanup();
    w.isKept('mine, do not touch');
  } finally { w.done(); }
});

// Real case: git cannot write to the repo, so the lock that would protect the move cannot be taken.
test('clearWorktree: without a lock the folder is not moved', () => {
  const w = heldWorld();
  try {
    w.wrap('if [ "$1 $2" = "worktree lock" ]; then echo "lock unavailable" >&2; exit 1; fi');
    const r = w.cleanup();
    assert.match(r.out, /lock unavailable/);
    assert.deepEqual(asides(w), []);
    assert.equal(w.g(w.dir, 'show', ':README.md'), 'staged');
    assert.equal(fs.readFileSync(path.join(w.dir, 'README.md'), 'utf8'), 'on disk');
  } finally { w.done(); }
});

// Real case: a folder kept as a plain folder names the git side that the card's next worktree got under the same name.
test('clearWorktree: a plain folder kept earlier does not take over the git side of the card\'s new worktree', async () => {
  const w = world();
  try {
    w.worktree();
    fs.writeFileSync(path.join(w.dir, 'old.txt'), 'old');
    fs.rmSync(path.join(w.repo, '.git/worktrees'), { recursive: true });
    const clear = () => clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' });
    assert.match(await clear(), /as a plain folder/);
    const plain = asides(w)[0];
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    stage(w, 'staged', 'on disk');
    await clear();
    const at = path.join(w.tmp, asides(w).find((n) => n !== plain)!);
    assert.equal(w.g(at, 'show', ':README.md'), 'staged');
    assert.equal(fs.readFileSync(path.join(w.tmp, plain, 'old.txt'), 'utf8'), 'old');
    w.g(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
  } finally { w.done(); }
});

// Real case: two cards of one repo end at the same time. A repo-wide prune that looked at this card before it was locked
// deletes its git side once its folder moves, so another card's cleanup, or a spec run's, may only touch its own worktree.
test('a cleanup never touches the git side of another card whose folder is away, locked or not; its own it clears', async () => {
  const w = heldWorld();
  try {
    const aside = `${w.dir}.kept-1`, two = path.join(w.tmp, 'wt-two'), three = path.join(w.tmp, 'wt-three'), view = path.join(w.tmp, 'view');
    for (const [dir, branch] of [[two, 'two'], [three, 'three']]) w.g(w.repo, 'worktree', 'add', '-q', '-b', branch, dir, BASE);
    w.g(w.repo, 'worktree', 'add', '-q', '--detach', view, BASE);
    fs.writeFileSync(path.join(w.g(view, 'rev-parse', '--absolute-git-dir'), 'dasks-view'), `${fs.realpathSync(view)}\n`); // as openRepoView marks one
    fs.renameSync(w.dir, aside);
    fs.rmSync(three, { recursive: true }); // its folder is gone, git still lists it
    for (const dir of [two, three]) assert.equal(await clearWorktree({ repo: w.repo, dir, card: 'web.t-two', machine: 'box' }), '');
    await closeRepoView(w.repo, view);
    assert.equal(w.g(aside, 'show', ':README.md'), 'staged');
    assert.equal(w.g(w.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 2, 'the checkout and the moved one');
    w.g(w.repo, 'worktree', 'add', '-q', three, 'three');
    fs.renameSync(aside, w.dir);
    w.wrap('');
    w.cleanup();
    w.isKept();
  } finally { w.done(); }
});

// Real case: a developer commits in a submodule and in the project, looks at the version before, and the card ends there.
test('clearWorktree: a submodule commit that only a commit of the project names is kept, with or without a reflog', async () => {
  for (const reflog of [true, false]) {
    const w = world();
    try {
      w.worktree();
      FIXED[' (with a submodule)'](w);
      const sub = path.join(w.dir, 'sub');
      w.g(sub, 'checkout', '-q', '--detach');
      const local = w.commit(sub, 'n.txt', 'only here');
      w.commit(w.dir, 'a.txt', 'a', 'uses the submodule commit');
      w.g(w.dir, 'checkout', '-q', '--detach', 'HEAD~1');
      w.g(w.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update');
      assert.equal(w.g(w.dir, 'status', '--porcelain'), '');
      if (!reflog) fs.rmSync(path.join(w.g(sub, 'rev-parse', '--absolute-git-dir'), 'logs'), { recursive: true });
      assert.match(await clearWorktree(clear(w)), /local submodule commits in modules\/sub/);
      const at = path.join(w.tmp, asides(w)[0]);
      assert.equal(w.g(w.repo, 'rev-parse', `${BRANCH}:sub`), local);
      w.g(path.join(at, 'sub'), 'checkout', '-q', '--detach', local); // `submodule update` would ask the remote for it
      assert.equal(fs.readFileSync(path.join(at, 'sub/n.txt'), 'utf8'), 'only here');
    } finally { w.done(); }
  }
});

// Real case: a person moves the card's folder to a bigger disk and leaves a link in its place.
test('cleanup and save leave a worktree alone that a link in the card\'s place leads to', async () => {
  const w = world();
  try {
    w.worktree();
    const real = path.join(w.tmp, 'elsewhere');
    w.g(w.repo, 'worktree', 'move', w.dir, real);
    fs.symlinkSync(real, w.dir);
    for (const staged of [false, true]) {
      if (staged) stage({ ...w, dir: real }, 'staged', 'on disk');
      for (const note of [await saveWork(w.input()), await keepLocal(w.repo, w.dir, 'box'), await clearWorktree(clear(w))]) assert.match(note, /is a symbolic link/);
      assert.equal(w.g(real, 'symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`);
    }
    assert.equal(w.g(real, 'show', ':README.md'), 'staged');
    assert.deepEqual(asides(w), []);
  } finally { w.done(); }
});

// Real case: the Mac restarts during a cleanup, and git cannot repair the worktree when the runner comes back.
test('e2e: no build starts while an unfinished move cannot be finished; the next look with a working repair goes on', async () => {
  const w = await runnerWorld();
  const trees = path.join(w.home, '.dasks/worktrees'), dir = path.join(trees, w.card);
  const wrap = (script: string) => fs.writeFileSync(path.join(w.fake, 'git'), `#!/bin/sh\nPATH="\${PATH#*:}"\n${script}\nexec git "$@"\n`, { mode: 0o755 });
  const kept = () => { const names = fs.readdirSync(trees).filter((n) => n.startsWith(`${w.card}.kept-`)); assert.equal(names.length, 1); return path.join(trees, names[0]); };
  const hasBoth = () => { assert.equal(fs.readFileSync(path.join(kept(), 'half.txt'), 'utf8'), 'on disk'); assert.equal(w.g(kept(), 'show', ':half.txt'), 'staged'); };
  const listed = () => w.g(w.proj, 'worktree', 'list', '--porcelain');
  try {
    fs.mkdirSync(trees, { recursive: true });
    w.g(w.proj, 'worktree', 'add', '-q', '-b', `dasks/${w.card}`, dir, 'origin/main');
    w.g(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', w.bare, 'sub');
    w.g(dir, ...id, 'commit', '-qm', 'submodule');
    fs.writeFileSync(path.join(dir, 'half.txt'), 'staged');
    w.g(dir, 'add', 'half.txt');
    fs.writeFileSync(path.join(dir, 'half.txt'), 'on disk');
    wrap(KILL_AT_REPAIR);
    const died = cleanupProcess({ repo: w.proj, dir, card: w.card, machine: 'box' }, w.fake);
    assert.equal(died.signal, 'SIGKILL', died.out);

    wrap('if [ "$1 $2" = "worktree repair" ]; then echo "repair unavailable" >&2; exit 1; fi');
    const stopped = await w.runner('--once');
    assert.equal((await w.get()).status, 'todo', stopped.out);
    assert.match(stopped.out, /repair unavailable/);
    assert.ok(stopped.out.includes(path.basename(kept())), 'the log says where the files are');
    assert.equal(w.read('claude.args'), '', 'no agent ran');
    hasBoth();
    assert.match(listed(), /^locked /m);

    wrap('');
    const next = await w.runner('--once');
    assert.equal((await w.get()).status, 'review', next.out);
    hasBoth();
    assert.doesNotMatch(listed(), /^locked/m);
    assert.equal(w.g(path.join(kept(), 'sub'), 'rev-parse', 'HEAD'), w.g(kept(), 'rev-parse', 'HEAD:sub'));
  } finally { await w.stop(); }
});
