// What a stopped build leaves for the next attempt. saveWork runs before the card goes back: it turns uncommitted changes
// into a WIP commit, scans, pushes the card branch and answers with the sentence the card's note carries. pickStart runs
// before the next build, on any Mac: it finds the saved branch and says where the worktree starts. A failed save never
// holds up hand-back. A failed backup stops the next build before it can reset the branch. Every git step has a deadline.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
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
 *  that holds the card now. The worktree is set aside (setAside) when removing it would lose anything (unsavedIn), or when git cannot say.
 *  Committed work stays on the local branch as always. Answers the sentence for the note. Never throws. */
export async function keepLocal(repo: string, dir: string, machine: string, card = path.basename(dir)): Promise<string> {
  try {
    const { note, stuck } = await finishMove(repo, dir, machine);
    if (stuck || !fs.existsSync(dir)) return note;
    if (!await unsavedIn(dir, card).catch(() => 'git could not read it')) return await mustStay(dir);
    return await setAside(repo, dir, machine, card);
  } catch (e) { return `Work not kept: ${said(messageOf(e))}.`; }
}

/** One git call that must succeed with all its output; it throws otherwise. It reads repos somebody else set up: it runs no
 *  monitor of theirs, and gets nothing from their remote (a partial clone fetches what it lacks). */
type Ask = (args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => Promise<string>;
/** `going`: the folders the cleanup may take, all of them at once. A repo in there is no second place for a commit. */
type Asker = Ask & { going: string[] };
const asker = (dir: string, ...more: string[]): Asker => Object.assign<Ask, { going: string[] }>(async (args, cwd = dir, env) => {
  const r = await git(cwd, ['-c', 'core.fsmonitor=false', ...args], { ...(env ?? process.env), GIT_ALLOW_PROTOCOL: 'none' });
  if (r.code !== 0 || r.truncated) throw new Error(why(r) || `git ${args[0]} failed`);
  return r.out;
}, { going: [dir, ...more].filter(Boolean) });
/** Is there something at `p`? Only the disk saying that there is nothing counts as no; when it cannot say (no permission), this throws. */
const isThere = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false });
const names = (s: string) => s.split('\0').filter(Boolean);
/** The paths an index has as a pointer to a commit only: submodules, and clones somebody added. */
const pointers = async (ask: Ask, top: string, env?: NodeJS.ProcessEnv) => names(await ask(['ls-files', '-s', '-z'], top, env)).filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1));

/** Are all these commits of the repo `at` also in a repo that stays when the folders `going` are gone? Asked of that repo itself:
 *  one on this disk that a remote of `at` names, or, for a submodule of a worktree, the one the main checkout has of it. What `at`
 *  noted of its remotes proves nothing: a push to itself writes a remote branch too. So of a remote on another machine, which
 *  nobody asks here, no commit is known to be there. */
async function areElsewhere(ask: Asker, at: string, commits: string[]): Promise<boolean> {
  const going = [at, ...ask.going].filter(isThere).map((p) => fs.realpathSync.native(p));
  const goes = (p: string) => { const real = fs.realpathSync.native(p); return going.some((g) => real === g || real.startsWith(g + path.sep)); };
  const addresses: string[] = [];
  for (const side of ask.going) if (at.startsWith(side + path.sep) && isThere(path.join(side, 'commondir'))) addresses.push(path.join(path.resolve(side, fs.readFileSync(path.join(side, 'commondir'), 'utf8').trim()), path.relative(side, at)));
  const lines = async (args: string[]) => (await ask(['--git-dir', at, '--work-tree', at, 'remote', ...args])).split('\n').filter(Boolean);
  for (const name of await lines([])) for (const how of [[], ['--push']]) addresses.push(...await lines(['get-url', '--all', ...how, '--', name]).catch(() => []));
  /** The git folder of the repo at `p`, if it has all it needs in itself, and nothing of it goes: no borrowed, cut or left out history. */
  const whole = async (p: string): Promise<string> => {
    const repo = (await ask(['--git-dir', p, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (['', 'objects', 'objects/pack', 'refs', 'packed-refs'].map((n) => path.join(repo, n)).some((n) => isThere(n) && goes(n))) return '';
    if (['shallow', 'info/grafts', 'objects/info/alternates'].some((n) => isThere(path.join(repo, n)))) return '';
    const partial = await git(repo, ['--git-dir', repo, '--work-tree', repo, 'config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$']);
    return partial.code === 1 ? repo : ''; // 1: no such setting
  };
  for (const address of new Set(addresses)) {
    try {
      const file = /^file:\/\/(.*)$/is.exec(address), to = file ? decodeURIComponent(file[1]) : address;
      if (!path.isAbsolute(to)) continue;
      for (const p of [path.join(to, '.git'), to, path.join(`${to}.git`, '.git'), `${to}.git`].filter(isThere)) {
        const repo = await whole(p).catch(() => '');
        if (!repo) continue;
        let left = '';
        for (let i = 0; i < commits.length && !left; i += 1000) left = await ask(['--no-replace-objects', '--git-dir', repo, '--work-tree', repo, 'rev-list', '--max-count=1', ...commits.slice(i, i + 1000), '--not', '--all']);
        if (!left) return true;
      }
    } catch { /* it lacks one of them, or cannot be read */ }
  }
  return false;
}
/** What only this submodule repo has (`at`: its git folder), '' = nothing. A commit that no repo outside of what goes has
 *  (areElsewhere): on a branch, a tag or HEAD, or on none (made detached and left again, or in a checkout that is gone). Or a file
 *  staged in its index. Asked of the git folder alone: the files may be gone. */
async function onlyInRepo(ask: Asker, at: string): Promise<string> {
  if (!isWholeRepo(at)) return 'an incomplete submodule repo';
  const its: Ask = (args, _cwd, env) => ask(['--git-dir', at, '--work-tree', at, ...args], undefined, env);
  const loose = await its(['fsck', '--unreachable', '--no-reflogs', '--connectivity-only', '--no-progress'], undefined, { ...process.env, LC_ALL: 'C' }); // its words are translated
  const commits = [...(await its(['rev-list', '--no-walk', '--all'])).split('\n').filter(Boolean), ...[...loose.matchAll(/^unreachable commit (\S+)/gm)].map((m) => m[1])]; // --all has HEAD too
  if (commits.length && !await areElsewhere(ask, at, commits)) return 'local submodule commits';
  if (await hasCommit(at) ? await stagedBeside(its, ['HEAD']) : await its(['ls-files', '-z'])) return 'staged submodule files';
  const trees = path.join(at, 'worktrees'); // checkouts made from it: each has an index in here too
  return fs.existsSync(trees) && fs.readdirSync(trees).length ? 'worktrees of a submodule' : '';
}
const hasCommit = async (at: string) => (await git(at, ['--git-dir', at, '--work-tree', at, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'])).code === 0; // its own folder can be gone
/** The first repo under `modules` of a git folder with such a thing, and what; '' = none. A submodule that was removed or
 *  deinitialized still has its repo there. */
async function onlyInModules(ask: Asker, side: string): Promise<string> {
  for (const at of moduleRepos(side)) { const what = await onlyInRepo(ask, at); if (what) return `${what} in ${path.relative(side, at)}`; }
  return '';
}
/** The first path staged in an index as none of these commits has it, '' = none; a staged deletion holds nothing. */
async function stagedBeside(ask: Ask, commits: string[]): Promise<string> {
  let left: string[] | null = null;
  for (const c of commits) {
    const beside = new Set(names(await ask(['diff-index', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '--ita-invisible-in-index', '--diff-filter=d', '-z', c])));
    left = left ? left.filter((f) => beside.has(f)) : [...beside];
    if (!left.length) return '';
  }
  return left?.[0] ?? '';
}
const keptTips = async (ask: Ask, card: string) => (await ask(['for-each-ref', '--format=%(objectname)', `refs/dasks/kept/${card}/`])).split('\n').filter(Boolean);
const isHeld = async (ask: Ask, sha: string) => !!(await ask(['for-each-ref', '--count=1', '--contains', sha])).trim();

/** The first thing in the checkout at `top` that is not in commit `sha`: a path as it is on disk or as it is staged, or what a
 *  repo inside it has (a submodule, a clone: only a pointer in the commit), asked the same way down to the last one. '' = none.
 *  Each checkout is compared by itself, through a new index of `sha`: what git says of a repo from outside follows the settings
 *  of both (`submodule.<name>.ignore`, `status.showUntrackedFiles`), and those are about what to show. `rel`: where `top` is.
 *  `gone`: does a file that is not there any more count? */
async function missingFrom(ask: Asker, top: string, sha: string, rel = '', gone = true): Promise<string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-clean-'));
  try {
    const own = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
    await ask(['read-tree', sha], top, own);
    await git(top, ['-c', 'core.fsmonitor=false', 'update-index', '-q', '--really-refresh'], own); // exits 1 when a file differs
    // For a view, check each submodule's files below. Its dirty bit also covers files that have been deleted.
    const changed = names(await ask(['diff-files', '--name-only', ...(gone ? ['--ignore-submodules=none'] : ['--ignore-submodules=dirty', '--diff-filter=d']), '-z'], top, own))[0]
      ?? names(await ask(['ls-files', '--others', '--exclude-standard', '-z'], top, own))[0];
    if (changed) return path.join(rel, changed);
    // What somebody put in the index counts though it is ignored: announced only (add -N), its text is on disk and nowhere else.
    const added = names(await ask(['diff-index', '--cached', '--name-only', '--no-renames', '--ita-visible-in-index', '--ignore-submodules=none', '--diff-filter=A', '-z', sha], top))
      .find((p) => fs.lstatSync(path.join(top, p), { throwIfNoEntry: false }));
    if (added) return path.join(rel, added);
    const staged = await stagedBeside((args) => ask(args, top), [sha, 'HEAD']); // a WIP commit kept aside leaves the index at HEAD
    if (staged) return `a staged version of ${path.join(rel, staged)}`;
    for (const p of await pointers(ask, top, own)) {
      const at = path.join(top, p), here = path.join(rel, p), st = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isDirectory()) return here;
      if (!fs.existsSync(path.join(at, '.git'))) { if (fs.readdirSync(at).length) return here; continue; } // never set up: git shows no file there
      const repo = (await ask(['rev-parse', '--absolute-git-dir'], at)).trim();
      if (await onlyInRepo(ask, repo) || await onlyInModules(ask, repo)) return here;
      const deeper = await missingFrom(ask, at, 'HEAD', here, gone);
      if (deeper) return deeper;
    }
    return '';
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** A checkout somebody made from a submodule repo in this git folder (`git worktree add` in it, by the folder it is in), '' =
 *  none. Its index is in here and its `.git` file names this very path: renaming or deleting it breaks that one. */
function checkoutFrom(side: string): string {
  for (const at of moduleRepos(side)) {
    const all = path.join(at, 'worktrees');
    for (const id of fs.existsSync(all) ? fs.readdirSync(all) : []) return madeFrom(path.join(all, id));
  }
  return '';
}
const madeFrom = (id: string) => { try { return folderOf(id); } catch { return id; } };

/** Finds what ties two folders by their paths, under `dir`: every `.git` (the file of a checkout whose index is elsewhere, a repo,
 *  or a link to either), the objects or HEAD of a repo by any other name, and the registration of a checkout made from one. Asked of the
 *  disk, as no ignore rule or index says what git needs; it follows no link: what one leads to does not move. In capitals too: isNamed. */
const search = (dir: string) => runBounded('find', ['-P', dir, '(', '-iname', '.git', '-o', '-iname', 'objects', '-o', '-iname', 'HEAD', '-o', '-ipath', '*/worktrees/*/gitdir', '-type', 'f', ')', '-print0'], { cwd: path.dirname(dir), env: process.env, timeoutMs: GIT_MS, maxOut: 16 << 20 });
/** Does git find `p` when it opens `name` in that folder? A disk that does not tell capitals apart, as a Mac's, gives it a `.GIT` for
 *  `.git`; on any other that is just a file of that name. */
function isNamed(p: string, name: string): boolean {
  if (path.basename(p) === name) return true;
  if (path.basename(p).toLowerCase() !== name) return false;
  const [it, opened] = [p, path.join(path.dirname(p), name)].map((f) => fs.lstatSync(f, { throwIfNoEntry: false }));
  return !!it && !!opened && it.dev === opened.dev && it.ino === opened.ino;
}
const isFile = (p: string) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return !!st && !st.isDirectory(); };
/** Is `at` the folder of a git repo, whole or with parts of it lost? A lost HEAD, refs or config leaves the staged files and
 *  commits there, and somebody can still get them back. */
function isRepo(at: string): boolean {
  const objects = path.join(at, 'objects'), holds = (sub: string, name: RegExp) => { const p = path.join(objects, sub); return !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() && fs.readdirSync(p).some((f) => name.test(f)); };
  // A bare repo can lose access to its objects and still be the only place that names its local branches.
  if (isFile(path.join(at, 'HEAD')) && (isThere(path.join(at, 'refs')) || isFile(path.join(at, 'packed-refs')))) return true;
  if (isFile(path.join(at, 'index')) || (isThere(objects) && ['HEAD', 'config', 'packed-refs'].some((n) => isFile(path.join(at, n))))) return true;
  return holds('.', /^/) && (holds('pack', /\.pack$/) || fs.readdirSync(objects).some((n) => /^[0-9a-f]{2}$/.test(n) && holds(n, /^([0-9a-f]{38}|[0-9a-f]{62})$/)));
}
const isWholeRepo = (at: string) => ['HEAD', 'config', 'objects', 'refs'].every((n) => isThere(path.join(at, n)));
/** The first repo among what `search` found under `dir`, '' = none. It stays where it is, clean or not: a checkout anywhere can have
 *  its index there (`git clone --separate-git-dir`) or borrow its commits, only that one has the path of the other, and nothing in
 *  or next to the repo tells it from a clone of its own. Test data of the project is none: git has every file of it as it is. */
async function repoIn(dir: string, ties: string): Promise<string> {
  const ask = asker(dir);
  const found = new Set(names(ties).filter((f) => !isNamed(f, 'gitdir')).map((f) => (isNamed(f, '.git') ? f : path.dirname(f))));
  for (const at of found) {
    if (!fs.lstatSync(at).isDirectory() || !isRepo(at)) continue;
    if (isNamed(at, '.git')) return at; // git never tracks one
    const [top, name] = at === dir ? [dir, '.'] : [path.dirname(at), path.basename(at)];
    const beside = await ask(['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none', '--', name], top).catch((e: unknown) => messageOf(e) || 'unknown');
    if (beside) return at;
  }
  return '';
}
/** The git folder that a `.git` file names, there or not; '' = none. */
const repoNamedIn = (file: string) => { const named = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1]; return named ? path.resolve(path.dirname(file), named) : ''; };
const madeFromIt = (from: string) => `the checkout at ${from} was made from a submodule or clone in it; remove that one with git worktree remove first`;
/** What ties the worktree at `dir` to its place, '' = nothing. `side`: its git folder ('' = none), `ties`: what `search` found. A
 *  checkout elsewhere has its index in here, or one in here has it elsewhere. Throws when the disk cannot say whether what a
 *  `.git` file names is there. */
function boundBy(dir: string, side: string, ties: string): string {
  const from = side && checkoutFrom(side);
  if (from) return madeFromIt(from);
  for (const at of side ? moduleRepos(side) : []) if (!isWholeRepo(at)) return `the submodule repo at ${at} has lost a part of it; repair or delete that one first`;
  const ours = [fs.realpathSync(dir), ...(side ? [path.join(side, 'modules')] : [])];
  for (const file of names(ties)) {
    const folder = path.dirname(file);
    if (isNamed(file, 'gitdir')) {
      if (isThere(path.join(folder, '../../HEAD'))) return madeFromIt(madeFrom(folder));
    } else if (isNamed(file, '.git') && folder !== dir) {
      const st = fs.lstatSync(file), linked = st.isSymbolicLink(), another = `another checkout is at ${path.relative(dir, folder)}; move that one with git worktree move first`;
      // Git makes no such link: what it leads to can be a repo that has its files here, or a pointer that is away for now.
      if (linked && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return `${path.relative(dir, file)} is a link, and what it leads to may need this place; delete that link once nothing needs it, first`;
      if (!linked && !st.isFile()) continue; // repoIn
      const index = repoNamedIn(file);
      if (!index || !isThere(index)) continue; // git takes it for no checkout either
      if (linked || !ours.some((o) => fs.realpathSync(index).startsWith(o + path.sep))) return another;
    }
  }
  return '';
}
/** Why the folder at `dir` must stay where it is and as it is, '' = it need not. One that could not be searched whole stays too:
 *  what is in the part nobody could read may need its path. */
async function tiedBy(dir: string, side: string, searched?: ProcResult): Promise<string> {
  const found = searched ?? await search(dir), unread = (e: string) => `part of it cannot be read (${said(e)})`;
  if (found.code !== 0 || found.truncated) return unread(why(found, 120));
  try {
    const bound = boundBy(dir, side, found.out);
    if (bound) return bound;
    const repo = await repoIn(dir, found.out);
    return repo && `the repo at ${path.relative(dir, repo) || '.'} can hold work of its own, or have its checkout in another folder, and nothing here shows otherwise; move it out, or delete it once nothing needs it, first`;
  } catch (e) { return unread(messageOf(e)); }
}
/** The same for a card's folder, as a sentence for the note. */
async function mustStay(dir: string, side = gitSide(dir), searched?: ProcResult): Promise<string> {
  const tied = await tiedBy(dir, side, searched);
  return tied && `The worktree was not moved or removed: ${tied}. It stays at ${dir}.`;
}
/** The first file in the checkout `top` that somebody only announced to the index of its git folder `at` (`git add -N`, also of an
 *  ignored one), '' = none: its text is on disk and nowhere else. Both are given: what either says of the other can be lost. */
const announcedIn = async (ask: Ask, at: string, top: string) =>
  names(await ask(['--git-dir', at, '--work-tree', top, 'diff-files', '--name-only', '--ita-invisible-in-index', '--ignore-submodules=all', '--diff-filter=A', '-z'], top))[0] ?? '';
/** Does the project itself have every file in `top` as it is? Then files of its own replaced the submodule there. */
async function isTracked(ask: Ask, top: string): Promise<boolean> {
  const here = path.dirname(top), name = path.basename(top), of = async (...how: string[]) => ask(['--literal-pathspecs', ...how, '-z', '--', name], here);
  return names(await of('ls-files')).some((f) => f.startsWith(`${name}/`)) && !await of('status', '--porcelain=v1', '--untracked-files=all', '--ignored');
}
/** The submodule checkouts under `dir`: the git folder of each, and its files. Found by the `.git` file next to the files (`ties`: what
 *  `search` found), or by the repos in `side`, which name their folder. So one is found with either lost, and whatever the project has
 *  of it now: a branch without the submodule, or a `git rm --cached`, leaves the files there. `lost`: why files here may be those of a
 *  submodule repo that has its files nowhere it says, '' = none are: ones with a broken `.git` file, or, when the repo does not even
 *  say where, ignored ones. */
async function checkoutsIn(ask: Ask, dir: string, side: string, ties: string): Promise<{ checkouts: [at: string, top: string][]; lost: string }> {
  const real = fs.realpathSync(dir), found = new Map<string, string>(), repos = side ? [...moduleRepos(side)] : [];
  const add = async (at: string, top: string) => {
    if (!fs.statSync(top, { throwIfNoEntry: false })?.isDirectory()) return;
    const folder = fs.realpathSync(top);
    if (folder.startsWith(real + path.sep) && !found.has(folder) && (isFile(path.join(folder, '.git')) || !await isTracked(ask, folder))) found.set(folder, at);
  };
  const stray: string[] = []; // with files, and a .git file that leads nowhere: moved, or its repo is gone
  for (const file of names(ties)) {
    const top = path.dirname(file), at = isNamed(file, '.git') && top !== dir && isFile(file) ? repoNamedIn(file) : '';
    if (at && isThere(at)) await add(repos.find((r) => fs.realpathSync(r) === fs.realpathSync(at)) ?? at, top);
    else if (at && fs.readdirSync(top).length > 1) stray.push(path.relative(dir, top));
  }
  let lost = '';
  for (const at of repos) {
    const tree = await git(side, ['config', '--file', path.join(at, 'config'), 'core.worktree']);
    if (tree.code !== 0 && tree.code !== 1) throw new Error(why(tree, 120)); // 1: not set, as git submodule deinit leaves it
    const place = tree.out.trim();
    if (place) await add(at, path.resolve(at, place));
    if ([...found].some(([top, a]) => a === at && fs.readdirSync(top).length) || !(await ask(['--git-dir', at, '--work-tree', at, 'ls-files', '-z']))) continue;
    if (stray.length) lost ||= `the files in ${stray[0]} cannot be compared with a commit: its .git file leads nowhere, and the submodule repo at ${at} has lost its folder; lead the one to the other, or delete the files once nobody needs them, first`;
    if (!place) for (const top of [real, ...found.keys()]) {
      const ignored = names(await ask(['status', '--porcelain=v1', '-z', '--ignored'], top)).find((l) => l.startsWith('!! ') && l.includes('/'));
      if (ignored) lost ||= `nothing says where the files of the submodule repo at ${at} are, and they can be among the ignored ones (${path.relative(real, path.join(top, ignored.slice(3)))}); set its core.worktree, or delete that repo once nobody needs it, first`;
    }
  }
  return { checkouts: [...found].map(([top, at]) => [at, top]), lost };
}
/** What the submodule checkouts under `dir` have that no commit has, '' = nothing: the one question for a card's worktree and a spec
 *  view (`view`: a file that is not there any more holds nothing). One with files that cannot be compared, as its `.git` file, its
 *  place or its HEAD is lost, counts too. */
async function workInCheckouts(ask: Asker, dir: string, side: string, ties: string, view: boolean): Promise<string> {
  const real = fs.realpathSync(dir), { checkouts, lost } = await checkoutsIn(ask, dir, side, ties);
  for (const [at, top] of view ? [[side, real], ...checkouts] : checkouts) { // first, as this can name the file though the .git file is lost
    const file = await announcedIn(ask, at, top);
    if (file) return `${path.relative(real, path.join(top, file))} was added with git add -N, and its text is in no commit`;
  }
  for (const [at, top] of checkouts) {
    if (!fs.readdirSync(top).length) continue; // as git leaves one that is not set up
    const rel = path.relative(real, top), file = path.join(top, '.git'), named = isFile(file) ? repoNamedIn(file) : '';
    if (!named || !isThere(named) || fs.realpathSync(named) !== fs.realpathSync(at)) return `the files in ${rel} cannot be compared with a commit: they were a submodule, and its .git file does not lead to ${at}`;
    if (!await hasCommit(at)) return `the files in ${rel} cannot be compared with a commit: the submodule repo at ${at} has none checked out`;
    if (fs.realpathSync((await ask(['rev-parse', '--show-toplevel'], top)).trim()) !== top) return `the files in ${rel} cannot be compared with a commit: the submodule repo at ${at} names another folder`;
    const work = await missingFrom(ask, top, 'HEAD', rel, !view);
    if (work) return `${work} is in no commit`;
  }
  return lost;
}
/** Why a spec view must stay, '' = it need not: another checkout or repo is tied to it, or it has what no commit has. `side`: its
 *  git folder ('' = none), `common`: that of its repo ('' = unknown). Its files are a read-only copy of a commit until somebody works
 *  in it. Ignored ones are build output only where the folder is the view itself: its `.git` file names `side`. */
export async function viewHolds(dir: string, side: string, common: string): Promise<string> {
  const there = isThere(dir), searched = there ? await search(dir) : undefined, tied = searched ? await tiedBy(dir, side, searched) : '';
  if (tied) return tied;
  const from = side && checkoutFrom(side), unsaved = from ? madeFromIt(from) : side && await unsavedInSide(side, '', dir);
  if (unsaved || !searched) return unsaved;
  const inside = side && await workInCheckouts(asker(dir, side), dir, side, searched.out, true);
  if (inside) return inside;
  const own = !!side && sideNamedBy(dir) === fs.realpathSync(side);
  const file = own ? await missingFrom(asker(dir, side), dir, 'HEAD', '', false) : await notInRepo(dir, common);
  return file && `${file} is in no commit${own ? '' : ', and its .git does not say whose folder this is now'}`;
}
/** The git side that the `.git` file of a folder names, '' = it has no such file, or what that names is gone. */
export const sideNamedBy = (dir: string) => fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isDirectory() ? '' : gitSide(dir);
/** The first file under `dir`, ignored or not, whose text no commit of the repo `common` ('' = unknown) has, '' = none: for a folder
 *  that nothing ties to a commit. Its files are hashed as git would add them, into a folder of our own. */
async function notInRepo(dir: string, common: string): Promise<string> {
  const found = await runBounded('find', ['-P', `${dir}/`, '!', '-type', 'd', '!', '-path', `${dir}/.git`, '!', '-path', `${dir}//.git`, '-print0'], { cwd: path.dirname(dir), env: process.env, timeoutMs: GIT_MS, maxOut: 16 << 20 });
  if (found.code !== 0) throw new Error(why(found));
  const [first] = names(found.out);
  if (!first || !common) return first ? path.relative(dir, first) : '';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-clean-')), ask = asker(dir);
  try {
    const own = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index'), GIT_OBJECT_DIRECTORY: path.join(tmp, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(common, 'objects') };
    const at = ['--git-dir', common, '--work-tree', dir];
    fs.mkdirSync(path.join(tmp, 'objects'));
    await ask([...at, 'add', '-A', '-f', '--', '.'], dir, own);
    const has = new Set((await ask([...at, 'rev-list', '--objects', '--no-object-names', '--all'])).split('\n'));
    for (const entry of names(await ask([...at, 'ls-files', '-s', '-z'], dir, own))) if (!has.has(entry.split(' ')[1])) return entry.slice(entry.indexOf('\t') + 1);
    return '';
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
/** Is `at` a folder under `top` itself, by no link on the way? */
const isOwnFolder = (top: string, at: string) => { try { return fs.realpathSync(at) === path.join(fs.realpathSync(top), path.relative(top, at)); } catch { return false; } };

/** What removing the worktree would lose, '' = nothing: its files are those of its HEAD, or of a WIP commit kept aside for
 *  the card, so is all it has staged, and a ref holds its commits. Read from git and the disk now, never from what an earlier step said it saved.
 *  Any doubt (a git step that fails) is a reason too. Ignored files do not count, as in the WIP commit, unless they were added to
 *  an index on purpose; a repo in an ignored folder is for mustStay. `searched`: search's answer, when it was asked just now. */
async function unsavedIn(dir: string, card: string, searched?: ProcResult): Promise<string> {
  const side = gitSide(dir), ask = asker(dir, side);
  // A folder git does not know as a worktree would be answered for by a repo around it.
  if (fs.realpathSync((await ask(['rev-parse', '--show-toplevel'])).trim()) !== fs.realpathSync(dir)) return 'it is no git worktree';
  const head = (await ask(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!await isHeld(ask, head)) return 'no branch holds its last commit';
  const local = side && await onlyInModules(ask, side);
  if (local) return local;
  const first = await missingFrom(ask, dir, head);
  let saved = !first;
  if (!saved) for (const sha of await keptTips(ask, card)) if (!await missingFrom(ask, dir, sha)) { saved = true; break; }
  if (!saved) return `${first} is in no commit`;
  const found = searched ?? await search(dir);
  if (found.code !== 0 || found.truncated) return 'part of it cannot be read';
  return side && workInCheckouts(ask, dir, side, found.out, false);
}

/** The same for a worktree whose folder is gone: what only its git side has (staged files, its submodules' commits and
 *  staged files, its HEAD). `view`: the folder of a spec view, whose commit is one of origin's unless somebody moved it: a later
 *  fetch can leave that without a ref. */
async function unsavedInSide(side: string, card: string, view = ''): Promise<string> {
  const plain = asker(side, view), ask: Ask = (args, cwd, env) => plain(['--git-dir', side, '--work-tree', side, ...args], cwd, env);
  const head = (await ask(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!(view && neverMoved(side, head)) && !await isHeld(ask, head)) return 'no branch holds its last commit';
  const local = await onlyInModules(plain, side);
  if (local) return local;
  const first = await stagedBeside(ask, [head]);
  if (!first) return '';
  for (const sha of card ? await keptTips(ask, card) : []) if (!await stagedBeside(ask, [sha, head])) return '';
  return `a staged version of ${first} is in no commit`;
}
/** Does the log of this worktree's HEAD name only this commit? */
function neverMoved(side: string, head: string): boolean {
  const log = path.join(side, 'logs/HEAD'), lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  return lines.length > 0 && lines.every((l) => l.split(' ')[1] === head);
}

/** Make git forget the worktrees of this card whose folder is gone, one by one: the one at `dir`, and any on the card's
 *  branch, which git would not check out again. Never `git worktree prune`: it looks at every worktree of the repo, and one
 *  that looked just before another card's folder moves (setAside) deletes that card's git side after it did, lock or not.
 *  What only the git side has is kept with a new folder. Answers what was kept, or why it is not forgotten; '' = done. */
async function forgetLost(repo: string, dir: string, card: string, machine: string): Promise<string> {
  const common = await git(repo, ['rev-parse', '--git-common-dir']);
  if (common.code !== 0) throw new Error(why(common));
  const all = path.join(path.resolve(repo, common.out.trim()), 'worktrees'), here = realFolder(dir);
  const notes: string[] = [];
  for (const id of fs.existsSync(all) ? fs.readdirSync(all) : []) {
    let side = path.join(all, id), folder = '', head = '';
    try { folder = folderOf(side); } catch { continue; }
    try { head = fs.readFileSync(path.join(side, 'HEAD'), 'utf8').trim(); } catch { /* lost: only the folder says whose it is */ }
    if (fs.existsSync(path.join(folder, '.git')) || (folder !== here && head !== `ref: refs/heads/dasks/${card}`)) continue;
    // A reused path or an offline drive can still belong to someone. Neither may be removed or reassigned.
    if (fs.lstatSync(folder, { throwIfNoEntry: false })) {
      notes.push(`The old worktree path ${folder} is occupied; its files were left alone.`);
      continue;
    }
    const lock = lockOf(side);
    if (lock !== null && lock !== MOVE_LOCK) {
      notes.push(`The worktree at ${folder} is gone, but git does not forget it: locked (${said(lock)}).`);
      continue;
    }
    const from = checkoutFrom(side);
    const unsaved = from || await unsavedInSide(side, card).catch((e: unknown) => said(messageOf(e)) || 'git could not read it');
    if (unsaved) {
      const locked = await git(repo, ['worktree', 'lock', '--reason', MOVE_LOCK, folder]);
      if (lockOf(side) === null) { notes.push(`The folder of the worktree at ${folder} is gone; what git still has of it could not be locked, so a git worktree prune can delete it: ${said(why(locked))}. It is at ${side}.`); continue; }
      // A dependent checkout needs this exact path. Keep the lock until that checkout is removed.
      if (from) {
        notes.push(`The worktree at ${folder} is gone, but git keeps it: the checkout at ${from} was made from a submodule in it. Remove that one with git worktree remove first. Git's part is at ${side}.`);
        continue;
      }
      const aside = `${dir}.kept-${Date.now()}-${gitId(side)}`;
      fs.mkdirSync(path.dirname(here), { recursive: true }); // what a link on the way to `dir` leads to can be gone
      side = renameSide(side);
      fs.mkdirSync(aside, { recursive: true });
      link(aside, side);
      notes.push(`The folder of the worktree at ${folder} was gone, but git still has of it: ${said(unsaved)}. That is at ${side}.`, (await finishMove(repo, dir, machine)).note);
      continue;
    }
    if (lock === MOVE_LOCK) await git(repo, ['worktree', 'unlock', folder]);
    const gone = await git(repo, ['worktree', 'remove', '--force', folder]);
    if (gone.code !== 0) notes.push(`The worktree at ${folder} is gone, but git does not forget it: ${said(why(gone))}.`);
  }
  return notes.filter(Boolean).join(' ');
}

/** The one way a card's worktree is removed: only when nothing in it would be lost (unsavedIn). Else it is set aside, and
 *  when that fails too it stays where it is. Answers what was kept and where, '' = the worktree is gone and nothing had
 *  to be kept. Never throws. */
export async function clearWorktree(o: { repo: string; dir: string; card: string; machine: string }): Promise<string> {
  const { repo, dir, card, machine } = o;
  try {
    const { note: earlier, stuck } = await finishMove(repo, dir, machine);
    if (stuck) return earlier;
    if (fs.existsSync(dir)) {
      const searched = await search(dir), bound = await mustStay(dir, gitSide(dir), searched);
      if (bound) return bound;
      const unsaved = await unsavedIn(dir, card, searched).catch((e: unknown) => said(messageOf(e)) || 'git could not read it');
      if (unsaved) {
        const kept = await setAside(repo, dir, machine, card);
        return `The worktree was not removed: ${said(unsaved)}. ${kept}${fs.existsSync(dir) ? ` It stays at ${dir}.` : ''}`;
      }
      const side = gitSide(dir); // a move that stopped before the folder moved left its lock
      if (side && lockOf(side) === MOVE_LOCK) await git(repo, ['worktree', 'unlock', dir]);
      // Git can refuse a locked worktree or a path now occupied by another checkout.
      const removed = await git(repo, ['worktree', 'remove', '--force', dir], undefined, PUSH_MS);
      if (removed.code !== 0) return `The worktree at ${dir} could not be removed: ${said(why(removed))}.`;
    }
    return [earlier, await forgetLost(repo, dir, card, machine)].filter(Boolean).join(' ');
  } catch (e) { return `The worktree at ${dir} could not be removed: ${said(messageOf(e))}.`; }
}

/** The git side of the worktree at `dir` (its index and HEAD), which lives in the repo and not in the folder; '' = gone. */
export function gitSide(dir: string): string {
  const file = path.join(dir, '.git');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return '';
  const target = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
  if (!target) throw new Error('cannot locate the worktree index');
  const side = path.resolve(dir, target);
  return fs.statSync(side, { throwIfNoEntry: false }) ? fs.realpathSync(side) : '';
}
/** The lock a move holds. git drops the git side of a folder it does not find (`worktree prune`, by anyone, at any time),
 *  but never a locked one; so from before the folder moves until git knows its new place, this lock is on it. A prune that
 *  looked for the lock just before is no danger either: it deletes by name, and the side has a new one by then (renameSide). */
const MOVE_LOCK = 'dasks runner: setting this worktree aside';
export const lockOf = (side: string): string | null => { try { return fs.readFileSync(path.join(side, 'locked'), 'utf8').trim(); } catch { return null; } };
const stays = (machine: string, at: string) => `The uncommitted files stay on ${machine} at ${at}.`;

/** A module name can include slashes. Descend into a repository only through its own nested modules. */
function* moduleRepos(side: string): Generator<string> {
  function* walk(dir: string): Generator<string> {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const at = path.join(dir, e.name);
      if (isRepo(at) || isFile(path.join(at, 'HEAD')) || isFile(path.join(at, 'config'))) {
        yield at;
        yield* moduleRepos(at);
      } else yield* walk(at);
    }
  }
  const root = path.join(side, 'modules');
  if (fs.existsSync(root)) yield* walk(root);
}

/** The id git gave a worktree, without what renameSide added. */
const gitId = (side: string) => path.basename(side).replace(/\.kept-(?:\d+|[0-9a-f]{32})$/, '');
/** Give the git side a name in the repo that no prune can have seen before, without its lock or as another worktree's: git
 *  names it after the folder, and gives a free name again. One rename: it is whole under the old name or the new one. Answers the new place; the folder must be linked to it next (link), and until then
 *  finishMove finds it by the folder it names. */
function renameSide(side: string): string {
  const to = path.join(path.dirname(side), `${gitId(side)}.kept-${randomUUID().replaceAll('-', '')}`);
  fs.renameSync(side, to);
  return to;
}
/** Make the `.git` file of a folder name its git side, in one step. */
function link(folder: string, side: string): void {
  const tmp = path.join(path.dirname(folder), `.dasks-link-${randomUUID()}`);
  fs.writeFileSync(tmp, `gitdir: ${side}\n`, { flag: 'wx' });
  try { fs.renameSync(tmp, path.join(folder, '.git')); }
  catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}
/** Make the card's worktree at `dir` (`args`: the rest of `git worktree add`), with a git side of its own name before anybody
 *  works in it: a prune that judged an earlier worktree of that name may still be about to delete by it. One that does so until
 *  then makes this fail, with nothing in it yet; a stop in between leaves what relink ends. Fails too, changing nothing, while git
 *  keeps an earlier worktree of the path, or when a hook made another checkout from a submodule of the new one. */
export async function addWorktree(repo: string, dir: string, args: string[]): Promise<void> {
  const known = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
  if (known.code !== 0 || known.truncated) throw new Error(`git worktree list: ${why(known)}`);
  if (known.out.split('\0').includes(`worktree ${realFolder(dir)}`)) throw new Error(`git still has an earlier worktree at ${dir}`);
  const added = await git(repo, ['worktree', 'add', ...args], undefined, PUSH_MS);
  if (added.code !== 0) throw new Error(`git worktree add: ${why(added)}`);
  const side = gitSide(dir);
  if (!side || folderOf(side) !== realFolder(dir)) throw new Error('the new worktree lost its index');
  const from = checkoutFrom(side);
  if (from) throw new Error(`the checkout at ${from} was made from a submodule of the new worktree, which so cannot get a name of its own; remove that one with git worktree remove first`);
  const assigned = renameSide(side);
  link(dir, assigned);
  // A post-checkout hook may already have initialized these repos under the old Git id.
  await pointSubmodules(assigned, dir, dir);
  const whole = await git(dir, ['diff-index', '--cached', '--quiet', 'HEAD', '--']);
  if (whole.code !== 0) throw new Error(`the new worktree is not whole: ${why(whole)}`);
}
/** The folder the git side is of, as git has it. */
export const folderOf = (side: string) => path.dirname(path.resolve(side, fs.readFileSync(path.join(side, 'gitdir'), 'utf8').trim()));
/** `p` without links in it, there or not: what is gone keeps its name under what is left of the way, and a link that leads nowhere
 *  still says where it led. Only the disk saying that something is not there counts as gone; any other error is thrown. */
function realPath(p: string): string {
  const orGone = <T>(read: () => T): T | undefined => { try { return read(); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined; throw e; } };
  const real = orGone(() => fs.realpathSync(p));
  if (real !== undefined) return real;
  const up = realPath(path.dirname(p)), at = path.join(up, path.basename(p));
  return orGone(() => fs.lstatSync(at))?.isSymbolicLink() ? realPath(path.resolve(up, fs.readlinkSync(at))) : at;
}
/** The place of a folder as git notes it for a worktree, also when the folder, or more of the way to it, is gone. A link in its own
 *  place stays one: it is not what it leads to. */
export const realFolder = (p: string) => { const at = path.resolve(p); return path.join(realPath(path.dirname(at)), path.basename(at)); };

/** Find a specific checkout by its registration, even when the folder and its .git file are gone. */
export function registeredSide(common: string, dir: string): string {
  const all = path.join(common, 'worktrees');
  const here = realFolder(dir);
  for (const id of fs.existsSync(all) ? fs.readdirSync(all) : []) {
    const side = path.join(all, id);
    try { if (folderOf(side) === here) return side; } catch { continue; } // another checkout was removed
  }
  return '';
}

/** Tell the submodules of a worktree that its folder is now `to`, and that folder where they are. Their repos are in its git
 *  side, and each names its folder by path, and the folder it; `git worktree repair` leaves both as they were: git in a moved
 *  submodule would work on whatever is at the old place. */
async function pointSubmodules(side: string, from: string, to: string): Promise<void> {
  const was = realFolder(from), now = realFolder(to);
  for (const at of moduleRepos(side)) {
    const config = path.join(at, 'config');
    // Not from inside `at`: git reads the stale path there and stops.
    const tree = await git(side, ['config', '--file', config, 'core.worktree']);
    if (tree.code !== 0 && tree.code !== 1) throw new Error(why(tree, 120)); // 1: not set
    const folder = tree.out.trim() && path.resolve(at, tree.out.trim());
    const base = [was, now].find((b) => folder.startsWith(b + path.sep));
    if (!base) continue;
    const here = now + folder.slice(base.length);
    if (here !== folder) {
      const told = await git(side, ['config', '--file', config, 'core.worktree', path.relative(at, here)]);
      if (told.code !== 0) throw new Error(why(told, 120));
    }
    if (await isCheckoutOf(at, here, side, now)) link(here, at);
  }
}
/** Is the folder `here` the checkout of our submodule repo `at`, whose `.git` file may still name an earlier place of it? Not
 *  when a link leads there, or its file names any other repo: that is somebody else's checkout, and its file stays as it is.
 *  The earlier place can be another worktree's by now (git gives a free id again): then it is ours unless that repo has it. */
async function isCheckoutOf(at: string, here: string, side: string, top: string): Promise<boolean> {
  if (!fs.lstatSync(path.join(here, '.git'), { throwIfNoEntry: false })?.isFile() || !isOwnFolder(top, here)) return false;
  const named = path.resolve(here, /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(here, '.git'), 'utf8'))?.[1] ?? '');
  const [id, ...rest] = path.relative(path.dirname(side), named).split(path.sep);
  if (gitId(id) !== gitId(side) || rest.join(path.sep) !== path.relative(side, at)) return false;
  if (named === at || !fs.existsSync(named)) return true;
  const tree = await git(side, ['config', '--file', path.join(named, 'config'), 'core.worktree']);
  return tree.code === 0 && path.resolve(named, tree.out.trim()) !== here;
}

/** Files the WIP commit did not take stay on this Mac: the worktree moves aside, off the branch and with what it has
 *  staged, so removing the card's worktree cannot delete them and the next run can still check the branch out. Somebody
 *  else's lock stays on it. A move that stops half way is ended by finishMove. Answers the sentence for the note. */
async function setAside(repo: string, dir: string, machine: string, card: string): Promise<string> {
  const aside = `${dir}.kept-${Date.now()}`;
  let side = gitSide(dir);
  const not = (e: string) => `The uncommitted files could not be set aside (${said(e, 240)}).`;
  const bound = await mustStay(dir, side);
  if (bound) return bound;
  if (!side) { // the folder no longer names its git side: it is only a folder, and what git has of it goes by itself
    try { fs.renameSync(dir, aside); } catch (e) { return not(messageOf(e)); }
    return [`The uncommitted files stay on ${machine} at ${aside}, as a plain folder.`, await forgetLost(repo, dir, card, machine)].filter(Boolean).join(' ');
  }
  const locked = await git(repo, ['worktree', 'lock', '--reason', MOVE_LOCK, dir]), lock = lockOf(side);
  if (lock === null) return not(`it could not be locked first: ${why(locked, 120)}`);
  // Off the branch first: a move that stops half way then holds up no later run.
  const on = (await git(dir, ['symbolic-ref', '-q', 'HEAD'])).out.trim(), off = await detach(dir);
  let failed = '';
  // Not `git worktree move`: it refuses a worktree with submodules, and any locked one.
  try {
    side = renameSide(side);
    link(dir, side);
    fs.renameSync(dir, aside);
    try { await tellGit(repo, side, dir, aside); } catch (e) { await pointSubmodules(side, aside, dir); fs.renameSync(aside, dir); throw e; }
  } catch (e) { failed = not(messageOf(e)); }
  // It could not go back either, or not be linked again: the lock holds its git side until finishMove does that.
  if (failed && !fs.existsSync(path.join(dir, '.git'))) return `${failed} ${stays(machine, aside)}`;
  if (failed) try { if (await relink(repo, dir) === 'missing') return failed; } catch { return failed; }
  if (failed && on && !off) await git(dir, ['symbolic-ref', 'HEAD', on]);
  if (lock === MOVE_LOCK) await git(repo, ['worktree', 'unlock', failed ? dir : aside]);
  return failed || (off ? `The uncommitted files stay on ${machine} at ${aside}, but it still holds the branch (${off}).` : stays(machine, aside));
}
/** Link the folder at `dir`, which did not move, to its git side again when that has a new name: a move got no further, or was
 *  taken back. Takes the move's lock off. Never run Git through a pointer whose index belongs to another checkout. */
async function relink(repo: string, dir: string): Promise<'missing' | void> {
  const file = path.join(dir, '.git');
  if (!fs.lstatSync(file).isFile()) return;
  const named = path.resolve(dir, /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? ''), all = path.dirname(named), here = realFolder(dir);
  let side = named;
  // Git can reuse a vacated id before the interrupted checkout updates its .git file.
  const exists = isThere(named); // throws when nobody can say: it is not lost then
  if (!exists || folderOf(named) !== here) {
    const prefix = `${gitId(named)}.kept-`;
    const candidates = (fs.existsSync(all) ? fs.readdirSync(all) : [])
      .filter((id) => id.startsWith(prefix)).map((id) => path.join(all, id))
      .filter((s) => folderOf(s) === here);
    if (!candidates.length) return 'missing';
    if (candidates.length !== 1) throw new Error(`cannot identify the worktree index of ${dir}`);
    side = candidates[0];
    link(dir, side);
  }
  if (lockOf(side) !== MOVE_LOCK) { if (side !== named) await pointSubmodules(side, dir, dir); return; }
  await pointSubmodules(side, dir, dir);
  await git(repo, ['worktree', 'unlock', dir]);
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
 *  side still waits for it at the old one, or still has the move's lock. Before anything of the card is removed, and before a new worktree
 *  at `dir`. Only this card's: another's may still be under way. `note`: the sentence for the card's note, '' = there was none.
 *  `stuck`: git could not be told; it all stays as it is, locked, and nothing may be pruned or removed. */
async function finishMove(repo: string, dir: string, machine: string): Promise<{ note: string; stuck: boolean }> {
  let stuck = false;
  // Somebody put the files elsewhere: every step from here on would work on that place, which is not the card's folder.
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${dir} is a symbolic link; what it leads to was left alone`);
  if (!fs.existsSync(path.dirname(dir))) return { note: '', stuck };
  if (fs.existsSync(path.join(dir, '.git'))) {
    if (await relink(repo, dir) !== 'missing') return { note: '', stuck };
    const bound = await mustStay(dir, '');
    if (bound) return { note: bound, stuck: true };
    // Keep the original pointer as data. Git must not follow it after this id is reused.
    fs.renameSync(path.join(dir, '.git'), path.join(dir, `.git.stale-${randomUUID()}`));
    const aside = `${dir}.kept-${Date.now()}`;
    fs.renameSync(dir, aside);
    return { note: `The uncommitted files stay on ${machine} at ${aside}, as a plain folder.`, stuck };
  }
  const ended: string[] = [];
  for (const name of fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`${path.basename(dir)}.kept-`))) {
    const aside = path.join(path.dirname(dir), name);
    let side = '', at = '';
    try { side = gitSide(aside); at = side && folderOf(side); } catch { continue; } // no worktree of ours
    if (!side) continue;
    // A stale pointer can name another checkout, even one locked for its own move.
    // Only forgetLost can recover from a different home. It records the original Git id in the folder name.
    const recovered = name.endsWith(`-${gitId(side)}`) && lockOf(side) === MOVE_LOCK;
    if (fs.existsSync(path.join(at, '.git'))) {
      if (at !== realFolder(aside) || lockOf(side) !== MOVE_LOCK) continue;
    } else if (at !== realFolder(dir) && !recovered) continue;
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
  const { note: earlier, stuck } = await finishMove(repo, dir, machine);
  const head = await tipOf(repo, ref);
  if (!head) return earlier;
  const wip: Wip = !stuck && fs.existsSync(dir) ? await wipCommit(dir, branch, card, reason, head) : { leftOut: 0 };
  const tip = wip.sha ?? head;
  const kept = wip.refused || wip.leftOut ? await setAside(repo, dir, machine, card) : earlier;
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
  const moveBranch = async () => {
    if (!wip.sha) return null;
    const moved = await git(repo, ['update-ref', '-m', 'dasks runner: wip', ref, wip.sha, head]);
    // The index follows, as with any commit, so that what differs from HEAD later was staged by somebody. Git changes nothing in
    // it when it has a version that neither commit has: the cleanup finds that one.
    if (moved.code === 0 && await tipOf(dir, 'HEAD') === wip.sha) await git(dir, ['read-tree', '-i', '-m', head, wip.sha]);
    return moved;
  };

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
    if (!local || await contains(repo, base, local)) return undefined;
    const ref = keptRef(card, local);
    // The caller resets the branch with -B. Require a durable ref first, without overwriting a different backup.
    const kept = await git(repo, ['update-ref', ref, local, '']);
    if (kept.code !== 0 && await tipOf(repo, ref) !== local) throw new Error(`cannot keep local tip of ${branch}: ${why(kept, 120)}`);
    return ref;
  };
  if (remoteOk) return { from: 'origin', sha: remote, ...(local && !await contains(repo, remote, local) ? { aside: await setAside() } : {}) };
  if (localOk) return { from: 'local', sha: local };
  return { from: 'base', sha: await tipOf(repo, base), aside: await setAside() };
}
