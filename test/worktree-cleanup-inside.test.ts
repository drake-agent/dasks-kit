// The cleanup of one worktree (worktree-cleanup.test.ts): the repos inside it, checkouts of other people in or made from it, and
// what git ignores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addWorktree, keepLocal, saveWork } from '../src/lib/keep-work.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';
import { CARD, BRANCH, git, world, type World, kept, known, addView, withSub, pointer, OWN, withIgnored, type IgnoredWorld } from './worktree-cleanup-rig.ts';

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
      assert.match(await w.clear(), /the repo at dep\/\.git .*It stays at /, String(deep));
      assert.deepEqual([kept(w), git(at, 'cat-file', '-t', sha)], [[], 'commit']);
    } finally { w.done(); }
  }
});
// Real case: `git worktree add` leaves a submodule's folder empty; an agent wrote its files there without setting it up, and
// git shows no change: the path is a pointer to it.
test('files where a submodule was never set up keep the worktree; an empty folder does not', async () => {
  const cases: [string, boolean | 'in place', (sub: string) => void][] = [
    ['empty, as git leaves it', false, () => {}], ['no folder: a deletion no commit has', true, (sub) => fs.rmdirSync(sub)],
    ['a file', true, (sub) => fs.writeFileSync(path.join(sub, 'mine.txt'), 'mine')], ['a hidden file', true, (sub) => fs.writeFileSync(path.join(sub, '.env'), 'mine')],
    ['only a folder', true, (sub) => fs.mkdirSync(path.join(sub, 'src'))], ['a link in it', true, (sub) => fs.symlinkSync('/nowhere', path.join(sub, 'l'))],
    ['a .git that leads nowhere', 'in place', (sub) => fs.symlinkSync('/nowhere', path.join(sub, '.git'))],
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
      assert.deepEqual([kept(w).length, note !== '', fs.existsSync(w.dir)], [keeps === true ? 1 : 0, !!keeps, keeps === 'in place'], `${what}: ${note}`);
      if (keeps === 'in place') assert.match(note, /sub\/\.git is a link.*It stays at /);
      if (keeps === true && fs.existsSync(path.join(kept(w)[0], 'sub/mine.txt'))) assert.equal(fs.readFileSync(path.join(kept(w)[0], 'sub/mine.txt'), 'utf8'), 'mine');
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
      if (what.includes('clone')) { assert.match(await w.clear(), OWN, told); fs.rmSync(at, { recursive: true }); if (what !== 'an untracked clone') fs.mkdirSync(at); }
      await w.clear();
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [staged ? 1 : 0, false], told);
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
test('a missing spec view keeps dependent checkouts through cleanup and prune', async () => {
  const w = withSub(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    addView(w, view, BRANCH);
    git(view, 'submodule', '--quiet', 'update', '--init');
    const x = extraFrom(w, path.join(view, 'sub'));
    fs.rmSync(view, { recursive: true });
    await closeRepoView(w.repo, view);
    x.intact('after closing a missing view');
    git(w.repo, 'worktree', 'prune', '--expire', 'now');
    x.intact('after pruning the parent repository');
    git(x.extra, 'worktree', 'remove', '--force', x.extra);
    await closeRepoView(w.repo, view);
    assert.ok(!known(w).includes(view));
  } finally { w.done(); }
});
test('a spec view stays while a checkout was made from a submodule in it', async () => {
  const w = withSub(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    addView(w, view, BRANCH); git(view, 'submodule', '--quiet', 'update', '--init');
    const x = extraFrom(w, path.join(view, 'sub'));
    await closeRepoView(w.repo, view);
    x.intact('view'); assert.ok(fs.existsSync(view));
    x.remove();
    await closeRepoView(w.repo, view);
    assert.equal(fs.existsSync(view), false);
  } finally { w.done(); }
});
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
      assert.match(await w.clear(), OWN, `${what}: the repo itself`);
      for (const d of ['vendor', 'sub/vendor']) fs.rmSync(path.join(w.dir, d), { recursive: true, force: true });
      assert.equal(await w.clear(), '', `${what}: the worktree goes once the repo is gone`);
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [0, false], what);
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
test('ignored output still goes: build output, links, and .git files that lead nowhere', async () => {
  const w = withIgnored(), outside = path.join(w.tmp, 'outside');
  try {
    w.out(w.dir); w.out(w.sub); fs.mkdirSync(path.join(w.dir, 'vendor/pkg/objects'), { recursive: true }); fs.writeFileSync(path.join(w.dir, 'vendor/pkg/objects/a.o'), 'no repo');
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
test('a spec view stays for a checkout made from an ignored clone in it, one that is in it, or the clone; without them it goes', async () => {
  for (const what of ['clone', 'theirs', 'neither']) {
    const w = withIgnored(), view = path.join(w.tmp, 'views', 'view-1'), other = path.join(w.tmp, 'other');
    try {
      addView(w, view, BRANCH);
      fs.mkdirSync(path.join(view, 'vendor'));
      const at = path.join(view, 'vendor/dep');
      if (what === 'theirs') { git(w.tmp, 'clone', '-q', w.bare, other); git(other, 'worktree', 'add', '-q', '-b', 'mine', at); w.stage(at); } else git(w.tmp, 'clone', '-q', w.bare, at);
      const x = what === 'clone' ? extraFrom(w, at) : null;
      execFileSync('chmod', ['-R', 'a-w', view]);
      const note = await closeRepoView(w.repo, view), side = git(view, 'rev-parse', '--absolute-git-dir');
      assert.ok(note.includes(view) && note.includes(`Git keeps its part of it, locked, at ${side}`), `${what}: ${note}`);
      git(w.repo, 'worktree', 'prune');
      x?.intact(what);
      if (what === 'theirs') { git(other, 'worktree', 'prune'); assert.equal(git(at, 'show', ':README.md'), 'staged'); }
      execFileSync('chmod', ['-R', 'u+w', view]);
      x?.remove(); if (what === 'theirs') git(other, 'worktree', 'remove', '--force', at); else fs.rmSync(at, { recursive: true });
      assert.equal(await closeRepoView(w.repo, view), '', what);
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
test('a spec view git no longer knows stays for a checkout made from an ignored clone in it, and goes after that one', async () => {
  const w = withIgnored(), view = path.join(w.tmp, 'views', 'view-1');
  try {
    addView(w, view, BRANCH);
    const side = git(view, 'rev-parse', '--absolute-git-dir'), dep = path.join(view, 'vendor/dep');
    git(w.tmp, 'clone', '-q', w.bare, dep);
    const x = extraFrom(w, dep);
    fs.rmSync(side, { recursive: true });
    for (const repo of [w.repo, '']) { await closeRepoView(repo, view); x.intact(repo || 'no repo'); assert.ok(fs.existsSync(dep)); }
    x.remove(); fs.rmSync(dep, { recursive: true });
    assert.equal(await closeRepoView(w.repo, view), '');
    assert.equal(fs.existsSync(view), false);
  } finally { w.done(); }
});
