// What a stopped build leaves for the next attempt. saveWork runs before the card goes back: it turns uncommitted changes
// into a WIP commit, scans, pushes the card branch and answers with the sentence the card's note carries. pickStart runs
// before the next build, on any Mac: it finds the saved branch and says where the worktree starts. Neither ever throws
// (a failed save must not hold up the hand-back), every git step has a deadline, and nothing here blocks the runner.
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

const WIP_SUBJECT = ': wip: unfinished work saved by the runner (';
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
    return { sha: await step(['commit-tree', tree, '-p', head, '-m', `${card}${WIP_SUBJECT}${said(reason, 120)})`]), leftOut };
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
    if (!await unsavedIn(dir, card).catch(() => 'git could not read it')) return '';
    return await setAside(repo, dir, machine, card);
  } catch (e) { return `Work not kept: ${said(messageOf(e))}.`; }
}

/** One git call that must succeed with all its output; it throws otherwise. */
type Ask = (args: string[], cwd?: string, env?: NodeJS.ProcessEnv) => Promise<string>;
const asker = (dir: string): Ask => async (args, cwd = dir, env) => {
  const r = await git(cwd, args, env);
  if (r.code !== 0 || r.truncated) throw new Error(why(r) || `git ${args[0]} failed`);
  return r.out;
};
const names = (s: string) => s.split('\0').filter(Boolean);
/** The paths an index has as a pointer to a commit only: submodules, and clones somebody added. */
const pointers = async (ask: Ask, top: string, env?: NodeJS.ProcessEnv) => names(await ask(['ls-files', '-s', '-z'], top, env)).filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1));

/** Where the repo at `at` (its git folder) comes from: the addresses its remotes fetch from, and the remotes whose branches prove that
 *  a commit is saved. One in `home`, the folder that is cleaned up, proves nothing: it goes too. What counts then is where that one comes from. */
async function sources(at: string, home: string, seen = new Set<string>()): Promise<{ urls: string[]; remotes: string[] }> {
  const urls: string[] = [], remotes: string[] = [];
  if (seen.has(at)) return { urls, remotes };
  seen.add(at);
  const its = async (...args: string[]) => (await git(at, ['--git-dir', at, '--work-tree', at, 'remote', ...args])).out.split('\n').filter(Boolean);
  const isAway = (url: string) => { const p = localPath(url); return p === null || (fs.existsSync(p) && !isWithin(home, p)); };
  for (const name of await its()) {
    const from = await its('get-url', '--all', name), to = await its('get-url', '--all', '--push', name);
    if (from.length && [...from, ...to].every(isAway)) remotes.push(name);
    for (const url of from) {
      if (isAway(url)) { urls.push(url); continue; }
      const p = localPath(url), near = p && fs.existsSync(p) ? await git(p, ['rev-parse', '--absolute-git-dir']) : null;
      if (near?.code === 0) urls.push(...(await sources(near.out.trim(), home, seen)).urls);
    }
  }
  return { urls, remotes };
}
/** The folder an address of a remote names, null = it is on another machine, '' = a relative one, which is never far away. */
function localPath(url: string): string | null {
  if (url.startsWith('file://')) try { return decodeURIComponent(new URL(url).pathname); } catch { return ''; }
  return path.isAbsolute(url) ? url : /^[^/]+:/.test(url) ? null : '';
}
const isWithin = (home: string, p: string) => { const top = fs.existsSync(home) ? fs.realpathSync(home) : home, at = fs.realpathSync(p); return at === top || at.startsWith(top + path.sep); };
const isBorn = async (at: string) => (await git(at, ['--git-dir', at, '--work-tree', at, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'])).code === 0;

const TIPS_ASKED = 200;
/** Has the repo at `at` a commit that nobody outside `home` has? On any ref or HEAD, or on none (made detached and left, or in a checkout
 *  that was removed). A tag, a log or FETCH_HEAD does not say who has it: a remote branch does, a commit that came without its parents
 *  (`fetch --depth 1`) was not made here, and for the rest the remotes are asked. One that does not answer has nothing. */
async function hasOwnCommits(ask: Ask, at: string, home: string): Promise<boolean> {
  const lost = (await ask(['fsck', '--unreachable', '--no-reflogs', '--connectivity-only', '--no-progress'], undefined, { ...process.env, LC_ALL: 'C' })) // its words are translated
    .match(/(?<=^unreachable commit )[0-9a-f]+/gm) ?? [];
  const head = await isBorn(at) ? [(await ask(['rev-parse', 'HEAD'])).trim()] : [];
  const cut = path.join(at, 'shallow'), whole = fs.existsSync(cut) ? fs.readFileSync(cut, 'utf8').split('\n').filter(Boolean) : [];
  const { urls, remotes } = await sources(at, home);
  const isLeft = async (saved: string[]) => (await ask(['rev-list', '--max-count=1', '--ignore-missing', ...head, ...lost, '--all', '--not', ...remotes.map((r) => `--remotes=${r}`), ...whole, ...saved])).trim() !== '';
  if (!await isLeft([])) return false;
  const refs = (await ask(['for-each-ref', '--format=%(objecttype) %(objectname)%0a%(*objecttype) %(*objectname)'])).match(/(?<=^commit )[0-9a-f]+/gm) ?? [];
  const tips = [...new Set([...head, ...lost, ...refs])], saved = new Set<string>();
  const remote = (...args: string[]) => git(at, ['--git-dir', at, '--work-tree', at, ...args], { ...process.env, GIT_TERMINAL_PROMPT: '0' });
  for (const url of new Set(urls)) {
    const listed = await remote('ls-remote', '--', url);
    if (listed.code !== 0) continue;
    const has = new Set(listed.out.match(/^[0-9a-f]+/gm));
    for (const t of tips) if (has.has(t)) saved.add(t);
    if (saved.size && !await isLeft([...saved])) return false;
    // It moved on since: it answers with those of the others, or of their parents, that it has.
    const others = tips.filter((t) => !saved.has(t));
    for (let i = 0; i < others.length; i += TIPS_ASKED) {
      const r = await remote('fetch', '--negotiate-only', ...others.slice(i, i + TIPS_ASKED).map((t) => `--negotiation-tip=${t}`), '--', url);
      if (r.code !== 0) break;
      for (const sha of r.out.match(/^[0-9a-f]{40,64}$/gm) ?? []) saved.add(sha);
    }
    if (saved.size && !await isLeft([...saved])) return false;
  }
  return true;
}

/** What only this repo of its own has (a submodule, a clone; `at`: its git folder), '' = nothing: a commit (hasOwnCommits) or a file
 *  staged in its index. Asked of the git folder alone: the files may be gone. */
async function onlyInRepo(ask: Ask, at: string, home: string): Promise<string> {
  const what = await madeInRepo(ask, at, home);
  if (what) return what.replace(' ', ' submodule ');
  const trees = path.join(at, 'worktrees'); // checkouts made from it: each has an index in here too
  return fs.existsSync(trees) && fs.readdirSync(trees).length ? 'worktrees of a submodule' : '';
}
/** The same for a repo in an ignored folder; a checkout made from it is looked for before (boundBy). */
async function madeInRepo(ask: Ask, at: string, home: string): Promise<string> {
  const its: Ask = (args, _cwd, env) => ask(['--git-dir', at, '--work-tree', at, ...args], undefined, env);
  if (await hasOwnCommits(its, at, home)) return 'local commits';
  return await (await isBorn(at) ? stagedBeside(its, 'HEAD') : its(['ls-files', '-z'])) ? 'staged files' : '';
}
/** The first repo under `modules` of a git folder with such a thing, and what; '' = none. A submodule that was removed or
 *  deinitialized still has its repo there. */
async function onlyInModules(ask: Ask, side: string, home: string, only = onlyInRepo): Promise<string> {
  for (const at of moduleRepos(side)) { const what = await only(ask, at, home); if (what) return `${what} in ${path.relative(side, at)}`; }
  return '';
}
/** The first path staged in an index otherwise than in commit `sha`, '' = none; a staged deletion holds nothing. The runner's WIP
 *  commit takes the files on disk and leaves the index of the worktree at its parent: there (`wip`) only what is in neither would be lost. */
async function stagedBeside(ask: Ask, sha: string, wip = false): Promise<string> {
  const beside = async (c: string) => names(await ask(['diff-index', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '--ita-invisible-in-index', '--diff-filter=d', '-z', c]));
  const staged = await beside(sha);
  if (!staged.length) return '';
  const [parent, subject] = wip ? (await ask(['log', '-1', '--no-show-signature', '--format=%P%n%s', sha])).split('\n') : [];
  const also = parent && subject?.includes(WIP_SUBJECT) ? new Set(await beside(parent)) : null;
  return staged.find((p) => !also || also.has(p)) ?? '';
}
const keptTips = async (ask: Ask, card: string) => (await ask(['for-each-ref', '--format=%(objectname)', `refs/dasks/kept/${card}/`])).split('\n').filter(Boolean);
const isHeld = async (ask: Ask, sha: string) => !!(await ask(['for-each-ref', '--count=1', '--contains', sha])).trim();

/** The first thing in the checkout at `top` that is not in commit `sha`: a path as it is on disk or as it is staged, or what a
 *  repo inside it has (a submodule, a clone: only a pointer in the commit), asked the same way down to the last one. '' = none.
 *  Each checkout is compared by itself, through a new index of `sha`: what git says of a repo from outside follows the settings
 *  of both (`submodule.<name>.ignore`, `status.showUntrackedFiles`), and those are about what to show. `rel`: where `top` is.
 *  `only`: what counts in a repo inside. In an ignored clone (madeInRepo) new files are build output, and a deletion holds nothing. */
async function missingFrom(ask: Ask, top: string, sha: string, home: string, rel = '', only = onlyInRepo): Promise<string> {
  const ignored = only === madeInRepo;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-clean-'));
  try {
    const own = { ...process.env, GIT_INDEX_FILE: path.join(tmp, 'index') };
    await ask(['read-tree', sha], top, own);
    await git(top, ['update-index', '-q', '--really-refresh'], own); // exits 1 when a file differs
    const changed = names(await ask(['diff-files', '--name-only', ...(ignored ? ['--ignore-submodules=untracked', '--diff-filter=d'] : ['--ignore-submodules=none']), '-z'], top, own))[0]
      ?? (ignored ? '' : names(await ask(['ls-files', '--others', '--exclude-standard', '-z'], top, own))[0]);
    if (changed) return path.join(rel, changed);
    // What somebody put in the index counts though it is ignored: announced only (add -N), its text is on disk and nowhere else.
    const added = names(await ask(['diff-index', '--cached', '--name-only', '--no-renames', '--ita-visible-in-index', '--ignore-submodules=none', '--diff-filter=A', '-z', sha], top))
      .find((p) => fs.lstatSync(path.join(top, p), { throwIfNoEntry: false }));
    if (added) return path.join(rel, added);
    const staged = await stagedBeside((args) => ask(args, top), sha, rel === '');
    if (staged) return `a staged version of ${path.join(rel, staged)}`;
    for (const p of await pointers(ask, top, own)) {
      const at = path.join(top, p), here = path.join(rel, p), st = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isDirectory()) return here;
      if (!fs.existsSync(path.join(at, '.git'))) { if (fs.readdirSync(at).length) return here; continue; } // never set up: git shows no file there
      const repo = (await ask(['rev-parse', '--absolute-git-dir'], at)).trim();
      if (await only(ask, repo, home) || await onlyInModules(ask, repo, home, only)) return here;
      const deeper = await missingFrom(ask, at, 'HEAD', home, here, only);
      if (deeper) return deeper;
    }
    return '';
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** A checkout somebody made from a submodule repo in this git folder (`git worktree add` in it, by the folder it is in), '' =
 *  none. Its index is in here and its `.git` file names this very path: renaming or deleting it breaks that one. */
export function checkoutFrom(side: string): string {
  for (const at of moduleRepos(side)) {
    const all = path.join(at, 'worktrees');
    for (const id of fs.existsSync(all) ? fs.readdirSync(all) : []) return madeFrom(path.join(all, id));
  }
  return '';
}
const madeFrom = (id: string) => { try { return folderOf(id); } catch { return id; } };

/** `find` arguments for every checkout under `dir`, and what ties two folders by their paths: the `.git` file of one whose index
 *  is elsewhere, the `.git` folder of a clone, the HEAD of every repo, and the registration of a checkout made from one (bare or not). Asked of the disk, as no
 *  ignore rule or index says what git needs; it follows no link: what one leads to does not move. */
export const tieSearch = (dir: string) => ['-P', dir, '(', '-name', '.git', '(', '-type', 'f', '-o', '-type', 'd', ')', '-o', '-name', 'HEAD', '-type', 'f', '-o', '-path', '*/worktrees/*/gitdir', '-type', 'f', ')', '-print0'];
const search = (dir: string) => runBounded('find', tieSearch(dir), { cwd: path.dirname(dir), env: process.env, timeoutMs: GIT_MS, maxOut: 16 << 20 });
/** The repos tieSearch found, without those of submodules, which are asked for with their parent. */
function reposIn(ties: string): string[] {
  const repos = names(ties).filter((f) => path.basename(f) === 'HEAD').map((f) => path.dirname(f)).filter((r) => ['objects', 'refs'].every((n) => fs.existsSync(path.join(r, n))));
  return repos.filter((r) => !repos.some((q) => r.startsWith(path.join(q, 'modules') + path.sep)));
}
const isBare = (repo: string) => { try { return /^\s*bare\s*=\s*true\s*$/im.test(fs.readFileSync(path.join(repo, 'config'), 'utf8')); } catch { return false; } };
/** Asks git whether a repo is only files of the project around it (a test's data): it exits 0 then. */
const trackedArgs = (repo: string) => ['-C', path.dirname(repo), 'ls-files', '--error-unmatch', '--', path.join(path.basename(repo), 'HEAD')];
/** The first repo tieSearch found that belongs to a checkout, and nothing in its place says to which, '' = none: neither bare, nor the
 *  `.git` folder of the files next to it (`git clone --separate-git-dir`, by any name). The checkout has the path of the repo and not the
 *  other way round, so it can be anywhere. Yields what to ask git, for callers that wait for the answer and those that cannot. */
export function* looseRepo(ties: string): Generator<string[], string, { ok: boolean; out: string }> {
  for (const repo of reposIn(ties)) {
    if (isBare(repo)) continue;
    if (path.basename(repo) === '.git') {
      if (hasFilesOf(path.dirname(repo), (yield ['--git-dir', repo, '--work-tree', path.dirname(repo), 'ls-files', '--debug']).out)) continue;
    } else if ((yield trackedArgs(repo)).ok) continue;
    return repo;
  }
  return '';
}
/** Is a file in `top` the very one git wrote down in the index (`listed`: git ls-files --debug)? Any other can be a build's, or a copy. An
 *  index with no file in it has nothing to lose. */
function hasFilesOf(top: string, listed: string): boolean {
  const files = [...listed.matchAll(/^(\S.*)\n(?: .*\n)*?  dev: \d+\tino: (\d+)$/gm)];
  return !listed.trim() || files.some(([, name, ino]) => { const st = fs.lstatSync(path.join(top, name), { throwIfNoEntry: false }); return !!st && BigInt.asUintN(32, BigInt(st.ino)) === BigInt(ino); });
}
const looseNote = (dir: string, repo: string) => `the repo at ${path.relative(dir, repo)} has its checkout in another folder, which would lose it; delete both, or move the repo out, first`;
/** Why the worktree at `dir` must stay where it is and as it is, '' = it need not. `side`: its git folder ('' = none), `ties`: what
 *  tieSearch found. A checkout elsewhere has its index in here, or one in here has it elsewhere. */
export function boundBy(dir: string, side: string, ties: string): string {
  const made = (from: string) => `the checkout at ${from} was made from a submodule or clone in it; remove that one with git worktree remove first`;
  const from = side && checkoutFrom(side);
  if (from) return made(from);
  const ours = [fs.realpathSync(dir), ...(side ? [path.join(side, 'modules')] : [])];
  for (const file of names(ties)) {
    const folder = path.dirname(file);
    if (path.basename(file) === 'HEAD') continue; // looseRepo
    if (path.basename(file) === 'gitdir') {
      if (fs.existsSync(path.join(folder, '../../HEAD'))) return made(madeFrom(folder));
    } else if (folder !== dir && fs.lstatSync(file).isFile()) {
      const named = /^gitdir: (.+)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1], index = named ? path.resolve(folder, named) : '';
      if (!index || !fs.existsSync(index)) continue; // git takes it for no checkout either
      if (!ours.some((o) => fs.realpathSync(index).startsWith(o + path.sep))) return `another checkout is at ${path.relative(dir, folder)}; move that one with git worktree move first`;
    }
  }
  return '';
}
/** The same for a card's folder, as a sentence for the note. One that could not be searched whole stays too: what is in the part
 *  nobody could read may need its path. */
async function mustStay(dir: string, side = gitSide(dir), searched?: ProcResult): Promise<string> {
  const found = searched ?? await search(dir);
  let bound = found.code !== 0 || found.truncated ? `part of it cannot be read (${said(why(found, 120))})` : boundBy(dir, side, found.out);
  if (!bound) {
    const steps = looseRepo(found.out);
    let step = steps.next();
    while (!step.done) { const r = await git(dir, step.value); step = steps.next({ ok: r.code === 0, out: r.out }); }
    if (step.value) bound = looseNote(dir, step.value);
  }
  return bound && `The worktree was not moved or removed: ${bound}. It stays at ${dir}.`;
}
/** Is `at` a folder under `top` itself, by no link on the way? */
const isOwnFolder = (top: string, at: string) => { try { return fs.realpathSync(at) === path.join(fs.realpathSync(top), path.relative(top, at)); } catch { return false; } };

/** What removing the worktree would lose, '' = nothing: its files are those of its HEAD, or of a WIP commit kept aside for
 *  the card, so is all it has staged, and a ref holds its commits. Read from git and the disk now, never from what an earlier step said it saved.
 *  Any doubt (a git step that fails) is a reason too. Ignored files do not count, as in the WIP commit, unless they were added to
 *  an index on purpose; a clone in an ignored folder counts when somebody worked in it (madeInRepo). `searched`: tieSearch's
 *  answer, when it was asked just now. */
async function unsavedIn(dir: string, card: string, searched?: ProcResult): Promise<string> {
  const ask = asker(dir);
  // A folder git does not know as a worktree would be answered for by a repo around it.
  if (fs.realpathSync((await ask(['rev-parse', '--show-toplevel'])).trim()) !== fs.realpathSync(dir)) return 'it is no git worktree';
  const head = (await ask(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!await isHeld(ask, head)) return 'no branch holds its last commit';
  const side = gitSide(dir), local = side && await onlyInModules(ask, side, dir);
  if (local) return local;
  const first = await missingFrom(ask, dir, head, dir);
  let saved = !first;
  if (!saved) for (const sha of await keptTips(ask, card)) if (!await missingFrom(ask, dir, sha, dir)) { saved = true; break; }
  if (!saved) return `${first} is in no commit`;
  // The repos in ignored folders, which no index names: no commit of the card has anything of them.
  const found = searched ?? await search(dir);
  if (found.code !== 0 || found.truncated) return 'part of it cannot be read';
  for (const repo of reposIn(found.out)) {
    const cloned = path.basename(repo) === '.git' && !isBare(repo), top = cloned ? path.dirname(repo) : repo, rel = path.relative(dir, top);
    if (!cloned && (await git(dir, trackedArgs(repo))).code === 0) continue;
    const made = await madeInRepo(ask, repo, dir) || await onlyInModules(ask, repo, dir, madeInRepo);
    if (made) return `${made} of the clone at ${rel}`;
    const work = cloned && await isBorn(repo) && await missingFrom(ask, top, 'HEAD', dir, rel, madeInRepo);
    if (work) return `${work} is in no commit`;
  }
  return '';
}

/** The same for a worktree whose folder is gone: what only its git side has (staged files, its submodules' commits and
 *  staged files, its HEAD). */
async function unsavedInSide(side: string, card: string): Promise<string> {
  const plain = asker(side), ask: Ask = (args, cwd, env) => plain(['--git-dir', side, '--work-tree', side, ...args], cwd, env);
  const head = (await ask(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!await isHeld(ask, head)) return 'no branch holds its last commit';
  const local = await onlyInModules(plain, side, folderOf(side));
  if (local) return local;
  const first = await stagedBeside(ask, head, true);
  if (!first) return '';
  for (const sha of await keptTips(ask, card)) if (!await stagedBeside(ask, sha, true)) return '';
  return `a staged version of ${first} is in no commit`;
}

/** Make git forget the worktrees of this card whose folder is gone, one by one: the one at `dir`, and any on the card's
 *  branch, which git would not check out again. Never `git worktree prune`: it looks at every worktree of the repo, and one
 *  that looked just before another card's folder moves (setAside) deletes that card's git side after it did, lock or not.
 *  What only the git side has is kept with a new folder. Answers what was kept, or why it is not forgotten; '' = done. */
async function forgetLost(repo: string, dir: string, card: string, machine: string): Promise<string> {
  const common = await git(repo, ['rev-parse', '--git-common-dir']);
  if (common.code !== 0) throw new Error(why(common));
  const all = path.join(path.resolve(repo, common.out.trim()), 'worktrees'), here = fs.existsSync(path.dirname(dir)) ? path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir)) : dir;
  const notes: string[] = [];
  for (const id of fs.existsSync(all) ? fs.readdirSync(all) : []) {
    let side = path.join(all, id), folder = '', head = '';
    try { folder = folderOf(side); head = fs.readFileSync(path.join(side, 'HEAD'), 'utf8').trim(); } catch { continue; }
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
      if (lockOf(side) === null) { notes.push(`The folder of the worktree at ${folder} is gone; what git still has of it could not be locked: ${said(why(locked))}.`); continue; }
      // A dependent checkout needs this exact path. Keep the lock until that checkout is removed.
      if (from) {
        notes.push(`The worktree at ${folder} is gone, but git keeps it: the checkout at ${from} was made from a submodule in it. Remove that one with git worktree remove first.`);
        continue;
      }
      const aside = `${dir}.kept-${Date.now()}-${gitId(side)}`;
      side = renameSide(side);
      fs.mkdirSync(aside, { recursive: true });
      link(aside, side);
      notes.push(`The folder of the worktree at ${folder} was gone, but git still has of it: ${said(unsaved)}.`, (await finishMove(repo, dir, machine)).note);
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
function gitSide(dir: string): string {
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
const folderOf = (side: string) => path.dirname(path.resolve(side, fs.readFileSync(path.join(side, 'gitdir'), 'utf8').trim()));
const realFolder = (p: string) => path.join(fs.realpathSync(path.dirname(p)), path.basename(p));

/** Find a specific checkout by its registration, even when the folder and its .git file are gone. */
export function registeredSide(common: string, dir: string): string {
  const all = path.join(common, 'worktrees');
  const here = fs.existsSync(path.dirname(dir)) ? realFolder(dir) : path.resolve(dir);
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
  const exists = fs.existsSync(named);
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
