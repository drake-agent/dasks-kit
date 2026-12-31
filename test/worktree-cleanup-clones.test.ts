// The cleanup of one worktree (worktree-cleanup.test.ts): work in a submodule, or in a clone in a folder git ignores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keepLocal, saveWork } from '../src/lib/keep-work.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';
import { CARD, BRANCH, git, type World, kept, addView, withSub, pointer, OWN, withIgnored, type IgnoredWorld } from './worktree-cleanup-rig.ts';

// ---------- work in a clone git ignores ----------

const write = (at: string, name: string, text: string) => fs.writeFileSync(path.join(at, name), text);
const commitIn = (at: string, text = 'mine') => { write(at, 'mine.txt', text); git(at, 'add', 'mine.txt'); git(at, 'commit', '-qm', 'mine'); return git(at, 'rev-parse', 'HEAD'); };
// Real case: an agent fixed a dependency in its submodule, or its clone under vendor/, staged or committed the fix there, and the run was stopped.
test('work in a submodule, or a clone in an ignored folder, is kept: staged, edited, or a commit no remote has', async () => {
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
    // Real case: a fix was made in a checkout beside the clone, tagged, and that checkout removed: the log of the clone never had it.
    'a commit only a tag has, made in a checkout that is gone': (at) => { const x = `${at}-x`; git(at, 'worktree', 'add', '-q', '--detach', x); const sha = commitIn(x); git(at, 'tag', 'mine', sha); git(at, 'worktree', 'remove', x); return (now) => assert.equal(git(now, 'rev-parse', 'mine'), sha); },
    'the same without the tag': (at) => { const x = `${at}-x`; git(at, 'worktree', 'add', '-q', '--detach', x); const sha = commitIn(x); git(at, 'worktree', 'remove', x); return (now) => assert.equal(git(now, 'cat-file', '-t', sha), 'commit'); },
    'a stash': (at) => { write(at, 'README.md', 'mine'); git(at, 'stash', '-q'); return (now) => assert.equal(git(now, 'show', 'stash@{0}:README.md'), 'mine'); },
  };
  for (const [what, make] of Object.entries(works)) for (const where of ['sub', ...(what.startsWith('staged') || what === 'a commit made detached and left' ? ['vendor/dep', 'vendor/dep/in', 'sub/vendor/dep'] : ['vendor/dep'])]) {
    const w = withIgnored(), told = `${what}, in ${where}`;
    try {
      if (where === 'vendor/dep/in') w.cloneWithSub('vendor/dep'); else if (where !== 'sub') w.clone(where);
      const check = make(path.join(w.dir, where));
      if (where !== 'sub') assert.equal(git(w.dir, 'status', '--porcelain'), '', told);
      const note = await w.clear();
      assert.equal(kept(w).length, where === 'sub' ? 1 : 0, `${told}: ${note}`);
      if (where === 'sub') assert.ok(note.includes('The worktree was not removed: ') && note.includes(kept(w)[0]), `${told}: ${note}`); else assert.match(note, OWN, told);
      check(path.join(kept(w)[0] ?? w.dir, where));
    } finally { w.done(); }
  }
});
test('a run that lost its card keeps such work too', async () => {
  const w = withIgnored();
  try {
    const sha = commitIn(w.clone('vendor/dep')), note = await keepLocal(w.repo, w.dir, 'box');
    assert.match(note, OWN);
    assert.deepEqual([kept(w), git(path.join(w.dir, 'vendor/dep'), 'rev-parse', 'HEAD')], [[], sha]);
  } finally { w.done(); }
});
// Real case: package managers and build scripts clone their dependencies in one of these ways. Nothing in or next to such a repo
// tells it from one whose checkout is elsewhere, so it stays, clean or not, until somebody moves or deletes it.
test('every kind of clean clone in an ignored folder keeps the worktree in place; it goes once they are gone', async () => {
  const w = withIgnored(), url = `file://${w.bare}`, v = path.join(w.dir, 'vendor');
  try {
    git(w.bare, 'config', 'uploadpack.allowFilter', 'true'); fs.mkdirSync(v);
    const kinds: Record<string, string[]> = { full: ['clone'], shallow: ['clone', '--depth', '1'], partial: ['clone', '--filter=blob:none'], 'no-files': ['clone', '--no-checkout'], 'bare.git': ['clone', '--bare'], 'mirror.git': ['clone', '--mirror'], empty: ['init'] };
    for (const [name, [verb, ...how]] of Object.entries(kinds)) git(v, verb, '-q', ...how, ...(verb === 'clone' ? [url] : []), name);
    fs.mkdirSync(path.join(v, 'fixture/.git'), { recursive: true }); write(path.join(v, 'fixture/.git'), 'HEAD', 'no repo');
    for (const left = new Set(Object.keys(kinds)); left.size;) {
      const note = await w.clear(), name = /the repo at vendor\/([^/ ]+)/.exec(note)?.[1] ?? '';
      assert.ok(left.delete(name) && OWN.test(note) && !kept(w).length, note);
      fs.renameSync(path.join(v, name), path.join(w.tmp, name));
      assert.equal(git(path.join(w.tmp, name), 'rev-parse', '--git-dir') !== '', true, 'moved out, it works');
    }
    assert.equal(await w.clear(), '');
    assert.equal(fs.existsSync(w.dir), false);
  } finally { w.done(); }
});
// Real case: a build keeps bare copies of its dependencies; a fix was committed in a checkout of one, and that checkout removed.
test('a fix that only a bare clone in an ignored folder has is kept, on a branch or on none', async () => {
  for (const on of [['-b', 'fix'], ['--detach']]) for (const lost of [false, true]) {
    const w = withIgnored(), x = path.join(w.tmp, 'x'), told = `${on[0]}${lost ? ', a run that lost its card' : ''}`;
    try {
      const at = w.clone('vendor/cache/dep.git', '--bare');
      git(at, 'worktree', 'add', '-q', ...on, x); const sha = commitIn(x); git(at, 'worktree', 'remove', x);
      const note = lost ? await keepLocal(w.repo, w.dir, 'box') : await w.clear();
      assert.match(note, OWN, told);
      assert.deepEqual([kept(w), git(at, 'cat-file', '-t', sha)], [[], 'commit'], told);
    } finally { w.done(); }
  }
});
// Real case: `git restore --source=HEAD^ --staged <file>`: a way back prepared in the index, with the files as committed.
test('a file staged as an earlier commit has it is kept: in the worktree, a submodule, a clone, or when the folder is gone', async () => {
  for (const where of ['', 'sub', 'vendor/dep', 'folder gone']) for (const message of ['two', `${CARD}: wip: unfinished work saved by the runner (timeout)`]) {
    const w = withIgnored(), told = `${where || 'the worktree'}, ${message}`;
    try {
      if (where === 'vendor/dep') w.clone(where);
      const rel = where === 'folder gone' ? '' : where, at = path.join(w.dir, rel);
      const old = git(at, 'show', 'HEAD:README.md');
      write(at, 'README.md', 'two'); write(at, 'other.txt', 'other'); git(at, 'add', '-A'); git(at, 'commit', '-qm', message);
      if (rel) { git(at, 'push', '-q', 'origin', 'HEAD:refs/heads/two'); git(at, 'fetch', '-q'); }
      if (rel === 'sub') { git(w.dir, 'add', 'sub'); git(w.dir, 'commit', '-qm', 'sub'); }
      git(at, 'restore', '--source=HEAD^', '--staged', '--', 'README.md');
      if (where === 'folder gone') fs.rmSync(w.dir, { recursive: true });
      const note = await w.clear();
      assert.equal(kept(w).length, rel === 'vendor/dep' ? 0 : 1, `${told}: ${note}`);
      assert.equal(git(path.join(kept(w)[0] ?? w.dir, rel), 'show', ':README.md'), old, told);
    } finally { w.done(); }
  }
});
// Real case: a stopped run left edits; the runner commits them, and the worktree must go, unless something else was staged.
test('after a WIP commit the index is as that commit, and the worktree goes; a third version somebody staged is kept', async () => {
  for (const third of [false, true]) for (const gone of [false, true]) {
    const w = withIgnored(), told = `${third ? 'a third version' : 'edits only'}${gone ? ', folder gone' : ''}`;
    try {
      write(w.dir, 'README.md', 'staged'); git(w.dir, 'add', 'README.md'); write(w.dir, 'README.md', third ? 'on disk' : 'staged');
      write(w.dir, '.gitignore', 'vendor/\nout/\nmore/\n'); write(w.dir, 'new.txt', 'new');
      const saved = await saveWork({ repo: w.repo, dir: w.dir, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null });
      assert.match(saved, /a WIP commit/, told);
      if (!third) assert.equal(git(w.dir, 'status', '--porcelain'), '', told);
      if (gone) fs.rmSync(w.dir, { recursive: true });
      const note = await w.clear();
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [third ? 1 : 0, false], `${told}: ${note}`);
      if (third) assert.equal(git(kept(w)[0], 'show', ':README.md'), 'staged', told);
      assert.equal(git(w.repo, 'show', `${BRANCH}:README.md`), third ? 'on disk' : 'staged', told);
    } finally { w.done(); }
  }
});
// Real case: a tool kept the git folder of a dependency apart (`git clone --separate-git-dir`), and a fix was staged in its files.
test('a repo in an ignored folder whose checkout is elsewhere stays in place, wherever that is, through every cleanup', async () => {
  for (const [inside, name, beside] of [[true, 'meta'], [false, 'meta'], [false, 'meta/.git'], [false, 'meta/.git', 'built.o'], [false, 'meta/.git', 'README.md'], [false, 'dep/.git/modules/x']] as const) for (const how of ['clear', 'keep', 'save', 'spec', 'spec, unregistered'] as const) {
    const w = withIgnored(), spec = how.startsWith('spec'), top = spec ? path.join(w.tmp, 'views', 'view-1') : w.dir, told = `${how}, ${name}${beside ? ` beside ${beside}` : ''}, checkout ${inside ? 'inside' : 'outside'}`;
    try {
      if (spec) addView(w, top, BRANCH);
      const meta = path.join(top, 'vendor', name), at = inside ? path.join(top, 'vendor/dep') : path.join(w.tmp, 'outside');
      if (name.startsWith('dep/')) git(w.tmp, 'clone', '-q', w.bare, path.join(top, 'vendor/dep'));
      fs.mkdirSync(path.dirname(meta), { recursive: true });
      git(w.tmp, 'clone', '-q', `--separate-git-dir=${meta}`, w.bare, at);
      // What a build left next to it, or a copy of the very file the checkout has, says nothing.
      if (beside) fs.cpSync(path.join(at, 'README.md'), path.join(path.dirname(meta), beside), { preserveTimestamps: true });
      w.stage(at);
      const before = pointer(at), side = git(top, 'rev-parse', '--absolute-git-dir');
      if (how === 'keep' || how === 'save') { git(top, 'checkout', '-q', ...(how === 'save' ? ['--detach'] : [])); write(top, 'work.txt', 'other work'); }
      if (how === 'spec, unregistered') fs.rmSync(side, { recursive: true });
      const run = async () => spec ? closeRepoView(w.repo, top) : how === 'clear' ? w.clear() : how === 'keep' ? keepLocal(w.repo, top, 'box')
        : saveWork({ repo: w.repo, dir: top, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null });
      for (let i = 0; i < 2; i++) {
        const note = await run();
        git(w.repo, 'worktree', 'prune', '--expire', 'now');
        assert.deepEqual([kept(w), pointer(at), git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], [[], before, 'staged', 'on disk'], `${told}: ${note}`);
        if (spec) assert.ok(/the repo at vendor\/\S+ can hold/.test(note) && note.includes(top), `${told}: ${note}`); else assert.match(note, OWN, told);
      }
      fs.rmSync(at, { recursive: true }); fs.rmSync(path.join(top, 'vendor'), { recursive: true });
      if (spec) await closeRepoView(w.repo, top); else await w.clear();
      assert.equal(fs.existsSync(top), false, told);
    } finally { w.done(); }
  }
});
// Real case: projects about git keep whole repos as test data, under names git does not take for one.
test('a repo that is only test data of the project, or of a submodule, pins nothing', async () => {
  const w = withIgnored();
  try {
    for (const at of [w.sub, w.dir]) {
      const data = path.join(at, 'data/empty.gitted');
      git(w.tmp, 'init', '-q', path.join(w.tmp, 'template')); fs.cpSync(path.join(w.tmp, 'template/.git'), data, { recursive: true });
      for (const d of ['objects', 'refs']) write(path.join(data, d), '.keep', '');
      git(at, 'add', '-f', 'data'); git(at, 'commit', '-qam', 'test data');
      if (at === w.sub) { git(at, 'push', '-q', 'origin', 'HEAD:data'); git(at, 'fetch', '-q'); }
    }
    const note = await w.clear();
    assert.deepEqual([note, kept(w), fs.existsSync(w.dir)], ['', [], false]);
  } finally { w.done(); }
});
// Real case: `git --git-dir=vendor/home.git --work-tree=~ add`: files elsewhere kept in a bare repo, staged there.
test('a bare repo that has an index stays in place: somebody uses it with files elsewhere', async () => {
  const w = withIgnored(), at = path.join(w.dir, 'vendor/home.git'), files = path.join(w.tmp, 'files');
  try {
    git(w.tmp, 'init', '-q', '--bare', at); fs.mkdirSync(files); write(files, 'a', 'mine');
    git(files, '--git-dir', at, '--work-tree', files, 'add', 'a');
    assert.match(await w.clear(), OWN);
    assert.equal(git(files, '--git-dir', at, 'show', ':a'), 'mine');
  } finally { w.done(); }
});
// Real case: a dependency cloned with a filter, whose remote is a command of its own (`ext::`): a cleanup must not run it.
test('looking at a clone runs no command it names: no remote, no monitor', async () => {
  const w = withIgnored(), ran = path.join(w.tmp, 'ran'), tool = path.join(w.tmp, 'tool');
  try {
    fs.writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\nexit 1\n`, { mode: 0o755 });
    git(w.bare, 'config', 'uploadpack.allowFilter', 'true');
    const at = path.join(w.dir, 'vendor/dep');
    git(w.tmp, 'clone', '-q', '--filter=tree:0', '--no-checkout', `file://${w.bare}`, at);
    write(at, 'x', 'x'); git(at, 'add', 'x');
    git(at, 'config', 'remote.origin.uploadpack', tool); git(at, 'config', 'core.fsmonitor', tool);
    const note = await w.clear();
    assert.deepEqual([fs.existsSync(ran), kept(w).length || Number(fs.existsSync(w.dir))], [false, 1], note);
  } finally { w.done(); }
});
// Real case: a build hard-links files of the checkout next to its git folder, or has a link to its folder there.
test('a hard link, a moved file or a link to a folder next to a separate git folder does not make it the place of its files', async () => {
  for (const how of ['hard link', 'folder link', 'one moved', 'all moved']) for (const spec of [false, true]) {
    const w = withIgnored(), top = spec ? path.join(w.tmp, 'views/v') : w.dir, meta = path.join(top, 'vendor/meta/.git'), at = path.join(w.tmp, 'outside'), told = `${how}${spec ? ', spec view' : ''}`;
    try {
      if (spec) addView(w, top, BRANCH);
      git(w.repo, 'checkout', '-q', '-b', 'deep'); fs.mkdirSync(path.join(w.repo, 'd')); write(w.repo, 'd/f', 'f'); git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'deep'); git(w.repo, 'push', '-q', 'origin', 'deep');
      fs.mkdirSync(path.dirname(meta), { recursive: true });
      git(w.tmp, 'clone', '-q', '-b', 'deep', `--separate-git-dir=${meta}`, w.bare, at);
      if (how.endsWith('moved')) { fs.renameSync(path.join(at, 'README.md'), path.join(top, 'vendor/meta/README.md')); if (how === 'all moved') fs.renameSync(path.join(at, 'd'), path.join(top, 'vendor/meta/d')); }
      else if (how === 'hard link') fs.linkSync(path.join(at, 'd/f'), path.join(top, 'vendor/meta/f')); else fs.symlinkSync(path.join(at, 'd'), path.join(top, 'vendor/meta/d'));
      if (how === 'hard link') { fs.mkdirSync(path.join(top, 'vendor/meta/d')); fs.linkSync(path.join(at, 'd/f'), path.join(top, 'vendor/meta/d/f')); }
      if (how === 'all moved') git(at, 'read-tree', 'HEAD'); else w.stage(at);
      if (how === 'all moved') { git(at, 'checkout', '-q', '-f', 'HEAD', '--', '.'); for (const f of ['README.md', 'd/f']) fs.renameSync(path.join(at, f), path.join(top, 'vendor/meta', f)); }
      if (spec) await closeRepoView(w.repo, top); else assert.match(await w.clear(), OWN, told);
      assert.deepEqual([kept(w), git(at, 'show', ':README.md')], [[], how === 'all moved' ? 'one' : 'staged'], told);
    } finally { w.done(); }
  }
});
// Real case: `mv outside/src vendor/meta/`: the files in it keep their numbers and times; or a moved file is saved again there.
test('files moved next to a separate git folder, alone or with their folder, do not make it their place, whatever is done to them later', async () => {
  const both = (from: string, to: string) => { for (const n of ['README.md', 'src']) fs.renameSync(path.join(from, n), path.join(to, n)); };
  const moves: Record<string, (from: string, to: string) => void> = {
    'a folder with all files': (from, to) => { git(from, 'rm', '-q', '--cached', 'README.md'); fs.renameSync(path.join(from, 'src'), path.join(to, 'src')); },
    'a file and a folder': both,
    'a folder, then a file': (from, to) => { fs.renameSync(path.join(from, 'src'), path.join(to, 'src')); fs.renameSync(path.join(from, 'README.md'), path.join(to, 'README.md')); },
    'then touched': (from, to) => { both(from, to); for (const n of ['README.md', 'src/f']) fs.utimesSync(path.join(to, n), new Date(), new Date()); },
    'then edited': (from, to) => { both(from, to); for (const n of ['README.md', 'src/f']) fs.appendFileSync(path.join(to, n), 'more'); },
    'then read-only': (from, to) => { both(from, to); fs.chmodSync(path.join(to, 'README.md'), 0o444); fs.chmodSync(path.join(to, 'src/f'), 0o444); },
    'then one written again outside': (from, to) => { both(from, to); git(from, 'checkout-index', '-u', 'src/f'); },
  };
  for (const [what, move] of Object.entries(moves)) for (const spec of [false, true]) {
    const w = withIgnored(), top = spec ? path.join(w.tmp, 'views/v') : w.dir, to = path.join(top, 'vendor/meta'), at = path.join(w.tmp, 'outside'), told = `${what}${spec ? ', spec view' : ''}`;
    try {
      if (spec) addView(w, top, BRANCH);
      git(w.repo, 'checkout', '-q', '-b', 'src'); fs.mkdirSync(path.join(w.repo, 'src')); write(w.repo, 'src/f', 'f'); git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'src'); git(w.repo, 'push', '-q', 'origin', 'src');
      fs.mkdirSync(to, { recursive: true });
      git(w.tmp, 'clone', '-q', '-b', 'src', `--separate-git-dir=${path.join(to, '.git')}`, w.bare, at);
      write(at, 'src/f', 'staged'); git(at, 'add', 'src/f');
      move(at, to);
      const before = pointer(at), note = spec ? (await closeRepoView(w.repo, top), '') : await w.clear();
      assert.deepEqual([kept(w), pointer(at), git(at, 'show', ':src/f')], [[], before, 'staged'], `${told}: ${note}`);
      if (!spec) assert.match(note, OWN, told);
    } finally { w.done(); }
  }
});
// Real case: `git clone --no-checkout --separate-git-dir=...`, or `git init` that way: there is no index until the first checkout.
test('a separate git folder without an index stays in place', async () => {
  for (const how of [['clone', '-q', '--no-checkout'], ['init', '-q']]) for (const spec of [false, true]) {
    const w = withIgnored(), top = spec ? path.join(w.tmp, 'views/v') : w.dir, meta = path.join(top, 'vendor/meta/.git'), at = path.join(w.tmp, 'outside'), told = `${how[0]}${spec ? ', spec view' : ''}`;
    try {
      if (spec) addView(w, top, BRANCH);
      fs.mkdirSync(path.dirname(meta), { recursive: true });
      git(w.tmp, ...how, `--separate-git-dir=${meta}`, ...(how[0] === 'clone' ? [w.bare] : []), at);
      const note = spec ? (await closeRepoView(w.repo, top), '') : await w.clear();
      assert.deepEqual([kept(w), git(at, 'rev-parse', '--absolute-git-dir')], [[], meta], `${told}: ${note}`);
      if (how[0] === 'clone') { git(at, 'checkout', '-q', '-f'); assert.equal(git(at, 'status', '--porcelain'), '', told); }
    } finally { w.done(); }
  }
});
// Real case: the disk of a repo is locked for a while, and a checkout of it is in an ignored folder.
test('a .git file whose repo cannot be reached keeps everything in place; one whose repo is gone does not', async () => {
  for (const how of ['clear', 'keep', 'save', 'spec', 'spec, no repo'] as const) {
    const w = withIgnored(), spec = how.startsWith('spec'), top = spec ? path.join(w.tmp, 'views/v') : w.dir, safe = path.join(w.tmp, 'safe'), other = path.join(safe, 'other'), at = path.join(top, 'vendor/theirs');
    try {
      if (spec) addView(w, top, BRANCH);
      fs.mkdirSync(safe); git(w.tmp, 'clone', '-q', w.bare, other); git(other, 'worktree', 'add', '-q', '-b', 'mine', at); w.stage(at);
      if (how === 'keep' || how === 'save') { git(top, 'checkout', '-q', '--detach'); write(top, 'work.txt', 'other work'); }
      fs.chmodSync(safe, 0);
      const note = spec ? (await closeRepoView(how === 'spec' ? w.repo : '', top), '') : how === 'clear' ? await w.clear() : how === 'keep' ? await keepLocal(w.repo, top, 'box')
        : await saveWork({ repo: w.repo, dir: top, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: null });
      fs.chmodSync(safe, 0o755);
      git(other, 'worktree', 'prune');
      assert.deepEqual([kept(w), git(at, 'show', ':README.md'), fs.readFileSync(path.join(at, 'README.md'), 'utf8')], [[], 'staged', 'on disk'], `${how}: ${note}`);
      if (!spec) assert.match(note, /cannot be read .*It stays at /, how);
      if (how !== 'clear' && !spec) continue;
      fs.rmSync(safe, { recursive: true });
      if (spec) await closeRepoView(w.repo, top); else await w.clear();
      assert.equal(fs.existsSync(top), false, `${how}: its repo is gone`);
    } finally { if (fs.existsSync(safe)) fs.chmodSync(safe, 0o755); w.done(); }
  }
});
test('a worktree or view whose own repo cannot be reached is left as it is', async () => {
  const w = withIgnored(), view = path.join(w.tmp, 'views/v'), all = path.join(w.repo, '.git/worktrees');
  try {
    addView(w, view, BRANCH); w.stage(w.dir);
    const before = pointer(w.dir);
    fs.chmodSync(all, 0);
    const note = await w.clear(); await closeRepoView('', view);
    fs.chmodSync(all, 0o755);
    assert.deepEqual([kept(w), pointer(w.dir), git(w.dir, 'show', ':README.md'), fs.existsSync(path.join(view, 'README.md'))], [[], before, 'staged', true], note);
  } finally { fs.chmodSync(all, 0o755); w.done(); }
});
// Real case: `git remote add local . && git fetch local`: every branch is then a remote branch too, and nothing left this Mac.
test('a commit counts as pushed only when a whole repo outside of what goes has it now', async () => {
  const push = (at: string, url: string, ...more: string[]) => { git(at, 'remote', 'add', 'x', url); for (const [k, v] of more.map((m) => m.split('='))) git(at, 'config', `remote.x.${k}`, v); git(at, 'push', '-q', 'x', 'HEAD:refs/heads/fix'); };
  /** To a repo that no other remote of the clone names. */
  const pushAway = (w: World, at: string) => { const g = path.join(w.tmp, 'g.git'); git(w.tmp, 'init', '-q', '--bare', g); push(at, g); };
  const cases: Record<string, [keeps: boolean | 'in place', (w: IgnoredWorld, at: string, inside: string) => void]> = {
    'itself, as .': [true, (_w, at) => { git(at, 'remote', 'add', 'x', '.'); git(at, 'fetch', '-q', 'x'); }],
    'itself, by its path': [true, (_w, at) => { git(at, 'remote', 'add', 'x', at); git(at, 'fetch', '-q', 'x'); }],
    'itself, as file://': [true, (_w, at) => { git(at, 'remote', 'add', 'x', `file://${at}`); git(at, 'fetch', '-q', 'x'); }],
    'itself, by a link outside': [true, (w, at) => { const l = path.join(w.tmp, 'l'); fs.symlinkSync(at, l); git(at, 'remote', 'add', 'x', l); git(at, 'fetch', '-q', 'x'); }],
    'itself, by a short name of git': [true, (_w, at) => { git(at, 'config', `url.${at}.insteadOf`, 'https://example.invalid/dep'); git(at, 'remote', 'add', 'x', 'https://example.invalid/dep'); git(at, 'fetch', '-q', 'x'); }],
    'itself, in the names of origin': [true, (_w, at) => { git(at, 'remote', 'add', 'x', '.'); git(at, 'config', 'remote.x.fetch', '+refs/heads/*:refs/remotes/origin/*'); git(at, 'fetch', '-q', 'x'); }],
    'a repo beside it': ['in place', (_w, at, inside) => push(at, inside)],
    'the same with a space, as file://': ['in place', (_w, at, inside) => { fs.renameSync(inside, `${inside} b`); push(at, `file://${inside}%20b`); }],
    'pushed beside it, fetched from outside': ['in place', (w, at, inside) => { git(at, 'remote', 'add', 'x', w.bare); git(at, 'config', 'remote.x.pushurl', inside); git(at, 'push', '-q', 'x', 'HEAD:refs/heads/fix'); }],
    'a repo that is gone': [true, (w, at) => { const g = path.join(w.tmp, 'g.git'); git(w.tmp, 'init', '-q', '--bare', g); push(at, g); fs.rmSync(g, { recursive: true }); }],
    'a repo outside': [false, (w, at) => push(at, w.bare)],
    'a repo outside, as file://': [false, (w, at) => push(at, `file://${w.bare}`)],
    'a repo outside, one branch': [false, (w, at) => { git(at, 'remote', 'add', 'x', w.bare); git(at, 'config', 'remote.x.fetch', '+refs/heads/fix:refs/remotes/x/fix'); git(at, 'push', '-q', 'x', 'HEAD:refs/heads/fix'); }],
    // Real case: `git -c remote.origin.pushurl=. push origin HEAD:refs/heads/backup`: origin/backup is there, and no setting says why.
    'itself, by an address for one push': [true, (_w, at) => { git(at, '-c', 'remote.origin.pushurl=.', 'push', '-q', 'origin', 'HEAD:refs/heads/backup'); assert.ok(git(at, 'rev-parse', 'refs/remotes/origin/backup')); }],
    'a branch the repo outside no longer has': [true, (w, at) => { push(at, w.bare); git(w.bare, 'update-ref', '-d', 'refs/heads/fix'); }],
    'a repo outside that borrows from it': [true, (w, at) => { const b = path.join(w.tmp, 'b.git'); git(w.tmp, 'clone', '-q', '--bare', '--shared', at, b); git(at, 'remote', 'add', 'x', b); }],
    'a shallow repo outside': [true, (w, at) => { const b = path.join(w.tmp, 'b.git'); git(w.tmp, 'clone', '-q', '--bare', '--depth', '1', `file://${at}`, b); git(at, 'remote', 'add', 'x', b); }],
    'a checkout outside': [false, (w, at) => { const c = path.join(w.tmp, 'c'); git(w.tmp, 'clone', '-q', w.bare, c); push(at, c); }],
    'a repo outside that went on': [false, (w, at) => { push(at, w.bare); const b = path.join(w.tmp, 'b'); git(w.tmp, 'clone', '-q', '-b', 'fix', w.bare, b); git(b, 'commit', '-q', '--allow-empty', '-m', 'more'); git(b, 'push', '-q', 'origin', 'fix'); }],
    // Its address changes after the push: nothing is asked of the new one, so nobody knows.
    'another machine': [true, (w, at) => { pushAway(w, at); git(at, 'remote', 'set-url', 'x', 'https://example.invalid/dep.git'); }],
    'another machine, by ssh': [true, (w, at) => { pushAway(w, at); git(at, 'remote', 'set-url', 'x', 'git@example.invalid:me/dep.git'); }],
    'a helper': [true, (w, at) => { pushAway(w, at); git(at, 'remote', 'set-url', 'x', 'ext::sh -c x'); }],
  };
  for (const [what, [keeps, make]] of Object.entries(cases)) {
    const w = withIgnored(), inside = path.join(w.dir, 'vendor/up');
    try {
      const at = w.sub, sha = commitIn(at);
      git(w.dir, 'commit', '-qam', 'sub');
      if (what.includes('beside') || what.includes('space')) git(w.tmp, 'init', '-q', '--bare', inside);
      make(w, at, inside);
      const note = await w.clear();
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [keeps === true ? 1 : 0, keeps === 'in place'], `${what}: ${note}`);
      if (keeps) assert.equal(git(path.join(kept(w)[0] ?? w.dir, 'sub'), 'rev-parse', 'HEAD'), sha, what);
    } finally { w.done(); }
  }
});
test('the same when the folder is gone, and beside a repo that stays', async () => {
  for (const where of ['submodule', 'submodule, folder gone', 'submodule pushed beside', 'bare']) {
    const w = withIgnored();
    try {
      let at = w.sub, sha = '';
      if (where === 'bare') { at = w.clone('vendor/dep.git', '--bare'); const x = path.join(w.tmp, 'x'); git(at, 'worktree', 'add', '-q', '--detach', x); sha = commitIn(x); git(at, 'branch', 'fix', sha); git(at, 'worktree', 'remove', x); } else sha = commitIn(at);
      const up = where === 'submodule pushed beside' ? path.join(w.dir, 'vendor/up') : '.';
      if (up !== '.') git(w.tmp, 'init', '-q', '--bare', up);
      git(at, 'remote', 'add', 'x', up); if (up !== '.') git(at, 'push', '-q', 'x', 'HEAD:refs/heads/fix'); git(at, 'fetch', '-q', 'x');
      if (where.startsWith('submodule')) { git(w.dir, 'add', 'sub'); git(w.dir, 'commit', '-qm', 'sub'); }
      if (where === 'submodule, folder gone') fs.rmSync(w.dir, { recursive: true });
      const note = await w.clear();
      const moved = !['bare', 'submodule pushed beside'].includes(where), now = moved ? kept(w)[0] : w.dir;
      assert.equal(kept(w).length, moved ? 1 : 0, `${where}: ${note}`);
      const repo = where === 'bare' ? at : path.join(git(now, 'rev-parse', '--absolute-git-dir'), 'modules/sub');
      assert.equal(git(w.tmp, '--git-dir', repo, '--work-tree', w.tmp, 'cat-file', '-t', sha), 'commit', where);
    } finally { w.done(); }
  }
});
// Real case: a submodule from a server that no cleanup may ask; the developer's own checkout has it too.
test('a submodule from another machine goes when the main checkout has its commits, and is kept when not', async () => {
  for (const has of [true, false]) {
    const w = withSub();
    try {
      if (has) { git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); assert.ok(fs.existsSync(path.join(w.repo, '.git/modules/sub/HEAD'))); }
      git(w.sub, 'remote', 'set-url', 'origin', 'https://example.invalid/sub.git');
      const note = await w.clear();
      assert.deepEqual([kept(w).length, fs.existsSync(w.dir)], [has ? 0 : 1, false], `${has}: ${note}`);
    } finally { w.done(); }
  }
});
// Real case: `git rm --cached sub` and `sub/` in .gitignore: the project has no pointer to it any more, and its files stay on disk.
test('work in a submodule the project no longer tracks is kept: announced, edited, new or staged; without any it goes', async () => {
  const works: Record<string, (at: string, w: IgnoredWorld) => (now: string) => void> = {
    'announced': (at, w) => { w.out(at, 'new.ts'); git(at, 'add', '-f', '-N', 'out/new.ts'); return (now) => assert.equal(fs.readFileSync(path.join(now, 'out/new.ts'), 'utf8'), 'mine'); },
    'edited': (at) => { write(at, 'README.md', 'mine'); return (now) => assert.equal(fs.readFileSync(path.join(now, 'README.md'), 'utf8'), 'mine'); },
    'staged': (at, w) => { w.stage(at); return (now) => assert.equal(git(now, 'show', ':README.md'), 'staged'); },
    'new': (at) => { write(at, 'mine.txt', 'mine'); return (now) => assert.equal(fs.readFileSync(path.join(now, 'mine.txt'), 'utf8'), 'mine'); },
    'none': () => () => {},
  };
  for (const [what, make] of Object.entries(works)) for (const where of ['sub', 'vendor/dep/in']) for (const lost of [false, true]) {
    if (where !== 'sub' && what === 'new') continue; // a new file in an ignored clone is build output
    const w = withIgnored(), told = `${what}, ${where}${lost ? ', a run that lost its card' : ''}`;
    try {
      const top = where === 'sub' ? w.dir : w.cloneWithSub('vendor/dep'), name = path.basename(where);
      git(top, 'rm', '-q', '--cached', name); fs.appendFileSync(path.join(top, '.gitignore'), `${name}/\n`); git(top, 'add', '.gitignore'); git(top, 'commit', '-qm', 'without it');
      if (where !== 'sub') git(top, 'push', '-q', 'origin', 'HEAD:refs/heads/without');
      const check = make(path.join(w.dir, where), w), note = lost ? await keepLocal(w.repo, w.dir, 'box') : await w.clear();
      assert.equal(kept(w).length, what === 'none' || where !== 'sub' ? 0 : 1, `${told}: ${note}`);
      if (what !== 'none') check(path.join(kept(w)[0] ?? w.dir, where));
    } finally { w.done(); }
  }
});
