// A cleanup takes nothing from a repo it cannot prove disposable: it stays in its place, with a note that says where and why. Real
// git, and only the public functions of src/lib/keep-work.ts and src/lib/spec-flow.ts. Each test first looks at the work itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { clearWorktree, keepLocal, saveWork } from '../src/lib/keep-work.ts';
import { closeRepoView } from '../src/lib/spec-flow.ts';

const CARD = 'web.t-one', BRANCH = `dasks/${CARD}`, KINDS = ['card', 'spec'] as const;
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const read = (p: string) => fs.readFileSync(p, 'utf8');
const stage = (at: string) => { fs.writeFileSync(path.join(at, 'README.md'), 'staged'); git(at, 'add', 'README.md'); fs.writeFileSync(path.join(at, 'README.md'), 'on disk'); };

/** A project that ignores `vendor/` and `out/`, with a card's worktree or a spec's view of it at `dir`; `clean` ends that one. */
function world(kind: typeof KINDS[number] = 'card') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-kept-'))), at = (p: string) => path.join(tmp, p);
  const bare = at('remote.git'), repo = at('repo'), dir = kind === 'card' ? at(`trees/${CARD}`) : at('views/view-1');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare); git(tmp, 'clone', '-q', bare, repo); git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\n'); fs.writeFileSync(path.join(repo, '.gitignore'), 'vendor/\nout/\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'init'); git(repo, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(path.dirname(dir));
  const add = () => {
    git(repo, 'worktree', 'add', '-q', ...(kind === 'card' ? ['-b', BRANCH] : ['--detach']), dir, 'origin/main');
    if (kind === 'spec') fs.writeFileSync(path.join(git(dir, 'rev-parse', '--absolute-git-dir'), 'dasks-view'), `${dir}\n`); // as openRepoView marks one
  };
  /** Ends it as the runner does; then somebody prunes the project's worktrees. */
  const clean = async () => {
    if (kind === 'spec' && fs.existsSync(dir)) execFileSync('chmod', ['-R', 'a-w', dir]); // as every view is
    const note = kind === 'card' ? await clearWorktree({ repo, dir, card: CARD, machine: 'box' }) : await closeRepoView(repo, dir);
    git(repo, 'worktree', 'prune', '--expire', 'now');
    return note;
  };
  return { tmp, bare, repo, dir, at, add, clean, vendor: path.join(dir, 'vendor'), side: () => git(dir, 'rev-parse', '--absolute-git-dir'), done: () => { execFileSync('chmod', ['-R', 'u+rwX', tmp]); fs.rmSync(tmp, { recursive: true, force: true }); } };
}
type World = ReturnType<typeof world>;
/** The repo is gone by the user's hand: the rest is build output, and goes. */
async function goes(w: World, told: string) {
  fs.mkdirSync(path.join(w.dir, 'out'), { recursive: true }); fs.writeFileSync(path.join(w.dir, 'out/built.js'), 'output');
  assert.equal(await w.clean(), '', `${told}: without it`);
  assert.equal(fs.existsSync(w.dir), false, told);
}

for (const kind of KINDS) {
  // Real case: `git clone --separate-git-dir=vendor/meta/.git <url> ~/dep`; a tool then ran `git -C vendor/meta reset --hard HEAD`,
  // which writes every file next to the git folder too: it looks like a clean clone of its own.
  test(`${kind}: a git folder kept apart from its checkout stays, though a reset wrote its files beside it`, async () => {
    const w = world(kind), meta = path.join(w.vendor, 'meta'), outside = w.at('outside');
    try {
      w.add(); fs.mkdirSync(meta, { recursive: true });
      git(w.tmp, 'clone', '-q', `--separate-git-dir=${path.join(meta, '.git')}`, w.bare, outside);
      git(meta, 'reset', '-q', '--hard', 'HEAD');
      assert.equal(git(meta, 'status', '--porcelain'), '', 'it looks like a clone of its own');
      const note = await w.clean();
      assert.deepEqual([git(outside, 'rev-parse', '--absolute-git-dir'), git(outside, 'status', '--porcelain'), read(path.join(outside, 'README.md'))], [path.join(meta, '.git'), '', 'one\n'], note);
      assert.ok(note.includes('the repo at vendor/meta/.git can hold') && note.includes(w.dir), note);
      stage(outside);
      assert.equal(git(outside, 'show', ':README.md'), 'staged', 'and one can go on working in it');
      fs.rmSync(outside, { recursive: true }); fs.rmSync(meta, { recursive: true });
      await goes(w, kind);
    } finally { w.done(); }
  });

  // Real case: a sync tool keeps the `.git` files of its checkouts in one folder, and puts a link to it in each.
  test(`${kind}: a checkout of another repo whose .git is a link to its pointer stays, staged and on disk`, async () => {
    const w = world(kind), other = w.at('other'), at = path.join(w.vendor, 'theirs'), far = w.at('far');
    try {
      w.add(); git(w.tmp, 'clone', '-q', w.bare, other); git(other, 'worktree', 'add', '-q', '-b', 'mine', at);
      fs.renameSync(path.join(at, '.git'), w.at('pointer')); fs.symlinkSync(w.at('pointer'), path.join(at, '.git'));
      stage(at);
      const note = await w.clean();
      git(other, 'worktree', 'prune', '--expire', 'now');
      assert.deepEqual([git(at, 'show', ':README.md'), read(path.join(at, 'README.md'))], ['staged', 'on disk'], note);
      assert.ok(note.includes('another checkout is at vendor/theirs') && note.includes(w.dir), note);
      fs.rmSync(at, { recursive: true });
      // A link to any other folder is only a link: what it leads to has a repo, and says nothing of this one.
      git(w.tmp, 'clone', '-q', w.bare, far); fs.symlinkSync(far, path.join(w.vendor, 'far'));
      await goes(w, kind);
      assert.equal(git(far, 'status', '--porcelain'), '');
    } finally { w.done(); }
  });

  // Real case: a tool wrote the name `.git` in capitals. A Mac's disk opens it for git all the same; copied to a disk that tells them
  // apart, git does not find it, but it still leads to the index, and naming it back is all it takes.
  test(`${kind}: a checkout, repo or submodule whose .git is spelled in capitals stays, on a disk that tells them apart too`, async () => {
    const w = world(kind), other = w.at('other'), at = path.join(w.vendor, 'theirs'), meta = path.join(w.vendor, 'meta'), outside = w.at('outside'), sub = path.join(w.dir, 'sub');
    const capitals = (folder: string) => { fs.renameSync(path.join(folder, '.git'), path.join(folder, '.git-')); fs.renameSync(path.join(folder, '.git-'), path.join(folder, '.GIT')); };
    try {
      git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
      w.add(); git(w.tmp, 'clone', '-q', w.bare, other); git(other, 'worktree', 'add', '-q', '-b', 'mine', at);
      stage(at); const index = git(at, 'rev-parse', '--absolute-git-dir'); capitals(at);
      let note = await w.clean();
      if (fs.existsSync(path.join(at, '.git'))) git(other, 'worktree', 'prune', '--expire', 'now'); // elsewhere its own repo takes it for gone
      assert.deepEqual([git(w.tmp, '--git-dir', index, '--work-tree', at, 'show', ':README.md'), read(path.join(at, 'README.md'))], ['staged', 'on disk'], note);
      assert.ok(note.includes('another checkout is at vendor/theirs'), note);
      fs.rmSync(at, { recursive: true });
      fs.mkdirSync(meta); git(w.tmp, 'clone', '-q', `--separate-git-dir=${path.join(meta, '.git')}`, w.bare, outside); git(meta, 'reset', '-q', '--hard', 'HEAD');
      capitals(meta);
      note = await w.clean();
      assert.equal(git(w.tmp, '--git-dir', path.join(meta, '.GIT'), '--work-tree', outside, 'status', '--porcelain'), '', note);
      assert.ok(note.includes('the repo at vendor/meta/.GIT can hold'), note);
      fs.rmSync(meta, { recursive: true });
      // Of this one only the pointer tells: the project has none to it, and its repo does not say where it is.
      git(w.dir, 'submodule', '--quiet', 'update', '--init');
      git(w.dir, 'rm', '-q', '--cached', 'sub'); fs.appendFileSync(path.join(w.dir, '.gitignore'), 'sub/\n'); git(w.dir, 'add', '.gitignore'); git(w.dir, 'commit', '-qm', 'without it');
      if (kind === 'spec') git(w.repo, 'branch', 'hold', git(w.dir, 'rev-parse', 'HEAD'));
      git(w.tmp, 'config', '--file', path.join(w.side(), 'modules/sub/config'), '--unset', 'core.worktree');
      fs.writeFileSync(path.join(sub, 'README.md'), 'mine'); capitals(sub);
      note = await w.clean();
      const around = path.dirname(w.dir);
      assert.deepEqual(fs.readdirSync(around).map((n) => read(path.join(around, n, 'sub/README.md'))), ['mine'], note);
      assert.match(note, /sub\/README\.md is in no commit|the files in sub cannot be compared with a commit/);
    } finally { w.done(); }
  });

  // Real case: build output and data have such names too: a `Head` template, an `OBJECTS` folder of models, a pointer to a repo long gone.
  test(`${kind}: files that only have a name of git's, in capitals or not, go; a repo the project tracks as data does too`, async () => {
    const w = world(kind), data = path.join(w.repo, 'data/repo.gitted'), from = w.at('data');
    try {
      git(w.tmp, 'init', '-q', from); fs.cpSync(path.join(from, '.git'), data, { recursive: true });
      for (const d of ['objects', 'refs']) fs.writeFileSync(path.join(data, d, '.keep'), '');
      git(w.repo, 'add', '-f', 'data'); git(w.repo, 'commit', '-qm', 'data'); git(w.repo, 'push', '-q', 'origin', 'main');
      w.add();
      for (const [name, text] of [['a/.GIT', 'notes'], ['b/.Git', 'gitdir: ../../../nowhere/.git/modules/x\n'], ['b/file', 'x'], ['c/Head', '<head>'], ['d/OBJECTS/cup.obj', 'v 0 0 0'], ['e/.GIT/readme', 'x'], ['f/worktrees/a/GITDIR', 'x']]) {
        fs.mkdirSync(path.dirname(path.join(w.vendor, name)), { recursive: true }); fs.writeFileSync(path.join(w.vendor, name), text);
      }
      await goes(w, kind);
    } finally { w.done(); }
  });

  // Real case: a bare cache's objects are temporarily offline. Its branch names are still needed on recovery.
  test(`${kind}: a bare repo without its objects keeps its local refs`, async () => {
    const w = world(kind), cache = path.join(w.dir, 'vendor/cache.git'), objects = path.join(cache, 'objects');
    try {
      w.add();
      git(w.tmp, 'clone', '-q', '--bare', w.bare, cache);
      git(cache, 'branch', 'private');
      const tip = git(cache, 'rev-parse', 'private');
      fs.renameSync(objects, w.at('offline'));
      const note = await w.clean();
      assert.ok(note.includes('vendor/cache.git') && fs.existsSync(cache), note);
      fs.renameSync(w.at('offline'), objects);
      assert.equal(git(cache, 'rev-parse', 'private'), tip);
    } finally { w.done(); }
  });

  // Real case: `git add -f vendor/cache.git/HEAD`: one file of a bare repo is in the project, its commits are in no other place.
  test(`${kind}: a bare repo of which the project tracks only HEAD stays, with its local commits`, async () => {
    const w = world(kind), rel = 'vendor/cache.git', cache = path.join(w.dir, rel), x = w.at('x');
    try {
      const track = (top: string) => { git(w.tmp, 'clone', '-q', '--bare', w.bare, path.join(top, rel)); git(top, 'add', '-f', `${rel}/HEAD`); git(top, 'commit', '-qm', 'cache'); };
      if (kind === 'card') { w.add(); track(w.dir); } else { track(w.repo); git(w.repo, 'push', '-q', 'origin', 'main'); w.add(); git(w.tmp, 'clone', '-q', '--bare', w.bare, w.at('b.git')); fs.cpSync(w.at('b.git'), cache, { recursive: true }); }
      git(cache, 'worktree', 'add', '-q', '-b', 'fix', x); fs.writeFileSync(path.join(x, 'fix'), 'mine'); git(x, 'add', 'fix'); git(x, 'commit', '-qm', 'fix'); git(cache, 'worktree', 'remove', x);
      assert.equal(git(w.dir, 'status', '--porcelain'), '');
      const note = await w.clean();
      assert.equal(git(cache, 'show', 'fix:fix'), 'mine', note);
      assert.ok(note.includes(`the repo at ${rel} can hold`) && note.includes(w.dir), note);
    } finally { w.done(); }
  });

  // Real case: a disk that was full, or a cleaner of its own, took a file of a clone's git folder; its staged work is still there.
  test(`${kind}: an ignored clone that lost a part of its git folder stays, with its index and objects`, async () => {
    for (const lost of [['HEAD'], ['refs', 'packed-refs'], ['config'], ['HEAD', 'refs', 'packed-refs', 'config'], ['objects'], ['index', 'HEAD', 'config']]) {
      const w = world(kind), at = path.join(w.vendor, 'dep'), dot = path.join(at, '.git'), told = `${kind}, without ${lost.join(', ')}`;
      try {
        w.add(); git(w.tmp, 'clone', '-q', w.bare, at); stage(at);
        const blob = git(at, 'rev-parse', ':README.md'), object = path.join(dot, 'objects', blob.slice(0, 2), blob.slice(2));
        for (const n of lost) fs.rmSync(path.join(dot, n), { recursive: true, force: true });
        const left = [path.join(dot, 'index'), object].filter((p) => fs.existsSync(p)), before = left.map((p) => fs.readFileSync(p));
        const note = await w.clean();
        assert.deepEqual(left.map((p) => fs.existsSync(p) && fs.readFileSync(p)), before, `${told}: ${note}`);
        assert.equal(read(path.join(at, 'README.md')), 'on disk', told);
        assert.ok(note.includes('the repo at vendor/dep/.git can hold') && note.includes(w.dir), `${told}: ${note}`);
        fs.rmSync(at, { recursive: true });
        await goes(w, told);
      } finally { w.done(); }
    }
  });

  // Real case: a hook set up the submodule, somebody staged a file there, and the folder was then deleted by hand. What git still
  // has of it is the only copy, also when the submodule's repo lost its settings.
  test(`${kind}: what only git's side of a submodule has survives, with or without the folder and the submodule's config`, async () => {
    for (const gone of [true, false]) for (const config of [true, false]) {
      const w = world(kind), told = `${kind}, ${gone ? 'folder gone' : 'folder there'}, ${config ? 'whole' : 'config lost'}`;
      try {
        git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
        w.add(); git(w.dir, 'submodule', '--quiet', 'update', '--init'); stage(path.join(w.dir, 'sub'));
        const side = w.side(), module = path.join(side, 'modules/sub'), index = fs.readFileSync(path.join(module, 'index'));
        if (!config) fs.rmSync(path.join(module, 'config'));
        if (gone) fs.rmSync(w.dir, { recursive: true });
        const note = await w.clean();
        // A card's git side can have a new name: the note, or the folder it was set aside with, says where.
        const all = path.join(w.repo, '.git/worktrees'), now = fs.readdirSync(all).map((id) => path.join(all, id)).find((s) => fs.existsSync(path.join(s, 'modules/sub/index')));
        assert.ok(now && index.equals(fs.readFileSync(path.join(now, 'modules/sub/index'))), `${told}: ${note}`);
        if (kind === 'spec') assert.ok(note.includes(`Git keeps its part of it, locked, at ${side}.`), `${told}: ${note}`);
        else if (gone) assert.ok(note.includes(now), `${told}: ${note}`); else assert.ok(/It stays at |stay on box at /.test(note), `${told}: ${note}`);
      } finally { w.done(); }
    }
  });

  // Real case: a post-checkout hook sets up the submodules and announces a file the project ignores (`git add -f -N`), in the project
  // or in a submodule whose commits its remote on this disk has. The text is on disk only, also when a tool then took a `.git` file.
  test(`${kind}: an ignored file only announced to git stays, in the checkout or in a submodule of any depth`, async () => {
    for (const [where, lost] of [['.', ''], ['sub', ''], ['sub/deep', ''], ['sub', 'pointer'], ['sub/deep', 'pointer'], ['sub', 'index entry'], ['sub', 'setting']]) {
      const w = world(kind), told = `${kind}, in ${where}${lost && `, without its ${lost}`}`, at = path.join(w.dir, where), file = path.join(at, 'out/work.ts');
      try {
        const middle = w.at('middle.git'), made = w.at('middle');
        git(w.tmp, 'clone', '-q', '--bare', w.bare, middle); git(w.tmp, 'clone', '-q', middle, made);
        git(made, 'submodule', '--quiet', 'add', w.bare, 'deep'); git(made, 'commit', '-qm', 'deep'); git(made, 'push', '-q', 'origin', 'main');
        git(w.repo, 'submodule', '--quiet', 'add', middle, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
        w.add(); git(w.dir, 'submodule', '--quiet', 'update', '--init', '--recursive');
        fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, 'the only copy'); git(at, 'add', '-f', '-N', 'out/work.ts');
        const index = path.join(git(at, 'rev-parse', '--absolute-git-dir'), 'index'), before = fs.readFileSync(index);
        const pointer = path.join(at, '.git'), contents = read(pointer);
        if (lost === 'pointer') fs.rmSync(pointer);
        if (lost === 'index entry') git(w.dir, 'update-index', '--force-remove', where);
        if (lost === 'setting') git(w.tmp, 'config', '--file', path.join(path.dirname(index), 'config'), '--unset', 'core.worktree');
        const note = await w.clean();
        const kept = fs.readdirSync(path.dirname(w.dir)).map((n) => path.join(path.dirname(w.dir), n, where));
        assert.deepEqual(kept.map((k) => read(path.join(k, 'out/work.ts'))), ['the only copy'], `${told}: ${note}`);
        if (kind === 'spec') assert.ok(before.equals(fs.readFileSync(index)), told); // before git status writes it anew
        if (!lost) assert.match(git(kept[0], 'status', '--porcelain'), /^ ?A out\/work\.ts$/m, told);
        if (kind === 'card') continue; // set aside, or left there: the other tests say which
        assert.ok(note.includes(path.join(where, 'out/work.ts')) && note.includes(w.dir) && /Git keeps its part of it, locked, at /.test(note), `${told}: ${note}`);
        fs.rmSync(file);
        // Without its pointer, a populated directory could be unrelated work. Repair it before cleanup.
        if (lost === 'pointer') {
          assert.ok((await w.clean()).includes(w.dir));
          assert.ok(fs.existsSync(at));
          fs.chmodSync(at, 0o755);
          fs.writeFileSync(pointer, contents);
        }
        await goes(w, told);
      } finally { w.done(); }
    }
  });

  // Real case: `git rm --cached sub` and `sub/` in .gitignore, or a hook that sets up the submodules and then switches to a branch
  // without them: git leaves the files there, and no commit, index or status of the project names them any more.
  test(`${kind}: work in a submodule the project has no pointer to any more stays, though its .git file or setting is lost; without any it goes`, async () => {
    const w = world(kind), middle = w.at('middle.git'), made = w.at('middle'); // one for all: only the worktree is made anew
    const works: Record<string, [file: string, make: (sub: string) => void]> = {
      announced: ['out/work.ts', (sub) => { fs.mkdirSync(path.join(sub, 'out')); fs.writeFileSync(path.join(sub, 'out/work.ts'), 'mine'); git(sub, 'add', '-f', '-N', 'out/work.ts'); }],
      edited: ['README.md', (sub) => fs.writeFileSync(path.join(sub, 'README.md'), 'mine')],
      'edited in its own submodule': ['deep/README.md', (sub) => fs.writeFileSync(path.join(sub, 'deep/README.md'), 'mine')],
      new: ['work.ts', (sub) => fs.writeFileSync(path.join(sub, 'work.ts'), 'mine')],
      staged: ['README.md', (sub) => { fs.writeFileSync(path.join(sub, 'README.md'), 'mine'); git(sub, 'add', 'README.md'); }],
      none: ['README.md', () => {}],
    };
    const losses: Record<string, (sub: string, module: string) => void> = {
      nothing: () => {}, 'its .git file': (sub) => fs.rmSync(path.join(sub, '.git')), 'where its .git file leads': (sub) => fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../nowhere\n'),
      'its setting': (_sub, module) => { git(w.tmp, 'config', '--file', path.join(module, 'config'), '--unset', 'core.worktree'); },
      'both': (sub, module) => { fs.rmSync(path.join(sub, '.git')); git(w.tmp, 'config', '--file', path.join(module, 'config'), '--unset', 'core.worktree'); },
      'what its HEAD names': (_sub, module) => fs.writeFileSync(path.join(module, 'HEAD'), 'ref: refs/heads/gone\n'),
    };
    try {
      git(w.tmp, 'clone', '-q', '--bare', w.bare, middle); git(w.tmp, 'clone', '-q', middle, made);
      git(made, 'submodule', '--quiet', 'add', w.bare, 'deep'); git(made, 'commit', '-qm', 'deep'); git(made, 'push', '-q', 'origin', 'main');
      git(w.repo, 'submodule', '--quiet', 'add', '--name', 'libs/other', middle, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main'); // its name is not its path
      git(w.repo, 'rm', '-q', '--cached', 'sub'); fs.appendFileSync(path.join(w.repo, '.gitignore'), 'sub/\n'); git(w.repo, 'add', '.gitignore'); git(w.repo, 'commit', '-qm', 'without it'); git(w.repo, 'push', '-q', 'origin', 'HEAD:without');
      const ends = kind === 'spec' ? { closed: w.clean } : { cleared: w.clean, 'its card lost': async () => { const note = await keepLocal(w.repo, w.dir, 'box'); git(w.repo, 'worktree', 'prune', '--expire', 'now'); return note; } };
      for (const [work, [rel, make]] of Object.entries(works)) for (const [loss, lose] of Object.entries(losses)) for (const [end, run] of Object.entries(ends)) {
        if (!['nothing', 'its .git file'].includes(loss) && !['edited', 'none'].includes(work)) continue; // each kind of work, then each loss
        const told = `${kind}, ${work}, lost: ${loss}, ${end}`, around = path.dirname(w.dir), sub = path.join(w.dir, 'sub');
        w.add(); git(w.dir, 'submodule', '--quiet', 'update', '--init', '--recursive');
        if (kind === 'card') { git(w.dir, 'rm', '-q', '--cached', 'sub'); fs.appendFileSync(path.join(w.dir, '.gitignore'), 'sub/\n'); git(w.dir, 'add', '.gitignore'); git(w.dir, 'commit', '-qm', 'without it'); }
        else git(w.dir, 'checkout', '-q', '--detach', 'origin/without');
        assert.equal(git(w.dir, 'status', '--porcelain'), '', told);
        make(sub); lose(sub, path.join(w.side(), 'modules/libs/other'));
        const text = read(path.join(sub, rel)), note = await run();
        const left = fs.readdirSync(around).map((n) => path.join(around, n));
        if (work === 'none' && ['nothing', 'its setting'].includes(loss)) {
          assert.equal(note, '', told);
          if (end !== 'its card lost') assert.deepEqual(left, [], told); // that end only looks: the cleanup after it removes
        } else {
          assert.deepEqual(left.map((k) => read(path.join(k, 'sub', rel))), [text], `${told}: ${note}`);
          assert.ok(note.includes(left[0]), `${told}: ${note}`);
          if (kind === 'spec') assert.ok(/ sub\b/.test(note) || note.includes('modules/libs/other'), `${told}: ${note}`);
        }
        for (const k of left) { execFileSync('chmod', ['-R', 'u+w', k]); fs.rmSync(k, { recursive: true }); }
        fs.rmSync(path.join(w.repo, '.git/worktrees'), { recursive: true, force: true }); if (kind === 'card') git(w.repo, 'branch', '-q', '-D', BRANCH);
      }
    } finally { w.done(); }
  });

  // Real case: `mkdir vendor && mv sub vendor/sub`: its .git file and the setting of its repo are paths, and both lead nowhere then.
  test(`${kind}: a submodule moved by hand stays with its work; one taken out, or replaced by files of the project, holds nothing`, async () => {
    const cases: Record<string, [stays: boolean, (w: World, sub: string) => void]> = {
      'moved into an ignored folder': [true, (w, sub) => { fs.writeFileSync(path.join(sub, 'README.md'), 'mine'); fs.mkdirSync(w.vendor); fs.renameSync(sub, path.join(w.vendor, 'sub')); }],
      'moved, its setting lost too': [true, (w, sub) => { const config = path.join(w.side(), 'modules/sub/config'); fs.writeFileSync(path.join(sub, 'README.md'), 'mine'); fs.mkdirSync(w.vendor); fs.renameSync(sub, path.join(w.vendor, 'sub')); git(w.tmp, 'config', '--file', config, '--unset', 'core.worktree'); }],
      'moved, and files of the project in its place': [true, (w, sub) => { fs.writeFileSync(path.join(sub, 'README.md'), 'mine'); fs.mkdirSync(w.vendor); fs.renameSync(sub, path.join(w.vendor, 'sub')); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'own'), 'own'); git(w.dir, 'add', 'sub'); git(w.dir, 'commit', '-qm', 'own'); }],
      'deleted': [false, (_w, sub) => fs.rmSync(sub, { recursive: true })],
      'deinitialized': [false, (w, sub) => { git(w.dir, 'checkout', '-q', '--detach', 'origin/main'); git(w.dir, 'submodule', '--quiet', 'deinit', '-f', 'sub'); assert.deepEqual(fs.readdirSync(sub), []); if (kind === 'card') git(w.dir, 'checkout', '-q', BRANCH); }],
      'replaced by files of the project': [false, (w, sub) => { fs.rmSync(sub, { recursive: true }); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'own'), 'own'); git(w.dir, 'add', 'sub'); git(w.dir, 'commit', '-qm', 'own'); }],
    };
    for (const [what, [stays, make]] of Object.entries(cases)) {
      const w = world(kind), told = `${kind}, ${what}`, sub = path.join(w.dir, 'sub');
      try {
        git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
        w.add(); git(w.dir, 'submodule', '--quiet', 'update', '--init');
        git(w.dir, 'rm', '-q', '--cached', 'sub'); git(w.dir, 'commit', '-qm', 'without it');
        make(w, sub);
        if (kind === 'spec') git(w.repo, 'branch', 'hold', git(w.dir, 'rev-parse', 'HEAD')); // the commit itself is not what is at risk here
        assert.equal(git(w.dir, 'status', '--porcelain'), '', told);
        const note = await w.clean(), around = path.dirname(w.dir), left = fs.readdirSync(around).map((n) => path.join(around, n));
        if (!stays) { assert.deepEqual([note, left], ['', []], told); continue; }
        assert.deepEqual(left.map((k) => read(path.join(k, 'vendor/sub/README.md'))), ['mine'], `${told}: ${note}`);
        assert.ok(note.includes('the files in vendor/sub cannot be compared') && note.includes(left[0]), `${told}: ${note}`);
      } finally { w.done(); }
    }
  });

  // Real case: the project's .git folder is on a disk that became read-only, or belongs to another user: git can lock nothing.
  test(`${kind}: a lock that fails is told, with the place that is at risk, and the next cleanup tries again`, async () => {
    const w = world(kind);
    let side = '';
    try {
      git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
      w.add(); git(w.dir, 'submodule', '--quiet', 'update', '--init'); stage(path.join(w.dir, 'sub'));
      side = w.side(); fs.rmSync(w.dir, { recursive: true }); fs.chmodSync(side, 0o555);
      const end = () => (kind === 'card' ? clearWorktree({ repo: w.repo, dir: w.dir, card: CARD, machine: 'box' }) : closeRepoView(w.repo, w.dir)), note = await end();
      assert.ok(/could not be locked/.test(note) && /worktree prune can delete/.test(note) && note.includes(side), note);
      fs.chmodSync(side, 0o755);
      const again = await end();
      assert.doesNotMatch(again, /could not be locked/);
      git(w.repo, 'worktree', 'prune', '--expire', 'now');
      const all = path.join(w.repo, '.git/worktrees');
      assert.ok(fs.readdirSync(all).some((id) => fs.existsSync(path.join(all, id, 'modules/sub/index'))), again);
    } finally { if (fs.existsSync(side)) fs.chmodSync(side, 0o755); w.done(); }
  });
}

// Real case: a stopped run left an edit, a file it had only announced (`git add -f -N`), and one it had added, both of which the
// project ignores.
test('a save publishes the edit alone; the ignored files somebody added stay on this Mac, and the note says where', async () => {
  const w = world();
  try {
    w.add();
    fs.writeFileSync(w.at('gitleaks'), '#!/bin/bash\necho "INF 1 commits scanned." >&2\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(w.dir, 'out')); fs.writeFileSync(path.join(w.dir, 'README.md'), 'edited');
    fs.writeFileSync(path.join(w.dir, 'out/announced.ts'), 'announced'); git(w.dir, 'add', '-f', '-N', 'out/announced.ts');
    fs.writeFileSync(path.join(w.dir, 'out/added.ts'), 'added'); git(w.dir, 'add', '-f', 'out/added.ts');
    const saved = await saveWork({ repo: w.repo, dir: w.dir, branch: BRANCH, base: 'origin/main', card: CARD, machine: 'box', reason: 'timeout', gitleaks: w.at('gitleaks') });
    const note = `${saved} ${await w.clean()}`;
    assert.match(saved, /^Work saved: branch /);
    assert.deepEqual([git(w.bare, 'diff', '--name-only', 'main', BRANCH), git(w.bare, 'show', `${BRANCH}:README.md`)], ['README.md', 'edited'], note);
    const kept = fs.readdirSync(w.at('trees')).map((n) => w.at(`trees/${n}`));
    assert.equal(kept.length, 1, note);
    assert.deepEqual(['announced', 'added'].map((n) => read(path.join(kept[0], `out/${n}.ts`))), ['announced', 'added']);
    assert.ok(note.includes(kept[0]), note);
  } finally { w.done(); }
});
