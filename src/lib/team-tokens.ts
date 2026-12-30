// Self-service per-member agent tokens for team mode: <root>/run/team-tokens.db (SQLite WAL, mode 0600).
// Kept outside data/ and separate from root-owned agent-tokens.json so teammates can mint and revoke tokens for
// their own agents (`claude--alex`, displayed as "claude via alex") without sudo, while never granting human
// approval rights or cross-member impersonation.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { sameBytes } from './same-bytes.ts';
import { displayActor, formatAgentActor, MEMBER_RE } from './team.ts';
import { HttpError } from './write.ts';
import { messageOf } from './unknown.ts';
import { type Row, stored } from './runtime-db.ts';

const sqliteModule = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const TEAM_TOKEN_RE = /^dsk_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;
const LABEL_RE = /^[a-z0-9]{1,8}$/;
const SCOPE_VALUES = new Set(['read', 'write', 'delegate']);

export interface TeamTokenRecord {
  id: string;
  owner_member: string;
  agent_name: string;
  actor: string;
  display_actor: string;
  scopes: string[];
  card_scope: string;
  project_scope: string;
  note: string;
  created: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface IssuedTeamToken {
  record: TeamTokenRecord;
  token: string;
}

export type TeamTokenCheck =
  | { ok: true; id: string; actor: string; ownerMember: string; agentName: string; scopes: string[]; cardScope: string; projectScope: string; expiresMs: number | null }
  | { ok: false; reason: 'no-token' | 'bad-token' | 'revoked' | 'expired' | 'mismatch' | 'scope-denied' };

const SCHEMA = `
PRAGMA busy_timeout = 15000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS team_tokens (
  id TEXT PRIMARY KEY,
  owner_member TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  actor TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'write',
  card_scope TEXT NOT NULL DEFAULT '',
  project_scope TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER,
  revoked_ms INTEGER,
  last_used_ms INTEGER
);
CREATE INDEX IF NOT EXISTS team_tokens_owner ON team_tokens (owner_member);
`;

const dbs = new Map<string, DatabaseSync>();

function dbPath(root: string): string {
  return path.join(root, 'run', 'team-tokens.db');
}

function openDb(root: string, create: boolean): DatabaseSync | null {
  const file = dbPath(root);
  const existing = dbs.get(file);
  if (existing) {
    if (fs.existsSync(file)) return existing;
    try { existing.close(); } catch { /* ignore */ }
    dbs.delete(file);
  }
  if (!create && !fs.existsSync(file)) return null;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync: Db } = sqliteModule();
  const db = new Db(file);
  db.exec(SCHEMA);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  dbs.set(file, db);
  return db;
}

export function closeTeamTokensDb(root?: string): void {
  if (root) {
    const file = dbPath(root);
    const db = dbs.get(file);
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      dbs.delete(file);
    }
    return;
  }
  for (const [k, db] of dbs) {
    try { db.close(); } catch { /* ignore */ }
    dbs.delete(k);
  }
}

function sha256Hex(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function toRecord(row: Row): TeamTokenRecord {
  return {
    id: String(row.id),
    owner_member: String(row.owner_member),
    agent_name: String(row.agent_name),
    actor: String(row.actor),
    display_actor: displayActor(String(row.actor)),
    scopes: String(row.scopes || 'write').split(',').filter(Boolean),
    card_scope: String(row.card_scope || ''),
    project_scope: String(row.project_scope || ''),
    note: String(row.note || ''),
    created: new Date(Number(row.created_ms)).toISOString(),
    expires_at: row.expires_ms ? new Date(Number(row.expires_ms)).toISOString() : null,
    revoked_at: row.revoked_ms ? new Date(Number(row.revoked_ms)).toISOString() : null,
    last_used_at: row.last_used_ms ? new Date(Number(row.last_used_ms)).toISOString() : null,
  };
}

export interface IssueTeamTokenInput {
  ownerMember: string;
  agentName: string;
  scopes?: string[];
  cardScope?: string;
  projectScope?: string;
  ttlSec?: number;
  note?: string;
}

export function issueTeamToken(root: string, input: IssueTeamTokenInput, nowMs = Date.now()): IssuedTeamToken {
  const ownerMember = String(input.ownerMember || '').trim().toLowerCase();
  if (!MEMBER_RE.test(ownerMember) || ownerMember === 'user') throw new HttpError(400, 'invalid owner member handle');
  let actor: string;
  try { actor = formatAgentActor(input.agentName, ownerMember); } catch (e) { throw new HttpError(400, messageOf(e)); }
  const agentName = String(input.agentName || '').trim().toLowerCase();
  const scopes = (input.scopes && input.scopes.length ? input.scopes : ['read', 'write']).map((s) => String(s).trim());
  for (const s of scopes) {
    if (!SCOPE_VALUES.has(s)) throw new HttpError(400, `unknown token scope "${s}" (allowed: read, write, delegate)`);
  }
  const cardScope = String(input.cardScope || '').trim();
  const projectScope = String(input.projectScope || '').trim();
  if (cardScope && !/^[a-z][a-z0-9]{0,23}\.t-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cardScope)) throw new HttpError(400, 'invalid card_scope');
  if (projectScope && !/^[a-z][a-z0-9]{0,23}$/.test(projectScope)) throw new HttpError(400, 'invalid project_scope');
  let expiresMs: number | null = null;
  if (input.ttlSec !== undefined && input.ttlSec !== null) {
    if (!Number.isInteger(input.ttlSec) || input.ttlSec < 60 || input.ttlSec > 365 * 86400) {
      throw new HttpError(400, 'ttl_sec must be an integer between 60 and 31536000');
    }
    expiresMs = nowMs + input.ttlSec * 1000;
  }
  const note = String(input.note || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const id = randomBytes(4).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const hash = sha256Hex(secret);

  const db = openDb(root, true)!;
  db.prepare(
    `INSERT INTO team_tokens (id, owner_member, agent_name, actor, sha256, scopes, card_scope, project_scope, note, created_ms, expires_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, ownerMember, agentName, actor, hash, scopes.join(','), cardScope, projectScope, note, nowMs, expiresMs);

  const row = db.prepare('SELECT * FROM team_tokens WHERE id = ?').get(id);
  return { record: toRecord(stored(row)), token: `dsk_${id}_${secret}` };
}

export function listTeamTokens(root: string, ownerMember?: string): TeamTokenRecord[] {
  const db = openDb(root, false);
  if (!db) return [];
  const rows = ownerMember
    ? db.prepare('SELECT * FROM team_tokens WHERE owner_member = ? ORDER BY created_ms DESC').all(ownerMember)
    : db.prepare('SELECT * FROM team_tokens ORDER BY created_ms DESC').all();
  return rows.map(toRecord);
}

export function revokeTeamToken(root: string, id: string, callerMember: string, callerIsOwner: boolean, nowMs = Date.now()): TeamTokenRecord {
  const db = openDb(root, false);
  if (!db) throw new HttpError(404, `token "${id}" not found`);
  const row = db.prepare('SELECT * FROM team_tokens WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, `token "${id}" not found`);
  if (!callerIsOwner && row.owner_member !== callerMember) {
    throw new HttpError(403, 'you may only revoke your own agent tokens');
  }
  if (!row.revoked_ms) {
    db.prepare('UPDATE team_tokens SET revoked_ms = ? WHERE id = ?').run(nowMs, id);
  }
  return toRecord(stored(db.prepare('SELECT * FROM team_tokens WHERE id = ?').get(id)));
}

export function checkTeamToken(
  root: string,
  rawToken: string | null,
  opts: { requestedActor?: string; cardId?: string; projectId?: string; requiredScope?: 'read' | 'write' | 'delegate'; deferProjectCheck?: boolean; nowMs?: number } = {},
): TeamTokenCheck {
  if (!rawToken) return { ok: false, reason: 'no-token' };
  const m = TEAM_TOKEN_RE.exec(rawToken);
  if (!m) return { ok: false, reason: 'bad-token' };
  const db = openDb(root, false);
  if (!db) return { ok: false, reason: 'bad-token' };
  const row = db.prepare('SELECT * FROM team_tokens WHERE id = ?').get(m[1]);
  if (!row) return { ok: false, reason: 'bad-token' };
  const got = Buffer.from(sha256Hex(m[2]), 'hex');
  const want = Buffer.from(String(row.sha256), 'hex');
  if (got.length !== want.length || !sameBytes(got, want)) return { ok: false, reason: 'bad-token' };
  const now = opts.nowMs ?? Date.now();
  if (row.revoked_ms) return { ok: false, reason: 'revoked' };
  if (row.expires_ms && Number(row.expires_ms) <= now) return { ok: false, reason: 'expired' };

  const baseActor = String(row.actor);
  let effectiveActor = baseActor;
  if (opts.requestedActor) {
    const req = opts.requestedActor.trim();
    if (req === baseActor) {
      effectiveActor = baseActor;
    } else if (req.startsWith(`${baseActor}@`) && LABEL_RE.test(req.slice(baseActor.length + 1))) {
      // Only '@' is allowed as session separator: MEMBER_RE forbids '@', preventing collisions with hyphenated handles.
      effectiveActor = req;
    } else {
      return { ok: false, reason: 'mismatch' };
    }
  }

  const scopes = String(row.scopes || 'write').split(',').filter(Boolean);
  if (opts.requiredScope && !scopes.includes(opts.requiredScope)) {
    return { ok: false, reason: 'scope-denied' };
  }
  const cardScope = String(row.card_scope || '');
  const projectScope = String(row.project_scope || '');
  if (cardScope) {
    if (opts.requiredScope === 'write' || opts.requiredScope === 'read') {
      if (!opts.cardId || opts.cardId !== cardScope) {
        if (!(opts.requiredScope === 'write' && opts.deferProjectCheck)) {
          return { ok: false, reason: 'scope-denied' };
        }
      }
    } else if (opts.cardId && opts.cardId !== cardScope) {
      return { ok: false, reason: 'scope-denied' };
    }
  }
  if (projectScope) {
    if (opts.requiredScope === 'write' || opts.requiredScope === 'read') {
      if (opts.projectId) {
        if (opts.projectId !== projectScope) return { ok: false, reason: 'scope-denied' };
      } else if (!(opts.requiredScope === 'write' && opts.deferProjectCheck)) {
        return { ok: false, reason: 'scope-denied' };
      }
    } else if (opts.projectId && opts.projectId !== projectScope) {
      return { ok: false, reason: 'scope-denied' };
    }
  }

  // Throttle last_used_ms writes to once per minute per token
  if (!row.last_used_ms || now - Number(row.last_used_ms) > 60_000) {
    try { db.prepare('UPDATE team_tokens SET last_used_ms = ? WHERE id = ?').run(now, row.id); } catch { /* best effort */ }
  }
  return {
    ok: true,
    id: String(row.id),
    actor: effectiveActor,
    ownerMember: String(row.owner_member),
    agentName: String(row.agent_name),
    scopes,
    cardScope,
    projectScope,
    expiresMs: row.expires_ms ? Number(row.expires_ms) : null,
  };
}

/** Fast DB check for live /api/wait & /api/events listeners: detects out-of-band CLI revocation or expiry. */
export function isTeamTokenLive(root: string, id: string, nowMs = Date.now()): { live: boolean; ownerMember?: string; reason?: 'revoked' | 'expired' } {
  const db = openDb(root, false);
  if (!db) return { live: false, reason: 'revoked' };
  const row = db.prepare('SELECT owner_member, revoked_ms, expires_ms FROM team_tokens WHERE id = ?').get(id);
  if (!row || row.revoked_ms) return { live: false, reason: 'revoked' };
  if (row.expires_ms && Number(row.expires_ms) <= nowMs) return { live: false, reason: 'expired' };
  return { live: true, ownerMember: String(row.owner_member) };
}
