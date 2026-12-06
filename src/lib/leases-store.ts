import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './write.ts';

const sqliteModule = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const LEASE_KINDS = ['card', 'captain', 'spec', 'runner', 'generic'] as const;
export type LeaseKind = (typeof LEASE_KINDS)[number];

export const LEASE_TTL_MIN_S = 5;
export const LEASE_TTL_DEFAULT_S = 300;
export const LEASE_TTL_MAX_S: Record<LeaseKind, number> = {
  card: 1800,
  captain: 1800,
  spec: 1800,
  runner: 900,
  generic: 3600,
};

export const MAX_ACTIVE_LEASES = 2000;
export const MAX_PER_HOLDER_LEASES = 200;
const KEY_RE = /^[A-Za-z0-9._:@\/-]{1,160}$/;
const HOLDER_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_MAX_BYTES = 4096;

export interface LeaseRow {
  kind: LeaseKind;
  key: string;
  holder: string;
  lease_id: string;
  acquired_at: string;
  expires_at: string;
  meta?: Record<string, unknown>;
}

const SCHEMA = `
PRAGMA busy_timeout = 15000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS leases (
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  holder TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  acquired_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  meta_json TEXT,
  PRIMARY KEY (kind, key)
);
CREATE INDEX IF NOT EXISTS leases_expires ON leases (expires_ms);
CREATE INDEX IF NOT EXISTS leases_holder ON leases (holder);
`;

const openDbs = new Map<string, DatabaseSync>();

export function leasesDbPath(root: string): string {
  return path.join(path.resolve(root), 'run', 'leases.db');
}

function openLeasesDb(root: string, create: boolean): DatabaseSync | null {
  const dbPath = leasesDbPath(root);
  const cached = openDbs.get(dbPath);
  if (cached) return cached;
  if (!create && !fs.existsSync(dbPath)) return null;
  if (create) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new (sqliteModule().DatabaseSync)(dbPath);
  try {
    db.exec(SCHEMA);
  } catch (e) {
    try { db.close(); } catch {}
    throw e;
  }
  openDbs.set(dbPath, db);
  return db;
}

/** Verify `holder` currently owns an unexpired lease with fencing token `leaseId` for `(kind, key)`; throws 409 otherwise. */
export function assertLeaseHeld(root: string, kind: LeaseKind, key: string, holder: string, leaseId: string, nowMs = Date.now()): LeaseRow {
  if (!leaseId || !UUID_RE.test(leaseId)) {
    throw new HttpError(409, `valid lease_id is required to write ${kind}:${key}`, { rule: 'lease-fencing' });
  }
  const db = openLeasesDb(root, false);
  if (!db) throw new HttpError(409, `no active lease for ${kind}:${key}`, { rule: 'lease-fencing' });
  const row = db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND key = ?').get(kind, key) as any;
  if (!row || Number(row.expires_ms) <= nowMs) {
    throw new HttpError(409, `lease expired for ${kind}:${key}; re-claim before writing`, { rule: 'lease-expired' });
  }
  if (row.holder !== holder || row.lease_id !== leaseId) {
    throw new HttpError(409, `lease fencing mismatch for ${kind}:${key} (held by ${row.holder})`, { rule: 'lease-fencing', holder: row.holder });
  }
  let meta: Record<string, unknown> | undefined;
  if (row.meta_json) { try { meta = JSON.parse(String(row.meta_json)); } catch { /* ignore */ } }
  return {
    kind: row.kind,
    key: row.key,
    holder: row.holder,
    lease_id: row.lease_id,
    acquired_at: new Date(Number(row.acquired_ms)).toISOString(),
    expires_at: new Date(Number(row.expires_ms)).toISOString(),
    ...(meta ? { meta } : {}),
  };
}

export function closeLeasesDb(root?: string): void {
  if (root !== undefined) {
    const dbPath = leasesDbPath(root);
    const db = openDbs.get(dbPath);
    if (db) {
      openDbs.delete(dbPath);
      try { db.close(); } catch {}
    }
    return;
  }
  for (const [k, db] of openDbs) {
    openDbs.delete(k);
    try { db.close(); } catch {}
  }
}

function assertKind(v: unknown): LeaseKind {
  if (typeof v !== 'string' || !(LEASE_KINDS as readonly string[]).includes(v)) {
    throw new HttpError(400, `kind must be one of: ${LEASE_KINDS.join(', ')}`);
  }
  return v as LeaseKind;
}

function assertKey(v: unknown): string {
  if (typeof v !== 'string' || !KEY_RE.test(v)) {
    throw new HttpError(400, 'key must be 1-160 characters of [A-Za-z0-9._:@/-]');
  }
  return v;
}

function assertHolder(v: unknown): string {
  if (typeof v !== 'string' || !HOLDER_RE.test(v)) {
    throw new HttpError(400, 'holder must be a valid actor id');
  }
  return v;
}

function assertTtl(v: unknown, kind: LeaseKind): number {
  const max = LEASE_TTL_MAX_S[kind];
  if (v === undefined || v === null) return Math.min(LEASE_TTL_DEFAULT_S, max);
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < LEASE_TTL_MIN_S || v > max) {
    throw new HttpError(400, `ttl_s for ${kind} must be an integer ${LEASE_TTL_MIN_S}..${max}`);
  }
  return v;
}

function assertLeaseId(v: unknown): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) {
    throw new HttpError(400, 'lease_id must be a valid UUID');
  }
  return v.toLowerCase();
}

function serializeMeta(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'meta must be a JSON object');
  const s = JSON.stringify(v);
  if (Buffer.byteLength(s, 'utf8') > META_MAX_BYTES) throw new HttpError(413, `meta exceeds ${META_MAX_BYTES} bytes`);
  return s;
}

function rowToLease(r: Record<string, unknown>): LeaseRow {
  let meta: Record<string, unknown> | undefined;
  if (typeof r.meta_json === 'string' && r.meta_json) {
    try { meta = JSON.parse(r.meta_json); } catch {}
  }
  return {
    kind: r.kind as LeaseKind,
    key: String(r.key),
    holder: String(r.holder),
    lease_id: String(r.lease_id),
    acquired_at: new Date(Number(r.acquired_ms)).toISOString(),
    expires_at: new Date(Number(r.expires_ms)).toISOString(),
    ...(meta ? { meta } : {}),
  };
}

function inTxn<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

export function sweepExpiredLeases(root: string, nowMs = Date.now()): number {
  const db = openLeasesDb(root, false);
  if (!db) return 0;
  const info = db.prepare('DELETE FROM leases WHERE expires_ms <= ?').run(nowMs);
  return Number(info.changes ?? 0);
}

export function listLeases(root: string, kind?: string, nowMs = Date.now()): LeaseRow[] {
  const k = kind !== undefined && kind !== '' ? assertKind(kind) : undefined;
  const db = openLeasesDb(root, false);
  if (!db) return [];
  const rows = k
    ? db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND expires_ms > ? ORDER BY kind, key').all(k, nowMs)
    : db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE expires_ms > ? ORDER BY kind, key').all(nowMs);
  return (rows as Record<string, unknown>[]).map(rowToLease);
}

export interface AcquireLeaseInput {
  kind: unknown;
  key: unknown;
  holder: unknown;
  ttl_s?: unknown;
  meta?: unknown;
}

export function acquireLease(root: string, input: AcquireLeaseInput, nowMs = Date.now()): { acquired: true; renewed: boolean; lease: LeaseRow } {
  const kind = assertKind(input.kind);
  const key = assertKey(input.key);
  const holder = assertHolder(input.holder);
  const ttlS = assertTtl(input.ttl_s, kind);
  const metaJson = serializeMeta(input.meta);
  const expiresMs = nowMs + ttlS * 1000;
  const db = openLeasesDb(root, true)!;

  return inTxn(db, () => {
    db.prepare('DELETE FROM leases WHERE expires_ms <= ?').run(nowMs);
    const cur = db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND key = ?').get(kind, key) as Record<string, unknown> | undefined;
    if (cur) {
      if (String(cur.holder) !== holder) {
        throw new HttpError(409, `lease ${kind}:${key} is held by ${cur.holder} until ${new Date(Number(cur.expires_ms)).toISOString()}`, {
          lease: rowToLease(cur),
        });
      }
      const nextMeta = input.meta !== undefined ? metaJson : (cur.meta_json as string | null);
      db.prepare('UPDATE leases SET expires_ms = ?, meta_json = ? WHERE kind = ? AND key = ?').run(expiresMs, nextMeta, kind, key);
      const updated = { ...cur, expires_ms: expiresMs, meta_json: nextMeta };
      return { acquired: true, renewed: true, lease: rowToLease(updated) };
    }

    const total = Number((db.prepare('SELECT COUNT(*) AS n FROM leases').get() as { n: number }).n);
    if (total >= MAX_ACTIVE_LEASES) {
      throw new HttpError(429, `too many active leases (cap ${MAX_ACTIVE_LEASES})`);
    }
    const mine = Number((db.prepare('SELECT COUNT(*) AS n FROM leases WHERE holder = ?').get(holder) as { n: number }).n);
    if (mine >= MAX_PER_HOLDER_LEASES) {
      throw new HttpError(429, `holder ${holder} reached active lease cap (${MAX_PER_HOLDER_LEASES})`);
    }

    const leaseId = randomUUID();
    db.prepare('INSERT INTO leases (kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(kind, key, holder, leaseId, nowMs, expiresMs, metaJson);
    return {
      acquired: true,
      renewed: false,
      lease: rowToLease({ kind, key, holder, lease_id: leaseId, acquired_ms: nowMs, expires_ms: expiresMs, meta_json: metaJson }),
    };
  });
}

export interface RenewLeaseInput {
  kind: unknown;
  key: unknown;
  holder: unknown;
  lease_id: unknown;
  ttl_s?: unknown;
}

export function renewLease(root: string, input: RenewLeaseInput, nowMs = Date.now()): { renewed: true; lease: LeaseRow } {
  const kind = assertKind(input.kind);
  const key = assertKey(input.key);
  const holder = assertHolder(input.holder);
  const leaseId = assertLeaseId(input.lease_id);
  const ttlS = assertTtl(input.ttl_s, kind);
  const db = openLeasesDb(root, false);
  if (!db) throw new HttpError(404, `lease ${kind}:${key} not found or expired`);

  return inTxn(db, () => {
    db.prepare('DELETE FROM leases WHERE expires_ms <= ?').run(nowMs);
    const cur = db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND key = ?').get(kind, key) as Record<string, unknown> | undefined;
    if (!cur) throw new HttpError(404, `lease ${kind}:${key} not found or expired`);
    if (String(cur.holder) !== holder) {
      throw new HttpError(409, `lease ${kind}:${key} is held by ${cur.holder}, not ${holder}`, { lease: rowToLease(cur) });
    }
    if (String(cur.lease_id).toLowerCase() !== leaseId) {
      throw new HttpError(409, `lease ${kind}:${key} fencing token mismatch (stale lease_id)`, { rule: 'stale-lease' });
    }
    const expiresMs = nowMs + ttlS * 1000;
    db.prepare('UPDATE leases SET expires_ms = ? WHERE kind = ? AND key = ?').run(expiresMs, kind, key);
    return { renewed: true, lease: rowToLease({ ...cur, expires_ms: expiresMs }) };
  });
}

export interface ReleaseLeaseInput {
  kind: unknown;
  key: unknown;
  holder: unknown;
  lease_id?: unknown;
  force?: boolean;
}

export function releaseLease(root: string, input: ReleaseLeaseInput, nowMs = Date.now()): { released: boolean; kind: LeaseKind; key: string } {
  const kind = assertKind(input.kind);
  const key = assertKey(input.key);
  const holder = assertHolder(input.holder);
  const force = input.force === true;
  const leaseId = force && input.lease_id === undefined ? null : assertLeaseId(input.lease_id);
  const db = openLeasesDb(root, false);
  if (!db) return { released: false, kind, key };

  return inTxn(db, () => {
    db.prepare('DELETE FROM leases WHERE expires_ms <= ?').run(nowMs);
    const cur = db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND key = ?').get(kind, key) as Record<string, unknown> | undefined;
    if (!cur) return { released: false, kind, key };
    if (!force) {
      if (String(cur.holder) !== holder) {
        throw new HttpError(409, `lease ${kind}:${key} is held by ${cur.holder}, not ${holder}`, { lease: rowToLease(cur) });
      }
      if (String(cur.lease_id).toLowerCase() !== leaseId) {
        throw new HttpError(409, `lease ${kind}:${key} fencing token mismatch (stale lease_id)`, { rule: 'stale-lease' });
      }
    }
    db.prepare('DELETE FROM leases WHERE kind = ? AND key = ?').run(kind, key);
    return { released: true, kind, key };
  });
}

/** Read the active non-expired lease for (kind, key), or null when none exists (never creates leases.db). */
export function activeLeaseFor(root: string, kind: LeaseKind, key: string, nowMs = Date.now()): LeaseRow | null {
  const db = openLeasesDb(root, false);
  if (!db) return null;
  const cur = db.prepare('SELECT kind, key, holder, lease_id, acquired_ms, expires_ms, meta_json FROM leases WHERE kind = ? AND key = ? AND expires_ms > ?').get(kind, key, nowMs) as Record<string, unknown> | undefined;
  return cur ? rowToLease(cur) : null;
}
