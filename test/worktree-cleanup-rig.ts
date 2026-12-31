// The repos, worktrees and spec views that the worktree-cleanup tests take apart. Real git.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { clearWorktree } from '../src/lib/keep-work.ts';

export const ROOT = path.resolve(import.meta.dirname, '..'), CARD = 'web.t-one', BRANCH = `dasks/${CARD}`;
export const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
export const git = (cwd: string, ...a: string[]) => execFileSync(REAL_GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
export function world() {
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
export type World = ReturnType<typeof world>;
export const kept = (w: World) => fs.readdirSync(w.trees).filter((n) => n.startsWith(`${CARD}.kept-`)).map((n) => path.join(w.trees, n));
export const known = (w: World) => git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).slice(1);
/** A view at a path and commit of the test's choice, with the mark openRepoView gives one. */
export function addView(w: World, at: string, commit: string) {
  git(w.repo, 'worktree', 'add', '-q', '--detach', at, commit);
  fs.writeFileSync(path.join(git(at, 'rev-parse', '--absolute-git-dir'), 'dasks-view'), `${path.join(fs.realpathSync(path.dirname(at)), path.basename(at))}\n`);
}
// ---------- R2: commits only a repo inside has ----------

/** A worktree with submodule `sub`, both as their remotes have them. */
export function withSub() {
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
// ---------- other people's checkouts ----------

export const pointer = (at: string) => fs.readFileSync(path.join(at, '.git'), 'utf8');
/** What the note says of a repo that stays with its folder, clean or not. */
export const OWN = /the repo at \S+ can hold work of its own, or have its checkout in another folder.*It stays at /;
// ---------- what git ignores ----------

/** `vendor/` and `out/` are ignored by the project. */
export function withIgnored() {
  const w = withSub();
  for (const at of [w.sub, w.dir]) { git(at, 'checkout', '-q', '-B', at === w.dir ? BRANCH : 'ignores'); fs.writeFileSync(path.join(at, '.gitignore'), 'vendor/\nout/\n'); git(at, 'add', '-A'); git(at, 'commit', '-qm', 'ignore'); if (at === w.sub) { git(at, 'push', '-q', 'origin', 'ignores'); git(at, 'fetch', '-q'); } }
  const out = (at: string, name = 'built.js') => { fs.mkdirSync(path.join(at, 'out'), { recursive: true }); fs.writeFileSync(path.join(at, 'out', name), 'mine'); return path.join(at, 'out', name); };
  const clone = (rel: string, ...how: string[]) => { const at = path.join(w.dir, rel); fs.mkdirSync(path.dirname(at), { recursive: true }); git(w.tmp, 'clone', '-q', ...how, w.bare, at); return at; };
  /** A clone with a submodule, as its remote has it: nothing in it is only here. */
  const cloneWithSub = (rel: string) => { const at = clone(rel); git(at, 'submodule', '--quiet', 'add', w.bare, 'in'); git(at, 'commit', '-qm', 'in'); git(at, 'push', '-q', 'origin', 'HEAD:with-sub'); git(at, 'fetch', '-q'); return at; };
  return { ...w, out, clone, cloneWithSub };
}
export type IgnoredWorld = ReturnType<typeof withIgnored>;
