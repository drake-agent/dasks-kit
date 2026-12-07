// How every client on this Mac reaches the board: the MCP server, the dasks/gb and dask CLIs, the merge gate and the
// runner. install.sh writes ~/.dasks/client.json (mode 600): {"url", "token", "machine"}. The environment wins
// (DASKS_URL, DASKS_TOKEN, DASKS_MACHINE), so a test or a second board can point a client elsewhere without editing it.
// bin/dask and bin/dask-merge-gate (Python) read the same file with the same rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export const DEFAULT_URL = 'http://127.0.0.1:4747';
const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;

const PROFILE_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** Walk up from `cwd` looking for a `.dasks-board` marker file (`profile=team` or `home=~/.dasks-team`). */
export function findBoardMarker(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 12; i++) {
    const f = path.join(dir, '.dasks-board');
    try {
      if (fs.existsSync(f) && fs.statSync(f).isFile()) {
        const text = fs.readFileSync(f, 'utf8');
        let profile = '', home = '';
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.replace(/#.*$/, '').trim();
          if (!line) continue;
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const k = line.slice(0, eq).trim().toLowerCase();
          const v = line.slice(eq + 1).trim();
          if (k === 'profile' && PROFILE_RE.test(v.toLowerCase())) profile = v.toLowerCase();
          if (k === 'home' && v) home = v;
        }
        if (home || profile) return { file: f, profile, home };
      }
    } catch { /* ignore unreadable dirs */ }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** The Dasks home folder: DASKS_HOME > DASKS_PROFILE (~/.dasks-<profile>) > repo .dasks-board marker > ~/.dasks. */
export function dasksHome(cwd) {
  if (process.env.DASKS_HOME) {
    const raw = process.env.DASKS_HOME;
    return raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  }
  const envProfile = String(process.env.DASKS_PROFILE || '').trim().toLowerCase();
  if (envProfile && PROFILE_RE.test(envProfile)) return path.join(os.homedir(), `.dasks-${envProfile}`);
  if (cwd !== false) {
    const m = findBoardMarker(typeof cwd === 'string' ? cwd : process.cwd());
    if (m?.home) return m.home.startsWith('~/') ? path.join(os.homedir(), m.home.slice(2)) : path.resolve(path.dirname(m.file), m.home);
    if (m?.profile) return path.join(os.homedir(), `.dasks-${m.profile}`);
  }
  return path.join(os.homedir(), '.dasks');
}

export function clientFile() {
  return path.join(dasksHome(), 'client.json');
}

/** The stored connection, {} when there is none or it is unreadable. */
export function readClient() {
  try {
    const j = JSON.parse(fs.readFileSync(clientFile(), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

/** The CA file that signed an https board's certificate ('' = the system's CAs only): DASKS_CA_FILE, else client.json
 *  `ca` (install.sh --ca-file). */
export function boardCa() {
  return String(process.env.DASKS_CA_FILE || readClient().ca || '');
}

let caTrusted = false;
/** Add boardCa() to this process's trusted CAs (fetch included), once. Every client gets the URL through boardUrl(),
 *  so it runs before the first request. */
export function trustBoardCa() {
  if (caTrusted) return;
  caTrusted = true;
  const file = boardCa();
  if (!file) return;
  let pem;
  try { pem = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`the board's CA file ${file} is unreadable (${e.code || e.message})`); }
  if (typeof tls.setDefaultCACertificates !== 'function') throw new Error('a board CA file (DASKS_CA_FILE / client.json ca) needs Node 22.19 or newer');
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), pem]);
}

/** Board base URL without a trailing slash (http:// on this Mac, https:// for a board with TLS).
 *  When a named profile (DASKS_PROFILE or .dasks-board) is active without DASKS_URL or client.json, refuse to fall
 *  back silently to the personal board on :4747. */
export function boardUrl() {
  trustBoardCa();
  const explicit = process.env.DASKS_URL || readClient().url;
  if (!explicit) {
    const resolvedHome = path.resolve(dasksHome());
    const defaultHome = path.resolve(path.join(os.homedir(), '.dasks'));
    if (resolvedHome !== defaultHome) {
      throw new Error(`no board URL configured in ${clientFile()} (refusing to fall back to personal board ${DEFAULT_URL})`);
    }
  }
  const u = explicit || DEFAULT_URL;
  return String(u).replace(/\/+$/, '');
}

/** The agent token for writes ('' = none). A malformed value throws without quoting it: Node's header error would. */
export function boardToken(actor = process.env.DASKS_ACTOR) {
  if (process.env.DASKS_TOKEN !== undefined) {
    const t = String(process.env.DASKS_TOKEN).trim();
    if (t && !TOKEN_RE.test(t)) throw new Error('the Dasks token (DASKS_TOKEN or ~/.dasks/client.json) is malformed; its value is not shown');
    return t;
  }
  const c = readClient();
  const a = String(actor || '').trim();
  const mapped = a && c.tokens && typeof c.tokens === 'object' ? c.tokens[a] : undefined;
  const t = String(mapped ?? c.token ?? '').trim();
  if (t && !TOKEN_RE.test(t)) throw new Error('the Dasks token (DASKS_TOKEN or ~/.dasks/client.json) is malformed; its value is not shown');
  return t;
}

/** {Authorization: Bearer …} or {} when there is no token.
 *  @returns {Record<string, string>} */
export function authHeader(token = boardToken()) {
  const t = String(token ?? '').trim();
  if (!t) return {};
  if (!TOKEN_RE.test(t)) throw new Error('the Dasks token is malformed; its value is not shown');
  return { Authorization: `Bearer ${t}` };
}

/** This Mac's short name in actor names (claude-code@<machine>, runner@<machine>): DASKS_MACHINE, the stored name, else
 *  the host name (lowercase letters, digits and -, at most 16 so every actor name fits in 40 characters). */
export function machineName() {
  const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16);
  return clean(process.env.DASKS_MACHINE) || clean(readClient().machine) || clean(os.hostname().split('.')[0]) || 'local';
}

/** The run header an agent sends on its own card writes (docs/api.md "Run fencing"): {'X-Dasks-Run': DASKS_RUN_ID} for a
 *  write (not GET) to /api/tasks/<DASKS_RUN_CARD> or anything under it, else {}. A write to any other card names no run,
 *  so an agent's note on another card is never fenced by its own run. Both variables come from the runner.
 *  @returns {Record<string, string>} */
export function runHeader(method, path, env = process.env) {
  const run = String(env.DASKS_RUN_ID ?? '').trim(), card = String(env.DASKS_RUN_CARD ?? '').trim();
  if (!run || !card || String(method).toUpperCase() === 'GET') return {};
  const m = /^\/api\/tasks\/([^/?#]+)(?:[/?#]|$)/.exec(String(path));
  let id = '';
  try { id = m ? decodeURIComponent(m[1]) : ''; } catch { return {}; }
  return id === card ? { 'X-Dasks-Run': run } : {};
}
