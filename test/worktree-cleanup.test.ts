// What the cleanup of one worktree may touch: only that one (never `git worktree prune`), and never a commit that only a repo
// inside it has. Real git, and only the public functions of src/lib/keep-work.ts and src/lib/spec-flow.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { addWorktree, clearWorktree, keepLocal, saveWork } from '../src/lib/keep-work.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';
import { world as runnerWorld } from './runner-rig.ts';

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

// Real case: another checkout with the same basename reuses the Git id after the first runner stops mid-move.
for (const locked of [false, true]) test(`relink after another checkout reused the Git id (locked: ${locked})`, async () => {
  const w = world(), other = path.join(w.tmp, 'other', CARD);
  try {
    w.add(w.dir, BRANCH);
    w.stage(w.dir);
    git(w.repo, 'worktree', 'lock', '--reason', 'dasks runner: setting this worktree aside', w.dir);
    git(w.dir, 'update-ref', '--no-deref', 'HEAD', git(w.dir, 'rev-parse', 'HEAD'));
    const original = git(w.dir, 'rev-parse', '--absolute-git-dir');
    fs.renameSync(original, original + '.kept-111');
    git(w.repo, 'worktree', 'add', ...(locked ? ['--lock'] : []), '-q', '-b', 'other', other, 'origin/main');
    assert.equal(git(other, 'rev-parse', '--absolute-git-dir'), original);
    fs.writeFileSync(path.join(other, 'README.md'), 'other stage');
    git(other, 'add', 'README.md');
    const note = await w.clear();
    assert.equal(git(other, 'show', ':README.md'), 'other stage');
    assert.equal(git(other, 'branch', '--show-current'), 'other');
    assert.equal(kept(w).length, 1, note);
    assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged');
    git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
  } finally { w.done(); }
});

// Real case: a delayed prune removed the new index during setup and another checkout claimed the same id before retry.
test('a reused id with no matching index leaves the files aside and lets the next build start', async () => {
  const w = world(), other = path.join(w.tmp, 'other', CARD);
  try {
    w.add(w.dir, BRANCH);
    w.stage(w.dir);
    const index = git(w.dir, 'rev-parse', '--absolute-git-dir');
    fs.rmSync(index, { recursive: true });
    w.add(other, 'other');
    assert.equal(git(other, 'rev-parse', '--absolute-git-dir'), index);
    w.stage(other);
    assert.match(await w.clear(), /as a plain folder/);
    assert.equal(fs.readFileSync(path.join(kept(w)[0], 'README.md'), 'utf8'), 'on disk');
    assert.equal(fs.existsSync(path.join(kept(w)[0], '.git')), false);
    assert.equal(await w.clear(), '');
    await addWorktree(w.repo, w.dir, [w.dir, BRANCH]);
    assert.equal(git(other, 'branch', '--show-current'), 'other');
    assert.equal(git(other, 'show', ':README.md'), 'staged');
  } finally { w.done(); }
});

// Real case: a plain folder kept after losing its index still has a .git file, and Git reuses that name in another home.
test('an old kept folder cannot claim a reused index while its new owner is moving', async () => {
  const w = world(), other = path.join(w.tmp, 'other', CARD);
  try {
    w.add(w.dir, BRANCH);
    const pointer = fs.readFileSync(path.join(w.dir, '.git'));
    git(w.repo, 'worktree', 'remove', w.dir);
    const aside = w.dir + '.kept-1';
    fs.mkdirSync(aside);
    fs.writeFileSync(path.join(aside, '.git'), pointer);
    w.add(other, 'other');
    git(w.repo, 'worktree', 'lock', '--reason', 'dasks runner: setting this worktree aside', other);
    const before = git(w.repo, 'worktree', 'list', '--porcelain');
    await w.clear();
    assert.equal(git(w.repo, 'worktree', 'list', '--porcelain'), before);
    assert.equal(git(other, 'branch', '--show-current'), 'other');
  } finally { w.done(); }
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

// Real case: a prune of somebody else judged the card's last worktree lost, and deletes by its name once the next build runs.
test('a new worktree does not take the name an earlier one had in git: a late delete of that name takes nothing', async () => {
  const w = world(), sides = path.join(w.repo, '.git/worktrees'), late = () => fs.rmSync(path.join(sides, CARD), { recursive: true, force: true });
  try {
    const seen = new Set<string>();
    for (const args of [['-b', BRANCH, w.dir, 'origin/main'], [w.dir, BRANCH], ['-B', BRANCH, w.dir, 'origin/main']]) {
      await addWorktree(w.repo, w.dir, args);
      const id = path.basename(git(w.dir, 'rev-parse', '--absolute-git-dir'));
      assert.ok(id !== CARD && !seen.has(id), id); seen.add(id);
      late();
      assert.deepEqual([git(w.dir, 'status', '--porcelain'), git(w.dir, 'symbolic-ref', '--short', 'HEAD'), known(w)], ['', BRANCH, [w.dir]]);
      git(w.repo, 'worktree', 'prune');
      assert.equal(await w.clear(), '');
      assert.deepEqual([known(w), kept(w)], [[], []]);
      await new Promise((r) => setTimeout(r, 2));
    }
    await addWorktree(w.repo, w.dir, [w.dir, BRANCH]); w.stage(w.dir);
    late();
    const note = await w.clear();
    assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged', note);
    await assert.rejects(addWorktree(w.repo, w.dir, [w.dir, 'no-such-branch']), /git worktree add: /);
    assert.equal(fs.existsSync(w.dir), false);
  } finally { w.done(); }
});

test('e2e: that late delete during a build: the build commits and its PR opens', async () => {
  const w = await runnerWorld();
  try {
    fs.writeFileSync(path.join(w.fake, 'claude'), `#!/bin/bash
rm -rf "${w.proj}/.git/worktrees/${w.card}"
mkdir -p src/a && echo hi > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: add built.txt" && echo "RESULT: built src/a/built.txt"
`, { mode: 0o755 });
    const r = await w.runner('--once'), card = await w.get();
    assert.deepEqual([card.status, card.pr], ['review', 'https://github.com/example/proj/pull/7'], r.out);
  } finally { await w.stop(); }
});

// Real case: the runner ends, or that delete falls, between `git worktree add` and the new name.
test('a new worktree whose setup did not end is taken up or cleared by the next cleanup, and the card gets another', async () => {
  for (const state of ['not renamed', 'not linked', 'deleted before the new name'] as const) {
    const w = world(), sides = path.join(w.repo, '.git/worktrees');
    try {
      if (state === 'deleted before the new name') {
        const a = process_(w, `const k = await import('./src/lib/keep-work.ts'); await k.addWorktree(${JSON.stringify(w.repo)}, ${JSON.stringify(w.dir)}, ['-b', ${JSON.stringify(BRANCH)}, ${JSON.stringify(w.dir)}, 'origin/main']).catch((e) => process.stdout.write('failed: ' + e.message));`,
          'if [ "$CALL" = "worktree add" ]; then "$GIT" "$@"; rm -rf "$SIDES"/*; exit 0; fi');
        assert.match(await a.ended, /^failed: /);
      } else {
        w.add(w.dir, BRANCH);
        if (state === 'not linked') fs.renameSync(path.join(sides, CARD), path.join(sides, `${CARD}.kept-1`));
      }
      git(w.repo, 'worktree', 'prune');
      await w.clear();
      assert.equal(fs.existsSync(w.dir), false, state);
      if (state !== 'deleted before the new name') assert.deepEqual([kept(w), known(w)], [[], []], state);
      await addWorktree(w.repo, w.dir, [w.dir, BRANCH]);
      assert.equal(git(w.dir, 'status', '--porcelain'), '');
    } finally { w.done(); }
  }
});

test('a lost worktree made that way in an earlier home: what its git side has is kept', async () => {
  const w = world(), old = path.join(w.tmp, 'old-home', CARD);
  try {
    fs.mkdirSync(path.dirname(old));
    await addWorktree(w.repo, old, ['-b', BRANCH, old, 'origin/main']); w.stage(old);
    fs.rmSync(old, { recursive: true });
    const note = await w.clear();
    assert.equal(kept(w).length, 1, note);
    assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged');
    assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
    await addWorktree(w.repo, w.dir, [w.dir, BRANCH]);
  } finally { w.done(); }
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
  ];
  for (const [what, keeps, make] of cases) {
    const w = withSub(), sub = path.join(w.dir, 'sub');
    try {
      fs.rmSync(w.dir, { recursive: true }); assert.equal(await w.clear(), '');
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
      assert.deepEqual(fs.readdirSync(sub), []);
      make(sub);
      const note = await w.clear();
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

/** The same with submodule `in` of `sub`, all pushed. */
function withDeepSub() {
  const w = withSub(), inner = path.join(w.sub, 'in');
  git(w.sub, 'submodule', '--quiet', 'add', w.bare, 'in'); git(w.sub, 'commit', '-qm', 'in'); git(w.sub, 'push', '-q', 'origin', 'HEAD:deep'); git(w.sub, 'fetch', '-q');
  git(w.dir, 'commit', '-qam', 'deep');
  return { ...w, inner };
}
type DeepWorld = ReturnType<typeof withDeepSub>;

// Real case: a project's post-checkout hook initializes nested submodules before worktree add returns.
test('a post-checkout hook can set up submodules before the runner assigns its own Git id', async () => {
  const w = withDeepSub();
  try {
    const commits = [w.sub, w.inner].map((at) => git(at, 'rev-parse', 'HEAD'));
    git(w.repo, 'worktree', 'remove', '--force', w.dir);
    const hooks = path.join(w.tmp, 'hooks');
    fs.mkdirSync(hooks);
    git(w.repo, 'config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\ngit -c protocol.file.allow=always submodule update --init --recursive\n', { mode: 0o755 });
    await addWorktree(w.repo, w.dir, [w.dir, BRANCH]);
    for (const [i, at] of [w.sub, w.inner].entries()) {
      assert.equal(git(at, 'rev-parse', 'HEAD'), commits[i]);
      assert.equal(git(at, 'status', '--porcelain'), '');
    }
  } finally { w.done(); }
});
/** Settings that only say what git shows, in every repo of the worktree. */
const HIDE: Record<string, (w: DeepWorld) => void> = {
  'as set up': () => {},
  'status.showUntrackedFiles=no': (w) => { for (const at of [w.dir, w.sub, w.inner]) git(at, 'config', 'status.showUntrackedFiles', 'no'); },
  'submodule.<name>.ignore=all': (w) => { git(w.dir, 'config', 'submodule.sub.ignore', 'all'); git(w.sub, 'config', 'submodule.in.ignore', 'all'); },
  'diff.ignoreSubmodules=all': (w) => { for (const at of [w.dir, w.sub]) git(at, 'config', 'diff.ignoreSubmodules', 'all'); },
  'ignore = all in .gitmodules': (w) => { // committed, as a project does it
    git(w.sub, 'config', '-f', '.gitmodules', 'submodule.in.ignore', 'all'); git(w.sub, 'commit', '-qam', 'quiet'); git(w.sub, 'push', '-q', 'origin', 'HEAD:deep'); git(w.sub, 'fetch', '-q');
    git(w.dir, 'config', '-f', '.gitmodules', 'submodule.sub.ignore', 'all'); git(w.dir, 'add', '-f', 'sub', '.gitmodules'); git(w.dir, 'commit', '-qm', 'quiet');
  },
};
const WORK: Record<string, [(at: string) => void, (at: string) => string]> = {
  'a new file': [(at) => fs.writeFileSync(path.join(at, 'mine.txt'), 'mine'), (at) => fs.readFileSync(path.join(at, 'mine.txt'), 'utf8')],
  'an edited file': [(at) => fs.writeFileSync(path.join(at, 'README.md'), 'mine'), (at) => fs.readFileSync(path.join(at, 'README.md'), 'utf8')],
  'a version only staged': [(at) => { const f = path.join(at, 'README.md'), old = fs.readFileSync(f); fs.writeFileSync(f, 'mine'); git(at, 'add', 'README.md'); fs.writeFileSync(f, old); }, (at) => git(at, 'show', ':README.md')],
};
// Real case: a project or a person quiets git for a submodule; an agent worked in it, and the cleanup asked git from outside.
for (const [how, hide] of Object.entries(HIDE)) test(`work in a submodule keeps the worktree at any depth, whatever git is set to show: ${how}`, async () => {
  for (const [what, [make, read]] of Object.entries(WORK)) for (const deep of [false, true]) {
    const w = withDeepSub(), rel = deep ? 'sub/in' : 'sub', told = `${what} in ${rel}`;
    try {
      hide(w);
      make(path.join(w.dir, rel));
      const note = await w.clear();
      assert.equal(kept(w).length, 1, `${told}: ${note}`);
      assert.match(note, /The worktree was not removed: .*(sub|modules)/, told);
      assert.equal(read(path.join(kept(w)[0], rel)), 'mine', told);
    } finally { w.done(); }
  }
});

test('the settings alone keep nothing, and a run that lost its card keeps the same work', async () => {
  for (const hide of Object.values(HIDE)) {
    const w = withDeepSub();
    try { hide(w); assert.equal(await keepLocal(w.repo, w.dir, 'box'), ''); assert.equal(await w.clear(), ''); assert.deepEqual([kept(w), fs.existsSync(w.dir)], [[], false]); } finally { w.done(); }
  }
  const w = withDeepSub();
  try {
    HIDE['submodule.<name>.ignore=all'](w); WORK['a new file'][0](w.inner);
    const note = await keepLocal(w.repo, w.dir, 'box');
    assert.ok(note.includes(kept(w)[0] ?? '-'), note);
    assert.equal(WORK['a new file'][1](path.join(kept(w)[0], 'sub/in')), 'mine');
  } finally { w.done(); }
});

// Real case: a disk cleaner took the checkout, or the submodule was deinitialized; its index is still in the repo.
test('files staged in a submodule are kept when its files are gone: with the whole worktree, or by a deinit', async () => {
  for (const gone of ['worktree', 'deinit']) for (const deep of [false, true]) {
    const w = withDeepSub(), told = `${gone}, ${deep ? 'sub/in' : 'sub'}`;
    try {
      WORK['a version only staged'][0](deep ? w.inner : w.sub);
      if (gone === 'worktree') fs.rmSync(w.dir, { recursive: true });
      else { git(w.dir, 'submodule', '--quiet', 'deinit', '-f', 'sub'); assert.equal(git(w.dir, 'status', '--porcelain'), ''); }
      const note = await w.clear();
      assert.match(note, new RegExp(`staged submodule files in modules/sub${deep ? '/modules/in' : ''}`), told);
      const repo = path.join(git(kept(w)[0], 'rev-parse', '--absolute-git-dir'), 'modules/sub', deep ? 'modules/in' : '');
      assert.equal(git(w.tmp, '--git-dir', repo, '--work-tree', w.tmp, 'show', ':README.md'), 'mine', told);
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    } finally { w.done(); }
  }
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

// Real case: a developer looks at another version of a submodule in a worktree of it, stages a file there, and the card ends.
test('a worktree made from a submodule keeps the submodule repo, with what is staged there', async () => {
  const w = withSub(), beside = path.join(w.tmp, 'beside');
  try {
    git(w.sub, 'worktree', 'add', '-q', '--detach', beside);
    fs.writeFileSync(path.join(beside, 'README.md'), 'staged beside'); git(beside, 'add', 'README.md');
    const blob = git(beside, 'rev-parse', ':README.md');
    assert.match(await w.clear(), /the checkout at .* was made from a submodule/);
    assert.equal(git(w.sub, 'cat-file', 'blob', blob), 'staged beside');
    assert.deepEqual([kept(w), git(beside, 'show', ':README.md')], [[], 'staged beside'], 'nothing moved, and that checkout still works');
  } finally { w.done(); }
});

// ---------- other people's checkouts ----------

const pointer = (at: string) => fs.readFileSync(path.join(at, '.git'), 'utf8');

// Real case: the developer removed a gitlink from the index but still works on a branch checked out there.
test('an untracked linked checkout stays attached to its own index after cleanup and prune', async () => {
  const w = withSub(), clone = path.join(w.tmp, 'another');
  try {
    fs.rmSync(w.sub, { recursive: true });
    git(w.tmp, 'clone', '-q', w.bare, clone);
    git(clone, 'worktree', 'add', '-q', '-b', 'other', w.sub);
    git(w.dir, 'rm', '--cached', 'sub');
    w.stage(w.sub);
    const before = pointer(w.sub);
    assert.match(await w.clear(), /another checkout is at sub/);
    git(clone, 'worktree', 'prune');
    assert.equal(pointer(w.sub), before);
    assert.equal(git(w.sub, 'show', ':README.md'), 'staged');
    assert.equal(fs.readFileSync(path.join(w.sub, 'README.md'), 'utf8'), 'on disk');
  } finally { w.done(); }
});

// Real case: a developer worked on a submodule in a checkout of their own, and put it (or a link to it) in place of the runner's.
test('a checkout of somebody else in place of a submodule keeps its .git file, by a link or itself', async () => {
  for (const how of ['link', 'link above it', 'their worktree there'] as const) for (const theirs of ['a linked worktree', 'a submodule of another worktree'] as const) {
    if (how === 'their worktree there' && theirs !== 'a linked worktree') continue;
    const w = world(), sub = path.join(w.dir, 'libs/sub'), told = `${how}, ${theirs}`;
    try {
      w.add(w.dir, BRANCH);
      git(w.dir, 'submodule', '--quiet', 'add', w.bare, 'libs/sub'); git(w.dir, 'commit', '-qm', 'submodule');
      const clone = path.join(w.tmp, 'clone'), second = path.join(w.tmp, 'second');
      let other = path.join(w.tmp, 'mine', 'sub');
      if (theirs === 'a linked worktree') { git(w.tmp, 'clone', '-q', w.bare, clone); git(clone, 'worktree', 'add', '-q', '-b', 'mine', how === 'their worktree there' ? path.join(w.tmp, 'x') : other); }
      else { git(w.repo, 'worktree', 'add', '-q', '-b', 'second', second, BRANCH); git(second, 'submodule', '--quiet', 'update', '--init'); other = path.join(second, 'libs/sub'); }
      if (how === 'their worktree there') { fs.rmSync(sub, { recursive: true }); git(clone, 'worktree', 'move', path.join(w.tmp, 'x'), sub); other = sub; }
      if (how === 'link') { fs.rmSync(sub, { recursive: true }); fs.symlinkSync(other, sub); }
      if (how === 'link above it') { fs.rmSync(path.dirname(sub), { recursive: true }); fs.symlinkSync(path.dirname(other), path.dirname(sub)); }
      fs.writeFileSync(path.join(other, 'README.md'), 'theirs'); git(other, 'add', 'README.md');
      const before = pointer(other), index = git(other, 'rev-parse', '--absolute-git-dir');
      w.stage(w.dir);
      const note = await w.clear();
      assert.equal(pointer(other), before, `${told}: ${note}`);
      assert.deepEqual([git(other, 'rev-parse', '--absolute-git-dir'), git(other, 'show', ':README.md')], [index, 'theirs'], told);
      if (how === 'their worktree there') {
        assert.match(note, /another checkout is at libs\/sub.* It stays at /, told);
        git(clone, 'worktree', 'prune');
        assert.deepEqual([kept(w), git(other, 'show', ':README.md'), git(w.dir, 'show', ':README.md')], [[], 'theirs', 'staged'], told);
      } else assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged', told);
    } finally { w.done(); }
  }
});

// Real case: the runner ended mid-move, and a second worktree with the same submodules took the free id before the restart.
test('a submodule is linked again though its old place is another worktree\'s now, and that one is left alone', async () => {
  const w = withSub(), sides = path.join(w.repo, '.git/worktrees'), other = path.join(w.tmp, 'other', CARD);
  try {
    w.commit(); const mine = git(w.sub, 'rev-parse', 'HEAD');
    git(w.repo, 'worktree', 'lock', '--reason', 'dasks runner: setting this worktree aside', w.dir);
    fs.renameSync(path.join(sides, CARD), path.join(sides, `${CARD}.kept-1`));
    git(w.repo, 'worktree', 'add', '-q', '-b', 'other', other, BRANCH);
    git(other, 'submodule', '--quiet', 'update', '--init');
    const theirs = path.join(other, 'sub'), before = pointer(theirs);
    const note = await w.clear();
    assert.equal(git(path.join(kept(w)[0], 'sub'), 'rev-parse', 'HEAD'), mine, note);
    assert.deepEqual([pointer(theirs), git(theirs, 'rev-parse', 'HEAD'), git(theirs, 'status', '--porcelain')], [before, w.pushed, '']);
  } finally { w.done(); }
});

/** A checkout a developer made from a repo in the runner's worktree, with work staged in it. */
function extraFrom(w: World, at: string) {
  const extra = path.join(w.tmp, 'extra');
  git(at, 'worktree', 'add', '-q', '-b', 'mine', extra);
  fs.writeFileSync(path.join(extra, 'README.md'), 'theirs'); git(extra, 'add', 'README.md');
  const index = git(extra, 'rev-parse', '--absolute-git-dir'), before = pointer(extra);
  return { extra, intact: (told: string) => assert.deepEqual([pointer(extra), git(extra, 'rev-parse', '--absolute-git-dir'), git(extra, 'show', ':README.md'), git(extra, 'branch', '--show-current')], [before, index, 'theirs', 'mine'], told),
    /** They are done with it: what they pushed is on the remote, and its branch goes. */
    remove: () => { git(at, 'worktree', 'remove', '--force', extra); git(at, 'branch', '-q', '-D', 'mine'); } };
}
// Real case: a developer ran `git worktree add` in a submodule of the runner's checkout to try something beside it.
test('a checkout made from a submodule or clone in the worktree: nothing is moved, renamed or removed until it is gone', async () => {
  const where: Record<string, (w: DeepWorld) => string> = {
    'a submodule': (w) => w.sub, 'a submodule of a submodule': (w) => w.inner,
    'a clone the card tracks': (w) => { const dep = path.join(w.dir, 'dep'); git(w.dir, 'clone', '-q', w.bare, 'dep'); git(w.dir, 'add', 'dep'); git(w.dir, 'commit', '-qm', 'dep'); return dep; },
    'an untracked clone': (w) => { const dep = path.join(w.dir, 'dep'); git(w.dir, 'clone', '-q', w.bare, 'dep'); return dep; },
  };
  for (const [what, make] of Object.entries(where)) for (const staged of what === 'a submodule' ? [false, true] : [false]) {
    const w = withDeepSub(), told = `${what}, ${staged ? 'with' : 'without'} staged work`;
    try {
      const at = make(w), x = extraFrom(w, at), id = git(w.dir, 'rev-parse', '--absolute-git-dir');
      if (staged) w.stage(w.dir);
      for (const run of [() => w.clear(), ...(staged ? [() => keepLocal(w.repo, w.dir, 'box')] : []), () => w.clear()]) {
        const note = await run();
        assert.ok(note.includes(`the checkout at ${x.extra} was made from`) && note.includes('worktree remove'), `${told}: ${note}`);
        x.intact(told);
        assert.deepEqual([kept(w), git(w.dir, 'rev-parse', '--absolute-git-dir'), git(w.dir, 'symbolic-ref', '--short', 'HEAD')], [[], id, BRANCH], told);
        assert.doesNotMatch(git(w.repo, 'worktree', 'list', '--porcelain'), /^locked/m);
      }
      assert.match(await w.clear(), new RegExp(`It stays at ${w.dir}`));
      await assert.rejects(addWorktree(w.repo, w.dir, [w.dir, BRANCH]), /git still has an earlier worktree/, 'no new one is made over it');
      if (staged) assert.equal(git(w.dir, 'show', ':README.md'), 'staged');
      x.remove();
      await w.clear();
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [staged || what === 'an untracked clone' ? 1 : 0, false], told);
    } finally { w.done(); }
  }
});

test('the same when the runner\'s folder is gone: git keeps it, no new worktree is made, the branch stays as it is', async () => {
  const w = withSub();
  try {
    const x = extraFrom(w, w.sub), tip = git(w.repo, 'rev-parse', BRANCH), before = known(w);
    fs.rmSync(w.dir, { recursive: true });
    const note = await w.clear();
    assert.ok(note.includes(x.extra), note);
    x.intact(note);
    git(w.repo, 'worktree', 'prune', '--expire', 'now');
    x.intact('after pruning the parent repository');
    assert.deepEqual([known(w), kept(w)], [before, []]);
    await assert.rejects(addWorktree(w.repo, w.dir, ['-B', BRANCH, w.dir, 'origin/main']), /git still has an earlier worktree/);
    assert.equal(git(w.repo, 'rev-parse', BRANCH), tip);
    x.intact('after a build was tried');
  } finally { w.done(); }
});

test('a hook that makes a checkout from a submodule of the new worktree: the setup fails and breaks neither', async () => {
  const w = withSub(), hooks = path.join(w.tmp, 'hooks'), extra = path.join(w.tmp, 'extra');
  try {
    git(w.repo, 'worktree', 'remove', '--force', w.dir);
    fs.mkdirSync(hooks); git(w.repo, 'config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\n[ -e sub/.git ] || [ ! -e .gitmodules ] || { git -c protocol.file.allow=always submodule --quiet update --init && git -C sub -c core.hooksPath=/dev/null worktree add -q --detach "${extra}"; }\n`, { mode: 0o755 });
    await assert.rejects(addWorktree(w.repo, w.dir, [w.dir, BRANCH]), new RegExp(`the checkout at ${extra} was made from a submodule`));
    assert.deepEqual([git(extra, 'status', '--porcelain'), git(w.sub, 'status', '--porcelain'), git(w.dir, 'status', '--porcelain')], ['', '', '']);
    assert.match(await w.clear(), /It stays at /);
    git(w.sub, 'worktree', 'remove', extra);
    assert.equal(await w.clear(), '');
  } finally { w.done(); }
});

// Real case: a spec view was removed before the runner closed it. Another checkout still uses its submodule index.
test('a missing spec view keeps dependent checkouts through cleanup and prune', () => {
  const w = withSub(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    git(w.repo, 'worktree', 'add', '-q', '--detach', view, BRANCH);
    git(view, 'submodule', '--quiet', 'update', '--init');
    const x = extraFrom(w, path.join(view, 'sub'));
    fs.rmSync(view, { recursive: true });
    closeRepoView(w.repo, view);
    x.intact('after closing a missing view');
    git(w.repo, 'worktree', 'prune', '--expire', 'now');
    x.intact('after pruning the parent repository');
    git(x.extra, 'worktree', 'remove', '--force', x.extra);
    closeRepoView(w.repo, view);
    assert.ok(!known(w).includes(view));
  } finally { w.done(); }
});

test('a spec view stays while a checkout was made from a submodule in it', () => {
  const w = withSub(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    git(w.repo, 'worktree', 'add', '-q', '--detach', view, BRANCH); git(view, 'submodule', '--quiet', 'update', '--init');
    const x = extraFrom(w, path.join(view, 'sub'));
    closeRepoView(w.repo, view);
    x.intact('view'); assert.ok(fs.existsSync(view));
    x.remove();
    closeRepoView(w.repo, view);
    assert.equal(fs.existsSync(view), false);
  } finally { w.done(); }
});

// ---------- what git ignores ----------

/** `vendor/` and `out/` are ignored by the project. */
function withIgnored() {
  const w = withSub();
  for (const at of [w.sub, w.dir]) { git(at, 'checkout', '-q', '-B', at === w.dir ? BRANCH : 'ignores'); fs.writeFileSync(path.join(at, '.gitignore'), 'vendor/\nout/\n'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'ignore'); if (at === w.sub) { git(at, 'push', '-q', 'origin', 'ignores'); git(at, 'fetch', '-q'); } }
  const out = (at: string, name = 'built.js') => { fs.mkdirSync(path.join(at, 'out'), { recursive: true }); fs.writeFileSync(path.join(at, 'out', name), 'mine'); return path.join(at, 'out', name); };
  const clone = (rel: string, ...how: string[]) => { const at = path.join(w.dir, rel); fs.mkdirSync(path.dirname(at), { recursive: true }); git(w.tmp, 'clone', '-q', ...how, w.bare, at); return at; };
  /** A clone with a submodule, as its remote has it: nothing in it is only here. */
  const cloneWithSub = (rel: string) => { const at = clone(rel); git(at, 'submodule', '--quiet', 'add', w.bare, 'in'); git(at, 'commit', '-qm', 'in'); git(at, 'push', '-q', 'origin', 'HEAD:with-sub'); git(at, 'fetch', '-q'); return at; };
  return { ...w, out, clone, cloneWithSub };
}
type IgnoredWorld = ReturnType<typeof withIgnored>;

// Real case: a build tool cloned a dependency into vendor/, a developer made a checkout of it beside, and staged a fix there.
test('a checkout made from a repo in an ignored folder keeps the worktree in place, wherever the repo is', async () => {
  const repos: Record<string, (w: IgnoredWorld) => string> = {
    'a clone': (w) => w.clone('vendor/dep'), 'deeper, in an ignored folder of a clone': (w) => { w.clone('vendor/dep'); return w.clone('vendor/dep/out/a/b/dep'); }, 'a bare clone': (w) => w.clone('vendor/cache/dep.git', '--bare'),
    'in an ignored folder of a submodule': (w) => w.clone('sub/vendor/dep'), 'a submodule of a clone': (w) => path.join(w.cloneWithSub('vendor/dep'), 'in'),
  };
  for (const [what, make] of Object.entries(repos)) {
    const w = withIgnored();
    try {
      const at = make(w), x = extraFrom(w, at);
      assert.equal(git(w.dir, 'status', '--porcelain'), '', what);
      for (const run of [() => w.clear(), () => w.clear()]) {
        const note = await run();
        x.intact(`${what}: ${note}`);
        assert.ok(note.includes(x.extra) && note.includes('It stays at '), `${what}: ${note}`);
      }
      assert.deepEqual([kept(w), fs.existsSync(at)], [[], true], what);
      x.remove();
      assert.equal(await w.clear(), '', `${what}: ignored content goes with the worktree again`);
      assert.equal(fs.existsSync(w.dir), false, what);
    } finally { w.done(); }
  }
});

test('a checkout of another repo in an ignored folder keeps the worktree in place, and its index is not pruned', async () => {
  const w = withIgnored(), clone = path.join(w.tmp, 'clone'), there = path.join(w.dir, 'out/theirs');
  try {
    git(w.tmp, 'clone', '-q', w.bare, clone); git(clone, 'worktree', 'add', '-q', '-b', 'mine', there); w.stage(there);
    const before = pointer(there), note = await w.clear();
    assert.match(note, /another checkout is at out\/theirs.* It stays at /);
    git(clone, 'worktree', 'prune');
    assert.deepEqual([pointer(there), git(there, 'show', ':README.md'), kept(w)], [before, 'staged', []]);
    git(clone, 'worktree', 'remove', '--force', there);
    assert.equal(await w.clear(), '');
  } finally { w.done(); }
});

test('ignored output still goes: clones nobody depends on, links, and .git files that lead nowhere', async () => {
  const w = withIgnored(), outside = path.join(w.tmp, 'outside');
  try {
    w.out(w.dir); w.out(w.sub); w.cloneWithSub('vendor/dep'); w.clone('vendor/cache/dep.git', '--bare');
    git(w.tmp, 'clone', '-q', w.bare, outside); const x = extraFrom(w, outside);
    fs.symlinkSync(outside, path.join(w.dir, 'vendor/link')); // a clone elsewhere that others depend on
    for (const [name, text] of [['dead', 'gitdir: ../../../nowhere/.git/modules/x\n'], ['empty', ''], ['odd', 'not a pointer']]) { fs.mkdirSync(path.join(w.dir, 'vendor', name)); fs.writeFileSync(path.join(w.dir, 'vendor', name, '.git'), text); }
    fs.mkdirSync(path.join(w.dir, 'out/worktrees/a'), { recursive: true }); fs.writeFileSync(path.join(w.dir, 'out/worktrees/a/gitdir'), 'a file of that name');
    assert.equal(await w.clear(), '');
    assert.deepEqual([fs.existsSync(w.dir), kept(w), known(w)], [false, [], []]);
    x.intact('what a link led to');
  } finally { w.done(); }
});

test('a folder that cannot be read whole stays where it is, with everything in it, until it can', async () => {
  for (const what of ['an ignored folder', 'a submodule never set up', 'a plain folder']) {
    const w = withIgnored();
    try {
      let at = path.join(w.dir, 'out');
      if (what === 'a submodule never set up') { fs.rmSync(w.dir, { recursive: true }); assert.equal(await w.clear(), ''); git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH); at = w.sub; }
      fs.mkdirSync(at, { recursive: true }); fs.writeFileSync(path.join(at, 'mine.txt'), 'mine');
      if (what === 'a plain folder') { fs.rmSync(path.join(w.dir, '.git')); fs.rmSync(w.sub, { recursive: true }); }
      fs.chmodSync(at, 0);
      for (const run of [() => w.clear(), () => keepLocal(w.repo, w.dir, 'box'), () => w.clear()]) {
        const note = await run();
        assert.ok(note === '' ? what === 'an ignored folder' : /part of it cannot be read .*It stays at /.test(note), `${what}: ${note}`); // '': git shows no work in it, and nothing was moved
      }
      fs.chmodSync(at, 0o700);
      assert.deepEqual([kept(w), fs.readFileSync(path.join(at, 'mine.txt'), 'utf8')], [[], 'mine'], what);
      await w.clear();
      assert.equal(fs.existsSync(w.dir), false, what);
    } finally { w.done(); }
  }
});

// Real case: a checkout of another repo was committed as a pointer (`git add -f vendor/dep`), and a tool took the read bit off
// the folder above it: the search cannot list it, though git works in it.
test('another checkout in a folder that cannot be listed keeps its place and its index, through every cleanup and a prune', async () => {
  for (const state of ['whole', 'its index is gone', 'its id is another worktree\'s'] as const) {
    const w = withIgnored(), clone = path.join(w.tmp, 'clone'), vendor = path.join(w.dir, 'vendor'), at = path.join(vendor, 'dep');
    try {
      git(w.tmp, 'clone', '-q', w.bare, clone); git(clone, 'worktree', 'add', '-q', '-b', 'mine', at);
      git(w.dir, 'add', '-f', 'vendor/dep'); git(w.dir, 'commit', '-qm', 'pin'); w.stage(at);
      const before = pointer(at), side = git(w.dir, 'rev-parse', '--absolute-git-dir');
      if (state !== 'whole') fs.rmSync(side, { recursive: true });
      if (state === 'its id is another worktree\'s') w.add(path.join(w.tmp, 'other', CARD), 'other');
      fs.chmodSync(vendor, 0o111);
      const top = pointer(w.dir);
      for (const run of [() => w.clear(), () => keepLocal(w.repo, w.dir, 'box'), () => saveWork({ repo: w.repo, dir: w.dir, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null }), () => w.clear()]) {
        const note = await run();
        git(clone, 'worktree', 'prune', '--expire', 'now');
        assert.deepEqual([kept(w), pointer(w.dir), pointer(at), git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], [[], top, before, 'staged', 'on disk'], `${state}: ${note}`);
      }
      assert.match(await w.clear(), /part of it cannot be read .*It stays at /, state);
      if (state === 'its id is another worktree\'s') assert.equal(git(path.join(w.tmp, 'other', CARD), 'branch', '--show-current'), 'other');
      fs.chmodSync(vendor, 0o700);
      assert.match(await w.clear(), /another checkout is at vendor\/dep/, state);
    } finally { try { fs.chmodSync(vendor, 0o700); } catch { /* gone */ } w.done(); }
  }
});

test('a spec view stays for a checkout made from an ignored clone in it, or one that is in it; without them it goes', () => {
  for (const what of ['clone', 'theirs', 'neither']) {
    const w = withIgnored(), view = path.join(w.tmp, 'views', 'view-1'), other = path.join(w.tmp, 'other');
    try {
      git(w.repo, 'worktree', 'add', '-q', '--detach', view, BRANCH);
      fs.mkdirSync(path.join(view, 'vendor'));
      const at = path.join(view, 'vendor/dep');
      if (what === 'theirs') { git(w.tmp, 'clone', '-q', w.bare, other); git(other, 'worktree', 'add', '-q', '-b', 'mine', at); w.stage(at); } else git(w.tmp, 'clone', '-q', w.bare, at);
      const x = what === 'clone' ? extraFrom(w, at) : null;
      execFileSync('chmod', ['-R', 'a-w', view]);
      closeRepoView(w.repo, view);
      if (what === 'neither') { assert.equal(fs.existsSync(view), false); continue; }
      git(w.repo, 'worktree', 'prune');
      x?.intact(what);
      if (what === 'theirs') { git(other, 'worktree', 'prune'); assert.equal(git(at, 'show', ':README.md'), 'staged'); }
      execFileSync('chmod', ['-R', 'u+w', view]);
      if (x) x.remove(); else git(other, 'worktree', 'remove', '--force', at);
      closeRepoView(w.repo, view);
      assert.deepEqual([fs.existsSync(view), known(w).includes(view)], [false, false], what);
    } finally { execFileSync('chmod', ['-R', 'u+w', w.tmp]); w.done(); }
  }
});

// Real case: an agent announced a file the project ignores (`git add -f -N`), to commit it later; the run was stopped first.
test('an ignored file somebody announced or added is kept with its text, in the worktree or a submodule', async () => {
  for (const where of ['worktree', 'submodule']) for (const how of [['-f', '-N'], ['-f']]) for (const more of [false, true]) {
    const w = withIgnored(), at = where === 'worktree' ? w.dir : w.sub, told = `${where}, add ${how.join(' ')}${more ? ', with other work' : ''}`;
    try {
      const file = w.out(at, 'new.ts');
      git(at, 'add', ...how, 'out/new.ts');
      if (how.length === 1) fs.writeFileSync(file, 'mine'); // as staged
      if (more) fs.writeFileSync(path.join(w.dir, 'work.txt'), 'other work');
      const saved = more ? await saveWork({ repo: w.repo, dir: w.dir, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null }) : '';
      const note = await w.clear();
      assert.equal(kept(w).length, 1, `${told}: ${saved} ${note}`);
      assert.ok(`${saved} ${note}`.includes(kept(w)[0]), told);
      assert.equal(fs.readFileSync(path.join(kept(w)[0], where === 'worktree' ? '' : 'sub', 'out/new.ts'), 'utf8'), 'mine', told);
      if (more) assert.equal(git(w.repo, 'show', `${BRANCH}:work.txt`), 'other work', told);
    } finally { w.done(); }
  }
});

test('an announced ignored file that a WIP commit kept aside does not have is kept; one that is gone, or committed, holds nothing', async () => {
  const cases: [string, boolean, (w: IgnoredWorld) => void][] = [
    ['announced after the WIP commit', true, (w) => { fs.writeFileSync(path.join(w.dir, 'work.txt'), 'w'); git(w.dir, 'add', 'work.txt'); git(w.dir, 'commit', '-qm', 'wip'); git(w.dir, 'update-ref', `refs/dasks/kept/${CARD}/abc`, 'HEAD'); git(w.dir, 'reset', '-q', '--mixed', 'HEAD~1'); w.out(w.dir, 'new.ts'); git(w.dir, 'add', '-f', '-N', 'out/new.ts'); }],
    ['the same without it', false, (w) => { fs.writeFileSync(path.join(w.dir, 'work.txt'), 'w'); git(w.dir, 'add', 'work.txt'); git(w.dir, 'commit', '-qm', 'wip'); git(w.dir, 'update-ref', `refs/dasks/kept/${CARD}/abc`, 'HEAD'); git(w.dir, 'reset', '-q', '--mixed', 'HEAD~1'); w.out(w.dir, 'new.ts'); }],
    ['gone from disk', false, (w) => { const f = w.out(w.dir, 'new.ts'); git(w.dir, 'add', '-f', '-N', 'out/new.ts'); fs.rmSync(f); }],
    ['committed', false, (w) => { w.out(w.dir, 'new.ts'); git(w.dir, 'add', '-f', 'out/new.ts'); git(w.dir, 'commit', '-qm', 'it'); w.out(w.dir, 'other.js'); }],
    ['committed, edited since', true, (w) => { const f = w.out(w.dir, 'new.ts'); git(w.dir, 'add', '-f', 'out/new.ts'); git(w.dir, 'commit', '-qm', 'it'); fs.writeFileSync(f, 'more'); }],
  ];
  for (const [what, keeps, make] of cases) {
    const w = withIgnored();
    try { make(w); const note = await w.clear(); assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [keeps ? 1 : 0, false], `${what}: ${note}`); } finally { w.done(); }
  }
});

// Real case: a prune dropped the registration of a view whose folder was away for a moment (a disk that was not mounted).
test('a spec view git no longer knows stays for a checkout made from an ignored clone in it, and goes after that one', () => {
  const w = withIgnored(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    git(w.repo, 'worktree', 'add', '-q', '--detach', view, BRANCH);
    const side = git(view, 'rev-parse', '--absolute-git-dir'), dep = path.join(view, 'vendor/dep');
    git(w.tmp, 'clone', '-q', w.bare, dep);
    const x = extraFrom(w, dep);
    fs.rmSync(side, { recursive: true });
    for (const repo of [w.repo, '']) { closeRepoView(repo, view); x.intact(repo || 'no repo'); assert.ok(fs.existsSync(dep)); }
    x.remove();
    closeRepoView(w.repo, view);
    assert.equal(fs.existsSync(view), false);
  } finally { w.done(); }
});

// ---------- work in a clone git ignores ----------

const write = (at: string, name: string, text: string) => fs.writeFileSync(path.join(at, name), text);
const commitIn = (at: string, text = 'mine') => { write(at, 'mine.txt', text); git(at, 'add', 'mine.txt'); git(at, 'commit', '-qm', 'mine'); return git(at, 'rev-parse', 'HEAD'); };
// Real case: an agent fixed a dependency in its clone under vendor/, staged or committed the fix there, and the run was stopped.
test('work in a clone in an ignored folder keeps the worktree: staged, edited, or a commit no remote has', async () => {
  const works: Record<string, (at: string) => (now: string) => void> = {
    'staged, the file on disk as before': (at) => { const old = fs.readFileSync(path.join(at, 'README.md')); write(at, 'README.md', 'mine'); git(at, 'add', 'README.md'); fs.writeFileSync(path.join(at, 'README.md'), old); return (now) => assert.equal(git(now, 'show', ':README.md'), 'mine'); },
    'a new file staged, gone from disk': (at) => { write(at, 'mine.txt', 'mine'); git(at, 'add', 'mine.txt'); fs.rmSync(path.join(at, 'mine.txt')); return (now) => assert.equal(git(now, 'show', ':mine.txt'), 'mine'); },
    'an edited file': (at) => { write(at, 'README.md', 'mine'); return (now) => assert.equal(fs.readFileSync(path.join(now, 'README.md'), 'utf8'), 'mine'); },
    'a commit on its branch': (at) => { const sha = commitIn(at); return (now) => assert.equal(git(now, 'rev-parse', 'HEAD'), sha); },
    'a commit on another branch': (at) => { git(at, 'checkout', '-q', '-b', 'fix'); const sha = commitIn(at); git(at, 'checkout', '-q', '-'); return (now) => assert.equal(git(now, 'rev-parse', 'fix'), sha); },
    'a commit made detached and left': (at) => { const back = git(at, 'rev-parse', 'HEAD'); git(at, 'checkout', '-q', '--detach'); const sha = commitIn(at); git(at, 'checkout', '-q', back); return (now) => assert.equal(git(now, 'cat-file', '-t', sha), 'commit'); },
    'a commit only a local tag has': (at) => { const back = git(at, 'rev-parse', 'HEAD'); git(at, 'checkout', '-q', '--detach'); const sha = commitIn(at); git(at, 'tag', 'mine'); git(at, 'checkout', '-q', back); return (now) => assert.equal(git(now, 'rev-parse', 'mine'), sha); },
    // Real case: `git pull --ff-only . fix` writes FETCH_HEAD as any fetch does, and the commit is still only here.
    'a commit pulled from a branch of the clone itself': (at) => { const main = git(at, 'branch', '--show-current'); git(at, 'checkout', '-q', '-b', 'fix'); const sha = commitIn(at); git(at, 'checkout', '-q', main); git(at, 'pull', '-q', '--ff-only', '.', 'fix'); git(at, 'branch', '-q', '-D', 'fix'); return (now) => assert.equal(git(now, 'rev-parse', 'HEAD'), sha); },
    'the same, detached, with no log left': (at) => { git(at, 'checkout', '-q', '-b', 'fix'); const sha = commitIn(at); git(at, 'fetch', '-q', '.', 'fix'); git(at, 'checkout', '-q', '--detach'); git(at, 'branch', '-q', '-D', 'fix'); git(at, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'); return (now) => assert.equal(git(now, 'rev-parse', 'HEAD'), sha); },
    'a stash': (at) => { write(at, 'README.md', 'mine'); git(at, 'stash', '-q'); return (now) => assert.equal(git(now, 'show', 'stash@{0}:README.md'), 'mine'); },
  };
  for (const [what, make] of Object.entries(works)) for (const where of what.startsWith('staged') || what === 'a commit made detached and left' ? ['vendor/dep', 'vendor/dep/in', 'sub/vendor/dep'] : ['vendor/dep']) {
    const w = withIgnored(), told = `${what}, in ${where}`;
    try {
      if (where === 'vendor/dep/in') w.cloneWithSub('vendor/dep'); else w.clone(where);
      const check = make(path.join(w.dir, where));
      assert.equal(git(w.dir, 'status', '--porcelain'), '', told);
      const note = await w.clear();
      assert.equal(kept(w).length, 1, `${told}: ${note}`);
      assert.match(note, /The worktree was not removed: .*vendor/, told);
      assert.ok(note.includes(kept(w)[0]), told);
      check(path.join(kept(w)[0], where));
      git(w.repo, 'worktree', 'add', '-q', w.dir, BRANCH);
    } finally { w.done(); }
  }
});

test('a run that lost its card keeps such work too', async () => {
  const w = withIgnored();
  try {
    const sha = commitIn(w.clone('vendor/dep')), note = await keepLocal(w.repo, w.dir, 'box');
    assert.ok(note.includes(kept(w)[0] ?? '-'), note);
    assert.equal(git(path.join(kept(w)[0], 'vendor/dep'), 'rev-parse', 'HEAD'), sha);
  } finally { w.done(); }
});

// Real case: package managers and build scripts clone their dependencies in one of these ways, on every build.
test('clones as build tools make them go with the worktree, with what a build left in them', async () => {
  const w = withIgnored(), up = path.join(w.tmp, 'up.git'), src = path.join(w.tmp, 'src'), url = `file://${up}`, v = path.join(w.dir, 'vendor');
  try {
    // The dependency: a release only a tag has, and a commit only a pull request has.
    git(w.tmp, 'init', '-q', '--bare', '-b', 'main', up); git(up, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(w.tmp, 'clone', '-q', up, src); git(src, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    write(src, 'a', '1'); git(src, 'add', '-A'); git(src, 'commit', '-qm', '1'); git(src, 'push', '-q', 'origin', 'main');
    git(src, 'checkout', '-q', '--detach'); write(src, 'r', 'r'); git(src, 'add', '-A'); git(src, 'commit', '-qm', 'release'); git(src, 'tag', 'v1'); git(src, 'push', '-q', 'origin', 'v1'); const sha = git(src, 'rev-parse', 'HEAD');
    git(src, 'checkout', '-q', 'main'); git(src, 'checkout', '-q', '--detach'); write(src, 'p', 'p'); git(src, 'add', '-A'); git(src, 'commit', '-qm', 'pull request'); git(src, 'push', '-q', 'origin', 'HEAD:refs/pull/1/head');
    fs.mkdirSync(v);
    git(v, 'clone', '-q', url, 'full');
    git(v, 'clone', '-q', url, 'at-tag'); git(path.join(v, 'at-tag'), 'checkout', '-q', 'v1');
    git(v, 'clone', '-q', '--depth', '1', '--branch', 'v1', url, 'shallow-tag');
    git(v, 'init', '-q', 'by-commit'); git(path.join(v, 'by-commit'), 'fetch', '-q', '--depth', '1', url, sha); git(path.join(v, 'by-commit'), 'checkout', '-q', 'FETCH_HEAD');
    git(v, 'clone', '-q', '--mirror', url, 'mirror.git'); git(v, 'clone', '-q', '--shared', 'mirror.git', 'from-mirror'); git(path.join(v, 'from-mirror'), 'checkout', '-q', 'v1');
    git(v, 'clone', '-q', '--no-checkout', url, 'no-files');
    git(v, 'clone', '-q', url, 'updated'); git(path.join(v, 'updated'), 'reset', '-q', '--hard', 'v1'); git(path.join(v, 'updated'), 'reset', '-q', '--hard', 'origin/main'); git(path.join(v, 'updated'), 'pull', '-q', '--ff-only', 'origin', 'main');
    git(v, 'init', '-q', 'never-used');
    fs.mkdirSync(path.join(v, 'fixture/.git'), { recursive: true }); write(path.join(v, 'fixture/.git'), 'HEAD', 'no repo');
    for (const name of ['full', 'at-tag', 'from-mirror']) { fs.mkdirSync(path.join(v, name, 'build')); write(path.join(v, name, 'build'), 'a.o', 'output'); }
    const note = await w.clear();
    assert.deepEqual([note, kept(w), fs.existsSync(w.dir)], ['', [], false]);
  } finally { w.done(); }
});

// Real case: a tool kept the git folder of a dependency apart (`git clone --separate-git-dir`), and a fix was staged in its files.
test('a repo in an ignored folder whose checkout is elsewhere stays in place, wherever that is, through every cleanup', async () => {
  for (const [inside, name] of [[true, 'meta'], [false, 'meta'], [false, 'meta/.git']] as const) for (const how of ['clear', 'keep', 'save', 'spec', 'spec, unregistered'] as const) {
    const w = withIgnored(), spec = how.startsWith('spec'), top = spec ? path.join(w.tmp, 'views', 'view-1') : w.dir, told = `${how}, ${name}, checkout ${inside ? 'inside' : 'outside'}`;
    try {
      if (spec) git(w.repo, 'worktree', 'add', '-q', '--detach', top, BRANCH);
      const meta = path.join(top, 'vendor', name), at = inside ? path.join(top, 'vendor/dep') : path.join(w.tmp, 'outside');
      fs.mkdirSync(path.dirname(meta), { recursive: true });
      git(w.tmp, 'clone', '-q', `--separate-git-dir=${meta}`, w.bare, at);
      w.stage(at);
      const before = pointer(at), side = git(top, 'rev-parse', '--absolute-git-dir');
      if (how === 'keep' || how === 'save') { git(top, 'checkout', '-q', ...(how === 'save' ? ['--detach'] : [])); write(top, 'work.txt', 'other work'); }
      if (how === 'spec, unregistered') fs.rmSync(side, { recursive: true });
      const run = async () => spec ? (closeRepoView(w.repo, top), '') : how === 'clear' ? w.clear() : how === 'keep' ? keepLocal(w.repo, top, 'box')
        : saveWork({ repo: w.repo, dir: top, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null });
      for (let i = 0; i < 2; i++) {
        const note = await run();
        git(w.repo, 'worktree', 'prune', '--expire', 'now');
        assert.deepEqual([kept(w), pointer(at), git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], [[], before, 'staged', 'on disk'], `${told}: ${note}`);
        if (!spec) assert.match(note, /the repo at vendor\/meta\S* has its checkout in another folder.*It stays at /, told);
      }
      fs.rmSync(at, { recursive: true }); fs.rmSync(meta, { recursive: true });
      if (spec) closeRepoView(w.repo, top); else await w.clear();
      assert.equal(fs.existsSync(top), false, told);
    } finally { w.done(); }
  }
});

// Real case: projects about git keep whole repos as test data, under names git does not take for one.
test('a repo that is only test data of the project, or of a clone, pins nothing', async () => {
  const w = withIgnored();
  try {
    for (const at of [w.dir, w.clone('vendor/dep')]) {
      const data = path.join(at, 'data/empty.gitted');
      git(w.tmp, 'init', '-q', path.join(w.tmp, 'template')); fs.cpSync(path.join(w.tmp, 'template/.git'), data, { recursive: true });
      for (const d of ['objects', 'refs']) write(path.join(data, d), '.keep', '');
      git(at, 'add', '-f', 'data'); git(at, 'commit', '-qm', 'test data');
    }
    const dep = path.join(w.dir, 'vendor/dep'); git(dep, 'push', '-q', 'origin', 'HEAD:data'); git(dep, 'fetch', '-q');
    const note = await w.clear();
    assert.deepEqual([note, kept(w), fs.existsSync(w.dir)], ['', [], false]);
  } finally { w.done(); }
});

// Real case: a developer merged a local topic branch, or handed a fix from one clone to another, inside vendor/. Git writes that
// down as a fetch, or as a branch of a remote, though the commit never left the folder that is cleaned up.
test('a commit that came from a repo in the same folder is not taken for one that is saved elsewhere', async () => {
  const cases: Record<string, (w: IgnoredWorld, at: string) => string> = {
    'pulled from its own branch': (_w, at) => { git(at, 'checkout', '-q', '-b', 'topic'); const sha = commitIn(at); git(at, 'checkout', '-q', '-'); git(at, 'pull', '-q', '--ff-only', '.', 'topic'); return sha; },
    'pulled from a clone beside it that is gone': (w, at) => { const other = w.clone('vendor/other'); git(other, 'checkout', '-q', '-b', 'topic'); const sha = commitIn(other); git(at, 'pull', '-q', '--ff-only', other, 'topic'); fs.rmSync(other, { recursive: true }); return sha; },
    'pushed to a mirror beside it': (w, at) => { const sha = commitIn(at); git(at, 'remote', 'add', 'near', w.clone('vendor/near.git', '--bare')); git(at, 'push', '-q', 'near', 'HEAD:topic'); return sha; },
    'pushed there by the push address of its remote': (w, at) => { const sha = commitIn(at); git(at, 'remote', 'set-url', '--push', 'origin', w.clone('vendor/near.git', '--bare')); git(at, 'push', '-q', 'origin', 'HEAD:topic'); return sha; },
  };
  for (const [what, make] of Object.entries(cases)) for (const where of what.startsWith('pushed to') ? ['vendor/dep', 'sub'] : ['vendor/dep']) {
    const w = withIgnored(), told = `${what}, in ${where}`;
    try {
      const sha = make(w, where === 'sub' ? w.sub : w.clone(where));
      if (where === 'sub') { git(w.sub, 'checkout', '-q', '--detach'); git(w.dir, 'add', 'sub'); git(w.dir, 'commit', '-qm', 'pin'); }
      const note = await w.clear();
      assert.equal(kept(w).length, 1, `${told}: ${note}`);
      assert.equal(git(path.join(kept(w)[0], where), 'cat-file', '-t', sha), 'commit', told);
    } finally { w.done(); }
  }
});

/** A clone at `at` whose git folder is at `meta` (`git clone --separate-git-dir`). */
const cloneApart = (w: IgnoredWorld, at: string, meta: string) => { for (const p of [at, meta]) fs.mkdirSync(path.dirname(p), { recursive: true }); git(w.tmp, 'clone', '-q', `--separate-git-dir=${meta}`, w.bare, at); };

// Real case: a developer keeps the git data of a dependency apart from its files, both under vendor/.
test('a clone with its git folder apart keeps its work and goes when it has none', async () => {
  const works: Record<string, (at: string) => (() => void)> = {
    staged: (at) => { const old = fs.readFileSync(path.join(at, 'README.md')); write(at, 'README.md', 'mine'); git(at, 'add', 'README.md'); fs.writeFileSync(path.join(at, 'README.md'), old); return () => assert.equal(git(at, 'show', ':README.md'), 'mine'); },
    edited: (at) => { write(at, 'README.md', 'mine'); return () => assert.equal(fs.readFileSync(path.join(at, 'README.md'), 'utf8'), 'mine'); },
    committed: (at) => { const sha = commitIn(at); return () => assert.equal(git(at, 'rev-parse', 'HEAD'), sha); },
  };
  for (const [what, make] of Object.entries(works)) {
    const w = withIgnored(), at = path.join(w.dir, 'vendor/dep');
    try {
      cloneApart(w, at, path.join(w.dir, 'vendor/meta'));
      const check = make(at);
      for (const run of [() => w.clear(), () => keepLocal(w.repo, w.dir, 'box'), () => w.clear()]) {
        const note = await run();
        assert.match(note, /It stays at /, what); // its two halves name each other by path: git would not find one after a move
        check();
      }
      assert.deepEqual(kept(w), [], what);
    } finally { w.done(); }
  }
  const w = withIgnored();
  try {
    cloneApart(w, path.join(w.dir, 'vendor/dep'), path.join(w.dir, 'vendor/meta'));
    assert.equal(await w.clear(), '');
    assert.equal(fs.existsSync(w.dir), false);
  } finally { w.done(); }
});

// Real case: the git data of a checkout elsewhere was put in a dependency cache under vendor/; nothing in it names that checkout.
test('the git folder of a checkout elsewhere keeps the worktree, or the spec view, in place', async () => {
  for (const meta of ['vendor/meta', 'vendor/cache/.git', 'told by its config']) {
    const w = withIgnored(), view = path.join(w.tmp, 'views', 'view-1'), named = meta.startsWith('told') ? 'vendor/meta' : meta;
    try {
      git(w.repo, 'worktree', 'add', '-q', '--detach', view, BRANCH);
      const outs = [w.dir, view].map((top, i) => { const out = path.join(w.tmp, `outside-${i}`); cloneApart(w, out, path.join(top, named)); if (named !== meta) git(out, 'config', 'core.worktree', out); w.stage(out); return out; });
      const intact = (told: string) => { for (const out of outs) assert.deepEqual([git(out, 'show', ':README.md'), fs.readFileSync(path.join(out, 'README.md'), 'utf8')], ['staged', 'on disk'], `${meta}: ${told}`); };
      for (const run of [() => w.clear(), () => keepLocal(w.repo, w.dir, 'box'), () => w.clear()]) { const note = await run(); intact(note); }
      assert.match(await w.clear(), /vendor.* It stays at |outside-0.* It stays at /, meta);
      closeRepoView(w.repo, view); closeRepoView('', view);
      git(w.repo, 'worktree', 'prune');
      intact('view');
      for (const top of [w.dir, view]) fs.rmSync(path.join(top, 'vendor'), { recursive: true });
      assert.equal(await w.clear(), '', meta);
      closeRepoView(w.repo, view);
      assert.deepEqual([fs.existsSync(w.dir), fs.existsSync(view)], [false, false], meta);
    } finally { w.done(); }
  }
});
