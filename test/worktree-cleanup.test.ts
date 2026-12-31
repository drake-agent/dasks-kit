// What the cleanup of one worktree may touch: only that one (never `git worktree prune`), and never a commit that only a repo
// inside it has. Real git, and only the public functions of src/lib/keep-work.ts and src/lib/spec-flow.ts.
// This file: spec views, one worktree at a time, and a home behind a link. worktree-cleanup-inside.test.ts: submodules, checkouts
// of other people and what git ignores. worktree-cleanup-clones.test.ts: work in a clone git ignores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { addWorktree, clearWorktree, lockOf, registeredSide } from '../src/lib/keep-work.ts';
import { cleanStaleCliViews, closeRepoView, openRepoView } from '../src/lib/spec-flow.ts';
import { runCard } from '../src/lib/run-flow.ts';
import { type FlowEnv } from '../src/lib/flow-env.ts';
import { emptyState } from '../src/lib/runner-state.ts';
import { runnerConfig } from '../src/lib/runner-settings.ts';
import { world as runnerWorld } from './runner-rig.ts';
import { ROOT, CARD, BRANCH, REAL_GIT, git, world, type World, kept, known, addView, withSub, pointer } from './worktree-cleanup-rig.ts';

// ---------- a spec view, or what is in its place now ----------

/** A view of the repo as `dask spec` makes it, by a process that is gone. */
const openView = (w: World) => openRepoView({ kind: 'local', path: w.repo }, path.join(w.tmp, 'views'), path.join(w.tmp, 'cache'), 'card', null, 'cli-123-').dir;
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
