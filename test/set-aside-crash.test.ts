// A card's worktree that is set aside loses nothing while others prune, or when the runner ends at any step. Only the public
// functions of src/lib/keep-work.ts and real git are used, so it holds for any way of doing the move. A `git` first on PATH
// acts at one git call and then runs the real one; the cleanup that is killed runs in a process of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { world as runnerWorld } from './runner-rig.ts';

const CARD = 'web.t-one', BRANCH = `dasks/${CARD}`, KEEP_WORK = path.resolve(import.meta.dirname, '../src/lib/keep-work.ts');
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...a: string[]) => execFileSync(REAL_GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

/** A repo with the worktree of a card: one version of README.md staged, another on disk, and a commit in its submodule that
 *  was never pushed. */
function world() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-aside-')));
  const bare = path.join(tmp, 'remote.git'), repo = path.join(tmp, 'repo'), trees = path.join(tmp, 'trees'), dir = path.join(trees, CARD);
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'clone', '-q', bare, repo);
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(trees);
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, dir, 'origin/main');
  git(dir, 'submodule', '--quiet', 'add', bare, 'sub'); git(dir, 'commit', '-qm', 'submodule');
  fs.writeFileSync(path.join(dir, 'sub/n.txt'), 'n'); git(path.join(dir, 'sub'), 'add', '-A'); git(path.join(dir, 'sub'), 'commit', '-qm', 'never pushed');
  const subTip = git(path.join(dir, 'sub'), 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'README.md'), 'staged'); git(dir, 'add', 'README.md'); fs.writeFileSync(path.join(dir, 'README.md'), 'on disk');
  return { tmp, repo, trees, dir, subTip, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}
type World = ReturnType<typeof world>;
const kept = (w: World) => fs.readdirSync(w.trees).filter((n) => n.startsWith(`${CARD}.kept-`)).map((n) => path.join(w.trees, n));
/** The lock lines git lists: a runner's own must be gone after a cleanup. */
const locks = (w: World) => git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('locked'));

/** One cleanup of a card in its own process. `at`: bash that runs before each git call ($GIT real git, $REPO, $CALL its
 *  first two words); it may kill the runner ($PPID). */
function cleanup(w: World, at = '', dir = w.dir, card = CARD) {
  const bin = fs.mkdtempSync(path.join(w.tmp, 'bin-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\nGIT="${REAL_GIT}"; REPO="${w.repo}"; CALL="$1 $2"\n${at}\nexec "$GIT" "$@"\n`, { mode: 0o755 });
  const o = JSON.stringify({ repo: w.repo, dir, card, machine: 'box' });
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `const k = await import(${JSON.stringify(KEEP_WORK)}); process.stdout.write(await k.clearWorktree(${o}));`],
    { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 60_000 });
  return { signal: r.signal, note: r.stdout, err: r.stderr };
}
// Real case: deinit removes the files but the worktree still holds a submodule branch that has never left this Mac.
test('a deinitialized submodule keeps its local-only branch even when the parent looks clean', () => {
  const w = world();
  try {
    git(w.dir, 'restore', '--staged', '--worktree', 'README.md');
    const sub = path.join(w.dir, 'sub'), side = git(sub, 'rev-parse', '--absolute-git-dir');
    git(sub, 'checkout', '-q', '--detach', 'origin/main');
    git(w.dir, 'submodule', 'deinit', '--all');
    assert.equal(git(w.dir, 'status', '--porcelain'), '');
    assert.equal(git(side, 'rev-parse', 'main'), w.subTip);
    const result = cleanup(w);
    git(w.repo, 'worktree', 'prune');
    const now = path.join(git(kept(w)[0], 'rev-parse', '--absolute-git-dir'), 'modules/sub'); // the move gives it a new name
    assert.equal(git(now, 'rev-parse', 'main'), w.subTip);
    assert.ok(result.note.includes(kept(w)[0]));
  } finally { w.done(); }
});

const died = (r: ReturnType<typeof cleanup>) => assert.equal(r.signal, 'SIGKILL', `the runner was to end there: ${r.note} ${r.err}`);
/** Both versions, the submodule's commit and the branch are all there, whoever prunes. */
function allThere(w: World, lock: string[] = []) {
  git(w.repo, 'worktree', 'prune');
  assert.equal(kept(w).length, 1, 'one kept folder');
  const [at] = kept(w);
  assert.equal(fs.existsSync(w.dir), false, 'the old path is free');
  assert.deepEqual([git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], ['staged', 'on disk']);
  assert.equal(git(path.join(at, 'sub'), 'rev-parse', 'HEAD'), w.subTip);
  assert.equal(git(path.join(at, 'sub'), 'log', '-1', '--format=%s'), 'never pushed');
  assert.deepEqual(locks(w), lock);
  git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
}
const PRUNE = '"$GIT" -C "$REPO" worktree prune';

// Real case: two cards of one repo end at the same time, and the other one's cleanup ends with a prune.
test('a prune between the move of the folder and its repair drops nothing', () => {
  const w = world();
  try {
    const r = cleanup(w, `if [ "$CALL" = "worktree repair" ]; then ${PRUNE}; fi`);
    assert.ok(r.note.includes(kept(w)[0]), `the note says where: ${r.note}${r.err}`);
    allThere(w);
  } finally { w.done(); }
});

// Real case: the same, at every git call of the cleanup.
test('a prune before every git call of the cleanup drops nothing', () => {
  const w = world();
  try { const r = cleanup(w, PRUNE); assert.equal(r.err, ''); allThere(w); } finally { w.done(); }
});

// Real case: the Mac restarts during a cleanup, and another card of the repo is cleaned up before this one.
test('the runner ends before the repair: another card\'s cleanup leaves the move alone, this card\'s next one ends it', () => {
  const w = world();
  try {
    died(cleanup(w, 'if [ "$CALL" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi'));
    const [at] = kept(w), before = locks(w), two = path.join(w.trees, 'web.t-two');
    assert.equal(before.length, 1, 'protected while nobody looks');
    git(w.repo, 'worktree', 'add', '-q', '-b', 'dasks/web.t-two', two, 'origin/main');
    assert.equal(cleanup(w, '', two, 'web.t-two').note, '');
    assert.equal(fs.existsSync(two), false);
    assert.deepEqual([locks(w), kept(w)], [before, [at]]);
    assert.ok(git(w.repo, 'worktree', 'list', '--porcelain').includes(`worktree ${w.dir}\n`), 'still as the runner left it');
    assert.ok(cleanup(w).note.includes(at), 'the note says where');
    allThere(w);
  } finally { w.done(); }
});

// Real case: the Mac restarts during a cleanup, right after a git call was done.
for (const [when, call] of [['after the lock, before the folder moves', 'worktree lock'], ['after the repair, before the lock is off', 'worktree repair']] as const)
  test(`the runner ends ${when}: the card's next cleanup ends the move`, () => {
    const w = world();
    try {
      died(cleanup(w, `if [ "$CALL" = "${call}" ]; then "$GIT" "$@"; kill -9 $PPID; exit 1; fi`));
      git(w.repo, 'worktree', 'prune');
      cleanup(w);
      allThere(w);
    } finally { w.done(); }
  });

// Real case: the Mac restarts during a cleanup, at a step nobody thought of. Every git call that changes something is tried.
test('the runner ends before or after any git call that writes: the next cleanup loses nothing', () => {
  const probe = world(), log = path.join(probe.tmp, 'calls');
  let writes: number;
  const WRITES = '[[ "$CALL" =~ ^(worktree|update-ref|symbolic-ref|checkout|switch) && "$CALL" != "worktree list" ]]';
  const nth = (n: number, act: string) => `if ${WRITES}; then N=$(cat "$REPO/../n" 2>/dev/null || echo 0); N=$((N+1)); echo $N > "$REPO/../n"; if [ $N = ${n} ]; then ${act}; kill -9 $PPID; exit 1; fi; fi`;
  try {
    cleanup(probe, `if ${WRITES}; then echo x >> "${log}"; fi`);
    writes = fs.readFileSync(log, 'utf8').trim().split('\n').length;
    assert.ok(writes >= 2);
  } finally { probe.done(); }
  for (let n = 1; n <= writes; n++) for (const act of [':', '"$GIT" "$@"']) {
    const w = world();
    try {
      died(cleanup(w, nth(n, act)));
      git(w.repo, 'worktree', 'prune');
      const next = cleanup(w);
      assert.equal(next.err, '', `write ${n} ${act}`);
      allThere(w);
    } finally { w.done(); }
  }
});

// Real case: two cards of one repo end at the same time, and a person locked the worktree (it is on a disk that is not always there).
test('a person\'s lock stays, with its reason, also when the runner ends before the repair', () => {
  for (const stop of [false, true]) {
    const w = world();
    try {
      git(w.repo, 'worktree', 'lock', '--reason', 'on a USB disk', w.dir);
      if (stop) died(cleanup(w, 'if [ "$CALL" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi'));
      cleanup(w);
      allThere(w, ['locked on a USB disk']);
    } finally { w.done(); }
  }
});

// Real case: the Mac restarts during a cleanup, and git cannot repair the worktree at the next start.
test('a repair that fails after a restart: nothing is pruned or removed, the note says where; a later cleanup ends the move', () => {
  const w = world();
  try {
    died(cleanup(w, 'if [ "$CALL" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi'));
    const [at] = kept(w), side = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(at, '.git'), 'utf8'))![1];
    for (let i = 0; i < 2; i++) {
      const r = cleanup(w, 'if [ "$CALL" = "worktree repair" ]; then echo "repair unavailable" >&2; exit 1; fi');
      assert.ok(r.note.includes(at), `it says where the files are: ${r.note}`);
      assert.ok(fs.existsSync(path.join(path.resolve(at, side), 'index')), 'the git side is there');
      assert.deepEqual([kept(w), locks(w).length, fs.existsSync(w.dir)], [[at], 1, false]);
    }
    cleanup(w);
    allThere(w);
  } finally { w.done(); }
});

// Real case: git refuses the repair while the runner lives; the folder goes back, or something took its place meanwhile.
test('a repair that is refused: the folder goes back whole; when it cannot, it stays protected where it is until a later cleanup', () => {
  const w = world();
  try {
    cleanup(w, 'if [ "$CALL" = "worktree repair" ]; then echo "repair unavailable" >&2; exit 1; fi');
    git(w.repo, 'worktree', 'prune');
    assert.deepEqual([kept(w), locks(w), git(w.dir, 'symbolic-ref', 'HEAD')], [[], [], `refs/heads/${BRANCH}`]);
    assert.deepEqual([git(w.dir, 'show', ':README.md'), fs.readFileSync(path.join(w.dir, 'README.md'), 'utf8'), git(path.join(w.dir, 'sub'), 'rev-parse', 'HEAD')], ['staged', 'on disk', w.subTip]);

    const r = cleanup(w, `if [ "$CALL" = "worktree repair" ]; then mkdir -p "${w.dir}/in-the-way"; echo "repair unavailable" >&2; exit 1; fi`);
    assert.ok(r.note.includes(kept(w)[0]), `it says where: ${r.note}`);
    git(w.repo, 'worktree', 'prune');
    assert.equal(locks(w).length, 1);
    fs.rmSync(w.dir, { recursive: true });
    cleanup(w);
    allThere(w);
  } finally { w.done(); }
});

test('e2e: a runner that starts after such an end builds nothing while the repair fails, and goes on once it works', async () => {
  const w = await runnerWorld(), trees = path.join(w.home, '.dasks/worktrees'), dir = path.join(trees, w.card), branch = `dasks/${w.card}`;
  const fakeGit = path.join(w.fake, 'git');
  try {
    fs.mkdirSync(trees, { recursive: true });
    fs.writeFileSync(path.join(trees, '.metadata_never_index'), '');
    w.g(w.proj, 'worktree', 'add', '-q', '-b', branch, dir, 'origin/main');
    fs.writeFileSync(path.join(dir, 'half.txt'), 'staged version'); w.g(dir, 'add', 'half.txt'); fs.writeFileSync(path.join(dir, 'half.txt'), 'half done');
    // The end of the runner, by the cleanup itself: a submodule makes git refuse its own move.
    w.g(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', w.bare, 'sub');
    const bin = path.join(w.tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\nif [ "$1 $2" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
    const o = JSON.stringify({ repo: w.proj, dir, card: w.card, machine: 'testbox' });
    const end = spawnSync(process.execPath, ['--input-type=module', '-e', `const k = await import(${JSON.stringify(KEEP_WORK)}); await k.clearWorktree(${o});`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(end.signal, 'SIGKILL', end.stderr);
    const at = path.join(trees, fs.readdirSync(trees).find((n) => n.startsWith(`${w.card}.kept-`))!);

    fs.writeFileSync(fakeGit, `#!/bin/sh\nif [ "$1 $2" = "worktree repair" ]; then echo "repair unavailable" >&2; exit 1; fi\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
    const stopped = await w.runner('--once');
    assert.equal(w.read('claude.args'), '', `no agent ran: ${stopped.out}`);
    assert.equal((await w.get()).status, 'todo', stopped.out);
    assert.ok(stopped.out.includes(at), `the log says where: ${stopped.out}`);
    assert.equal(fs.readFileSync(path.join(at, 'half.txt'), 'utf8'), 'half done');

    fs.rmSync(fakeGit);
    const next = await w.runner('--once');
    assert.equal((await w.get()).status, 'review', next.out);
    assert.deepEqual([w.g(at, 'show', ':half.txt'), fs.readFileSync(path.join(at, 'half.txt'), 'utf8')], ['staged version', 'half done']);
    assert.doesNotMatch(w.g(w.proj, 'worktree', 'list', '--porcelain'), /^locked/m);
  } finally { await w.stop(); }
});
