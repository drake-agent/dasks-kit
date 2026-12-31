// Shared e2e harness for test/runner*.test.ts (split so the runner e2e suite runs in parallel across processes and CI shards).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { task, tempRepo } from './helpers.ts';
import { unusedPort, until } from './state-support.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');

// ---------- end to end: temp board, temp repo + bare remote, fake agents ----------

const FAKE_AGENT = `#!/bin/bash
# fake claude / codex: records its args; FAKE_AGENT picks the build behaviour, FAKE_REVIEW the review
me=$(basename "$0")
printf '%s\\n' "$*" >> "$FAKE_DIR/$me.args"
prompt="\${@: -1}"
case "$prompt" in
  *"cross-model reviewer"*)
    pass2=; case "$prompt" in *"Pass 2 of 2"*) pass2=1 ;; esac
    finding() { echo "- R1 [P1] [repro] src/a/built.txt:1 says hi. Expected: hello"; echo "  repro: cat src/a/built.txt -> hi"; echo "VERDICT: changes"; }
    case "\${FAKE_REVIEW:-clean}" in
      p1) if [ -n "$pass2" ]; then echo "R1 resolved"; echo "- R2 [P3] src/a/built.txt:1 no newline policy"; echo "VERDICT: clean"; else finding; fi ;;
      stuck) finding ;;
      huge) printf '한%.0s' {1..100000}; echo; echo "VERDICT: clean" ;;
      wide) for i in 1 2 3 4; do echo "- R$i [P1] [money] src/a/built.txt:$i $(printf '금액을두번청구한다 %.0s' {1..60})"; done; echo "VERDICT: changes" ;;
      security) echo "- R1 [P2] [security] src/a/built.txt:1 prints a token. Expected: redacted"; echo "VERDICT: changes" ;;
      followup) echo "- R1 [P0] src/a/built.txt:1 might be wrong, not shown"; echo "VERDICT: clean" ;;
      dies2) if [ -n "$pass2" ]; then exit 1; else finding; fi ;;
      *) echo "- [P3] fine"; echo "VERDICT: clean" ;;
    esac
    exit 0 ;;
  *"review of "*"found these blocking"*)
    echo hello > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "fix" && echo "RESULT: fixed"
    exit 0 ;;
  *"ended without a RESULT line"*)
    mkdir -p src/a && echo hi > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: add built.txt" && echo "RESULT: built after a nudge"
    exit 0 ;;
esac
[ -f "$FAKE_DIR/mode" ] && FAKE_AGENT=$(cat "$FAKE_DIR/mode")
case "\${FAKE_AGENT:-success}" in
  success) mkdir -p src/a && echo hi > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: add built.txt" && echo "RESULT: built src/a/built.txt" ;;
  leftover) mkdir -p src/a && echo hi > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: add built.txt" && echo later > notes.txt && echo "RESULT: built src/a/built.txt $(printf 'and more %.0s' {1..24})" ;;
  nocommit) echo "thinking"; echo "RESULT: stopped the spec does not say which file" ;;
  skip) echo "RESULT: skipped the change is already on main" ;;
  humanstep) mkdir -p src/a && echo hi > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: add built.txt"
    echo "HUMAN-STEP: Sign the release build -- needs your certificate"; echo "HUMAN-STEP: Buy the domain -- costs money"; echo "RESULT: built src/a/built.txt" ;;
  humanonly) echo "HUMAN-STEP: Sign the release build -- needs your certificate"; echo "RESULT: stopped needs the human: Sign the release build" ;;
  stall) echo "waiting on a background job" ;;
  hang) sleep 300 & echo $! > "$FAKE_DIR/grandchild.pid"; wait ;;
  ratelimit) echo "API Error: 429 rate_limit_error: you have hit your usage limit" >&2; exit 1 ;;
  crash) mkdir -p src/a && echo half > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: half" && exit 3 ;;
  slowclaim) sleep 300 ;;
  fencehang) printf '%s %s\\n' "$DASKS_RUN_ID" "$DASKS_RUN_CARD" > "$FAKE_DIR/run.env"; sleep 300 & wait ;;
  dirty) mkdir -p src/a && echo half > src/a/half.txt && echo 'KEY=1' > .env && exit 3 ;;
  dirtyhang) mkdir -p src/a && echo half > src/a/half.txt && echo 'KEY=1' > .env; sleep 300 & wait ;;
  dirtybroken) mkdir -p src/a && echo half > src/a/half.txt && git remote set-url origin /nonexistent/remote.git && exit 3 ;;
  resume) git log --format=%s > "$FAKE_DIR/resume.log"; ls src/a > "$FAKE_DIR/resume.files"; echo done > src/a/built.txt && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm "card: finish" && echo "RESULT: built on the saved work" ;;
esac
`;
const FAKE_GH = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_DIR/gh.args"
case "$1 $2" in
  "pr view") case "$*" in *state,comments*) echo "{\\"state\\":\\"$(cat "$FAKE_DIR/prstate" 2>/dev/null || echo OPEN)\\",\\"comments\\":[]}"; exit 0 ;; *headRepositoryOwner*) exec node "$FAKE_DIR/prs.mjs" "$@" ;; esac
    exit 1 ;;
  "pr ready") [ -z "\${FAKE_UNDO_FAIL:-}" ] && exec node "$FAKE_DIR/prs.mjs" "$@" ;;
  "pr edit"|"pr create") exec node "$FAKE_DIR/prs.mjs" "$@" ;;
  "pr comment") exit 0 ;;
  "pr close") echo CLOSED > "$FAKE_DIR/prstate" ;;
  "pr list") case "$*" in *--head*) exec node "$FAKE_DIR/prs.mjs" "$@" ;; esac
    case "\${FAKE_PRS:-0}" in fail) echo "HTTP 401: Bad credentials" >&2; exit 1 ;; *) echo "\${FAKE_PRS:-0}" ;; esac ;;
  *) exit 1 ;;
esac
`;
/** The PRs of the fake GitHub, kept in prs.json as gh lists them. As GitHub does, it refuses a second open PR of one head and base.
 *  `ghfault` holds what goes wrong, a line `<verb> <what>` for each call: `kill` ends the runner (kill -9) before the call does anything,
 *  `killed` right after it did, `lost` does it and answers with an error, `down` only answers with one;
 *  `gone` does it, and from then on nothing answers; `empty` (list) shows no PR yet; `refused` (create) is GitHub's own no. */
const FAKE_PRS_STORE = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.FAKE_DIR, file = path.join(dir, 'prs.json'), args = process.argv.slice(2), verb = args[1];
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? '' : args[i + 1]; };
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim(); } catch { return ''; } };
const fault = read('ghfault').split('\\n').find((l) => l.startsWith(verb + ' '))?.split(' ')[1] ?? '';
const die = () => { fs.rmSync(path.join(dir, 'ghfault')); process.kill(Number(fs.readFileSync(path.join(process.env.HOME, '.dasks/runner/lock'), 'utf8')), 'SIGKILL'); };
const fail = (why) => { console.error(why); process.exit(1); };
if (fault === 'down') fail('error connecting to api.github.com');
if (fault === 'kill') { die(); process.exit(1); }
if (fault === 'refused') fail('pull request create failed: GraphQL: No commits between main and ' + opt('--head') + ' (createPullRequest)');
if (['list', 'create'].includes(verb) && opt('--repo') !== 'github.com/example/proj') fail('asked for the wrong repo: ' + opt('--repo'));
const here = { headRepository: { name: 'proj' }, headRepositoryOwner: { login: 'example' } };
const earlier = process.env.FAKE_PR_OPEN ? [{ url: 'https://github.com/example/proj/pull/7', state: process.env.FAKE_PR_STATE || 'OPEN', isDraft: false, body: 'From the last attempt\\n\\nCard: beta.t-build (Dasks)\\nReview: clean.', baseRefName: 'main', headRefName: 'dasks/beta.t-build', ...here }] : [];
const old = { headRefOid: '0'.repeat(40), createdAt: '2026-01-01T00:00:00Z' };
const prs = (read('prs.json') ? JSON.parse(read('prs.json')) : earlier).map((x) => ({ ...old, ...x }));
const pr = prs.find((x) => x.url === args[2]);
let answer = '';
if (verb === 'list') answer = JSON.stringify(prs.filter((x) => x.headRefName === opt('--head') && (opt('--state') === 'all' || x.state === 'OPEN')));
if (verb === 'list' && fault === 'empty') answer = '[]';
if (verb === 'view') answer = JSON.stringify(pr);
if (verb === 'ready') pr.isDraft = args.includes('--undo');
if (verb === 'edit') pr.body = opt('--body');
if (verb === 'create') {
  const there = prs.find((x) => x.state === 'OPEN' && x.url.includes('/example/proj/') && x.headRepositoryOwner?.login === 'example' && x.headRefName === opt('--head') && x.baseRefName === opt('--base'));
  if (there) fail('a pull request for branch "' + opt('--head') + '" into branch "' + opt('--base') + '" already exists:\\n' + there.url);
  const url = 'https://github.com/example/proj/pull/' + (7 + prs.length);
  prs.push({ url, state: 'OPEN', isDraft: args.includes('--draft'), body: opt('--body'), baseRefName: opt('--base'), headRefName: opt('--head'), ...here,
    headRefOid: execFileSync('git', ['ls-remote', 'origin', 'refs/heads/' + opt('--head')], { encoding: 'utf8' }).split('\\t')[0], createdAt: new Date().toISOString().replace(/\\.\\d+/, '') });
  answer = 'Creating draft pull request\\n' + url;
}
if (!['list', 'view'].includes(verb)) fs.writeFileSync(file, JSON.stringify(prs, null, 1));
if (fault === 'killed') die();
if (fault === 'gone') fs.writeFileSync(path.join(dir, 'ghfault'), 'list down\\ncreate down');
if (fault === 'lost' || fault === 'gone') fail('unexpected EOF');
if (answer) console.log(answer);
`;

/** origin has a GitHub URL, as a project of the runner has; git goes to the bare repo here for it. */
export function originOnGitHub(proj: string, bare: string): void {
  const url = 'https://github.com/example/proj.git';
  for (const args of [['remote', 'set-url', 'origin', url], ['config', `url.${bare}.insteadOf`, url]]) execFileSync('git', args, { cwd: proj });
}

let cachedWorldRepos: { dir: string; mainBefore: string } | null = null;
function baseWorldRepos(): { dir: string; mainBefore: string } {
  if (cachedWorldRepos && fs.existsSync(cachedWorldRepos.dir)) return cachedWorldRepos;
  const tpl = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-runner-tpl-'));
  const bare = path.join(tpl, 'remote.git'), proj = path.join(tpl, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, HOME: tpl } });
  g(tpl, 'init', '-q', '--bare', '-b', 'main', bare);
  g(proj, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(proj, 'README.md'), '# proj\n');
  g(proj, 'add', '-A'); g(proj, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  g(proj, 'remote', 'add', 'origin', bare); g(proj, 'push', '-q', '-u', 'origin', 'main');
  const mainBefore = g(bare, 'rev-parse', 'main').trim();
  cachedWorldRepos = { dir: tpl, mainBefore };
  process.once('exit', () => { try { fs.rmSync(tpl, { recursive: true, force: true }); } catch { /* best effort */ } });
  return cachedWorldRepos;
}

export async function world(env: Record<string, string> = {}) {
  const tpl = baseWorldRepos();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-runner-'));
  fs.cpSync(tpl.dir, tmp, { recursive: true });
  const home = path.join(tmp, 'home'), fake = path.join(tmp, 'fake'), bare = path.join(tmp, 'remote.git'), proj = path.join(tmp, 'proj');
  for (const d of [home, fake]) fs.mkdirSync(d, { recursive: true });
  const projCfg = path.join(proj, '.git', 'config');
  fs.writeFileSync(projCfg, fs.readFileSync(projCfg, 'utf8').replaceAll(tpl.dir, tmp));
  originOnGitHub(proj, bare);
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, HOME: home } });
  const mainBefore = tpl.mainBefore;
  for (const t of ['claude', 'codex']) fs.writeFileSync(path.join(fake, t), FAKE_AGENT, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'prs.mjs'), FAKE_PRS_STORE);
  if (env.NO_GITLEAKS !== '1') fs.writeFileSync(path.join(fake, 'gitleaks'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$FAKE_DIR/gitleaks.args"\n[ -x "$FAKE_DIR/onscan" ] && "$FAKE_DIR/onscan"\n[ -f "$FAKE_DIR/leak" ] && exit 1\n[ -f "$FAKE_DIR/noscan" ] && { echo "ERR [git] fatal: bad revision" >&2; echo "INF 0 commits scanned." >&2; exit 0; }\necho "INF 1 commits scanned." >&2\nexit 0\n', { mode: 0o755 });

  const card = 'beta.t-build';
  const board = tempRepo([task({ id: card, title: 'Build me', lane: 'claude', priority: 'p1', spec_state: 'ready', body: 'touches: src/a\n\n## Context\nAdd src/a/built.txt.\n' } as any)]);
  if (env.VERSION_TARGET) fs.appendFileSync(path.join(board.root, 'data/goals/beta.yaml'), `version_target: ${env.VERSION_TARGET}\n`);
  const port = await unusedPort();
  fs.writeFileSync(path.join(board.root, 'config.json'), JSON.stringify({
    server: { hosts: ['127.0.0.1'], port }, projects: [{ id: 'beta', name: 'Beta', repo: proj }],
    runner: { enabled: true, ...(/hang$/.test(env.FAKE_AGENT ?? '') ? { timeout_min: 0.1, max_min: 0.1 } : { timeout_min: 1, max_min: 1 }), idle_min: 0, backoff_min: 60 },
  }, null, 2));
  execFileSync('git', ['-C', board.root, 'add', '-A']); execFileSync('git', ['-C', board.root, 'commit', '-qm', 'config']);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DASKS?_|CLAUDE|CODEX)/.test(k)));
  const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/server.ts')], { env: { ...clean, HOME: home, DASKS_ROOT: board.root, DASKS_GATES: 'enforce' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let srvLog = ''; srv.stdout!.on('data', (d) => { srvLog += d; }); srv.stderr!.on('data', (d) => { srvLog += d; });
  const url = `http://127.0.0.1:${port}`;
  try { await until(async () => (await fetch(url + '/api/health')).ok, 15000); } catch (e) { srv.kill(); throw new Error(`board did not start: ${srvLog}`); }
  // Auth is on by default: the runner uses the stored connection, as install.sh writes it.
  const token = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'bin/dasks-tokens.ts'), 'issue', '*'], { env: { ...clean, HOME: home, DASKS_ROOT: board.root }, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(home, '.dasks/client.json'), JSON.stringify({ url, token, machine: 'testbox' }), { mode: 0o600 });
  const fastGit = process.env.DASKS_FAST_GIT_BIN ? `${process.env.DASKS_FAST_GIT_BIN}:` : '';
  const runEnv = { ...clean, HOME: home, PATH: `${fake}:${fastGit}${path.dirname(process.execPath)}:/usr/bin:/bin`, DASKS_ROOT: board.root, DASKS_RUNNER_TICK_MS: '200', FAKE_DIR: fake, ...env };
  const runner = (...args: string[]) => new Promise<{ status: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), ...args], { env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout!.on('data', (d) => { out += d; }); p.stderr!.on('data', (d) => { out += d; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 90_000);
    p.on('exit', (status) => { clearTimeout(kill); resolve({ status, out }); });
  });
  const get = async (id = card) => (await fetch(`${url}/api/tasks/${id}`)).json();
  const read = (f: string) => { try { return fs.readFileSync(path.join(fake, f), 'utf8'); } catch { return ''; } };
  const runnerProc = (...args: string[]) => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli/runner.ts'), ...args], { env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(home, '.dasks/runner/state.json'), 'utf8')); } catch { return null; } };
  return {
    card, tmp, fake, home, proj, bare, mainBefore, root: board.root, runner, runnerProc, state, url, token, get, read, g,
    config: (fn: (c: any) => void) => { const f = path.join(board.root, 'config.json'); const c = JSON.parse(fs.readFileSync(f, 'utf8')); fn(c); fs.writeFileSync(f, JSON.stringify(c)); },
    stop: async () => { const done = new Promise((r) => srv.once('exit', r)); srv.kill(); await done; board.cleanup(); fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}
