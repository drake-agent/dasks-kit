// Crash recovery with real SIGKILLs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import { tempRepo } from './helpers.ts';
import { asHuman, humanSecrets, serve } from './state-support.ts';
import { commitFiles, createTask, git, journalPath, recoverRepo, withRepoLock } from '../src/lib/write.ts';

/** Wait for the server process to be gone; resolves with the signal that ended it. */
function exited(proc: ChildProcess): Promise<NodeJS.Signals | null> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(proc.signalCode);
  return new Promise((resolve) => proc.once('exit', (_code, signal) => resolve(signal)));
}
/** Stop a server unless it is already dead (stop() waits for an exit event that a killed process already sent). */
async function stop(s?: Awaited<ReturnType<typeof serve>>) {
  if (s && s.proc.exitCode === null && s.proc.signalCode === null) await s.stop();
}
/** A request to a server that SIGKILLs itself mid-write: the socket drops, fetch rejects. */
async function failsWithKill(s: Awaited<ReturnType<typeof serve>>, route: string, body: unknown) {
  const gone = exited(s.proc);
  let replied: number | null = null;
  try { replied = (await s.post(route, body)).status; } catch { /* socket closed by the kill */ }
  assert.equal(replied, null, `${route} must not get a reply: the server dies mid-write`);
  assert.equal(await gone, 'SIGKILL');
}

/** The same board in a repo that names its objects by SHA-256. */
function asSha256(root: string): void {
  const cfg = path.join(root, '.git/config'), mine = /\[user\][^]*/.exec(fs.readFileSync(cfg, 'utf8'))![0], run = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
  fs.rmSync(path.join(root, '.git'), { recursive: true }); run('init', '-q', '-b', 'main', '--object-format=sha256');
  fs.appendFileSync(cfg, mine); run('add', '-A'); run('commit', '-qm', 'init');
}

// Real case: in a SHA-256 repo the recovery did not know its own commit, and put the old files back over it.
for (const format of ['sha1', 'sha256']) test(`crash after git commit (${format}), before the journal is removed: the landed write is kept, and the next write builds on it`, async () => {
  const { root, cleanup } = tempRepo();
  if (format === 'sha256') asSha256(root);
  let s: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    const t = createTask(root, { goal: 'beta', title: 'Crash after' }, 'helper');
    s = await serve(root, { DASKS_TEST_CRASH_AT: 'after-commit' });
    await failsWithKill(s, `/api/tasks/${t.id}`, { priority: 'p1' });
    assert.equal(fs.existsSync(journalPath(root)), true, 'the journal is still there');
    assert.match(git(root, ['show', `HEAD:${t.file}`]), /priority: p1/, 'the commit landed');
    s = await serve(root);
    assert.equal(fs.existsSync(journalPath(root)), false, 'recovery dropped the journal');
    assert.match(fs.readFileSync(path.join(root, t.file), 'utf8'), /priority: p1/);
    assert.match(s.logs(), /already committed/);
    const r = await s.post(`/api/tasks/${t.id}`, { title: 'after crash' });
    assert.equal(r.status, 200, await r.text());
    const head = git(root, ['show', `HEAD:${t.file}`]);
    assert.match(head, /priority: p1/, 'the next write keeps the landed change');
    assert.match(head, /title: after crash/);
  } finally { await stop(s); cleanup(); }
});

// Real case: with core.autocrlf=input git stores a text with other line ends than the board wrote, so the recovery took the board's own
// commit for another's, and removed the new card from the checkout.
for (const [what, setUp] of [['core.autocrlf=input', (root: string) => git(root, ['config', 'core.autocrlf', 'input'])], ['a clean filter', (root: string) => {
  git(root, ['config', 'filter.up.clean', 'tr a-z A-Z']); fs.writeFileSync(path.join(root, '.git/info/attributes'), 'data/lessons/** filter=up\n');
}]] as const) test(`crash around git commit with ${what}: a landed write is kept, one that did not land is undone`, () => {
  const { root, cleanup } = tempRepo(), rel = 'data/lessons/x.md', at = path.join(root, rel), text = 'one\r\ntwo\r\n';
  const write = (content: string, crash: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `import { commitFiles, withRepoLock } from ${JSON.stringify(path.resolve('src/lib/write-commit.ts'))};
    withRepoLock(${JSON.stringify(root)}, () => commitFiles(${JSON.stringify(root)}, [{ rel: ${JSON.stringify(rel)}, content: ${JSON.stringify(content)} }], 'x'));`], { env: { ...process.env, DASKS_TEST_CRASH_AT: crash } }).signal;
  try {
    setUp(root);
    assert.equal(write(text, 'after-commit'), 'SIGKILL');
    assert.notEqual(git(root, ['show', `HEAD:${rel}`]), text, 'git stores another text');
    assert.match(recoverRepo(root).join(), /already committed/);
    assert.equal(fs.readFileSync(at, 'utf8'), text); assert.equal(git(root, ['status', '--porcelain', '--', rel]), '');
    // A later commit changed the file again before anybody recovered: the write had landed all the same.
    assert.equal(write('three\r\n', 'after-commit'), 'SIGKILL'); fs.writeFileSync(at, 'by hand\n'); git(root, ['commit', '-qm', 'by hand', '--', rel]);
    assert.match(recoverRepo(root).join(), /already committed/); assert.equal(fs.readFileSync(at, 'utf8'), 'by hand\n');
    assert.equal(write('four\r\n', 'before-commit'), 'SIGKILL');
    assert.match(recoverRepo(root).join(), /undid an unfinished write/); assert.equal(fs.readFileSync(at, 'utf8'), 'by hand\n');
  } finally { cleanup(); }
});

test('crash before `git commit` (files written and staged): restart puts back the exact pre-write bytes', async () => {
  const { root, cleanup } = tempRepo();
  let s: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    const t = createTask(root, { goal: 'beta', title: 'Crash before' }, 'helper');
    const abs = path.join(root, t.file);
    const old = fs.readFileSync(abs);
    const headBefore = git(root, ['rev-parse', 'HEAD']).trim();
    s = await serve(root, { DASKS_TEST_CRASH_AT: 'before-commit' });
    await failsWithKill(s, `/api/tasks/${t.id}`, { priority: 'p1' });
    assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), headBefore, 'nothing committed');
    assert.deepEqual(Buffer.from(git(root, ['show', `HEAD:${t.file}`])), old, "HEAD's task file is unchanged");
    s = await serve(root);
    assert.deepEqual(fs.readFileSync(abs), old, 'the task file holds its pre-write bytes');
    assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), headBefore);
    assert.equal(git(root, ['status', '--porcelain', '--', 'data']), '', 'nothing left staged or modified');
    assert.match(s.logs(), /undid an unfinished write/);
  } finally { await stop(s); cleanup(); }
});


/** Runs `run` with a git first on the PATH that fails as on a disk error where its arguments match `what`, and does its work else. */
function failingGit(what: string, run: () => void): void {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-git-')), was = process.env.PATH, real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\nif [[ "$*" == ${what} ]]; then echo "fatal: unable to read: Input/output error" >&2; exit 128; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${was}`;
  try { run(); } finally { process.env.PATH = was; fs.rmSync(bin, { recursive: true, force: true }); }
}

// Real case: the server died right after a commit, and one git call of the recovery failed: the landed change was put back, and the next
// edit committed it so.
for (const what of ['*rev-parse*HEAD', '*rev-parse*^{commit}', '*" log "*', '*rev-parse*:data/*']) test(`recovery with a git that fails at ${what}: nothing is undone and the journal stays, until git can say that the write landed`, () => {
  const { root, cleanup } = tempRepo(), rel = 'data/lessons/x.md', at = path.join(root, rel);
  const put = (content: string, env = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `import { commitFiles, withRepoLock } from ${JSON.stringify(path.resolve('src/lib/write-commit.ts'))};
    withRepoLock(${JSON.stringify(root)}, () => commitFiles(${JSON.stringify(root)}, [{ rel: ${JSON.stringify(rel)}, content: ${JSON.stringify(content)} }], 'x'));`], { encoding: 'utf8', env: { ...process.env, ...env } });
  try {
    assert.equal(put('one\n').status, 0); assert.equal(put('two\n', { DASKS_TEST_CRASH_AT: 'after-commit' }).signal, 'SIGKILL');
    failingGit(what, () => assert.match(recoverRepo(root).join(), /skipped \(/));
    assert.deepEqual([fs.readFileSync(at, 'utf8'), fs.existsSync(path.join(root, '.git/dasks-txn.json'))], ['two\n', true]);
    assert.match(recoverRepo(root).join(), /already committed, nothing undone/);
    assert.equal(fs.readFileSync(at, 'utf8'), 'two\n');
  } finally { cleanup(); }
});

// Real case: somebody had staged a part of a card's file, the look at the index did not finish, and the board's write staged over it.
test('a write while git cannot say whether changes are staged on its file: 503, and the file and the index stay as they are', () => {
  const { root, cleanup } = tempRepo(), rel = 'data/lessons/x.md', at = path.join(root, rel);
  try {
    withRepoLock(root, () => commitFiles(root, [{ rel, content: 'one\n' }], 'x'));
    fs.writeFileSync(at, 'staged\n'); git(root, ['add', '--', rel]); fs.writeFileSync(at, 'staged\nand more\n');
    failingGit('*diff*--cached*', () => assert.throws(() => withRepoLock(root, () => commitFiles(root, [{ rel, content: 'two\n' }], 'x')), /503|could not say whether changes are staged/));
    assert.deepEqual([git(root, ['show', `:${rel}`]), fs.readFileSync(at, 'utf8')], ['staged\n', 'staged\nand more\n']);
  } finally { cleanup(); }
});
