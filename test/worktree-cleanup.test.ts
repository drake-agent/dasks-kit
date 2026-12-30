// What the cleanup of one worktree may touch: only that one (never `git worktree prune`), and never a commit that only a repo
// inside it has. Real git, and only the public functions of src/lib/keep-work.ts and src/lib/spec-flow.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { addWorktree, clearWorktree, keepLocal, lockOf, registeredSide, saveWork } from '../src/lib/keep-work.ts';
import { cleanStaleCliViews, closeRepoView, openRepoView } from '../src/lib/spec-flow.ts';
import { runCard } from '../src/lib/run-flow.ts';
import { type FlowEnv } from '../src/lib/flow-env.ts';
import { emptyState } from '../src/lib/runner-state.ts';
import { runnerConfig } from '../src/lib/runner-settings.ts';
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
  git(repo, 'config', 'core.hooksPath', path.join(repo, '.git/hooks')); // not those of whoever runs the tests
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

// ---------- a spec view, or what is in its place now ----------

/** A view of the repo as `dask spec` makes it, by a process that is gone. */
const openView = (w: World) => openRepoView({ kind: 'local', path: w.repo }, path.join(w.tmp, 'views'), path.join(w.tmp, 'cache'), 'card', null, 'cli-123-').dir;
/** A view at a path and commit of the test's choice, with the mark openRepoView gives one. */
function addView(w: World, at: string, commit: string) {
  git(w.repo, 'worktree', 'add', '-q', '--detach', at, commit);
  fs.writeFileSync(path.join(git(at, 'rev-parse', '--absolute-git-dir'), 'dasks-view'), `${path.join(fs.realpathSync(path.dirname(at)), path.basename(at))}\n`);
}
/** Such a view, and its two cleanups: by the run that made it, and by a later one that finds it. */
function viewed(ignore = '') {
  const w = world(), views = path.join(w.tmp, 'views');
  if (ignore) { fs.writeFileSync(path.join(w.repo, '.gitignore'), ignore); git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'ignore'); git(w.repo, 'push', '-q', 'origin', 'main'); }
  const view = openView(w), side = git(view, 'rev-parse', '--absolute-git-dir');
  /** Its git side; its files can be written from here on. */
  const make = () => { execFileSync('chmod', ['-R', 'u+w', view]); return side; };
  const close = { 'its run': () => closeRepoView(w.repo, view), 'a later run': async () => { const r = await cleanStaleCliViews(views, () => false); assert.deepEqual(r.gone, r.kept.length ? [] : [view]); return r.kept.join(); } };
  const put = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(view, name)), { recursive: true }); fs.writeFileSync(path.join(view, name), text); };
  const files = () => fs.readdirSync(view, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !path.relative(view, e.parentPath).split(path.sep).includes('.git')).map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(view, f), fs.readFileSync(f, 'utf8')]);
  return { ...w, views, view, make, close, put, files };
}
type Viewed = ReturnType<typeof viewed>;
const BY = ['its run', 'a later run'] as const;

// Real case: somebody deleted the folder of a view, and made a worktree of another repo at that path; git's note of the view stayed.
test('a worktree of another repo in the place of a view is not the view: it stays whole, with work in it or not', async () => {
  for (const by of BY) for (const pruned of [false, true]) for (const work of [true, false]) {
    const w = viewed(), b = path.join(w.tmp, 'b'), told = `${by}${pruned ? ', pruned' : ''}${work ? '' : ', clean'}`;
    try {
      const side = w.make(); fs.rmSync(w.view, { recursive: true }); if (pruned) git(w.repo, 'worktree', 'prune', '--expire', 'now');
      git(w.tmp, 'init', '-q', b); fs.writeFileSync(path.join(b, 'f'), 'f'); git(b, 'add', '-A'); git(b, 'commit', '-qm', 'b');
      git(b, 'worktree', 'add', '-q', '--detach', w.view, 'HEAD');
      const theirs = git(w.view, 'rev-parse', '--absolute-git-dir');
      if (work) { w.put('f', 'edited'); w.put('only', 'here'); }
      fs.appendFileSync(path.join(b, '.git/info/exclude'), 'secret\n'); w.put('secret', 'ignored, and nowhere else'); fs.chmodSync(path.join(w.view, 'secret'), 0o400);
      assert.equal(git(w.view, 'status', '--porcelain') === '', !work, told);
      const before = w.files();
      for (let i = 0; i < 2; i++) {
        const note = await w.close[by]();
        for (const repo of [w.repo, b]) git(repo, 'worktree', 'prune', '--expire', 'now');
        assert.deepEqual([w.files(), git(w.view, 'rev-parse', '--absolute-git-dir')], [before, theirs], `${told}: ${note}`);
        assert.match(note, by === 'its run' ? /a worktree of another repo is in its place/ : /nothing shows that dask spec made it/, told);
        assert.ok(note.includes(w.view) && note.includes(theirs), told);
        assert.deepEqual([lockOf(theirs), fs.statSync(path.join(w.view, 'secret')).mode & 0o777], [null, 0o400], told);
      }
      if (by !== 'its run') continue;
      git(b, 'worktree', 'remove', '--force', w.view);
      assert.equal(await w.close[by](), '', told); assert.equal(fs.existsSync(side), false, told);
    } finally { w.done(); }
  }
});

// Real case: somebody removed a view with git, and made a worktree of their own at its path, of the same repo.
test('another worktree of the same repo in the place of a view is not the view: it stays whole, and is not locked', async () => {
  for (const by of BY) for (const how of ['removed', 'deleted'] as const) for (const work of ['ignored only', 'edited'] as const) {
    const w = viewed('out/\n'), told = `${by}, ${how}, ${work}`;
    try {
      w.make();
      if (how === 'removed') git(w.repo, 'worktree', 'remove', '--force', '--force', w.view); else fs.rmSync(w.view, { recursive: true }); // twice, as it is locked
      git(w.repo, 'worktree', 'add', '-q', '-f', '-f', '--detach', w.view, 'HEAD');
      w.put('out/only', 'mine'); if (work === 'edited') w.put('README.md', 'mine');
      for (const f of ['README.md', 'out/only']) fs.chmodSync(path.join(w.view, f), 0o444);
      const theirs = git(w.view, 'rev-parse', '--absolute-git-dir'), before = w.files();
      for (let i = 0; i < 2; i++) {
        const note = await w.close[by]();
        git(w.repo, 'worktree', 'prune', '--expire', 'now');
        assert.match(note, /was not removed: nothing shows that dask spec made it/, told);
        assert.ok(note.includes(w.view) && note.includes(theirs), told);
        assert.deepEqual([w.files(), git(w.view, 'rev-parse', '--absolute-git-dir'), lockOf(theirs)], [before, theirs, null], told);
        for (const f of ['README.md', 'out/only']) assert.equal(fs.statSync(path.join(w.view, f)).mode & 0o777, 0o444, `${told}: ${f}`);
      }
      if (by !== 'its run') continue;
      execFileSync('chmod', ['-R', 'u+w', w.view]); fs.rmSync(w.view, { recursive: true });
      assert.deepEqual([await w.close[by](), known(w)], ['', []], `${told}: a folder that is gone is forgotten, marked or not`);
    } finally { execFileSync('chmod', ['-R', 'u+w', w.tmp]); w.done(); }
  }
});

// Real case: `git add -f -N out/new.ts` in a view, or in a submodule set up in it: git has the name only, the text is on disk alone.
test('an ignored file somebody announced in a view, or in a submodule of it, keeps the view', async () => {
  for (const by of BY) for (const where of ['', 'sub']) {
    const w = world(), told = `${by}, ${where || 'the view'}`;
    try {
      fs.writeFileSync(path.join(w.repo, '.gitignore'), 'out/\n'); git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'ignore'); git(w.repo, 'push', '-q', 'origin', 'main');
      git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
      const dir = openView(w), at = path.join(dir, where), file = path.join(at, 'out/new.ts');
      execFileSync('chmod', ['-R', 'u+w', dir]); git(dir, 'submodule', '--quiet', 'update', '--init');
      const close = async () => by === 'its run' ? closeRepoView(w.repo, dir) : (await cleanStaleCliViews(path.dirname(dir), () => false)).kept.join();
      fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, 'mine');
      git(at, 'add', '-f', '-N', 'out/new.ts');
      const note = await close();
      git(w.repo, 'worktree', 'prune', '--expire', 'now');
      assert.ok(fs.existsSync(file), `${told}: ${note}`);
      assert.ok(note.includes(`was not removed: ${path.join(where, 'out/new.ts')} was added with git add -N, and its text is in no commit.`), `${told}: ${note}`);
      assert.deepEqual([fs.readFileSync(file, 'utf8'), git(at, 'ls-files', 'out')], ['mine', 'out/new.ts'], told);
      git(at, 'reset', '-q'); // only ignored now, as build output is
      assert.equal(await close(), '', told);
      assert.equal(fs.existsSync(dir), false, told);
    } finally { execFileSync('chmod', ['-R', 'u+w', w.tmp]); w.done(); }
  }
});

// Real case: the path of a view was used again as a plain folder, or somebody worked in the view itself.
test('work in a view, or in a plain folder in its place, is kept, and by a later run whatever is not marked as a view', async () => {
  const cases: Record<string, (w: Viewed) => void> = {
    'an edit in the view': (w) => { w.make(); w.put('README.md', 'mine'); },
    'a new file in the view': (w) => { w.make(); w.put('d/new', 'mine'); },
    'a plain folder': (w) => { w.make(); fs.rmSync(w.view, { recursive: true }); w.put('notes', 'mine'); },
    'a plain folder, the view forgotten': (w) => { w.make(); fs.rmSync(w.view, { recursive: true }); git(w.repo, 'worktree', 'prune', '--expire', 'now'); w.put('notes', 'mine'); },
    'a plain folder with a file the project ignores': (w) => { w.make(); fs.rmSync(w.view, { recursive: true }); w.put('.gitignore', 'out/\n'); w.put('out/notes', 'mine'); },
    'an edit, the .git file gone': (w) => { w.make(); fs.rmSync(path.join(w.view, '.git')); w.put('README.md', 'mine'); },
    'an edit, the git side gone': (w) => { fs.rmSync(w.make(), { recursive: true }); w.put('README.md', 'mine'); },
    'a text that was only staged, the git side gone': (w) => { const side = w.make(); w.put('README.md', 'mine'); git(w.view, 'add', 'README.md'); fs.rmSync(side, { recursive: true }); },
    // Nothing in the folder leads to a mark of ours any more, or it never had one: a later run cannot tell whose it is.
    'untouched, the .git file gone': (w) => { w.make(); fs.rmSync(path.join(w.view, '.git')); },
    'untouched, the git side gone': (w) => { fs.rmSync(w.make(), { recursive: true }); },
    'untouched, made by an older dask spec': (w) => { fs.rmSync(path.join(w.make(), 'dasks-view')); },
    'the mark of a view at another path': (w) => { fs.writeFileSync(path.join(w.make(), 'dasks-view'), `${w.view}-other\n`); },
    'an empty folder': (w) => { w.make(); fs.rmSync(w.view, { recursive: true }); fs.mkdirSync(w.view); },
    'a clone': (w) => { w.make(); fs.rmSync(w.view, { recursive: true }); git(w.tmp, 'clone', '-q', w.bare, w.view); },
  };
  for (const [what, make] of Object.entries(cases)) for (const by of /^(untouched|the mark|an empty)/.test(what) ? ['a later run'] as const : BY) {
    const w = viewed('out/\n'), told = `${what}, ${by}`;
    try {
      make(w);
      const mode = fs.statSync(w.view).mode, before = w.files(), note = await w.close[by]();
      git(w.repo, 'worktree', 'prune', '--expire', 'now');
      assert.deepEqual(w.files(), before, `${told}: ${note}`);
      assert.match(note, /was not removed: /, told);
      assert.ok(note.includes(w.view) && fs.statSync(w.view).mode === mode, told);
    } finally { w.done(); }
  }
});

test('an untouched view goes, with build output, read-only, half deleted, or with git\'s part of it gone', async () => {
  const cases: Record<string, [(w: Viewed) => void, readonly (typeof BY)[number][]]> = {
    'as made': [(w) => { w.make(); }, BY],
    'read-only, with build output': [(w) => { w.make(); w.put('out/a.o', 'built'); execFileSync('chmod', ['-R', 'a-w', w.view]); }, BY],
    'half deleted': [(w) => { w.make(); fs.rmSync(path.join(w.view, 'README.md')); }, BY],
    'made only in part': [(w) => { const side = w.make(); for (const n of ['README.md', '.gitignore']) fs.rmSync(path.join(w.view, n)); fs.rmSync(path.join(side, 'index')); }, BY], // killed before its files came
    'the git side gone': [(w) => { fs.rmSync(w.make(), { recursive: true }); }, ['its run']],
    'an empty folder in its place': [(w) => { w.make(); fs.rmSync(w.view, { recursive: true }); fs.mkdirSync(w.view); }, ['its run']],
    'the .git file gone': [(w) => { w.make(); fs.rmSync(path.join(w.view, '.git')); }, ['its run']], // a later run cannot know the repo
  };
  for (const [what, [make, by]] of Object.entries(cases)) for (const who of by) {
    const w = viewed('out/\n'), told = `${what}, ${who}`;
    try {
      make(w);
      assert.equal(await w.close[who](), '', told);
      assert.equal(fs.existsSync(w.view), false, told);
      if (who === 'its run') assert.deepEqual(known(w), [], told);
    } finally { execFileSync('chmod', ['-R', 'u+w', w.tmp]); w.done(); }
  }
});

// Real case: DASKS_HOME (or the system's own /var) is a link: the run that made a view and the next one tell of the same path.
test('a later run names a view by the path it was made at, kept or gone; a link in its place is not followed', async () => {
  const w = world(), real = path.join(w.tmp, 'real'), alias = path.join(w.tmp, 'alias');
  try {
    fs.mkdirSync(real); fs.symlinkSync(real, alias);
    const { dir } = openRepoView({ kind: 'local', path: w.repo }, path.join(alias, 'views'), path.join(alias, 'cache'), 'card', null, 'cli-123-'), clean = () => cleanStaleCliViews(path.join(alias, 'views'), () => false);
    execFileSync('chmod', ['-R', 'u+w', dir]); fs.writeFileSync(path.join(dir, 'new'), 'mine');
    const mine = await closeRepoView(w.repo, dir), next = await clean();
    assert.deepEqual(next, { gone: [], kept: [mine] });
    assert.ok(mine.includes(`The view at ${dir} `) && !mine.includes(alias), mine);
    fs.rmSync(path.join(dir, 'new'));
    const link = path.join(real, 'views/cli-123-link'); fs.symlinkSync(dir, link);
    const last = await clean();
    assert.deepEqual([last.gone, last.kept.length, fs.lstatSync(link).isSymbolicLink()], [[dir], 1, true], last.kept.join());
    assert.ok(last.kept[0].includes(`The view at ${link} `), last.kept[0]);
  } finally { w.done(); }
});

// Real case: the project's post-checkout hook clones a dependency, works in it, and fails.
test('a view whose hook failed is told with its place and marked as ours: the next run removes it, or keeps what the hook left', async () => {
  for (const leaves of [false, true]) {
    const w = world(), views = path.join(w.tmp, 'views');
    try {
      fs.writeFileSync(path.join(w.repo, '.git/hooks/post-checkout'), `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n${leaves ? `git clone -q "${w.bare}" vendor/dep\n` : ''}exit 1\n`, { mode: 0o755 });
      assert.throws(() => openView(w), (e: Error) => /could not make the read-only view/.test(e.message) && e.message.includes(path.join(views, fs.readdirSync(views)[0])));
      const view = path.join(views, fs.readdirSync(views)[0]), r = await cleanStaleCliViews(views, () => false);
      assert.deepEqual([r.gone, r.kept.length, fs.existsSync(path.join(view, 'vendor/dep/.git/HEAD'))], leaves ? [[], 1, true] : [[view], 0, false], r.kept.join());
    } finally { w.done(); }
  }
});

/** A repo with a submodule on its default branch, known by a link, and a home that is a link too. `lose` takes both links and the home. */
function linkedHome() {
  const w = world(), home = path.join(w.tmp, 'real/home'), alias = path.join(w.tmp, 'alias'), proj = path.join(w.tmp, 'proj');
  git(w.repo, 'submodule', '--quiet', 'add', w.bare, 'sub'); git(w.repo, 'commit', '-qm', 'sub'); git(w.repo, 'push', '-q', 'origin', 'main');
  fs.mkdirSync(home, { recursive: true }); fs.symlinkSync(home, alias); fs.symlinkSync(w.repo, proj);
  const stage = (dir: string) => { execFileSync('chmod', ['-R', 'u+w', dir]); git(dir, 'submodule', '--quiet', 'update', '--init'); w.stage(path.join(dir, 'sub')); };
  const lose = (retarget: boolean) => { execFileSync('chmod', ['-R', 'u+w', home]); fs.rmSync(home, { recursive: true }); for (const l of [alias, proj]) { fs.rmSync(l); if (retarget) { fs.mkdirSync(`${l}-new`); fs.symlinkSync(`${l}-new`, l); } } };
  const sides = path.join(w.repo, '.git/worktrees');
  /** What a prune leaves of the text that is only staged. */
  const staged = () => { git(w.repo, 'worktree', 'prune', '--expire', 'now'); return (fs.existsSync(sides) ? fs.readdirSync(sides) : []).map((id) => git(w.tmp, '--git-dir', path.join(sides, id, 'modules/sub'), '--work-tree', w.tmp, 'show', ':README.md')); };
  return { ...w, home, alias, proj, stage, lose, staged };
}

// Real case: DASKS_HOME was a link; the disk it led to was replaced, and the link removed or pointed at the new one.
test('what is staged in a view outlives its home and the link to it: the view is recorded by its real path', async () => {
  for (const retarget of [false, true]) {
    const w = linkedHome();
    try {
      const view = openRepoView({ kind: 'local', path: w.proj }, path.join(w.alias, 'spec-views'), path.join(w.alias, 'cache'), CARD, null);
      w.stage(view.dir); w.lose(retarget);
      for (let i = 0; i < 2; i++) { const note = await closeRepoView(view.repo, view.dir); assert.deepEqual(w.staged(), ['staged'], note); assert.match(note, /staged submodule files/); }
      assert.deepEqual([path.dirname(view.dir), view.repo, view.label], [path.join(w.home, 'spec-views'), w.repo, w.proj]);
    } finally { w.done(); }
  }
});

test('the same for the worktree of a run, by the paths in the runner\'s own record', async () => {
  for (const retarget of [false, true]) {
    const w = linkedHome(), state = emptyState(), lines: string[] = [], actor = 'runner@box';
    let lost = '';
    try {
      const env = {
        kit: ROOT, runsDir: path.join(w.tmp, 'runs'), worktreesDir: path.join(w.alias, 'worktrees'), machine: 'box', actor, boardUrl: 'http://board.invalid', agentEnv: { PATH: '/nonexistent' },
        api: async (method: string, route: string) => method === 'POST' && route.endsWith('/claim') ? { id: CARD, status: 'doing', claimed_by: actor, version: 2, run_id: 'run-1', attempt: 1 } : { id: CARD, claimed_by: '', activity: [] },
        log: (l: string) => { lines.push(l); }, which: () => null, tickMs: 10, graceMs: 10, stopping: () => false, track: () => {},
        update: (fn: (s: typeof state) => void) => {
          fn(state);
          const r = state.running[CARD];
          if (r?.phase === 'worktree' && !lost) { lost = r.dir; w.stage(r.dir); w.lose(retarget); }
          return state;
        },
      } as unknown as FlowEnv;
      await runCard(env, { card: CARD, tool: 'claude', repo: w.repo, touches: [] }, runnerConfig({ runner: { enabled: true } }), 'Sample');
      assert.ok(lost, lines.join('\n'));
      assert.deepEqual(w.staged(), ['staged'], lines.join('\n'));
      assert.equal(lost, path.join(w.home, 'worktrees', CARD));
    } finally { w.done(); }
  }
});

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
      if (other === 'another card') w.add(two, 'dasks/web.t-two'); else addView(w, two, 'origin/main');
      const b = process_(w, other === 'another card' ? clearJs(w, two, 'web.t-two') : `const s = await import('./src/lib/spec-flow.ts'); await s.closeRepoView(${JSON.stringify(w.repo)}, ${JSON.stringify(two)});`, SLOW_PRUNE);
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

test('a spec view goes with its git side, also when its folder is gone or only half there; no other worktree does', async () => {
  for (const state of ['whole', 'gone', 'without .git']) {
    const w = world(), view = path.join(w.tmp, 'views', 'view-1');
    try {
      w.add(w.dir, BRANCH); fs.rmSync(w.dir, { recursive: true });
      addView(w, view, 'origin/main');
      if (state === 'gone') fs.rmSync(view, { recursive: true });
      if (state === 'without .git') fs.rmSync(path.join(view, '.git'));
      await closeRepoView(w.repo, view);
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

/** What the note says of a repo that stays with its folder, clean or not. */
const OWN = /the repo at \S+ can hold work of its own, or have its checkout in another folder.*It stays at /;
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

// ---------- a home behind a link ----------

/** A spec view or a card's worktree (`place`), made through `alias`, a link to the real home, with a submodule set up in it. */
function behindLink(place: 'views' | 'trees') {
  const w = withSub(), home = path.join(w.tmp, 'real/home'), alias = path.join(w.tmp, 'alias'), dir = path.join(alias, place, CARD);
  git(w.repo, 'worktree', 'remove', '--force', '--force', w.dir);
  fs.mkdirSync(path.join(home, place), { recursive: true }); fs.symlinkSync(home, alias);
  addView(w, dir, BRANCH); git(dir, 'submodule', '--quiet', 'update', '--init');
  const side = git(dir, 'rev-parse', '--absolute-git-dir'), prune = () => git(w.repo, 'worktree', 'prune', '--expire', 'now');
  const close = () => place === 'views' ? closeRepoView(w.repo, dir) : clearWorktree({ repo: w.repo, dir, card: CARD, machine: 'box' });
  /** What is staged in the submodule, under the name git's part of the worktree has now. */
  const staged = () => fs.readdirSync(path.dirname(side)).map((id) => path.join(path.dirname(side), id, 'modules/sub')).filter((m) => fs.existsSync(m)).map((m) => git(w.tmp, '--git-dir', m, '--work-tree', w.tmp, 'show', ':README.md'));
  return { ...w, home, alias, dir, side, prune, close, staged };
}
const GONE: Record<string, (b: ReturnType<typeof behindLink>, place: string) => string> = {
  'the folder': (b) => b.dir, 'the folder of all': (b, place) => path.join(b.home, place), 'the home the link leads to': (b) => b.home, 'more of the way': (b) => path.dirname(b.home),
};

// Real case: DASKS_HOME is a link to another disk, and somebody deleted the whole `views` folder there.
test('what is staged in a submodule outlives a view or worktree deleted with the folders around it, behind a link', async () => {
  for (const place of ['views', 'trees'] as const) for (const [what, gone] of Object.entries(GONE)) {
    const b = behindLink(place), told = `${place}, ${what}`;
    try {
      b.stage(path.join(b.dir, 'sub'));
      fs.rmSync(gone(b, place), { recursive: true });
      for (let i = 0; i < 2; i++) {
        const note = await b.close();
        b.prune();
        assert.deepEqual(b.staged(), ['staged'], `${told}: ${note}`);
        if (i === 0 || place === 'views') assert.match(note, /staged submodule files/, told);
      }
    } finally { b.done(); }
  }
});

test('one with nothing staged is forgotten by its cleanup alone, however much of the way is gone', async () => {
  for (const place of ['views', 'trees'] as const) for (const [what, gone] of Object.entries(GONE)) {
    const b = behindLink(place), told = `${place}, ${what}`;
    try {
      fs.rmSync(gone(b, place), { recursive: true });
      assert.equal(await b.close(), '', told);
      assert.equal(fs.existsSync(b.side), false, told);
    } finally { b.done(); }
  }
});

// Real case: the disk the link leads to asks for a permission the runner does not have at the moment.
test('a view or worktree behind a folder nobody may look into is not taken for gone', async () => {
  for (const place of ['views', 'trees'] as const) {
    const b = behindLink(place), shut = path.dirname(b.home);
    try {
      b.stage(path.join(b.dir, 'sub'));
      fs.chmodSync(shut, 0);
      const note = await b.close();
      fs.chmodSync(shut, 0o755);
      assert.match(note, /EACCES/, place);
      assert.deepEqual([b.staged(), git(b.dir, 'rev-parse', '--absolute-git-dir'), lockOf(b.side)], [['staged'], b.side, null], place);
    } finally { fs.chmodSync(shut, 0o755); b.done(); }
  }
});

test('a link in the place of the view is not the view it leads to', async () => {
  const b = behindLink('views'), link = path.join(b.alias, 'views/link');
  try {
    fs.symlinkSync(b.dir, link);
    assert.equal(registeredSide(path.join(b.repo, '.git'), link), '');
    assert.equal(registeredSide(path.join(b.repo, '.git'), b.dir), b.side);
  } finally { b.done(); }
});

// Real case: the note git keeps of where a view is (`gitdir`) was lost or names another place; its .git file and its index are whole.
test('a view git lost the way to stays, and its note says what a prune would take; repaired, or without its git side, it goes', async () => {
  for (const how of ['lost', 'another place']) for (const by of ['the next dask spec', 'the runner']) for (const end of ['repaired', 'git side gone']) {
    const w = world(), views = path.join(w.tmp, 'views'), dir = openView(w), told = `${how}, ${by}, ${end}`;
    const close = async () => by === 'the runner' ? closeRepoView(w.repo, dir) : cleanStaleCliViews(views, () => false).then((r) => { assert.deepEqual(r.gone, r.kept.length ? [] : [dir], told); return r.kept.join(); });
    try {
      execFileSync('chmod', ['-R', 'u+w', dir]); w.stage(dir);
      const side = git(dir, 'rev-parse', '--absolute-git-dir');
      if (how === 'lost') fs.rmSync(path.join(side, 'gitdir')); else fs.writeFileSync(path.join(side, 'gitdir'), `${path.join(w.tmp, 'elsewhere/.git')}\n`);
      const note = await close();
      assert.match(note, /^WARNING: .*git worktree prune can delete.* was not removed: /, told);
      assert.ok(note.includes(side) && note.includes(`git worktree repair ${dir} in ${w.repo} first`), `${told}: ${note}`);
      assert.deepEqual([git(dir, 'show', ':README.md'), fs.readFileSync(path.join(dir, 'README.md'), 'utf8')], ['staged', 'on disk'], told);
      if (end === 'repaired') {
        git(w.repo, 'worktree', 'repair', dir); git(w.repo, 'worktree', 'prune', '--expire', 'now');
        assert.equal(git(dir, 'show', ':README.md'), 'staged', told);
        git(dir, 'reset', '-q', '--hard');
      } else {
        git(w.repo, 'worktree', 'prune', '--expire', 'now'); assert.ok(fs.existsSync(path.join(side, 'index')), `${told}: locked since it was made`);
        fs.rmSync(side, { recursive: true }); fs.writeFileSync(path.join(dir, 'README.md'), 'one\n'); // an edit would keep it
      }
      if (end === 'git side gone' && by === 'the next dask spec') { assert.match(await close(), /nothing in it shows that dask spec made it/, told); assert.ok(fs.existsSync(dir), told); continue; }
      assert.equal(await close(), '', told);
      assert.deepEqual([fs.existsSync(dir), fs.existsSync(side)], [false, false], told);
    } finally { w.done(); }
  }
});
