// Kit pieces around the board in temp folders, with fake claude / gh where needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { loadConfig, projectsConfigErrors } from '../src/lib/config.ts';
import { loadBoard } from '../src/lib/load.ts';
import { check } from '../src/lib/check.ts';
import { cardOwner, setProjects } from '../src/lib/schema.ts';
import { isAllowedLane, laneList } from '../src/lib/lanes.ts';
import { serve } from './state-support.ts';
import { task, tempRepo } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const node = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });

test('init: a fresh board passes check, has the demo project and one card; a second run changes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-init-'));
  const root = path.join(dir, 'data');
  try {
    const r = node([path.join(ROOT, 'src/cli/init.ts'), '--root', root, '--port', '4799']);
    assert.equal(r.status, 0, r.stderr);
    const cfg = loadConfig(root);
    assert.deepEqual(cfg.projects.map((p) => p.id), ['demo']);
    assert.equal(cfg.server.port, 4799);
    assert.deepEqual(cfg.server.hosts, ['127.0.0.1']);
    const b = loadBoard(root);
    assert.equal(check(b).errors.length, 0);
    assert.deepEqual(b.tasks.map((t) => t.id), ['demo.t-hello']);
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    fs.writeFileSync(path.join(root, 'data/goals/demo.yaml'), fs.readFileSync(path.join(root, 'data/goals/demo.yaml'), 'utf8').replace('title: Demo', 'title: Mine'));
    const again = node([path.join(ROOT, 'src/cli/init.ts'), '--root', root]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /left as it is/);
    assert.match(fs.readFileSync(path.join(root, 'data/goals/demo.yaml'), 'utf8'), /title: Mine/, 'existing data is never overwritten');
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }), head);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config: projects are validated; a configured project must have its goal file; owners and lanes come from config', () => {
  assert.deepEqual(projectsConfigErrors([{ id: 'web', name: 'Website', owner: 'web-lead' }]), []);
  assert.ok(projectsConfigErrors([{ id: 'Web', name: 'x' }]).length);
  assert.ok(projectsConfigErrors([{ id: 'web', name: '' }]).length);
  assert.ok(projectsConfigErrors([{ id: 'web', name: 'a' }, { id: 'web', name: 'b' }]).length);
  const { root, cleanup } = tempRepo();
  try {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ projects: [{ id: 'beta', name: 'Beta', owner: 'beta-lead' }, { id: 'web', name: 'Web' }], lanes: ['night-claude'] }));
    loadConfig(root);
    assert.match(check(loadBoard(root)).errors.map((e) => e.message).join('\n'), /web/, 'a project without a goal file is an error');
    assert.equal(cardOwner({ owner: '', goal: 'beta' }), 'beta-lead');
    assert.equal(cardOwner({ owner: '', goal: 'web' }), 'user');
    assert.ok(isAllowedLane('night-claude') && isAllowedLane('claude') && isAllowedLane('none'));
    assert.ok(!isAllowedLane('somewhere-else'));
    assert.ok(laneList().includes('night-claude'));
  } finally { setProjects([], []); cleanup(); }
});

test('init: a folder that is not a board is refused and left as it is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-init-'));
  try {
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    const r = node([path.join(ROOT, 'src/cli/init.ts'), '--root', dir]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not a Dasks board/);
    assert.deepEqual(fs.readdirSync(dir), ['notes.txt'], 'nothing written, no git repo made');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** A temp HOME with a stored connection (url, token, machine) as install.sh writes it, and a board using its token store. */
async function homeBoard(tasks = [task({ id: 'beta.t-cli', title: 'CLI flow' })]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-'));
  const { root, cleanup } = tempRepo(tasks);
  const env = { HOME: home, DASKS_ROOT: root };
  const tok = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'issue', '*', '--note', 'test'], env);
  assert.equal(tok.status, 0, tok.stderr);
  assert.equal(fs.statSync(path.join(home, '.dasks/agent-tokens.json')).mode & 0o777, 0o600);
  const s = await serve(root, { HOME: home, DASKS_AUTH_MODE: '' });
  const client = path.join(home, '.dasks/client.json');
  fs.writeFileSync(client, JSON.stringify({ url: s.url, token: tok.stdout.trim(), machine: 'testmac' }), { mode: 0o600 });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DASKS?_|CLAUDE|CODEX)/.test(k)));
  return { home, root, s, client, env: { ...clean, HOME: home }, stop: async () => { await s.stop(); cleanup(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('auth is on by default: an agent write without the token is refused; the stored token works for every client', async () => {
  const h = await homeBoard();
  try {
    const anon = await fetch(`${h.s.url}/api/tasks/beta.t-cli`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dasks-Actor': 'claude-code@x' }, body: JSON.stringify({ note: 'hi' }) });
    assert.equal(anon.status, 401);
    assert.equal((await fetch(`${h.s.url}/api/tasks/beta.t-cli`)).status, 200, 'reads stay open');
    // dasks CLI (board-cli.mjs) and dask (Python) read the URL and token from ~/.dasks/client.json; no env.
    const cli = spawnSync(path.join(ROOT, 'bin/dasks'), ['update', 'beta.t-cli', '--note', 'from the CLI'], { env: { ...h.env, DASKS_ACTOR: 'claude-code@testmac' }, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const dask = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'claim', 'beta.t-cli'], { env: { ...h.env, DASK_TOOL: 'claude' }, encoding: 'utf8' });
    assert.equal(dask.status, 0, dask.stderr);
    const t = await (await fetch(`${h.s.url}/api/tasks/beta.t-cli`)).json();
    assert.equal(t.claimed_by, 'human-claude@testmac', 'the machine name comes from the stored connection');
    assert.match(t.body, /from the CLI/);
    // A token file anyone else can read is refused.
    fs.chmodSync(path.join(h.home, '.dasks/agent-tokens.json'), 0o644);
    const loose = spawnSync(path.join(ROOT, 'bin/dasks'), ['update', 'beta.t-cli', '--note', 'again'], { env: { ...h.env, DASKS_ACTOR: 'claude-code@testmac' }, encoding: 'utf8' });
    assert.notEqual(loose.status, 0);
    assert.match(loose.stderr, /503/);
  } finally { await h.stop(); }
});

test('dask CLI: claim, now, status, message and release against a board', async () => {
  const h = await homeBoard();
  const dask = (...args: string[]) => spawnSync('python3', [path.join(ROOT, 'bin/dask'), ...args], { env: { ...h.env, DASK_TOOL: 'claude', DASKS_MACHINE: 'testmac', DASK_SESSION: '' }, encoding: 'utf8' });
  try {
    let r = dask('claim', 'beta.t-cli');
    assert.equal(r.status, 0, r.stderr);
    let t = await (await fetch(`${h.s.url}/api/tasks/beta.t-cli`)).json();
    assert.equal(t.status, 'doing');
    assert.equal(t.claimed_by, 'human-claude@testmac');
    r = dask('now', 'beta.t-cli', 'writing the parser');
    assert.equal(r.status, 0, r.stderr);
    r = dask('status', 'beta.t-cli');
    assert.match(r.stdout, /now: writing the parser/);
    r = dask('msg', 'beta.t-cli', '--kind', 'fyi', 'hello from the CLI');
    assert.equal(r.status, 0, r.stderr);
    r = dask('inbox', 'beta.t-cli');
    assert.match(r.stdout, /hello from the CLI/);
    r = dask('release', 'beta.t-cli', '--note', 'stopping', '--handoff', 'parsed half\nnext: tests');
    assert.equal(r.status, 0, r.stderr);
    t = await (await fetch(`${h.s.url}/api/tasks/beta.t-cli`)).json();
    assert.equal(t.claimed_by, '');
    assert.equal(t.summary, 'parsed half\nnext: tests');
    r = dask('claim', 'not-a-card');
    assert.equal(r.status, 2);
  } finally { await h.stop(); }
});

test('dask begin --worktree keeps .dask/ out of the repo; submit needs gitleaks', async () => {
  const h = await homeBoard();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-repo-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: { ...h.env } });
  try {
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
    fs.mkdirSync(path.join(repo, '.git/info'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git/info/exclude'), '*.log');
    const dask = (...args: string[]) => spawnSync('python3', [path.join(ROOT, 'bin/dask'), ...args], { cwd: repo, env: { ...h.env, DASK_TOOL: 'claude', PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    const r = dask('begin', 'beta.t-cli', '--worktree', '--no-copy');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8'), '*.log\n.dask/\n', 'appended, the old line kept');
    assert.equal(g('status', '--porcelain'), '', 'the worktree folder is not seen by git add -A');
    dask('begin', 'beta.t-cli', '--worktree', '--no-copy');
    assert.equal(fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8'), '*.log\n.dask/\n', 'added once');
    const wt = path.join(repo, '.dask/worktrees/beta.t-cli');
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n');
    execFileSync('git', ['-C', wt, 'add', '-A']); execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'b']);
    const sub = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'submit', 'beta.t-cli', '--summary', 'b'], { cwd: wt, env: { ...h.env, DASK_TOOL: 'claude', PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(sub.status, 1);
    assert.match(sub.stderr, /gitleaks is not installed, so nothing was pushed/);
    // A gitleaks that exits 0 after its own git log failed (an ERR line, 0 commits scanned) scanned nothing: still no push.
    const bin = path.join(repo, '.fake-bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gitleaks'), '#!/bin/bash\necho "ERR [git] fatal: bad revision" >&2\necho "INF 0 commits scanned." >&2\nexit 0\n', { mode: 0o755 });
    const noscan = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'submit', 'beta.t-cli', '--summary', 'b'], { cwd: wt, env: { ...h.env, DASK_TOOL: 'claude', PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(noscan.status, 1, noscan.stdout + noscan.stderr);
    assert.match(noscan.stderr, /gitleaks found something \(or failed\) in the commits to push; nothing pushed/);
    // A clean run that counts 0 commits (a delete-only commit) passes the scan, and merges are read by their first-parent diff.
    fs.writeFileSync(path.join(bin, 'gitleaks'), `#!/bin/bash\nprintf '%s\\n' "$*" > "${bin}/args"\necho "INF 0 commits scanned." >&2\nexit 0\n`, { mode: 0o755 });
    const zero = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'submit', 'beta.t-cli', '--summary', 'b'], { cwd: wt, env: { ...h.env, DASK_TOOL: 'claude', PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.doesNotMatch(zero.stderr, /gitleaks found something/, zero.stderr);
    assert.match(fs.readFileSync(path.join(bin, 'args'), 'utf8'), /--log-opts \S+\.\.[0-9a-f]{40} --diff-merges=first-parent /);
    // A commit made while the scan runs has not been scanned: it stays here.
    const bare = path.join(repo, '.origin.git'), scanned = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    g('init', '-q', '--bare', bare); g('remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(bin, 'gitleaks'), `#!/bin/bash\ngit -C "${wt}" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m later\necho "INF 1 commits scanned." >&2\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/bash\necho https://github.com/example/proj/pull/1\n', { mode: 0o755 });
    const late = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'submit', 'beta.t-cli', '--summary', 'b'], { cwd: wt, env: { ...h.env, DASK_TOOL: 'claude', PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(late.status, 0, late.stderr);
    assert.equal(execFileSync('git', ['-C', bare, 'rev-parse', 'human/beta.t-cli'], { encoding: 'utf8' }).trim(), scanned);
    assert.equal(g('rev-parse', '--abbrev-ref', 'human/beta.t-cli@{upstream}').trim(), 'origin/human/beta.t-cli');
    // Another card's branch is checked out here while a submit runs: what goes out is still this card's.
    const own = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), moved = path.join(bin, 'moved');
    fs.writeFileSync(path.join(bin, 'gitleaks'), '#!/bin/bash\necho "INF 1 commits scanned." >&2\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\nif [[ "$*" == *rev-list* && ! -e "${moved}" ]]; then\n  touch "${moved}"; /usr/bin/git -C "${wt}" switch -q -c human/beta.t-other\n  /usr/bin/git -C "${wt}" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m other\nfi\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
    const switched = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'submit', 'beta.t-cli', '--summary', 'b'], { cwd: wt, env: { ...h.env, DASK_TOOL: 'claude', PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.deepEqual([switched.status, fs.existsSync(moved)], [0, true], switched.stderr);
    assert.equal(execFileSync('git', ['-C', bare, 'rev-parse', 'human/beta.t-cli'], { encoding: 'utf8' }).trim(), own);
  } finally { await h.stop(); fs.rmSync(repo, { recursive: true, force: true }); }
});

test('merge gate: no merge passes without any call; indirection, compound commands and DASK_MERGE_GATE=0', () => {
  const gate = (command: string, env: Record<string, string> = {}) => spawnSync('python3', [path.join(ROOT, 'bin/dask-merge-gate')], { input: JSON.stringify({ tool_input: { command } }), env: { ...process.env, PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
  assert.equal(gate('git status && npm test').status, 0);
  assert.equal(gate('gh pr view 12').status, 0);
  const ind = gate('eval "gh pr merge 12"');
  assert.equal(ind.status, 2);
  assert.match(ind.stderr, /indirection/);
  assert.equal(gate('eval "gh pr merge 12"', { DASK_MERGE_GATE: '0' }).status, 0);
  for (const c of ['gh pr merge 1 && gh pr merge 2', 'gh pr merge 1; gh pr merge 2', 'gh pr merge 1 | cat', 'gh pr merge 1 & gh pr merge 2', '(gh pr merge 1)']) {
    const r = gate(c);
    assert.equal(r.status, 2, c);
    assert.match(r.stderr, /single plain command/, c);
  }
  assert.match(gate('gh pr merge 1 2').stderr, /more than one PR/);
  // gh is not on this PATH: a plain merge is refused (fail closed), never let through
  assert.equal(gate('gh pr merge 12 --squash').status, 2);
});

test('merge gate: the PR is looked up in the repo the command names (-R, gh api path)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-gate-'));
  try {
    fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${dir}/gh.args"\necho '{"headRefOid":"${'a'.repeat(40)}","headRefName":"feature","title":"no card","url":"u"}'\n`, { mode: 0o755 });
    const gate = (command: string) => spawnSync('python3', [path.join(ROOT, 'bin/dask-merge-gate')], { input: JSON.stringify({ tool_input: { command } }), env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(gate('gh pr merge 5 -R other/repo --squash').status, 2);
    assert.equal(gate('gh pr merge --repo=other/two 6').status, 2);
    assert.equal(gate('gh api -X PUT repos/third/repo/pulls/7/merge').status, 2);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'gh.args'), 'utf8').trim().split('\n'), [
      'pr view 5 -R other/repo --json headRefOid,headRefName,title,url',
      'pr view 6 -R other/two --json headRefOid,headRefName,title,url',
      'pr view 7 -R third/repo --json headRefOid,headRefName,title,url',
    ]);
    assert.match(gate('gh pr merge -R other/repo').stderr, /name the PR too/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- installer ----------

function fakeTools(dir: string, claudeHasForeignMcp: boolean) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${dir}/claude.args"\n[ "$1 $2 $3" = "mcp get dasks" ] && exit ${claudeHasForeignMcp ? 0 : 1}\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'gitleaks'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
}

test('install.sh: never clobbers files, links or MCP entries it did not make; records what it made; uninstall removes only those', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-inst-'));
  const fake = path.join(home, 'fake');
  try {
    fakeTools(fake, true);
    fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local/bin/dask'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
    fs.symlinkSync('/usr/bin/true', path.join(home, '.local/bin/gb'));
    fs.mkdirSync(path.join(home, '.claude/skills/review-loop'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude/skills/review-loop/SKILL.md'), 'my own');
    const pass = path.join(home, 'pass.txt'); fs.writeFileSync(pass, 'a long enough passphrase\n');
    const env = { ...process.env, HOME: home, PATH: `${fake}:${path.dirname(process.execPath)}:/usr/bin:/bin` };
    const sh = (script: string, ...args: string[]) => spawnSync('bash', [path.join(ROOT, script), ...args], { env, encoding: 'utf8' });
    const r = sh('install.sh', '--no-launchd', '--port', '4793', '--passphrase-file', pass);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(home, '.local/bin/dask'), 'utf8'), '#!/bin/sh\necho mine\n', 'a file it did not make stays');
    assert.equal(fs.readlinkSync(path.join(home, '.local/bin/gb')), '/usr/bin/true', 'a link it did not make stays');
    assert.equal(fs.readlinkSync(path.join(home, '.local/bin/dasks')), path.join(ROOT, 'bin/dasks'));
    assert.equal(fs.readFileSync(path.join(home, '.claude/skills/review-loop/SKILL.md'), 'utf8'), 'my own');
    assert.ok(fs.existsSync(path.join(home, '.claude/skills/dasks/SKILL.md')));
    assert.ok(fs.existsSync(path.join(home, '.codex/skills/dasks/SKILL.md')), 'Codex gets the dasks skill too');
    assert.match(r.stdout, /already has a dasks MCP this installer did not make/);
    assert.ok(!/mcp remove|mcp add/.test(fs.readFileSync(path.join(fake, 'claude.args'), 'utf8')), 'the foreign MCP entry is not touched');
    const client = JSON.parse(fs.readFileSync(path.join(home, '.dasks/client.json'), 'utf8'));
    assert.equal(client.url, 'http://127.0.0.1:4793');
    assert.match(client.token, /^dsk_[0-9a-f]{8}_/);
    assert.equal(fs.statSync(path.join(home, '.dasks/client.json')).mode & 0o777, 0o600);
    const rec = JSON.parse(fs.readFileSync(path.join(home, '.dasks/install.json'), 'utf8'));
    assert.deepEqual(rec.links, ['dasks', 'dasks-captain', 'dasks-captain-watch', 'dasks-ci'].map((c) => path.join(home, '.local/bin', c)));
    assert.match(fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8'), /\[mcp_servers\.dasks\]/);
    // A skill an earlier kit installed (in the record, with the marker) and no longer ships goes on the next install; an
    // unrecorded one with the same shape stays.
    const retired = path.join(home, '.claude/skills/old-review'), foreign = path.join(home, '.claude/skills/old-notes');
    for (const d of [retired, foreign]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '.dasks-kit'), ''); }
    spawnSync('python3', [path.join(ROOT, 'scripts/installer.py'), 'record', path.join(home, '.dasks/install.json'), 'add', 'skills', retired], { encoding: 'utf8' });
    const again = sh('install.sh', '--no-launchd', '--port', '4793');
    assert.equal(again.status, 0, again.stderr);
    assert.ok(!fs.existsSync(retired), 'the retired skill this installer made is removed');
    assert.ok(fs.existsSync(foreign), 'a skill folder the record does not list stays');
    assert.ok(!JSON.parse(fs.readFileSync(path.join(home, '.dasks/install.json'), 'utf8')).skills.includes(retired));
    assert.ok(fs.existsSync(path.join(home, '.claude/skills/dasks/SKILL.md')), 'current skills stay');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.dasks/client.json'), 'utf8')).token, client.token, 'an update keeps the token');
    const un = sh('uninstall.sh');
    assert.equal(un.status, 0, un.stderr);
    assert.ok(!fs.existsSync(path.join(home, '.local/bin/dasks')));
    assert.ok(fs.existsSync(path.join(home, '.local/bin/dask')) && fs.existsSync(path.join(home, '.local/bin/gb')));
    assert.equal(fs.readFileSync(path.join(home, '.claude/skills/review-loop/SKILL.md'), 'utf8'), 'my own');
    assert.ok(!fs.existsSync(path.join(home, '.claude/skills/dasks')) && !fs.existsSync(path.join(home, '.codex/skills/dasks')));
    assert.ok(!/mcp_servers\.dasks/.test(fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8')));
    assert.ok(fs.existsSync(path.join(home, '.dasks/data/config.json')), 'board data stays');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('installer: plists come from plistlib (paths with & and quotes stay valid); no shell strings are built', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-plist-'));
  try {
    const odd = path.join(dir, `R&D "kit" <x>`);
    const out = path.join(dir, 'a.plist');
    const r = spawnSync('python3', [path.join(ROOT, 'scripts/installer.py'), 'plist', out, 'dev.dasks.server', odd, path.join(odd, 'log'), '/usr/bin:/bin', odd, dir, '--', '/usr/bin/node', path.join(odd, 'src/server.ts')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const lint = spawnSync('plutil', ['-lint', out], { encoding: 'utf8' });
    if (lint.error === undefined) assert.equal(lint.status, 0, lint.stdout);
    const back = spawnSync('python3', ['-c', 'import plistlib,sys,json; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', out], { encoding: 'utf8' });
    assert.equal(JSON.parse(back.stdout).ProgramArguments[1], path.join(odd, 'src/server.ts'));
    for (const f of ['install.sh', 'uninstall.sh']) assert.ok(!/bash -c|sh -c/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('init --team: creates an isolated SQLite team board that boots immediately and stays idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-team-init-'));
  const root = path.join(dir, 'data');
  try {
    const r = node([
      path.join(ROOT, 'src/cli/init.ts'), '--root', root, '--team',
      '--owner', 'alex', '--owner-login', 'alex@acme.com', '--tailscale-host', 'board.tailnet.ts.net',
    ], { HOME: dir, DASKS_HOME: dir, DASKS_SECRETS_DIR: path.join(dir, 'secrets') });
    assert.equal(r.status, 0, r.stderr);
    const cfg = loadConfig(root);
    assert.equal(cfg.server.port, 4748);
    assert.equal(cfg.store.mode, 'sqlite');
    assert.equal(cfg.team.mode, 'team');
    assert.deepEqual(cfg.team.owners, ['alex']);
    assert.equal(cfg.team.members.alex?.login, 'alex@acme.com');
    assert.equal(cfg.team.tailscale_host, 'board.tailnet.ts.net');
    assert.ok(fs.existsSync(path.join(dir, 'store/board.db')), 'SQLite store auto-imported by init --team');
    // Re-running init --team must never overwrite existing board data.
    const again = node([path.join(ROOT, 'src/cli/init.ts'), '--root', root, '--team', '--owner', 'alex'], { HOME: dir, DASKS_HOME: dir, DASKS_SECRETS_DIR: path.join(dir, 'secrets') });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /left as it is/);
    // Server starts cleanly in real Team Mode + SQLite without requiring a manual board-store import step.
    const rawCfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const { server: _s, ...cfgExtra } = rawCfg;
    const s = await serve(root, { HOME: dir, DASKS_HOME: dir, DASKS_SECRETS_DIR: path.join(dir, 'secrets') }, undefined, cfgExtra);
    try {
      const h = await fetch(`${s.url}/api/health`).then((res) => res.json());
      assert.equal(h.ok, true);
      assert.equal(h.ready, true);
    } finally { await s.stop(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('install.sh --team and uninstall.sh --team preserve shared links/skills, custom ports, and re-issue revoked tokens', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-team-install-'));
  try {
    const fakeBin = path.join(home, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DASKS?_|CLAUDE|CODEX)/.test(k)));
    const env = { ...clean, HOME: home, PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/opt/homebrew/bin` };
    const sh = (script: string, ...args: string[]) => spawnSync('bash', [path.join(ROOT, script), ...args], { env, encoding: 'utf8' });

    // 1. Install personal ~/.dasks first so shared ~/.local/bin/dask and ~/.claude/skills/dasks belong to personal too.
    const pers = sh('install.sh', '--no-launchd', '--no-claude-mcp', '--port', '4794');
    assert.equal(pers.status, 0, pers.stdout + pers.stderr);
    fs.writeFileSync(path.join(home, '.dasks/sentinel.txt'), 'personal-untouched');

    // 2. Reject incompatible --team --with-runner and missing --owner-login with --tailscale-host.
    const badRunner = sh('install.sh', '--team', '--with-runner', '--no-launchd', '--no-claude-mcp');
    assert.notEqual(badRunner.status, 0);
    assert.match(badRunner.stderr, /--with-runner/);
    const badLogin = sh('install.sh', '--team', '--owner', 'alex', '--tailscale-host', 'board.tailnet.ts.net', '--no-launchd', '--no-claude-mcp');
    assert.notEqual(badLogin.status, 0);
    assert.match(badLogin.stderr, /--owner-login/);

    // 3. Install team board on custom port 4848.
    const r = sh('install.sh', '--team', '--port', '4848', '--owner', 'alex', '--owner-login', 'alex@acme.com', '--tailscale-host', 'board.tailnet.ts.net', '--no-launchd', '--no-claude-mcp');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.existsSync(path.join(home, '.dasks-team/store/board.db')), 'team SQLite DB created under ~/.dasks-team/store');
    assert.ok(!fs.existsSync(path.join(home, '.dasks/store/board.db')), 'personal ~/.dasks/store untouched');
    const teamClient = JSON.parse(fs.readFileSync(path.join(home, '.dasks-team/client.json'), 'utf8'));
    const teamTokRe = /^dsk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
    assert.equal(teamClient.actor, 'claude--alex', 'team client.json binds claude--alex identity');
    assert.match(teamClient.token, teamTokRe, 'team client.json stores a real Team Mode token');
    assert.match(teamClient.tokens['claude--alex'], teamTokRe, 'claude--alex token stored in client.json tokens map');
    assert.match(teamClient.tokens['codex--alex'], teamTokRe, 'codex--alex token stored in client.json tokens map');
    assert.equal(fs.readFileSync(path.join(home, '.dasks/sentinel.txt'), 'utf8'), 'personal-untouched');
    const toml = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    assert.match(toml, /\[mcp_servers\.dasks\]/, 'personal Codex MCP preserved');
    assert.match(toml, /\[mcp_servers\.dasks-team\]/, 'team Codex MCP added');
    assert.match(toml, /DASKS_ACTOR = "codex--alex"/, 'team Codex MCP uses codex--alex actor');
    assert.match(toml, /DASKS_HOME = ".*\.dasks-team"/, 'team Codex MCP pinned to ~/.dasks-team');

    // 4. Revoke claude--alex token, then re-run install.sh --team WITHOUT --port: custom port 4848 must stay AND token must rotate.
    const tokId = teamClient.token.split('_')[1];
    const rev = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'revoke', tokId], { ...env, DASKS_ROOT: path.join(home, '.dasks-team/data') });
    assert.equal(rev.status, 0, rev.stderr);
    const rerun = sh('install.sh', '--team', '--no-launchd', '--no-claude-mcp');
    assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
    const cfgAfter = JSON.parse(fs.readFileSync(path.join(home, '.dasks-team/data/config.json'), 'utf8'));
    assert.equal(cfgAfter.server.port, 4848, 're-running --team preserves custom port 4848');
    const clientAfter = JSON.parse(fs.readFileSync(path.join(home, '.dasks-team/client.json'), 'utf8'));
    assert.notEqual(clientAfter.token, teamClient.token, 're-running --team re-issues revoked token');

    // 5. Extra env vars on plist helper work cleanly.
    const plistOut = path.join(home, 'team.plist');
    const pr = spawnSync('python3', [
      path.join(ROOT, 'scripts/installer.py'), 'plist', plistOut, 'dev.dasks.team.server',
      path.join(home, '.dasks-team/data'), path.join(home, '.dasks-team/server.log'),
      '/usr/bin:/bin', path.join(home, '.dasks-team/data'), home,
      `DASKS_HOME=${path.join(home, '.dasks-team')}`,
      `DASKS_SECRETS_DIR=${path.join(home, '.dasks-team/secrets')}`,
      '--', process.execPath, path.join(ROOT, 'src/server.ts'),
    ], { encoding: 'utf8' });
    assert.equal(pr.status, 0, pr.stderr);
    const back = spawnSync('python3', ['-c', 'import plistlib,sys,json; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', plistOut], { encoding: 'utf8' });
    const parsed = JSON.parse(back.stdout);
    assert.equal(parsed.EnvironmentVariables.DASKS_HOME, path.join(home, '.dasks-team'));
    assert.equal(parsed.EnvironmentVariables.DASKS_SECRETS_DIR, path.join(home, '.dasks-team/secrets'));

    // 6. Uninstalling --team keeps shared CLI links & skills because personal ~/.dasks still uses them!
    const un = sh('uninstall.sh', '--team', '--no-claude-mcp');
    assert.equal(un.status, 0, un.stdout + un.stderr);
    const tomlAfter = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    assert.match(tomlAfter, /\[mcp_servers\.dasks\]/, 'personal Codex MCP still present');
    assert.ok(!/\[mcp_servers\.dasks-team\]/.test(tomlAfter), 'team Codex MCP removed');
    assert.ok(fs.existsSync(path.join(home, '.local/bin/dask')), 'shared dask link preserved while personal profile exists');
    assert.ok(fs.existsSync(path.join(home, '.claude/skills/dasks/SKILL.md')), 'shared dasks skill preserved while personal profile exists');
    assert.equal(fs.readFileSync(path.join(home, '.dasks/sentinel.txt'), 'utf8'), 'personal-untouched');

    // 7. Removing the last remaining profile (personal) finally removes the shared links & skills.
    const unPers = sh('uninstall.sh', '--no-claude-mcp');
    assert.equal(unPers.status, 0, unPers.stdout + unPers.stderr);
    assert.ok(!fs.existsSync(path.join(home, '.local/bin/dask')), 'shared dask link removed when last profile uninstalls');
    assert.ok(!fs.existsSync(path.join(home, '.claude/skills/dasks')), 'shared dasks skill removed when last profile uninstalls');
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('Team Mode CLI/security hardening: cross-origin token isolation, concurrent @sessions, dasks CLI, removed-member rejection, CLI revoke stream cut, and empty SQLite recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-team-cli-'));
  const root = path.join(dir, 'data');
  const envBase = { HOME: dir, DASKS_HOME: dir, DASKS_SECRETS_DIR: path.join(dir, 'secrets') };
  try {
    // 1. Interrupted empty SQLite DB recovery during init --team
    const init = node([path.join(ROOT, 'src/cli/init.ts'), '--root', root, '--team', '--owner', 'alex'], envBase);
    assert.equal(init.status, 0, init.stderr);
    const dbPath = path.join(dir, 'store/board.db');
    // Simulate an interrupted initial import before export.git was created (empty 0-byte DB file).
    fs.rmSync(path.join(dir, 'store/export.git'), { recursive: true, force: true });
    fs.writeFileSync(dbPath, '');
    const recover = node([path.join(ROOT, 'src/cli/init.ts'), '--root', root, '--team', '--owner', 'alex'], envBase);
    assert.equal(recover.status, 0, recover.stderr);
    assert.ok(fs.statSync(dbPath).size > 0, 'init --team recovered interrupted empty SQLite DB');

    const clTok = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'issue', 'alex', 'claude', '--note', 'test'], { ...envBase, DASKS_ROOT: root });
    assert.equal(clTok.status, 0, clTok.stderr);
    const cxTok = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'issue', 'alex', 'codex', '--note', 'test'], { ...envBase, DASKS_ROOT: root });
    assert.equal(cxTok.status, 0, cxTok.stderr);
    const removedTok = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'issue', 'former', 'claude', '--note', 'removed member'], { ...envBase, DASKS_ROOT: root });
    assert.equal(removedTok.status, 0, removedTok.stderr);

    const rawCfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const { server: _s, ...cfgExtra } = rawCfg;
    const s = await serve(root, { ...envBase, DASKS_AUTH_MODE: '' }, undefined, cfgExtra);
    try {
      const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DASKS?_|CLAUDE|CODEX)/.test(k)));

      // 2. Removed member's existing Bearer token is rejected 401
      const formerRes = await fetch(`${s.url}/api/tasks/demo.t-hello`, { headers: { Authorization: `Bearer ${removedTok.stdout.trim()}` } });
      assert.equal(formerRes.status, 401, 'token for a member not in cfg.team is rejected');

      // 3. Copy-prompt env flow + concurrent @session separation
      const daskEnv1 = { ...clean, HOME: dir, DASKS_URL: s.url, DASKS_TOKEN: clTok.stdout.trim(), DASKS_ACTOR: 'claude--alex', DASK_SESSION: 's1' };
      const daskEnv2 = { ...clean, HOME: dir, DASKS_URL: s.url, DASKS_TOKEN: clTok.stdout.trim(), DASKS_ACTOR: 'claude--alex', DASK_SESSION: 's2' };
      const claim1 = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'claim', 'demo.t-hello'], { env: daskEnv1, encoding: 'utf8' });
      assert.equal(claim1.status, 0, claim1.stdout + claim1.stderr);
      const t1 = await fetch(`${s.url}/api/tasks/demo.t-hello`, { headers: { Authorization: `Bearer ${clTok.stdout.trim()}` } }).then((r) => r.json());
      assert.equal(t1.claimed_by, 'claude--alex@s1', 'bin/dask appends @session for concurrent Team Mode sessions');
      const claim2 = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'claim', 'demo.t-hello'], { env: daskEnv2, encoding: 'utf8' });
      assert.notEqual(claim2.status, 0, 'second session sees card claimed by claude--alex@s1 instead of silently sharing ownership');
      const rel = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'release', 'demo.t-hello', '--note', 'handing off'], { env: daskEnv1, encoding: 'utf8' });
      assert.equal(rel.status, 0, rel.stdout + rel.stderr);

      // 4. Profile client.json: dasks CLI works without 403 mismatch, and DASK_TOOL=codex picks codex--alex
      fs.writeFileSync(path.join(dir, 'client.json'), JSON.stringify({
        url: s.url,
        machine: 'testmac',
        actor: 'claude--alex',
        token: clTok.stdout.trim(),
        tokens: { 'claude--alex': clTok.stdout.trim(), 'codex--alex': cxTok.stdout.trim() },
      }), { mode: 0o600 });
      const dasksCli = spawnSync(path.join(ROOT, 'bin/dasks'), ['tasks'], { env: { ...clean, HOME: dir, DASKS_HOME: dir }, encoding: 'utf8' });
      assert.equal(dasksCli.status, 0, dasksCli.stdout + dasksCli.stderr);
      assert.match(dasksCli.stdout, /demo\.t-hello/, 'dasks CLI works against Team Mode board using stored claude--alex actor');

      const profileEnv = { ...clean, HOME: dir, DASKS_HOME: dir, DASK_TOOL: 'codex', DASK_SESSION: '' };
      const claimCx = spawnSync('python3', [path.join(ROOT, 'bin/dask'), 'claim', 'demo.t-hello'], { env: profileEnv, encoding: 'utf8' });
      assert.equal(claimCx.status, 0, claimCx.stdout + claimCx.stderr);
      const t2 = await fetch(`${s.url}/api/tasks/demo.t-hello`, { headers: { Authorization: `Bearer ${cxTok.stdout.trim()}` } }).then((r) => r.json());
      assert.equal(t2.claimed_by, 'codex--alex', 'bin/dask selects matching codex--alex actor & token from client.json');

      // 5. Cross-origin DASKS_URL never leaks client.json's stored Bearer token (Node + Python)
      const http = await import('node:http');
      let leakedAuth = '';
      const trap = http.createServer((req, res) => {
        leakedAuth = String(req.headers.authorization || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tasks: [] }));
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      try {
        const trapPort = (trap.address() as any).port;
        const trapUrl = `http://127.0.0.1:${trapPort}`;
        await execFileAsync(path.join(ROOT, 'bin/dasks'), ['tasks'], { env: { ...clean, HOME: dir, DASKS_HOME: dir, DASKS_URL: trapUrl }, encoding: 'utf8' }).catch(() => {});
        assert.equal(leakedAuth, '', 'Node client never sends stored token to a different DASKS_URL origin');
        leakedAuth = '';
        await execFileAsync('python3', [path.join(ROOT, 'bin/dask'), 'ready', '--all'], { env: { ...clean, HOME: dir, DASKS_HOME: dir, DASKS_URL: trapUrl }, encoding: 'utf8' }).catch(() => {});
        assert.equal(leakedAuth, '', 'Python bin/dask never sends stored token to a different DASKS_URL origin');
      } finally { await new Promise<void>((resolve) => trap.close(() => resolve())); }

      // 6. Out-of-band CLI team revoke cuts active /api/wait listener on next board change with 401 revoked
      const waitTok = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'issue', 'alex', 'claude', '--note', 'wait-test'], { ...envBase, DASKS_ROOT: root }).stdout.trim();
      const waitId = waitTok.split('_')[1];
      const waitPromise = fetch(`${s.url}/api/wait?timeout=10`, { headers: { Authorization: `Bearer ${waitTok}` } });
      await new Promise((r) => setTimeout(r, 150));
      const cliRev = node([path.join(ROOT, 'bin/dasks-tokens.ts'), 'team', 'revoke', waitId], { ...envBase, DASKS_ROOT: root });
      assert.equal(cliRev.status, 0, cliRev.stderr);
      // Trigger a board change so wakeWaiters() runs; the revoked listener must receive 401 instead of changed:true.
      await fetch(`${s.url}/api/tasks/demo.t-hello`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cxTok.stdout.trim()}` }, body: JSON.stringify({ note: 'trigger wake' }) });
      const waitRes = await waitPromise;
      assert.equal(waitRes.status, 401, 'CLI-revoked /api/wait listener receives 401 instead of board change payload');
    } finally { await s.stop(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('v1.5.4 hardening: uninstall preserves shared merge-gate hook, init refuses solo->team overwrite & recovers empty SQLite tables, merge-gate sends origin-matched token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-v154-'));
  try {
    const clean = { ...process.env };
    delete clean.DASKS_HOME; delete clean.DASKS_PROFILE; delete clean.DASKS_URL; delete clean.DASKS_TOKEN; delete clean.DASKS_ACTOR; delete clean.DASKS_SECRETS_DIR;

    // 1. uninstall.sh --team preserves Claude Code merge-gate hook when personal ~/.dasks still uses it
    const gateCmd = path.join(dir, '.local/bin/dask-merge-gate');
    const settingsPath = path.join(dir, '.claude/settings.json');
    fs.mkdirSync(path.join(dir, '.dasks'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.dasks-team'), { recursive: true });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(path.join(dir, '.dasks/install.json'), JSON.stringify({ gate: gateCmd }));
    fs.writeFileSync(path.join(dir, '.dasks-team/install.json'), JSON.stringify({ gate: gateCmd }));
    const addGate = spawnSync('python3', [path.join(ROOT, 'scripts/installer.py'), 'gate', 'add', settingsPath, gateCmd], { encoding: 'utf8' });
    assert.equal(addGate.status, 0, addGate.stderr);
    const unTeam = spawnSync('bash', [path.join(ROOT, 'uninstall.sh'), '--team', '--no-claude-mcp'], { env: { ...clean, HOME: dir }, encoding: 'utf8' });
    assert.equal(unTeam.status, 0, unTeam.stdout + unTeam.stderr);
    const settingsAfterTeam = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settingsAfterTeam.hooks?.PreToolUse?.length, 1, 'personal board merge-gate hook is preserved after uninstall.sh --team');
    const unSolo = spawnSync('bash', [path.join(ROOT, 'uninstall.sh'), '--no-claude-mcp'], { env: { ...clean, HOME: dir }, encoding: 'utf8' });
    assert.equal(unSolo.status, 0, unSolo.stdout + unSolo.stderr);
    const settingsAfterSolo = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settingsAfterSolo.hooks?.PreToolUse, undefined, 'merge-gate hook is removed once last profile uninstalls');

    // 2. init.ts --team refuses an existing personal board without modifying config.json
    const soloRoot = path.join(dir, 'solo-board');
    const initSolo = node([path.join(ROOT, 'src/cli/init.ts'), '--root', soloRoot], { ...clean, HOME: dir });
    assert.equal(initSolo.status, 0, initSolo.stderr);
    const cfgBefore = fs.readFileSync(path.join(soloRoot, 'config.json'), 'utf8');
    const teamOnSolo = node([path.join(ROOT, 'src/cli/init.ts'), '--root', soloRoot, '--team', '--owner', 'alex'], { ...clean, HOME: dir });
    assert.notEqual(teamOnSolo.status, 0, 'init --team refuses existing personal board');
    assert.match(teamOnSolo.stderr, /existing personal board/);
    assert.equal(fs.readFileSync(path.join(soloRoot, 'config.json'), 'utf8'), cfgBefore);

    // 3. init.ts recovers interrupted empty SQLite store (board tables exist, 0 files) and prints export.git guidance when export.git already exists
    const teamHome = path.join(dir, 'team-home');
    const teamRoot = path.join(teamHome, 'data');
    const teamEnv = { ...clean, HOME: dir, DASKS_HOME: teamHome, DASKS_SECRETS_DIR: path.join(teamHome, 'secrets') };
    const initTeam = node([path.join(ROOT, 'src/cli/init.ts'), '--root', teamRoot, '--team', '--owner', 'alex'], teamEnv);
    assert.equal(initTeam.status, 0, initTeam.stderr);
    const storeDir = path.join(teamHome, 'store');
    const dbPath = path.join(storeDir, 'board.db');
    // Simulate an interrupted initial import (tables created, 0 files, no export.git yet)
    fs.rmSync(storeDir, { recursive: true, force: true });
    const { openSqliteBoard, closeSqliteBoard } = await import('../src/lib/board-sqlite.ts');
    openSqliteBoard(teamRoot, dbPath, { create: true });
    closeSqliteBoard();
    const recoverEmpty = node([path.join(ROOT, 'src/cli/init.ts'), '--root', teamRoot, '--team', '--owner', 'alex'], teamEnv);
    assert.equal(recoverEmpty.status, 0, recoverEmpty.stdout + recoverEmpty.stderr);
    assert.ok(fs.existsSync(path.join(storeDir, 'export.git')), 'recovered interrupted empty DB by completing board-store import');
    // Simulate a lost/0-byte DB when export.git ALREADY exists -> refuses with recovery guidance
    fs.writeFileSync(dbPath, '');
    const refuseExport = node([path.join(ROOT, 'src/cli/init.ts'), '--root', teamRoot, '--team', '--owner', 'alex'], teamEnv);
    assert.notEqual(refuseExport.status, 0, 'refuses to clobber existing export.git history');
    assert.match(refuseExport.stderr, /export\.git/);

    // 4. bin/dask-merge-gate attaches origin-matched Bearer token and strips it on cross-origin DASKS_URL
    const http = await import('node:http');
    const sha40 = 'b'.repeat(40);
    const fakeBin = path.join(dir, 'fakebin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'gh'),
      `#!/bin/sh\necho '{"headRefOid":"${sha40}","headRefName":"human/demo.t-hello","title":"demo.t-hello: test","url":"https://github.com/o/r/pull/1"}'\n`,
      { mode: 0o755 },
    );
    let seenAuth = '';
    const okSrv = http.createServer((req, res) => {
      seenAuth = String(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const otherSrv = http.createServer((req, res) => {
      seenAuth = String(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => okSrv.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => otherSrv.listen(0, '127.0.0.1', resolve));
    try {
      const okUrl = `http://127.0.0.1:${(okSrv.address() as any).port}`;
      const otherUrl = `http://127.0.0.1:${(otherSrv.address() as any).port}`;
      const gateHome = path.join(dir, 'gate-home');
      fs.mkdirSync(gateHome, { recursive: true });
      fs.writeFileSync(path.join(gateHome, 'client.json'), JSON.stringify({ url: okUrl, machine: 'm1', token: 'tok_remote_ok' }), { mode: 0o600 });
      const hookInput = JSON.stringify({ tool_input: { command: 'gh pr merge 1' } });
      const runGate = (extraEnv: Record<string, string>) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn('python3', [path.join(ROOT, 'bin/dask-merge-gate')], {
          env: { ...clean, HOME: dir, DASKS_HOME: gateHome, PATH: `${fakeBin}:${clean.PATH || ''}`, ...extraEnv },
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code) => resolve({ code, stderr }));
        child.stdin.end(hookInput);
      });
      const rSame = await runGate({});
      assert.equal(rSame.code, 0, rSame.stderr);
      assert.equal(seenAuth, 'Bearer tok_remote_ok', 'dask-merge-gate sends Bearer token to matching origin');
      seenAuth = '';
      const rDiff = await runGate({ DASKS_URL: otherUrl });
      assert.equal(rDiff.code, 0, rDiff.stderr);
      assert.equal(seenAuth, '', 'dask-merge-gate never sends stored token to a different origin');
    } finally {
      await new Promise<void>((resolve) => okSrv.close(() => resolve()));
      await new Promise<void>((resolve) => otherSrv.close(() => resolve()));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
