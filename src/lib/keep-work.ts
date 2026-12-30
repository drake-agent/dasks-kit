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
    if (!fs.existsSync(dir)) return (await finishMove(repo, dir, machine)).note;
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
  /** Has the repo a commit that none of its remotes has? One no ref holds counts too: a commit of the project may name it. */
  const localCommits = async (cwd: string, at: string[] = []) =>
    !!(await ask([...at, 'rev-list', '--max-count=1', 'HEAD', '--all', '--not', '--remotes'], cwd)).trim()
    || /^unreachable commit /m.test(await ask([...at, 'fsck', '--connectivity-only', '--unreachable', '--no-reflogs', '--no-progress'], cwd, { ...process.env, LC_ALL: 'C' }));
  // A deinitialized or removed submodule can still have local commits under the worktree's Git directory.
  const side = gitSide(dir);
  if (side) for (const repo of moduleRepos(side)) {
    if (await localCommits(dir, ['--git-dir', repo, '--work-tree', dir])) return `local submodule commits in ${path.relative(side, repo)}`;
  }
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
      for (const p of names(await ask(['ls-files', '-s', '-z'], dir, own)).filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1)))
        if (fs.existsSync(path.join(dir, p, '.git')) && await localCommits(path.join(dir, p))) return p;
      return '';
    };
    const first = await missingFrom(head);
    if (!first) return '';
    for (const sha of (await ask(['for-each-ref', '--format=%(objectname)', `refs/dasks/kept/${card}/`])).split('\n').filter(Boolean)) if (!await missingFrom(sha)) return '';
    return `${first} is in no commit`;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** The one way a card's worktree is removed: only when nothing in it would be lost (unsavedIn). Else it is set aside, and
 *  when that fails too it stays where it is. Answers what was kept and where, '' = the worktree is gone and nothing had
 *  to be kept. Never throws. */
export async function clearWorktree(o: { repo: string; dir: string; card: string; machine: string }): Promise<string> {
  const { repo, dir, card, machine } = o;
  try {
    const { note: earlier, stuck } = await finishMove(repo, dir, machine);
    if (stuck) return earlier;
    if (!fs.existsSync(dir)) await forget(repo, dir);
    else {
      const unsaved = await unsavedIn(dir, card).catch((e: unknown) => said(messageOf(e)) || 'git could not read it');
      if (unsaved) {
        const kept = await setAside(repo, dir, machine);
        return `The worktree was not removed: ${said(unsaved)}. ${kept}${fs.existsSync(dir) ? ` It stays at ${dir}.` : ''}`;
      }
      const side = gitSide(dir); // a move that stopped before the folder moved left its lock
      if (side && lockOf(side) === MOVE_LOCK) await git(repo, ['worktree', 'unlock', dir]);
      // Git can refuse a locked worktree or a path now occupied by another checkout.
      const removed = await git(repo, ['worktree', 'remove', '--force', dir], undefined, PUSH_MS);
      if (removed.code !== 0) return `The worktree at ${dir} could not be removed: ${said(why(removed))}.`;
    }
    return earlier;
  } catch (e) { return `The worktree at ${dir} could not be removed: ${said(messageOf(e))}.`; }
}

/** Free the branch of a worktree whose folder is gone; git says no when it knows none there, or when it is locked. Never
 *  `git worktree prune`: that judges every card's worktree, and reads the lock before it looks for the folder, so one that
 *  began just before another card's move would still delete that card's git side. */
const forget = (repo: string, dir: string) => git(repo, ['worktree', 'remove', '--force', dir]);

/** The git side of the worktree at `dir` (its index and HEAD), which lives in the repo and not in the folder; '' = gone. */
function gitSide(dir: string): string {
  const file = path.join(dir, '.git');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return '';
  const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
  if (!target) throw new Error('cannot locate the worktree index');
  const side = path.resolve(dir, target);
  return fs.statSync(side, { throwIfNoEntry: false }) ? fs.realpathSync(side) : '';
}
/** The lock a move holds. git drops the git side of a folder it does not find (`worktree prune`, by anyone, at any time),
 *  but never a locked one; so from before the folder moves until git knows its new place, this lock is on it. */
const MOVE_LOCK = 'dasks runner: setting this worktree aside';
const lockOf = (side: string): string | null => { try { return fs.readFileSync(path.join(side, 'locked'), 'utf8').trim(); } catch { return null; } };
const stays = (machine: string, at: string) => `The uncommitted files stay on ${machine} at ${at}.`;

/** A module name can include slashes. Descend into a repository only through its own nested modules. */
function* moduleRepos(side: string): Generator<string> {
  function* walk(dir: string): Generator<string> {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const at = path.join(dir, e.name);
      if (fs.existsSync(path.join(at, 'HEAD')) && fs.existsSync(path.join(at, 'config'))) {
        yield at;
        yield* moduleRepos(at);
      } else yield* walk(at);
    }
  }
  const root = path.join(side, 'modules');
  if (fs.existsSync(root)) yield* walk(root);
}

/** Tell the submodules of a worktree that its folder is now `to`. Their repos are in its git side, and each names its folder
 *  by path, which `git worktree repair` leaves as it was: git in a moved submodule would work on whatever is at the old one. */
async function pointSubmodules(side: string, from: string, to: string): Promise<void> {
  const real = (p: string) => path.join(fs.realpathSync(path.dirname(p)), path.basename(p)), was = real(from), now = real(to);
  for (const at of moduleRepos(side)) {
    const config = path.join(at, 'config');
    // Not from inside `at`: git reads the stale path there and stops.
    const tree = await git(side, ['config', '--file', config, 'core.worktree']);
    if (tree.code !== 0 && tree.code !== 1) throw new Error(why(tree, 120)); // 1: not set
    const folder = tree.out.trim() && path.resolve(at, tree.out.trim());
    if (folder.startsWith(was + path.sep)) {
      const told = await git(side, ['config', '--file', config, 'core.worktree', path.relative(at, now + folder.slice(was.length))]);
      if (told.code !== 0) throw new Error(why(told, 120));
    }
  }
}

/** Files the WIP commit did not take stay on this Mac: the worktree moves aside, off the branch and with what it has
 *  staged, so removing the card's worktree cannot delete them and the next run can still check the branch out. Somebody
 *  else's lock stays on it. A move that stops half way is ended by finishMove. Answers the sentence for the note. */
async function setAside(repo: string, dir: string, machine: string): Promise<string> {
  const aside = `${dir}.kept-${Date.now()}`, side = gitSide(dir);
  const not = (e: string) => `The uncommitted files could not be set aside (${said(e, 240)}).`;
  if (!side) { // nothing of it is in the repo any more: only the folder is left
    try { fs.renameSync(dir, aside); } catch (e) { return not(messageOf(e)); }
    await forget(repo, dir);
    return `The uncommitted files stay on ${machine} at ${aside}, as a plain folder.`;
  }
  const locked = await git(repo, ['worktree', 'lock', '--reason', MOVE_LOCK, dir]), lock = lockOf(side);
  if (lock === null) return not(`it could not be locked first: ${why(locked, 120)}`);
  // Off the branch first: a move that stops half way then holds up no later run.
  const on = (await git(dir, ['symbolic-ref', '-q', 'HEAD'])).out.trim(), off = await detach(dir);
  let failed = '';
  // Not `git worktree move`: it refuses a worktree with submodules, and any locked one.
  try {
    fs.renameSync(dir, aside);
    try { await tellGit(repo, side, dir, aside); } catch (e) { await pointSubmodules(side, aside, dir); fs.renameSync(aside, dir); throw e; }
  } catch (e) { failed = not(messageOf(e)); }
  // It could not go back either: the lock holds its git side until finishMove tells git.
  if (failed && !fs.existsSync(path.join(dir, '.git'))) return `${failed} ${stays(machine, aside)}`;
  if (failed && on && !off) await git(dir, ['symbolic-ref', 'HEAD', on]);
  if (lock === MOVE_LOCK) await git(repo, ['worktree', 'unlock', failed ? dir : aside]);
  return failed || (off ? `The uncommitted files stay on ${machine} at ${aside}, but it still holds the branch (${off}).` : stays(machine, aside));
}
/** Tell git that the folder of `dir` is now `aside`. The repair is last: until then git waits for the folder at the old place,
 *  which is how finishMove knows a move that did not end. */
async function tellGit(repo: string, side: string, dir: string, aside: string): Promise<void> {
  await pointSubmodules(side, dir, aside);
  const told = await git(repo, ['worktree', 'repair', aside]);
  if (told.code !== 0) throw new Error(why(told, 120));
}
/** Take the worktree off its branch, at the same commit. Answers why not, '' = done. */
async function detach(dir: string): Promise<string> {
  const head = await git(dir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const off = head.code === 0 ? await git(dir, ['update-ref', '--no-deref', 'HEAD', head.out.trim()]) : head;
  return off.code === 0 ? '' : why(off, 120);
}

/** End a move of `dir` that was stopped half way (the runner or the Mac died): the folder is at its new place, and its git
 *  side still waits for it at the old one, or still has the move's lock. Before any prune, and before a new worktree at
 *  `dir`. Only this card's: another's may still be under way. `note`: the sentence for the card's note, '' = there was none.
 *  `stuck`: git could not be told; it all stays as it is, locked, and nothing may be pruned or removed. */
async function finishMove(repo: string, dir: string, machine: string): Promise<{ note: string; stuck: boolean }> {
  let stuck = false;
  if (fs.existsSync(path.join(dir, '.git')) || !fs.existsSync(path.dirname(dir))) return { note: '', stuck };
  const ended: string[] = [];
  for (const name of fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`${path.basename(dir)}.kept-`))) {
    const aside = path.join(path.dirname(dir), name);
    let side = '', at = '';
    try { side = gitSide(aside); at = side && path.resolve(side, fs.readFileSync(path.join(side, 'gitdir'), 'utf8').trim()); } catch { continue; } // no worktree of ours
    if (!side || (fs.existsSync(at) && lockOf(side) !== MOVE_LOCK)) continue;
    try { await tellGit(repo, side, dir, aside); } catch (e) {
      stuck = true;
      ended.push(`${stays(machine, aside)} Git does not know that place yet (${said(messageOf(e), 120)}); the next cleanup tries again.`);
      continue;
    }
    await detach(aside);
    if (lockOf(side) === MOVE_LOCK) await git(repo, ['worktree', 'unlock', aside]);
    ended.push(stays(machine, aside));
  }
  return { note: ended.join(' '), stuck };
}

async function save({ repo, dir, branch, base, card, machine, reason, gitleaks }: SaveInput): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const { note: earlier } = await finishMove(repo, dir, machine);
  const head = await tipOf(repo, ref);
  if (!head) return earlier;
  const wip: Wip = fs.existsSync(dir) ? await wipCommit(dir, branch, card, reason, head) : { leftOut: 0 };
  const tip = wip.sha ?? head;
  const kept = wip.refused || wip.leftOut ? await setAside(repo, dir, machine) : earlier;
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
