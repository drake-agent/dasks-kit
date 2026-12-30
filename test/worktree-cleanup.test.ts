// What the cleanup of one worktree may touch: only that one (never `git worktree prune`), and never a commit that only a repo
// inside it has. Real git, and only the public functions of src/lib/keep-work.ts and src/lib/spec-flow.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { addWorktree, clearWorktree } from '../src/lib/keep-work.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';

const ROOT = path.resolve(import.meta.dirname, '..'), CARD = 'web.t-one', BRANCH = `dasks/${CARD}`;
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...a: string[]) => execFileSync(REAL_GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

function world() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-cleanup-')));
  const bare = path.join(tmp, 'remote.git'), repo = path.join(tmp, 'repo'), trees = path.join(tmp, 'trees'), dir = path.join(trees, CARD);
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'clone', '-q', bare, repo);
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(trees);
  const add = (at: string, branch: string) => git(repo, 'worktree', 'add', '-q', '-b', branch, at, 'origin/main');
  const stage = (at: string) => { fs.writeFileSync(path.join(at, 'README.md'), 'staged'); git(at, 'add', 'README.md'); fs.writeFileSync(path.join(at, 'README.md'), 'on disk'); };
  return { tmp, bare, repo, trees, dir, add, stage, clear: () => clearWorktree({ repo, dir, card: CARD, machine: 'box' }), done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}
type World = ReturnType<typeof world>;
const kept = (w: World) => fs.readdirSync(w.trees).filter((n) => n.startsWith(`${CARD}.kept-`)).map((n) => path.join(w.trees, n));
const known = (w: World) => git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).slice(1);

// ---------- R1: one worktree at a time ----------

/** A cleanup in its own process (as another runner is), with a `git` first on PATH that runs `at` before the real one. */
function process_(w: World, js: string, at: string) {
  const bin = fs.mkdtempSync(path.join(w.tmp, 'bin-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\nGIT="${REAL_GIT}"; T="${w.tmp}"; SIDES="${w.repo}/.git/worktrees"; CALL="$1 $2"\nwaitFor() { for i in $(seq 1 600); do [ -e "$1" ] && return; sleep 0.05; done; }\n${at}\nexec "$GIT" "$@"\n`, { mode: 0o755 });
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', js], { cwd: ROOT, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; });
  return { p, ended: once(p, 'close').then(() => out) };
}
const clearJs = (w: World, dir: string, card: string) => `const k = await import('./src/lib/keep-work.ts'); process.stdout.write(await k.clearWorktree(${JSON.stringify({ repo: w.repo, dir, card, machine: 'box' })}));`;
/** `git worktree prune` as git does it (builtin/worktree.c): it looks for each lock first, and at the folder later. Here the
 *  other runner's move falls in between: it is told to go on once this one looked, and has renamed its folder when this
 *  one looks again. */
const SLOW_PRUNE = `if [ "$CALL" = "worktree prune" ]; then
  FREE=(); for s in "$SIDES"/*; do [ -e "$s/locked" ] || FREE+=("$s"); done
  touch "$T/looked"; waitFor "$T/renamed"
  for s in "\${FREE[@]}"; do [ -f "$s/gitdir" ] && [ ! -e "$(cat "$s/gitdir")" ] && rm -rf "$s"; done
  touch "$T/pruned"; exit 0
fi`;

for (const other of ['another card', 'a spec view'] as const)
  // Real case: two runners share a repo; one ends a card (or a spec run) in the same moment as the other sets its worktree aside.
  test(`a cleanup of ${other} that began before a worktree is set aside does not take its git side`, async () => {
    const w = world(), two = path.join(w.trees, 'web.t-two');
    try {
      w.add(w.dir, BRANCH); w.stage(w.dir);
      if (other === 'another card') w.add(two, 'dasks/web.t-two'); else git(w.repo, 'worktree', 'add', '-q', '--detach', two, 'origin/main');
      const b = process_(w, other === 'another card' ? clearJs(w, two, 'web.t-two') : `const s = await import('./src/lib/spec-flow.ts'); s.closeRepoView(${JSON.stringify(w.repo)}, ${JSON.stringify(two)});`, SLOW_PRUNE);
      const looked = path.join(w.tmp, 'looked');
      while (!fs.existsSync(looked) && b.p.exitCode === null) await new Promise((r) => setTimeout(r, 20));
      const sweeps = fs.existsSync(looked);
      const a = process_(w, clearJs(w, w.dir, CARD), `if [ "$CALL" = "worktree repair" ]; then touch "$T/renamed"; ${sweeps ? 'waitFor "$T/pruned"; ' : ''}fi`);
      const note = await a.ended;
      fs.writeFileSync(path.join(w.tmp, 'renamed'), '');
      await b.ended;
      assert.equal(fs.existsSync(two), false);
      const at = kept(w)[0] ?? w.dir;
      assert.equal(git(at, 'show', ':README.md'), 'staged', note);
      assert.ok(note.includes(kept(w)[0]), note);
      assert.deepEqual(known(w), kept(w));
    } finally { w.done(); }
  });

// Real case: after moving the runner's home, someone reused the old checkout path for ordinary files.
test('a registered path reused as a plain folder is not a lost worktree to remove', async () => {
  const w = world(), old = path.join(w.tmp, 'old-home', CARD);
  try {
    w.add(old, BRANCH);
    fs.rmSync(old, { recursive: true });
    fs.mkdirSync(old);
    const file = path.join(old, 'unrelated.txt');
    fs.writeFileSync(file, 'keep');
    const note = await w.clear();
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
    assert.ok(note.includes(old), note);
  } finally { w.done(); }
});

// Real case: a person, or an older runner, runs `git worktree prune` in the same moment. It looks for each lock, then at the
// folder: here it looked for the lock before the runner had one, and at the folder when that has moved.
test('a prune of somebody else that looked for the lock too early takes nothing of a worktree set aside', async () => {
  for (const submodule of [false, true]) {
    const w = world();
    try {
      w.add(w.dir, BRANCH);
      let sha = '';
      if (submodule) {
        git(w.dir, 'submodule', '--quiet', 'add', w.bare, 'libs/sub'); git(w.dir, 'commit', '-qm', 'submodule');
        const sub = path.join(w.dir, 'libs/sub');
        fs.writeFileSync(path.join(sub, 'n.txt'), 'n'); git(sub, 'add', '-A'); git(sub, 'commit', '-qm', 'never pushed'); sha = git(sub, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(sub, 'README.md'), 'staged in sub'); git(sub, 'add', 'README.md');
        fs.writeFileSync(path.join(w.dir, 'libs/.sub.dasks-link'), 'unrelated work');
      }
      w.stage(w.dir);
      const free = `"$T/free"`;
      const a = process_(w, clearJs(w, w.dir, CARD), `if [ "$CALL" = "worktree lock" ]; then for s in "$SIDES"/*; do [ -e "$s/locked" ] || echo "$s" >> ${free}; done; fi
if [ "$CALL" = "worktree repair" ]; then while read -r s; do [ -f "$s/gitdir" ] && [ -e "$(cat "$s/gitdir")" ] || rm -rf "$s"; done < ${free}; "$GIT" -C "$T/repo" worktree prune; touch "$T/swept"; fi`);
      const note = await a.ended, [at] = kept(w);
      assert.ok(fs.existsSync(path.join(w.tmp, 'swept')), note);
      assert.ok(note.includes(at), note);
      git(w.repo, 'worktree', 'prune');
      assert.deepEqual([git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], ['staged', 'on disk']);
      if (submodule) {
        assert.equal(fs.readFileSync(path.join(at, 'libs/.sub.dasks-link'), 'utf8'), 'unrelated work');
        const sub = path.join(at, 'libs/sub');
        assert.deepEqual([git(sub, 'rev-parse', 'HEAD'), git(sub, 'show', ':README.md'), git(sub, 'rev-parse', '--show-toplevel')], [sha, 'staged in sub', sub]);
      }
      assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
      assert.equal(await w.clear(), '');
      assert.equal(git(at, 'show', ':README.md'), 'staged', 'the next worktree of the card shares nothing with it');
    } finally { w.done(); }
  }
});

// Real case: the Mac restarts between two steps of the move that are no git call: the git side has its new name, and the
// folder does not know it yet, or its submodules do not.
test('a move stopped right after the git side got its new name is taken up again, with nothing lost', async () => {
  for (const step of ['side renamed', 'folder linked', 'folder linked and moved']) for (const reason of ['dasks runner: setting this worktree aside', 'on a USB disk']) {
    const w = world(), sides = path.join(w.repo, '.git/worktrees'), told = `${step}, ${reason}`;
    try {
      w.add(w.dir, BRANCH);
      git(w.dir, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.dir, 'commit', '-qm', 'submodule');
      const sub = path.join(w.dir, 'sub');
      fs.writeFileSync(path.join(sub, 'n.txt'), 'n'); git(sub, 'add', '-A'); git(sub, 'commit', '-qm', 'never pushed');
      const sha = git(sub, 'rev-parse', 'HEAD');
      w.stage(w.dir);
      git(w.repo, 'worktree', 'lock', '--reason', reason, w.dir);
      const [id] = fs.readdirSync(sides), side = path.join(sides, `${id}.kept-1`);
      fs.renameSync(path.join(sides, id), side);
      if (step !== 'side renamed') fs.writeFileSync(path.join(w.dir, '.git'), `gitdir: ${side}\n`);
      if (step === 'folder linked and moved') fs.renameSync(w.dir, `${w.dir}.kept-1`);
      git(w.repo, 'worktree', 'prune');
      const note = await w.clear();
      assert.equal(kept(w).length, 1, `${told}: ${note}`);
      const [at] = kept(w);
      git(w.repo, 'worktree', 'prune');
      assert.deepEqual([git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8'), git(path.join(at, 'sub'), 'rev-parse', 'HEAD')], ['staged', 'on disk', sha], told);
      assert.ok(note.includes(at), `${told}: ${note}`);
      assert.deepEqual(git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('locked')), reason === 'on a USB disk' ? [`locked ${reason}`] : [], told);
      assert.deepEqual(fs.readdirSync(w.trees).filter((n) => n.includes('dasks-link')), []);
      if (step !== 'folder linked and moved') git(w.repo, 'worktree', 'add', '-q', '--force', w.dir, BRANCH);
    } finally { w.done(); }
  }
});

test('the git side cannot get its new name: nothing moved, nothing lost, no lock left, and a later cleanup keeps it', async () => {
  const w = world(), sides = path.join(w.repo, '.git/worktrees');
  try {
    w.add(w.dir, BRANCH); w.stage(w.dir);
    // After the lock the folder of the sides takes no change: neither the rename nor taking the lock off again needs more.
    const a = process_(w, clearJs(w, w.dir, CARD), 'if [ "$CALL" = "symbolic-ref -q" ]; then chmod 500 "$SIDES"; fi');
    const note = await a.ended;
    fs.chmodSync(sides, 0o700);
    assert.match(note, /could not be set aside .* It stays at /);
    assert.deepEqual([kept(w), git(w.dir, 'show', ':README.md'), git(w.dir, 'symbolic-ref', 'HEAD')], [[], 'staged', `refs/heads/${BRANCH}`]);
    assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
    await w.clear();
    assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged');
  } finally { w.done(); }
});

// Real case: somebody deleted worktree folders by hand (a full disk); each card's next run needs its own path and branch.
test('a lost worktree is forgotten by its own card only, wherever it was, and the card can have a new one', async () => {
  const w = world(), two = path.join(w.trees, 'web.t-two'), old = path.join(w.tmp, 'old-home', CARD);
  try {
    w.add(w.dir, BRANCH); w.add(two, 'dasks/web.t-two');
    for (const d of [w.dir, two]) fs.rmSync(d, { recursive: true });
    assert.equal(await w.clear(), '');
    assert.deepEqual(known(w), [two], 'another card\'s is its own business');
    git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    assert.equal(await w.clear(), '');
    assert.deepEqual([known(w), fs.existsSync(w.dir)], [[two], false]);
    git(w.repo, 'worktree', 'add', '-q', old, BRANCH); // the runner's folder was elsewhere then
    fs.rmSync(old, { recursive: true });
    assert.equal(await w.clear(), '');
    git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    assert.deepEqual(kept(w), []);
  } finally { w.done(); }
});

test('a lost worktree: what only its git side has is kept; a person\'s lock keeps it known', async () => {
  const cases: [string, RegExp, (w: World) => void, (w: World, at: string) => void][] = [
    ['a staged file', /a staged version of README\.md is in no commit/, (w) => w.stage(w.dir), (_w, at) => assert.equal(git(at, 'show', ':README.md'), 'staged')],
    ['a submodule commit', /local submodule commits in modules\/sub/, (w) => {
      git(w.dir, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.dir, 'commit', '-qm', 'submodule');
      fs.writeFileSync(path.join(w.dir, 'sub/n.txt'), 'n'); git(path.join(w.dir, 'sub'), 'add', '-A'); git(path.join(w.dir, 'sub'), 'commit', '-qm', 'never pushed');
    }, (w, at) => { git(at, 'checkout', '-q', '-f', '--', '.'); git(at, 'submodule', '--quiet', 'update', '--init', '--no-fetch'); assert.match(git(path.join(at, 'sub'), 'log', '--all', '--format=%s'), /never pushed/); void w; }],
    ['a commit on no branch', /no branch holds its last commit/, (w) => { git(w.dir, 'checkout', '-q', '--detach'); git(w.dir, 'commit', '-q', '--allow-empty', '-m', 'mine'); }, (_w, at) => assert.equal(git(at, 'log', '-1', '--format=%s'), 'mine')],
  ];
  for (const [what, says, make, check] of cases) {
    const w = world();
    try {
      w.add(w.dir, BRANCH); make(w);
      fs.rmSync(w.dir, { recursive: true });
      const note = await w.clear();
      assert.match(note, says, what);
      assert.equal(kept(w).length, 1, `${what}: ${note}`);
      assert.ok(note.includes(kept(w)[0]), note);
      check(w, kept(w)[0]);
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
      assert.equal(await w.clear(), '', 'said once');
      assert.equal(kept(w).length, 1);
    } finally { w.done(); }
  }
  const w = world();
  try {
    w.add(w.dir, BRANCH);
    w.stage(w.dir);
    git(w.repo, 'worktree', 'lock', '--reason', 'on a USB disk', w.dir);
    fs.rmSync(w.dir, { recursive: true });
    assert.match(await w.clear(), /git does not forget it: .*USB disk/);
    assert.deepEqual(kept(w), [], 'a disconnected drive still owns its index');
    assert.deepEqual(known(w), [w.dir]);
  } finally { w.done(); }
});

test('a folder that lost its .git file is kept as a plain folder, and its path and branch are free', async () => {
  const w = world(), two = path.join(w.trees, 'web.t-two');
  try {
    w.add(w.dir, BRANCH); w.add(two, 'dasks/web.t-two');
    fs.rmSync(path.join(w.dir, '.git')); fs.writeFileSync(path.join(w.dir, 'half.txt'), 'half done'); fs.rmSync(two, { recursive: true });
    const note = await w.clear();
    assert.match(note, /as a plain folder/);
    assert.equal(fs.readFileSync(path.join(kept(w)[0], 'half.txt'), 'utf8'), 'half done');
    assert.deepEqual(known(w), [two]);
    git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
  } finally { w.done(); }
});

test('a spec view goes with its git side, also when its folder is gone or only half there; no other worktree does', () => {
  for (const state of ['whole', 'gone', 'without .git']) {
    const w = world(), view = path.join(w.tmp, 'views', 'view-1');
    try {
      w.add(w.dir, BRANCH); fs.rmSync(w.dir, { recursive: true });
      git(w.repo, 'worktree', 'add', '-q', '--detach', view, 'origin/main');
      if (state === 'gone') fs.rmSync(view, { recursive: true });
      if (state === 'without .git') fs.rmSync(path.join(view, '.git'));
      closeRepoView(w.repo, view);
      assert.deepEqual([known(w), fs.existsSync(view)], [[w.dir], false], state);
    } finally { w.done(); }
  }
});

// ---------- R2: commits only a repo inside has ----------

/** A worktree with submodule `sub`, both as their remotes have them. */
function withSub() {
  const w = world();
  w.add(w.dir, BRANCH);
  git(w.dir, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.dir, 'commit', '-qm', 'submodule');
  const sub = path.join(w.dir, 'sub'), pushed = git(sub, 'rev-parse', 'HEAD');
  const commit = (at = sub, text = 'n') => { git(at, 'checkout', '-q', '--detach'); fs.writeFileSync(path.join(at, 'n.txt'), text); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'never pushed'); return git(at, 'rev-parse', 'HEAD'); };
  /** The parent records the submodule's commit, then goes back to the pushed one, as `git submodule update` leaves it. */
  const recordAndGoBack = () => {
    const sha = commit();
    git(w.dir, 'commit', '-qam', 'use it');
    git(sub, 'checkout', '-q', pushed); git(w.dir, 'commit', '-qam', 'back');
    git(w.dir, 'submodule', '--quiet', 'update');
    assert.equal(git(sub, 'rev-parse', 'HEAD'), pushed);
    return sha;
  };
  const forget = (at = sub) => git(at, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
  return { ...w, sub, pushed, commit, recordAndGoBack, forget };
}
type SubWorld = ReturnType<typeof withSub>;
const LOCAL: [string, (w: SubWorld) => string][] = [
  // Real case: an agent committed in a detached submodule, the card's branch pointed at it, and a later commit pointed back.
  ['recorded by an older commit of the card', (w) => w.recordAndGoBack()],
  ['recorded by an older commit, its reflog expired', (w) => { const sha = w.recordAndGoBack(); w.forget(); return sha; }],
  ['made detached and left again, only in the reflog', (w) => { const sha = w.commit(); git(w.sub, 'checkout', '-q', w.pushed); return sha; }],
  ['named by nothing any more', (w) => { const sha = w.commit(); git(w.sub, 'checkout', '-q', w.pushed); w.forget(); return sha; }],
  ['in a submodule that was taken out again', (w) => { const sha = w.recordAndGoBack(); git(w.dir, 'submodule', '--quiet', 'deinit', '-f', 'sub'); git(w.dir, 'rm', '-q', 'sub'); git(w.dir, 'commit', '-qm', 'gone'); return sha; }],
];
for (const [how, make] of LOCAL)
  test(`a submodule commit no remote has keeps the worktree: ${how}`, async () => {
    const w = withSub();
    try {
      const sha = make(w), note = await w.clear();
      assert.match(note, /The worktree was not removed: local submodule commits in modules\/sub/);
      const side = git(kept(w)[0], 'rev-parse', '--absolute-git-dir');
      assert.equal(git(w.tmp, '--git-dir', path.join(side, 'modules/sub'), '--work-tree', w.tmp, 'cat-file', '-t', sha), 'commit');
    } finally { w.done(); }
  });

test('the same in a clone the card tracks as a pointer, and in a submodule of that clone', async () => {
  for (const deep of [false, true]) {
    const w = withSub(), dep = path.join(w.dir, 'dep');
    try {
      git(w.dir, 'clone', '-q', w.bare, 'dep');
      if (deep) { git(dep, 'submodule', '--quiet', 'add', w.bare, 'in'); git(dep, 'commit', '-qm', 'in'); git(dep, 'push', '-q', 'origin', 'HEAD:deep'); git(dep, 'fetch', '-q'); }
      git(w.dir, 'add', 'dep'); git(w.dir, 'commit', '-qm', 'dep');
      const at = deep ? path.join(dep, 'in') : dep, back = git(at, 'rev-parse', 'HEAD'), sha = w.commit(at);
      git(at, 'checkout', '-q', back); w.forget(at);
      assert.equal(git(w.dir, 'status', '--porcelain'), '');
      assert.match(await w.clear(), /The worktree was not removed: dep is in no commit/, String(deep));
      assert.equal(git(path.join(kept(w)[0], deep ? 'dep/in' : 'dep'), 'cat-file', '-t', sha), 'commit');
    } finally { w.done(); }
  }
});

// Real case: `git worktree add` leaves a submodule's folder empty; an agent wrote its files there without setting it up, and
// git shows no change: the path is a pointer to it.
test('files where a submodule was never set up keep the worktree; an empty folder does not', async () => {
  const cases: [string, boolean, (sub: string) => void][] = [
    ['empty, as git leaves it', false, () => {}], ['no folder: a deletion no commit has', true, (sub) => fs.rmdirSync(sub)],
    ['a file', true, (sub) => fs.writeFileSync(path.join(sub, 'mine.txt'), 'mine')], ['a hidden file', true, (sub) => fs.writeFileSync(path.join(sub, '.env'), 'mine')],
    ['only a folder', true, (sub) => fs.mkdirSync(path.join(sub, 'src'))], ['a link in it', true, (sub) => fs.symlinkSync('/nowhere', path.join(sub, 'l'))],
    ['a .git that leads nowhere', true, (sub) => fs.symlinkSync('/nowhere', path.join(sub, '.git'))],
    ['a file in its place', true, (sub) => { fs.rmdirSync(sub); fs.writeFileSync(sub, 'mine'); }], ['a link in its place', true, (sub) => { fs.rmdirSync(sub); fs.symlinkSync('/nowhere', sub); }],
    ['a folder that cannot be read', true, (sub) => { fs.writeFileSync(path.join(sub, 'mine.txt'), 'mine'); fs.chmodSync(sub, 0); }],
  ];
  for (const [what, keeps, make] of cases) {
    const w = withSub(), sub = path.join(w.dir, 'sub');
    try {
      fs.rmSync(w.dir, { recursive: true }); assert.equal(await w.clear(), '');
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
      assert.deepEqual(fs.readdirSync(sub), []);
      make(sub);
      const note = await w.clear();
      if (what === 'a folder that cannot be read') fs.chmodSync(path.join(kept(w)[0] ?? w.dir, 'sub'), 0o700);
      assert.deepEqual([kept(w).length, note !== '', fs.existsSync(w.dir)], [keeps ? 1 : 0, keeps, false], `${what}: ${note}`);
      if (keeps && fs.existsSync(path.join(kept(w)[0], 'sub/mine.txt'))) assert.equal(fs.readFileSync(path.join(kept(w)[0], 'sub/mine.txt'), 'utf8'), 'mine');
    } finally { w.done(); }
  }
});

test('the same one level down: files where a submodule of a submodule was never set up', async () => {
  const w = withSub();
  try {
    git(w.sub, 'submodule', '--quiet', 'add', w.bare, 'in'); git(w.sub, 'commit', '-qm', 'in'); git(w.sub, 'push', '-q', 'origin', 'HEAD:deep'); git(w.sub, 'fetch', '-q');
    git(w.dir, 'commit', '-qam', 'deep');
    git(w.sub, 'submodule', '--quiet', 'deinit', '-f', 'in');
    fs.writeFileSync(path.join(w.sub, 'in/mine.txt'), 'mine');
    assert.equal(git(w.dir, 'status', '--porcelain'), '');
    assert.match(await w.clear(), /The worktree was not removed: sub\/in is in no commit/);
    assert.equal(fs.readFileSync(path.join(kept(w)[0], 'sub/in/mine.txt'), 'utf8'), 'mine');
  } finally { w.done(); }
});

test('a submodule that moved only between commits of its remote does not keep the worktree', async () => {
  const w = withSub();
  try {
    const more = path.join(w.tmp, 'more');
    git(w.tmp, 'clone', '-q', w.bare, more);
    fs.writeFileSync(path.join(more, 'two.txt'), '2'); git(more, 'add', '-A'); git(more, 'commit', '-qm', 'two'); git(more, 'push', '-q', 'origin', 'HEAD:main');
    git(w.sub, 'fetch', '-q'); git(w.sub, 'checkout', '-q', '--detach', 'origin/main'); git(w.dir, 'commit', '-qam', 'two');
    git(w.sub, 'checkout', '-q', w.pushed); git(w.dir, 'commit', '-qam', 'back');
    assert.equal(await w.clear(), '');
    assert.deepEqual([kept(w), known(w), fs.existsSync(w.dir)], [[], [], false]);
  } finally { w.done(); }
});

// ---------- Pass 3: names never used twice, and every repo inside read by itself ----------

// Real case: a prune of the developer's own looked at the old worktree, was held up, and deletes by its name once the card's
// next build is under way at the same path.
test('a prune held up since before a worktree was set aside takes neither the kept one nor the next build', async () => {
  const w = withSub();
  try {
    const sides = path.join(w.repo, '.git/worktrees'), seen = fs.readdirSync(sides);
    w.stage(w.dir);
    for (let build = 0; build < 2; build++) {
      assert.match(await w.clear(), /stay on box at /);
      await addWorktree(w.repo, w.dir, BRANCH);
      for (const id of seen) fs.rmSync(path.join(sides, id), { recursive: true, force: true }); // as delete_git_dir does
      assert.ok(fs.readdirSync(sides).every((id) => !seen.includes(id)));
      seen.push(...fs.readdirSync(sides).filter((id) => !id.includes('.kept-')));
      assert.equal(git(w.dir, 'symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`);
      assert.equal(git(w.dir, 'status', '--porcelain'), '');
      assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
      git(w.dir, 'submodule', '--quiet', 'update', '--init');
      w.stage(w.dir);
      assert.equal(kept(w).length, build + 1);
      for (const at of kept(w)) assert.equal(git(at, 'show', ':README.md'), 'staged');
    }
  } finally { w.done(); }
});

// Real case: the Mac restarts while a build's worktree is being made.
for (const [when, at] of [
  ['made, not in its place', 'if [ "$CALL" = "worktree add" ]; then "$GIT" "$@"; kill -9 $PPID; exit 1; fi'],
  ['in its place, git not told', 'if [ "$CALL" = "worktree repair" ]; then kill -9 $PPID; exit 1; fi'],
  ['still locked', 'if [ "$CALL" = "worktree unlock" ]; then kill -9 $PPID; exit 1; fi'],
] as const) test(`a new worktree the runner did not live to finish (${when}) is cleared, and the next one is made`, async () => {
  const w = withSub();
  try {
    fs.rmSync(w.dir, { recursive: true }); assert.equal(await w.clear(), '');
    const run = process_(w, `const k = await import('./src/lib/keep-work.ts'); await k.addWorktree(${JSON.stringify(w.repo)}, ${JSON.stringify(w.dir)}, ${JSON.stringify(BRANCH)});`, at);
    await run.ended;
    assert.equal(run.p.signalCode, 'SIGKILL');
    assert.equal(await w.clear(), '');
    assert.deepEqual([fs.readdirSync(w.trees), known(w)], [[], []]);
    await addWorktree(w.repo, w.dir, BRANCH);
    assert.deepEqual([known(w), git(w.dir, 'status', '--porcelain')], [[w.dir], '']);
  } finally { w.done(); }
});

// Real case: a big repo's submodule is set to hide its new files or its changes so that `git status` stays quick, and an
// agent works in it: the project around it looks clean.
test('new, changed and staged files in a submodule at any depth keep the worktree, whatever its settings hide', async () => {
  const put = (at: string, text: string) => fs.writeFileSync(path.join(at, 'README.md'), text);
  for (const deep of [false, true]) for (const what of ['new', 'changed', 'staged and changed', 'staged, then put back'] as const) {
    const w = withSub();
    try {
      if (deep) {
        git(w.sub, 'submodule', '--quiet', 'add', w.bare, 'in'); git(w.sub, 'commit', '-qm', 'in'); git(w.sub, 'push', '-q', 'origin', 'HEAD:deep'); git(w.sub, 'fetch', '-q');
        git(w.dir, 'commit', '-qam', 'deep');
        git(w.sub, 'config', 'submodule.in.ignore', 'all');
      }
      const at = deep ? path.join(w.sub, 'in') : w.sub;
      git(w.dir, 'config', 'submodule.sub.ignore', 'all');
      git(at, 'config', 'status.showUntrackedFiles', 'no');
      if (what === 'new') fs.writeFileSync(path.join(at, 'mine.txt'), 'mine');
      else {
        if (what !== 'changed') { put(at, 'staged'); git(at, 'add', 'README.md'); }
        put(at, what === 'staged, then put back' ? git(at, 'show', 'HEAD:README.md') + '\n' : 'on disk');
      }
      const note = await w.clear(), told = `${what}, ${deep}: ${note}`;
      assert.equal(kept(w).length, 1, told);
      const there = path.join(kept(w)[0], deep ? 'sub/in' : 'sub');
      if (what === 'new') assert.equal(fs.readFileSync(path.join(there, 'mine.txt'), 'utf8'), 'mine', told);
      if (what.startsWith('staged')) assert.equal(git(there, 'show', ':README.md'), 'staged', told);
      if (what.endsWith('changed')) assert.equal(fs.readFileSync(path.join(there, 'README.md'), 'utf8'), 'on disk', told);
    } finally { w.done(); }
  }
});

// Real case: somebody deletes a card's folder by hand (or takes the submodule out) with files staged in the submodule.
test('files staged in a submodule are kept when the folder, or only the submodule, is gone', async () => {
  for (const gone of ['folder', 'submodule'] as const) for (const deep of [false, true]) {
    const w = withSub();
    try {
      if (deep) {
        git(w.sub, 'submodule', '--quiet', 'add', w.bare, 'in'); git(w.sub, 'commit', '-qm', 'in'); git(w.sub, 'push', '-q', 'origin', 'HEAD:deep'); git(w.sub, 'fetch', '-q');
        git(w.dir, 'commit', '-qam', 'deep');
      }
      const at = deep ? path.join(w.sub, 'in') : w.sub;
      fs.writeFileSync(path.join(at, 'README.md'), 'staged'); git(at, 'add', 'README.md');
      if (gone === 'folder') fs.rmSync(w.dir, { recursive: true }); else git(w.dir, 'submodule', '--quiet', 'deinit', '-f', 'sub');
      const module = deep ? 'modules/sub/modules/in' : 'modules/sub';
      assert.match(await w.clear(), new RegExp(`a staged version of README\\.md in ${module}`));
      const side = git(kept(w)[0], 'rev-parse', '--absolute-git-dir'), repo = path.join(side, module);
      assert.equal(git(w.repo, '--git-dir', repo, '--work-tree', repo, 'show', ':README.md'), 'staged');
      await addWorktree(w.repo, w.dir, BRANCH);
    } finally { w.done(); }
  }
});

// Real case: a person locked the card's worktree, whose folder is away (a USB disk), or git cannot be told of a kept one.
test('no new worktree is made where git still has one', async () => {
  const w = world(), away = path.join(w.tmp, 'away');
  try {
    w.add(w.dir, BRANCH); w.stage(w.dir);
    git(w.repo, 'worktree', 'lock', '--reason', 'on a USB disk', w.dir);
    fs.renameSync(w.dir, away);
    await assert.rejects(addWorktree(w.repo, w.dir, 'other', 'origin/main'), /git still has a worktree at/);
    assert.deepEqual([fs.readdirSync(w.trees), known(w)], [[], [w.dir]]);
    fs.renameSync(away, w.dir);
    assert.equal(git(w.dir, 'show', ':README.md'), 'staged');
  } finally { w.done(); }
});
