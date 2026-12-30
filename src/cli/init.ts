// dasks-init: create a fresh board data repo (install.sh runs it). Never overwrites: a root that already holds a board
// (data/northstar.yaml) is left alone, except that an explicit --port updates config.json's server.port; any other
// non-empty folder is refused. The board is built and committed in a temp folder next to the root, then moved in.
//   node src/cli/init.ts --root ~/.dasks/data [--port 4747] [--team [--owner alex] [--owner-login alex@acme.com] [--tailscale-host board.tailnet.ts.net]]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { serializeTask } from '../lib/write.ts';
import { loadBoard } from '../lib/load.ts';
import { check, formatIssues } from '../lib/check.ts';
import { loadConfig, storeDbPath } from '../lib/config.ts';
import { closeSqliteBoard, fileCount, openSqliteBoard } from '../lib/board-sqlite.ts';
import { schemaContent, SCHEMA_REL, SCHEMA_VERSION } from '../lib/migrate.ts';
import { FQDN_RE, MEMBER_RE } from '../lib/team.ts';
import { codeOf, messageOf, outputOf } from '../lib/unknown.ts';

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const hasFlag = (k: string) => process.argv.includes(k);
const root = arg('--root');
const portArg = arg('--port');
const teamMode = hasFlag('--team');
const ownerArg = arg('--owner');
const ownerLogin = (arg('--owner-login') ?? '').trim();
const tailscaleHost = (arg('--tailscale-host') ?? '').trim();
if (!root) {
  console.error('usage: node src/cli/init.ts --root DIR [--port N] [--team [--owner HANDLE] [--owner-login EMAIL] [--tailscale-host FQDN]]');
  process.exit(2);
}
const port = portArg === undefined ? (teamMode ? 4748 : 4747) : Number(portArg);
if (!Number.isInteger(port) || port < 1024 || port > 65535) { console.error('--port must be 1024-65535'); process.exit(2); }

function defaultOwner(): string {
  const raw = String(process.env.USER || process.env.LOGNAME || 'admin').toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return MEMBER_RE.test(raw) ? raw : 'admin';
}
const owner = teamMode ? (ownerArg ? ownerArg.trim().toLowerCase() : defaultOwner()) : 'user';
if (teamMode && !MEMBER_RE.test(owner)) {
  console.error(`--owner "${owner}" must match ${MEMBER_RE} (lowercase letters, digits, . _ -)`);
  process.exit(2);
}
if (teamMode && tailscaleHost && !FQDN_RE.test(tailscaleHost)) {
  console.error(`--tailscale-host "${tailscaleHost}" must be a valid FQDN (e.g. dasks.tailnet.ts.net)`);
  process.exit(2);
}
if (teamMode && tailscaleHost && !ownerLogin) {
  console.error('--owner-login is required when --tailscale-host is set (e.g. --owner-login alex@acme.com)');
  process.exit(2);
}
if (teamMode && ownerLogin && !/^[^@\s]+@[^@\s]+$/.test(ownerLogin)) {
  console.error(`--owner-login "${ownerLogin}" must be a full Tailscale login email (e.g. alex@acme.com)`);
  process.exit(2);
}

const KIT_ROOT = path.resolve(import.meta.dirname, '../..');
const ensureSqliteImported = (boardRoot: string) => {
  const cfg = loadConfig(boardRoot);
  if (cfg.store.mode !== 'sqlite') return;
  const dbPath = storeDbPath(cfg);
  const storeDir = path.dirname(path.resolve(dbPath));
  const exportDir = path.join(storeDir, 'export.git');
  if (fs.existsSync(dbPath)) { // not-board: check sqlite db integrity & completeness
    let complete = false;
    let emptyIncomplete = false;
    try {
      openSqliteBoard(boardRoot, dbPath, { create: false });
      complete = fileCount() > 0;
    } catch (e) {
      const code = String(codeOf(e) || '');
      const zeroByte = (() => { try { return fs.statSync(dbPath).size === 0; } catch { return false; } })(); // not-board: sqlite store file
      // Recover only when the DB is 0-byte or an interrupted initial import (empty/unimported board tables), never another board's DB.
      if (zeroByte || code === 'DASKS_STORE_EMPTY' || code === 'DASKS_STORE_UNIMPORTED') emptyIncomplete = true;
      else throw e;
    } finally { closeSqliteBoard(); }
    if (complete) return;
    if (emptyIncomplete || !complete) {
      if (fs.existsSync(exportDir)) { // not-board: sqlite export repo
        console.error(
          `init: ${dbPath} is empty or incomplete, but ${exportDir} already exists.\n`
          + `Refusing to overwrite existing board history with stale working-tree files.\n`
          + `Restore from a snapshot in ${path.join(storeDir, 'backups')} (node bin/board-store.ts restore --root ${boardRoot} --from <backup.db>),\n`
          + `or merge ${exportDir} back into ${boardRoot} and re-import into a fresh store directory (see docs/storage.md).`,
        );
        process.exit(1);
      }
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(dbPath + suffix, { force: true }); } catch { /* best effort */ } // not-board: sqlite store file
      }
    }
  }
  try {
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(KIT_ROOT, 'bin/board-store.ts'), 'import', '--root', boardRoot], { stdio: 'pipe' });
  } catch (e) {
    const detail = outputOf(e);
    console.error(`init: failed to initialize SQLite store at ${dbPath}: ${detail}`);
    process.exit(1);
  }
};

const cfgFile = path.join(root, 'config.json');
if (fs.existsSync(path.join(root, 'data', 'northstar.yaml'))) { // not-board: init builds a new git board
  const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {}; // not-board: init builds a new git board
  if (teamMode && cfg.team?.mode !== 'team') {
    console.error(`init: ${root} is an existing personal board (team.mode is not "team"); refusing to apply --team. Use a separate profile (e.g. ./install.sh --team or --profile team).`);
    process.exit(1);
  }
  const updates: string[] = [];
  if (portArg !== undefined && cfg.server?.port !== port) {
    cfg.server = { ...(cfg.server ?? {}), port };
    updates.push(`server.port=${port}`);
  }
  if (teamMode && cfg.team && typeof cfg.team === 'object') {
    if (tailscaleHost && cfg.team.tailscale_host !== tailscaleHost) {
      cfg.team.tailscale_host = tailscaleHost;
      updates.push(`team.tailscale_host=${tailscaleHost}`);
    }
    const targetOwner = (ownerArg ? ownerArg.trim().toLowerCase() : (Array.isArray(cfg.team.owners) && cfg.team.owners[0]) || owner);
    if (ownerLogin) {
      cfg.team.members = { ...(cfg.team.members ?? {}) };
      const cur = cfg.team.members[targetOwner] ?? { name: targetOwner.charAt(0).toUpperCase() + targetOwner.slice(1) };
      if (cur.login !== ownerLogin) {
        cfg.team.members[targetOwner] = { ...cur, login: ownerLogin };
        updates.push(`team.members.${targetOwner}.login=${ownerLogin}`);
      }
    }
  }
  if (updates.length) {
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n'); // not-board: init updates config fields only
    console.log(`board exists at ${root}; updated ${updates.join(', ')}`);
  } else {
    console.log(`board exists at ${root}; left as it is`);
  }
  ensureSqliteImported(root);
  process.exit(0);
}
if (fs.existsSync(root) && (!fs.statSync(root).isDirectory() || fs.readdirSync(root).length)) { // not-board: init builds a new git board
  console.error(`init: ${root} exists and is not a Dasks board (no data/northstar.yaml); nothing changed. Pick an empty or new folder.`);
  process.exit(1);
}
const build = `${root.replace(/\/+$/, '')}.init-${process.pid}`;
fs.rmSync(build, { recursive: true, force: true }); // not-board: init builds a new git board

const now = new Date();
const pad = (n: number) => String(n).padStart(2, '0');
const off = -now.getTimezoneOffset();
const iso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
const ownerDisplay = owner.charAt(0).toUpperCase() + owner.slice(1);
const cfgObj: Record<string, unknown> = {
  server: { hosts: ['127.0.0.1'], port },
  projects: [{ id: 'demo', name: 'Demo', ...(teamMode ? { owner } : {}) }],
  lanes: [],
};
if (teamMode) {
  cfgObj.store = { mode: 'sqlite' };
  cfgObj.auth = { mode: 'enforce', store: 'user' };
  cfgObj.team = {
    mode: 'team',
    owners: [owner],
    members: {
      [owner]: { ...(ownerLogin ? { login: ownerLogin } : {}), name: ownerDisplay },
    },
    tailscale_host: tailscaleHost,
    tailscale_socket: '',
    max_proposed_per_member: 3,
  };
}
const files: Record<string, string> = {
  'config.json': JSON.stringify(cfgObj, null, 2) + '\n',
  '.gitignore': 'run/\n',
  'data/northstar.yaml': YAML.stringify({ id: 'north', title: 'Our north star (edit me)', why: 'Why all of this work matters, in one line.', horizon: 'This year' }),
  'data/goals/demo.yaml': YAML.stringify({
    id: 'demo', parent: 'north', title: 'Demo', why: 'A sample project to try the board. Rename it or add your own in config.json.', owner,
    ...(teamMode ? { lifecycle: 'official' } : {}),
    milestones: [{ id: 'demo.m1', title: 'First steps', done_criteria: ['The first card is done'], due: '', status: 'active' }],
  }),
  'data/links.yaml': '[]\n',
  [SCHEMA_REL]: schemaContent(SCHEMA_VERSION),
  'data/tasks/demo/t-hello.md': serializeTask({
    id: 'demo.t-hello', title: 'Try the board: claim this card and finish it', goal: 'demo', milestone: 'demo.m1', owner, lane: 'none',
    kind: 'impl', status: 'todo', priority: 'p2', pr_summary: '', result: '', needs_user: '', approvals: 'none', created: iso, updated: iso, started_by: 'user',
    body: teamMode
      ? '\n## About\nA sample card for your team board. Click "Agent tokens" -> "Copy prompt", paste into Claude Code or Codex, and watch your agent pick up and finish this card.\n\n## Done criteria\n- The card has a message and is done.\n'
      : '\n## About\nA sample card. Ask an agent: "claim demo.t-hello on Dasks, say hello in a card message, then finish it".\n\n## Done criteria\n- The card has a message and is done.\n',
  }),
};
try {
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(build, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true }); // not-board: init builds a new git board
    fs.writeFileSync(f, content); // not-board: init builds a new git board
  }
  loadConfig(build);
  const r = check(loadBoard(build));
  if (r.errors.length) throw new Error(formatIssues(r));
  const git = (...a: string[]) => execFileSync('git', ['-C', build, ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  // The board commits as itself; the user's global git identity is not needed (or changed).
  git('config', 'user.name', 'Dasks board'); git('config', 'user.email', 'board@dasks.invalid');
  git('add', '--', ...Object.keys(files)); git('commit', '-qm', 'dasks: new board');
  if (fs.existsSync(root)) fs.rmdirSync(root); // not-board: init builds a new git board
  fs.mkdirSync(path.dirname(root), { recursive: true }); // not-board: init builds a new git board
  fs.renameSync(build, root); // not-board: init builds a new git board
  if (teamMode) ensureSqliteImported(root);
} catch (e) {
  fs.rmSync(build, { recursive: true, force: true }); // not-board: init builds a new git board
  console.error(`init: ${messageOf(e)}`);
  process.exit(1);
}
console.log(teamMode
  ? `team board created at ${root} (owner: ${owner}, store: sqlite, project demo, one example card)`
  : `board created at ${root} (project demo, one example card)`);
