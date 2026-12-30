// What a stopped build leaves for the next attempt. saveWork runs before the card goes back: it turns uncommitted changes
// into a WIP commit, scans, pushes the card branch and answers with the sentence the card's note carries. pickStart runs
// before the next build, on any Mac: it finds the saved branch and says where the worktree starts. Neither ever throws
// (a failed save must not hold up the hand-back), every git step has a deadline, and nothing here blocks the runner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBounded, why, type ProcResult } from './proc.ts';
import { MERGE_DIFFS, scannedClean } from './gitleaks-output.ts';
import { redact } from './redact.ts';
import { messageOf } from './unknown.ts';

/** Names a WIP commit never takes, wherever they are: a scanner cannot tell a weak password from a config value. */
const NEVER_COMMIT = ['.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.mobileprovision', 'id_rsa*', 'id_ed25519*'];
/** Past these the worktree holds build output, not work: the WIP commit is refused. */
const MAX_PATHS = 1000, MAX_FILE_BYTES = 50 * 1024 * 1024;
const SCAN_MS = 180_000, PUSH_MS = 120_000, GIT_MS = 60_000;

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = GIT_MS): Promise<ProcResult> =>
  runBounded('git', args, { cwd, env: env ?? process.env, timeoutMs, maxOut: 16 << 20 });
const tipOf = async (repo: string, ref: string) => { const r = await git(repo, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]); return r.code === 0 ? r.out.trim() : ''; };
const countAfter = async (repo: string, from: string, to: string) => { const r = await git(repo, ['rev-list', '--count', `${from}..${to}`]); return r.code === 0 ? Number(r.out) : 0; };
const contains = async (repo: string, tip: string, sha: string) => (await git(repo, ['merge-base', '--is-ancestor', sha, tip])).code === 0;
/** The full name of the branch checked out in `dir`, '' = none. */
const branchOf = async (dir: string) => (await git(dir, ['symbolic-ref', '-q', 'HEAD'])).out.trim();
/** Paths of the repos inside (submodules, clones), from `ls-files -s -z`. */
const gitlinks = (ls: string) => ls.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1));
const said = (s: string, n = 200) => redact(s.replace(/\s+/g, ' ').trim()).slice(0, n);

/** The only branches the runner pushes: dasks/<card>, never the default branch. */
export const pushableBranch = (branch: string, base: string) => branch.startsWith('dasks/') && branch !== base.replace(/^origin\//, '');
/** A local ref outside refs/heads: never pushed, not in anyone's branch list, gone only when you delete it. */
const keptRef = (card: string, sha: string) => `refs/dasks/kept/${card}/${sha.slice(0, 7)}`;
export const originRef = (branch: string) => `refs/remotes/origin/${branch}`;

interface Wip { sha?: string; leftOut: number; refused?: string }

/** The worktree's uncommitted changes as a commit on top of `head`, built in a temporary index so the branch does not
 *  move here and nothing but a finished commit object exists afterwards. No hooks run (commit-tree). */
async function wipCommit(dir: string, branch: string, card: string, reason: string, head: string): Promise<Wip> {
  const on = await git(dir, ['symbolic-ref', '-q', 'HEAD']);
  if (on.out.trim() !== `refs/heads/${branch}`) return { leftOut: 0, refused: `the worktree is not on ${branch}` };
  const conflicts = await git(dir, ['ls-files', '-u']);
  if (conflicts.code !== 0) return { leftOut: 0, refused: why(conflicts) };
  if (conflicts.out.trim()) return { leftOut: 0, refused: 'the worktree has unresolved merge conflicts' };
  const st = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  if (st.code !== 0) return { leftOut: 0, refused: why(st) };
  const paths = st.out.split('\0').filter(Boolean).map((e) => e.slice(3));
  if (!paths.length) return { leftOut: 0 };
  if (paths.length > MAX_PATHS) return { leftOut: 0, refused: `${paths.length} changed paths, over the limit of ${MAX_PATHS}` };
  for (const p of paths) {
    let size = 0;
    try { size = fs.lstatSync(path.join(dir, p)).size; } catch { continue; }   // a deleted path
    if (size > MAX_FILE_BYTES) return { leftOut: 0, refused: `${p} is over ${MAX_FILE_BYTES >> 20} MiB` };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-wip-'));
  try {
    const own = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
    const step = async (args: string[]) => { const r = await git(dir, args, own); if (r.code !== 0) throw new Error(why(r)); return r.out.trim(); };
    await step(['read-tree', head]);
    await step(['add', '-A', '--', '.', ...NEVER_COMMIT.map((g) => `:(glob,exclude)**/${g}`)]);
    const tree = await step(['write-tree']);
    const taken = new Set((await step(['diff-tree', '-r', '--name-only', '--no-renames', head, tree])).split('\n').filter(Boolean));
    const leftOut = paths.filter((p) => !taken.has(p)).length;
    if (!taken.size) return { leftOut };
    return { sha: await step(['commit-tree', tree, '-p', head, '-m', `${card}: wip: unfinished work saved by the runner (${said(reason, 120)})`]), leftOut };
  } catch (e) {
    return { leftOut: 0, refused: said(messageOf(e)) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export interface SaveInput { repo: string; dir: string; branch: string; base: string; card: string; machine: string; reason: string; gitleaks: string | null }

/** Save what the stopped run left and say where it is, for the card's note. The branch moves to a WIP commit only after
 *  the scan says it may leave this Mac or when there is no scanner to ask; a flagged WIP commit stays off the branch, so
 *  the next run does not build on it. Safe to run twice. '' = there was nothing to save, so the note needs no line. */
export async function saveWork(o: SaveInput): Promise<string> {
  try { return await save(o); } catch (e) { return `Work not saved: ${said(messageOf(e))}.`; }
}

/** A run that lost its card keeps its uncommitted files on this Mac and pushes nothing: the branch belongs to the run
 *  that holds the card now. The worktree is set aside (setAside) when it has any change, or when git cannot say.
 *  Committed work stays on the local branch as always. Answers the sentence for the note. Never throws. */
export async function keepLocal(repo: string, dir: string, machine: string): Promise<string> {
  try {
    if (!fs.existsSync(dir)) return '';
    const st = await git(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (st.code === 0 && !st.out.trim()) return '';
    return await setAside(repo, dir, machine);
  } catch (e) { return `Work not kept: ${said(messageOf(e))}.`; }
}

/** What removing the worktree would lose, '' = nothing: its files are those of its HEAD, or of a WIP commit kept aside for
 *  the card, so is all it has staged, and a ref holds its commits. Read from git and the disk now, never from what an earlier step said it saved.
 *  Any doubt (a git step that fails) is a reason too. Ignored files do not count, as in the WIP commit. */
async function unsavedIn(dir: string, card: string): Promise<string> {
  const ask = async (args: string[], cwd = dir, env?: NodeJS.ProcessEnv) => { const r = await git(cwd, args, env); if (r.code !== 0 || r.truncated) throw new Error(why(r) || `git ${args[0]} failed`); return r.out; };
  const names = (s: string) => s.split('\0').filter(Boolean);
  // A folder git does not know as a worktree would be answered for by a repo around it.
  if (fs.realpathSync((await ask(['rev-parse', '--show-toplevel'])).trim()) !== fs.realpathSync(dir)) return 'it is no git worktree';
  const head = (await ask(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!(await ask(['for-each-ref', '--count=1', '--contains', head])).trim()) return 'no branch holds its last commit';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-clean-'));
  try {
    const own = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
    /** Paths staged in the worktree (its own index) otherwise than in commit `sha`; a staged deletion holds nothing. */
    const stagedBeside = async (sha: string) => names(await ask(['diff-index', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '--ita-invisible-in-index', '--diff-filter=d', '-z', sha]));
    /** The first path that is not in commit `sha` as it is on disk, or as it is staged. */
    const missingFrom = async (sha: string): Promise<string> => {
      await ask(['read-tree', sha], dir, own);
      await git(dir, ['update-index', '-q', '--really-refresh'], own); // exits 1 when a file differs
      const changed = names(await ask(['diff-files', '--name-only', '--ignore-submodules=none', '-z'], dir, own))[0]
        ?? names(await ask(['ls-files', '--others', '--exclude-standard', '-z'], dir, own))[0];
      if (changed) return changed;
      // The WIP commit takes the files on disk and leaves the index at its parent: only what is in neither would be lost.
      let staged = await stagedBeside(sha);
      const parent = staged.length ? await tipOf(dir, `${sha}^`) : '';
      if (parent) { const beside = new Set(await stagedBeside(parent)); staged = staged.filter((p) => beside.has(p)); }
      if (staged.length) return `a staged version of ${staged[0]}`;
      // A repo inside (a submodule, a clone) is only a pointer in the commit: its own commits must be on a remote of it.
      for (const p of gitlinks(await ask(['ls-files', '-s', '-z'], dir, own)))
        if (fs.existsSync(path.join(dir, p, '.git')) && (await ask(['rev-list', '--max-count=1', 'HEAD', '--all', '--not', '--remotes'], path.join(dir, p))).trim()) return p;
      return '';
    };
    const first = await missingFrom(head);
    if (!first) return '';
    for (const sha of (await ask(['for-each-ref', '--format=%(objectname)', `refs/dasks/kept/${card}/`])).split('\n').filter(Boolean)) if (!await missingFrom(sha)) return '';
    return `${first} is in no commit`;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** The one way a card's worktree is removed: first a move that a stopped cleanup left half done is finished, and when it
 *  cannot be, nothing is removed. Then only when nothing in the worktree would be lost (unsavedIn). Else it is set aside, and
 *  when that fails too it stays where it is. Answers what was kept and where, '' = the worktree is gone and nothing had
 *  to be kept. Never throws. */
export async function clearWorktree(o: { repo: string; dir: string; card: string; machine: string }): Promise<string> {
  const { repo, dir, card, machine } = o;
  try {
    const earlier = await finishEarlier(repo, dir, card);
    if (earlier.failed) return earlier.failed;
    if (fs.existsSync(dir)) {
      const unsaved = await unsavedIn(dir, card).catch((e: unknown) => said(messageOf(e)) || 'git could not read it');
      if (unsaved) {
        const kept = await setAside(repo, dir, machine);
        return `The worktree was not removed: ${said(unsaved)}. ${kept}${fs.existsSync(dir) ? ` It stays at ${dir}.` : ''}`;
      }
      // Git can refuse a locked worktree or a path now occupied by another checkout.
      const removed = await git(repo, ['worktree', 'remove', '--force', dir], undefined, PUSH_MS);
      if (removed.code !== 0) return `The worktree at ${dir} could not be removed: ${said(why(removed))}.`;
    }
    await git(repo, ['worktree', 'prune']);
    return earlier.kept ? `The uncommitted files stay on ${machine} at ${earlier.kept}.` : '';
  } catch (e) { return `The worktree at ${dir} could not be removed: ${said(messageOf(e))}.`; }
}

const RUNNER_LOCK = 'dasks runner: moving this worktree aside';

/** The folder's git side (index, HEAD, its submodules' repos), which lives in the repo and not in the folder. '' = it has none any more. */
function gitSide(dir: string): string {
  const file = path.join(dir, '.git');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return '';
  const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
  if (!target) throw new Error('cannot locate the worktree index');
  const side = path.resolve(dir, target);
  return fs.existsSync(side) ? fs.realpathSync(side) : '';
}
/** gitSide of a linked worktree only: a clone or a submodule has no place recorded in it. */
function worktreeSide(dir: string): string {
  if (!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isFile()) return '';
  const side = gitSide(dir);
  return side && fs.existsSync(path.join(side, 'gitdir')) ? side : '';
}
/** Where git thinks the worktree is. */
const placeOf = (side: string) => path.dirname(path.resolve(side, fs.readFileSync(path.join(side, 'gitdir'), 'utf8').trim()));
const isSame = (a: string, b: string) => fs.existsSync(a) && fs.existsSync(b) && fs.realpathSync(a) === fs.realpathSync(b);
/** The reason of the worktree's lock, null = not locked. */
const lockOf = (side: string) => { const file = path.join(side, 'locked'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null; };
const isUnfinished = (side: string, folder: string) => !isSame(placeOf(side), folder) || lockOf(side) === RUNNER_LOCK;

/** The card's kept folders with a git side of their own, newest first. A folder kept without one can still name a side
 *  that a later worktree got under the same name: that one is not its own. */
function keptWorktrees(dir: string): { folder: string; side: string }[] {
  const parent = path.dirname(dir), start = `${path.basename(dir)}.kept-`, taken = new Set<string>();
  const times = fs.existsSync(parent) ? fs.readdirSync(parent).filter((n) => n.startsWith(start)).map((n) => n.slice(start.length)).filter((t) => /^\d+$/.test(t)) : [];
  return times.sort((a, b) => Number(b) - Number(a)).flatMap((t) => {
    const folder = path.join(parent, start + t), side = worktreeSide(folder);
    if (!side || taken.has(side)) return [];
    const at = placeOf(side);
    if (!isSame(at, folder) && fs.existsSync(at) && worktreeSide(at) === side) return [];
    taken.add(side);
    return [{ folder, side }];
  });
}
/** Is a move of this card's worktree (setAside) still half done? */
export const hasUnfinishedMove = (dir: string) => keptWorktrees(dir).some(({ folder, side }) => isUnfinished(side, folder));

/** Tell git where the worktree is now, and do not go on until its record says so. */
async function tellPlace(repo: string, folder: string, side: string): Promise<void> {
  if (isSame(placeOf(side), folder)) return;
  const told = await git(repo, ['worktree', 'repair', folder]);
  if (!isSame(placeOf(side), folder)) throw new Error(why(told, 120));
}
/** Release the runner's own lock; a person's stays. */
async function unlock(repo: string, folder: string, side: string): Promise<void> {
  if (lockOf(side) !== RUNNER_LOCK) return;
  const r = await git(repo, ['worktree', 'unlock', folder]);
  if (lockOf(side) === RUNNER_LOCK) throw new Error(`the runner's lock stays: ${why(r, 120)}`);
}
/** A submodule's repo names its folder by a path, which git does not mend after a move: no git command would run there. */
async function pointSubmodules(folder: string): Promise<void> {
  const ls = await git(folder, ['ls-files', '-s', '-z']);
  if (ls.code !== 0 || ls.truncated) throw new Error(why(ls, 120));
  for (const p of gitlinks(ls.out)) {
    const sub = path.join(folder, p);
    if (!fs.lstatSync(path.join(sub, '.git'), { throwIfNoEntry: false })?.isFile()) continue;
    const side = gitSide(sub);
    if (!side) continue;
    const setting = ['config', '-f', path.join(side, 'config'), 'core.worktree'], named = await git(folder, setting);
    if (named.code !== 0) continue; // it names no folder
    if (!isSame(path.resolve(side, named.out.trim()), sub)) {
      const set = await git(folder, [...setting, path.relative(side, fs.realpathSync(sub))]);
      if (set.code !== 0) throw new Error(why(set, 120));
    }
    await pointSubmodules(sub);
  }
}
/** The rest of a move once the folder has its new name: git knows the place, the submodules work, the branch is free, the
 *  runner's lock is off. Each step can run again after a stop. */
async function finishMove(repo: string, folder: string, side: string): Promise<void> {
  await tellPlace(repo, folder, side);
  if (fs.existsSync(path.join(side, 'modules'))) await pointSubmodules(folder);
  const head = await tipOf(folder, 'HEAD');
  if (head && await branchOf(folder)) {
    const off = await git(folder, ['update-ref', '--no-deref', 'HEAD', head]);
    if (off.code !== 0) throw new Error(`it still holds the branch: ${why(off, 120)}`);
  }
  await unlock(repo, folder, side);
}

/** Finish what a stopped cleanup of this card (never of another one, which may be running now) left half done. Answers
 *  the folder of a move it finished, or why one failed and where the files are. */
async function finishEarlier(repo: string, dir: string, card: string): Promise<{ kept?: string; failed?: string }> {
  let at = dir, kept: string | undefined;
  try {
    const here = worktreeSide(dir);
    if (here && isUnfinished(here, dir)) { await tellPlace(repo, dir, here); await unlock(repo, dir, here); }
    for (const { folder, side } of keptWorktrees(dir)) {
      at = folder;
      // After a stop under a person's lock, only the card's branch still tells.
      if (!isUnfinished(side, folder) && await branchOf(folder) !== `refs/heads/dasks/${card}`) continue;
      await finishMove(repo, folder, side);
      kept ??= folder;
    }
    return { kept };
  } catch (e) { return { failed: `Nothing was removed: an earlier move of the worktree could not be finished (${said(messageOf(e), 160)}). The files are at ${at}.` }; }
}

/** Files the WIP commit did not take stay on this Mac: the worktree moves aside, off the branch and with what it has
 *  staged, so removing the card's worktree cannot delete them and the next run can still check the branch out. Answers the
 *  sentence for the note.
 *  git will not move every worktree (a lock, submodules). The folder still can, and git is told where it went; until it
 *  knows, a prune by any process would drop the git side, so the worktree is locked from before the rename. A stop in
 *  between is finished by the card's next cleanup (finishEarlier). */
async function setAside(repo: string, dir: string, machine: string): Promise<string> {
  const head = await git(dir, ['rev-parse', 'HEAD']);
  const aside = `${dir}.kept-${Date.now()}`;
  const moved = head.code === 0 ? await git(repo, ['worktree', 'move', dir, aside]) : head;
  const side = gitSide(moved.code === 0 ? aside : dir);
  if (moved.code !== 0) {
    const failed = (e: unknown) => `The uncommitted files could not be set aside (${why(moved, 120)}; ${said(messageOf(e), 120)}).`;
    if (side) {
      const locked = await git(repo, ['worktree', 'lock', '--reason', RUNNER_LOCK, dir]);
      if (lockOf(side) === null) return failed(new Error(why(locked, 120)));
    }
    try {
      fs.renameSync(dir, aside);
      if (side) await tellPlace(repo, aside, side);
    } catch (e) {
      try {
        if (!fs.existsSync(dir)) fs.renameSync(aside, dir);
        if (side) { await tellPlace(repo, dir, side); await unlock(repo, dir, side); }
      } catch (back) { return `${failed(e)} Putting them back is not finished either (${said(messageOf(back), 120)}); they are at ${fs.existsSync(dir) ? dir : aside}.`; }
      return failed(e);
    }
    if (!side) {
      await git(repo, ['worktree', 'prune']); // frees the branch of a folder that has no git side any more
      return `The uncommitted files stay on ${machine} at ${aside}, as a plain folder.`;
    }
  }
  try { await finishMove(repo, aside, side); } catch (e) { return `The uncommitted files stay on ${machine} at ${aside}, but the move is not finished (${said(messageOf(e), 160)}).`; }
  return `The uncommitted files stay on ${machine} at ${aside}.`;
}

async function save({ repo, dir, branch, base, card, machine, reason, gitleaks }: SaveInput): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const head = await tipOf(repo, ref);
  if (!head) return '';
  const wip: Wip = fs.existsSync(dir) ? await wipCommit(dir, branch, card, reason, head) : { leftOut: 0 };
  const tip = wip.sha ?? head;
  const kept = wip.refused || wip.leftOut ? await setAside(repo, dir, machine) : '';
  const extras = [
    wip.refused ? `Uncommitted changes not saved: ${said(wip.refused)}.` : '',
    wip.leftOut ? `${wip.leftOut} changed file(s) left out of the WIP commit (secret-shaped names or no change from the branch).` : '',
    kept,
  ].filter(Boolean).join(' ');
  const tell = (s: string) => (extras ? `${s} ${extras}` : s);
  const commits = await countAfter(repo, base, tip);
  if (!commits) return extras ? `No commits to save. ${extras}` : '';

  const onOrigin = await git(repo, ['ls-remote', '--heads', 'origin', ref]);
  if (!wip.sha && onOrigin.code === 0 && onOrigin.out.split(/\s/)[0] === tip) return tell(`Work saved: branch ${branch} on origin @ ${tip.slice(0, 7)}.`);
  const here = (n: number) => (n ? `${n} commit(s) stay on local branch ${branch} on ${machine}` : 'The branch has no other commits');
  const before = wip.sha ? await countAfter(repo, base, head) : commits;
  const moveBranch = async () => wip.sha ? (await git(repo, ['update-ref', '-m', 'dasks runner: wip', ref, wip.sha, head])) : null;

  if (!pushableBranch(branch, base)) return tell(`Work not pushed: refusing to push ${branch}; the runner pushes only its dasks/ branches. ${here(before)}.`);
  if (!gitleaks) {
    const moved = await moveBranch();
    if (moved && moved.code !== 0) return tell(`Work not pushed: gitleaks is not installed, and the WIP commit could not be kept (${why(moved, 120)}). ${here(before)}.`);
    return tell(`Work not pushed: gitleaks is not installed. ${here(commits)}${wip.sha ? ', the last one a WIP commit' : ''}.`);
  }
  const scan = await runBounded(gitleaks, ['git', '--no-banner', '--redact', '--log-opts', `${base}..${tip} ${MERGE_DIFFS}`, repo], { cwd: repo, timeoutMs: SCAN_MS });
  // An exit 0 counts only with a scan that read the commits (scannedClean): gitleaks also exits 0 when its git log fails.
  if (scan.code !== 0 || !scannedClean(`${scan.out}\n${scan.err}`)) {
    let kept = '';
    if (wip.sha) {
      const aside = keptRef(card, wip.sha);
      kept = (await git(repo, ['update-ref', aside, wip.sha])).code === 0
        ? ` The uncommitted changes are kept only on ${machine}, at ${aside}, off the branch.`
        : ' The uncommitted changes were not kept.';
    }
    return tell(`Work not pushed: gitleaks flagged the new commits (or failed), so nothing left this Mac. ${here(before)}.${kept}`);
  }
  const moved = await moveBranch();
  if (moved && moved.code !== 0) return tell(`Work not pushed: the WIP commit could not go on ${branch} (${why(moved, 120)}). ${here(before)}.`);
  const push = await git(repo, ['push', '-q', 'origin', `${ref}:${ref}`], undefined, PUSH_MS);
  if (push.code !== 0) return tell(`Work not pushed: git push failed (${said(why(push), 160)}). ${here(commits)}.`);
  return tell(`Work saved: branch ${branch} on origin @ ${tip.slice(0, 7)}${wip.sha ? ', with a WIP commit of the uncommitted changes' : ''}.`);
}

/** Can a build continue from this commit? It needs commits beyond base on a shared history, and something base does not
 *  already have (a squash-merged branch has commits but merges to base's own tree). A branch that conflicts with base is
 *  still usable: the build merges it. An old git without `merge-tree --write-tree` skips that last check. */
async function usable(repo: string, sha: string, base: string): Promise<boolean> {
  if (!await countAfter(repo, base, sha)) return false;
  if ((await git(repo, ['merge-base', base, sha])).code !== 0) return false;
  const merged = await git(repo, ['merge-tree', '--write-tree', base, sha]);
  return !(merged.code === 0 && merged.out.split('\n')[0].trim() === await tipTree(repo, base));
}
const tipTree = async (repo: string, ref: string) => (await git(repo, ['rev-parse', `${ref}^{tree}`])).out.trim();

export interface Start {
  /** origin: origin's branch is the start (local fast-forwarded to it). local: this Mac's branch. base: the default branch. */
  from: 'origin' | 'local' | 'base';
  sha: string;
  /** A local tip the start would have dropped, kept under this ref. */
  aside?: string;
}

/** Where the card's next build starts. origin's branch wins when this Mac's holds nothing beyond it; when the two have
 *  split, origin's is what every Mac can see, so it wins and the local tip goes aside. A fetch that fails means origin's
 *  branch is unknown (a remote-tracking ref alone may be a branch deleted long ago): the local branch decides, as if
 *  origin had none. */
export async function pickStart(repo: string, branch: string, base: string, card: string): Promise<Start> {
  const fetched = await git(repo, ['fetch', '-q', 'origin', `+refs/heads/${branch}:${originRef(branch)}`], undefined, PUSH_MS);
  const remote = fetched.code === 0 ? await tipOf(repo, originRef(branch)) : '';
  const local = await tipOf(repo, `refs/heads/${branch}`);
  const remoteOk = !!remote && await usable(repo, remote, base);
  const localOk = !!local && await usable(repo, local, base);
  if (remoteOk && localOk && await contains(repo, local, remote) && local !== remote) return { from: 'local', sha: local };
  const setAside = async (): Promise<string | undefined> => {
    if (!local || !await countAfter(repo, base, local)) return undefined;
    const ref = keptRef(card, local);
    return (await git(repo, ['update-ref', ref, local])).code === 0 ? ref : undefined;
  };
  if (remoteOk) return { from: 'origin', sha: remote, ...(local && !await contains(repo, remote, local) ? { aside: await setAside() } : {}) };
  if (localOk) return { from: 'local', sha: local };
  return { from: 'base', sha: await tipOf(repo, base), aside: await setAside() };
}
