// Dedicated SQLite store for Slack sync state: <root>/run/slack-sync.db (completely separate from board.db).
// Implements the vercel/board Inbox + Outbox + Receipt + Channel Consent model with idempotency, retry backoff,
// and crash recovery so Slack failures never block board writes.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './write.ts';

const sqliteModule = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type ChannelSyncState = 'pending' | 'active' | 'paused';

export interface ChannelSyncRow {
  id: string;
  project_id: string;
  slack_channel: string;
  state: ChannelSyncState;
  requested_by: string;
  accepted_by: string;
  reason: string;
  created_at: string;
  updated_at: string;
}

export interface ThreadLinkRow {
  card_id: string;
  slack_channel: string;
  thread_ts: string;
  workspace_id: string;
  created_at: string;
}

export interface OutboxRow {
  id: string;
  kind: string;
  target_channel: string;
  thread_ts: string;
  card_id: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  next_retry_ms: number;
  last_error: string;
  slack_ts: string;
}

const SCHEMA = `
PRAGMA busy_timeout = 15000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS channel_syncs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  slack_channel TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  requested_by TEXT NOT NULL,
  accepted_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  UNIQUE (project_id, slack_channel)
);

CREATE TABLE IF NOT EXISTS thread_links (
  card_id TEXT PRIMARY KEY,
  slack_channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  UNIQUE (slack_channel, thread_ts)
);

CREATE TABLE IF NOT EXISTS sync_inbox (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  channel_id TEXT NOT NULL DEFAULT '',
  thread_ts TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL DEFAULT '',
  card_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  slack_ts TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_outbox_pending ON sync_outbox (status, next_retry_ms);

CREATE TABLE IF NOT EXISTS sync_receipts (
  external_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
`;

const dbs = new Map<string, DatabaseSync>();

function dbPath(root: string): string {
  return path.join(root, 'run', 'slack-sync.db');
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
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { DatabaseSync: Db } = sqliteModule();
  const db = new Db(file);
  db.exec(SCHEMA);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  dbs.set(file, db);
  return db;
}

export function closeSyncDb(root?: string): void {
  if (root) {
    const file = dbPath(root);
    const db = dbs.get(file);
    if (db) { try { db.close(); } catch { /* ignore */ } dbs.delete(file); }
    return;
  }
  for (const [k, db] of dbs) { try { db.close(); } catch { /* ignore */ } dbs.delete(k); }
}

const toSyncRow = (r: any): ChannelSyncRow => ({
  id: String(r.id),
  project_id: String(r.project_id),
  slack_channel: String(r.slack_channel),
  state: String(r.state) as ChannelSyncState,
  requested_by: String(r.requested_by),
  accepted_by: String(r.accepted_by || ''),
  reason: String(r.reason || ''),
  created_at: new Date(Number(r.created_ms)).toISOString(),
  updated_at: new Date(Number(r.updated_ms)).toISOString(),
});

// ---------- channel consent ----------
export function requestChannelSync(root: string, projectId: string, slackChannel: string, requestedBy: string, nowMs = Date.now()): ChannelSyncRow {
  const ch = String(slackChannel || '').trim();
  if (!/^(?:[CG][A-Z0-9]{8,}|#[a-z0-9][a-z0-9_-]{0,79})$/.test(ch)) {
    throw new HttpError(400, 'slack_channel must be a Slack channel ID (C…) or #channel-name');
  }
  const db = openDb(root, true)!;
  const existing = db.prepare('SELECT * FROM channel_syncs WHERE project_id = ? AND slack_channel = ?').get(projectId, ch) as any;
  if (existing) {
    if (existing.state === 'paused') {
      db.prepare('UPDATE channel_syncs SET state = ?, requested_by = ?, accepted_by = ?, reason = ?, updated_ms = ? WHERE id = ?')
        .run('pending', requestedBy, '', 'awaiting channel consent (/dask sync accept)', nowMs, existing.id);
      return toSyncRow(db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(existing.id));
    }
    return toSyncRow(existing);
  }
  const id = `syn_${randomBytes(4).toString('hex')}`;
  db.prepare(
    `INSERT INTO channel_syncs (id, project_id, slack_channel, state, requested_by, accepted_by, reason, created_ms, updated_ms)
     VALUES (?, ?, ?, 'pending', ?, '', 'awaiting channel consent (/dask sync accept)', ?, ?)`,
  ).run(id, projectId, ch, requestedBy, nowMs, nowMs);
  return toSyncRow(db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(id));
}

export function getChannelSync(root: string, syncId: string): ChannelSyncRow | null {
  const db = openDb(root, false);
  if (!db) return null;
  const row = db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(syncId) as any;
  return row ? toSyncRow(row) : null;
}

export function acceptChannelSync(root: string, syncId: string, acceptedBy: string, opts: { isExtShared?: boolean; resolvedChannelId?: string; nowMs?: number } = {}): ChannelSyncRow {
  const db = openDb(root, false);
  if (!db) throw new HttpError(404, `sync "${syncId}" not found`);
  const row = db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(syncId) as any;
  if (!row) throw new HttpError(404, `sync "${syncId}" not found`);
  const nowMs = opts.nowMs ?? Date.now();
  if (opts.isExtShared) {
    db.prepare('UPDATE channel_syncs SET state = ?, reason = ?, updated_ms = ? WHERE id = ?')
      .run('paused', 'refused: Slack Connect externally shared channel', nowMs, syncId);
    throw new HttpError(403, 'Slack Connect externally shared channels cannot be synced');
  }
  const requested = String(row.slack_channel || '');
  if (/^[CG][A-Z0-9]{8,}$/.test(requested) && opts.resolvedChannelId && opts.resolvedChannelId !== requested) {
    throw new HttpError(403, `channel mismatch: requested ${requested}, got ${opts.resolvedChannelId}`);
  }
  const channel = opts.resolvedChannelId || requested;
  // Atomic state transition: only a `pending` sync may become `active` (never resurrecting a concurrently stopped sync).
  const res = db.prepare("UPDATE channel_syncs SET state = 'active', slack_channel = ?, accepted_by = ?, reason = '', updated_ms = ? WHERE id = ? AND state = 'pending'")
    .run(channel, acceptedBy, nowMs, syncId);
  if (Number(res.changes) === 0) {
    throw new HttpError(409, `sync "${syncId}" is no longer pending (current state: ${row.state})`);
  }
  return toSyncRow(db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(syncId));
}

export function pauseChannelSync(root: string, syncId: string, reason: string, nowMs = Date.now()): ChannelSyncRow {
  const db = openDb(root, false);
  if (!db) throw new HttpError(404, `sync "${syncId}" not found`);
  const row = db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(syncId) as any;
  if (!row) throw new HttpError(404, `sync "${syncId}" not found`);
  db.prepare('UPDATE channel_syncs SET state = ?, reason = ?, updated_ms = ? WHERE id = ?')
    .run('paused', reason.slice(0, 200), nowMs, syncId);
  return toSyncRow(db.prepare('SELECT * FROM channel_syncs WHERE id = ?').get(syncId));
}

export function listChannelSyncs(root: string, projectId?: string): ChannelSyncRow[] {
  const db = openDb(root, false);
  if (!db) return [];
  const rows = projectId
    ? db.prepare('SELECT * FROM channel_syncs WHERE project_id = ? ORDER BY created_ms DESC').all(projectId)
    : db.prepare('SELECT * FROM channel_syncs ORDER BY created_ms DESC').all();
  return rows.map(toSyncRow);
}

export function activeSyncForProject(root: string, projectId: string): ChannelSyncRow | null {
  const db = openDb(root, false);
  if (!db) return null;
  const r = db.prepare('SELECT * FROM channel_syncs WHERE project_id = ? AND state = ? LIMIT 1').get(projectId, 'active');
  return r ? toSyncRow(r) : null;
}

export function activeSyncForChannel(root: string, slackChannel: string): ChannelSyncRow | null {
  const db = openDb(root, false);
  if (!db) return null;
  const r = db.prepare('SELECT * FROM channel_syncs WHERE slack_channel = ? AND state = ? LIMIT 1').get(slackChannel, 'active');
  return r ? toSyncRow(r) : null;
}

// ---------- thread links ----------
export function bindThreadLink(root: string, cardId: string, slackChannel: string, threadTs: string, workspaceId = '', nowMs = Date.now()): ThreadLinkRow {
  const db = openDb(root, true)!;
  db.prepare(
    `INSERT INTO thread_links (card_id, slack_channel, thread_ts, workspace_id, created_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(card_id) DO UPDATE SET slack_channel = excluded.slack_channel, thread_ts = excluded.thread_ts, workspace_id = excluded.workspace_id`,
  ).run(cardId, slackChannel, threadTs, workspaceId, nowMs);
  return { card_id: cardId, slack_channel: slackChannel, thread_ts: threadTs, workspace_id: workspaceId, created_at: new Date(nowMs).toISOString() };
}

export function linkForCard(root: string, cardId: string): ThreadLinkRow | null {
  const db = openDb(root, false);
  if (!db) return null;
  const r = db.prepare('SELECT * FROM thread_links WHERE card_id = ?').get(cardId) as any;
  return r ? { card_id: r.card_id, slack_channel: r.slack_channel, thread_ts: r.thread_ts, workspace_id: r.workspace_id, created_at: new Date(Number(r.created_ms)).toISOString() } : null;
}

export function cardForThread(root: string, slackChannel: string, threadTs: string): ThreadLinkRow | null {
  const db = openDb(root, false);
  if (!db) return null;
  const r = db.prepare('SELECT * FROM thread_links WHERE slack_channel = ? AND thread_ts = ?').get(slackChannel, threadTs) as any;
  return r ? { card_id: r.card_id, slack_channel: r.slack_channel, thread_ts: r.thread_ts, workspace_id: r.workspace_id, created_at: new Date(Number(r.created_ms)).toISOString() } : null;
}

// ---------- inbox (idempotent inbound ingestion) ----------
/** Persist an inbound Slack event/action BEFORE acking. Returns true if newly inserted (or retrying a previously failed
 *  row), false if already pending or done. Callers MUST pass only redacted/minimal metadata in `payload`. */
export function recordInboxEvent(
  root: string,
  id: string,
  event: { workspaceId?: string; eventType: string; channelId?: string; threadTs?: string; payload: unknown },
  nowMs = Date.now(),
): boolean {
  const db = openDb(root, true)!;
  const r = db.prepare(
    `INSERT OR IGNORE INTO sync_inbox (id, workspace_id, event_type, channel_id, thread_ts, payload_json, status, created_ms, updated_ms)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(id, event.workspaceId || '', event.eventType, event.channelId || '', event.threadTs || '', JSON.stringify(event.payload), nowMs, nowMs);
  if (Number(r.changes) > 0) return true;
  // Allow redelivery of a previously failed event (e.g. transient board lock/error) without swallowing it as duplicate.
  const retry = db.prepare(
    `UPDATE sync_inbox SET status = 'pending', updated_ms = ? WHERE id = ? AND status = 'failed'`,
  ).run(nowMs, id);
  return Number(retry.changes) > 0;
}

export function markInboxDone(root: string, id: string, nowMs = Date.now()): void {
  const db = openDb(root, false);
  if (!db) return;
  db.prepare('UPDATE sync_inbox SET status = ?, updated_ms = ? WHERE id = ?').run('done', nowMs, id);
}

export function markInboxFailed(root: string, id: string, err: string, nowMs = Date.now()): void {
  const db = openDb(root, false);
  if (!db) return;
  db.prepare('UPDATE sync_inbox SET status = ?, attempts = attempts + 1, last_error = ?, updated_ms = ? WHERE id = ?')
    .run('failed', err.slice(0, 300), nowMs, id);
}

// ---------- receipts (loop prevention) ----------
export function recordReceipt(root: string, externalId: string, cardId: string, origin: 'board' | 'slack', actor: string, nowMs = Date.now()): void {
  const db = openDb(root, true)!;
  db.prepare('INSERT OR IGNORE INTO sync_receipts (external_id, card_id, origin, actor, created_ms) VALUES (?, ?, ?, ?, ?)')
    .run(externalId, cardId, origin, actor, nowMs);
}

export function hasReceipt(root: string, externalId: string): boolean {
  const db = openDb(root, false);
  if (!db) return false;
  return !!db.prepare('SELECT 1 FROM sync_receipts WHERE external_id = ?').get(externalId);
}

// ---------- durable outbox ----------
export function enqueueOutbox(
  root: string,
  entry: { id?: string; kind: string; targetChannel: string; threadTs?: string; cardId?: string; payload: Record<string, unknown> },
  nowMs = Date.now(),
): string {
  const db = openDb(root, true)!;
  const id = entry.id || `out_${randomBytes(6).toString('hex')}`;
  db.prepare(
    `INSERT OR IGNORE INTO sync_outbox (id, kind, target_channel, thread_ts, card_id, payload_json, status, attempts, next_retry_ms, created_ms, updated_ms)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
  ).run(id, entry.kind, entry.targetChannel, entry.threadTs || '', entry.cardId || '', JSON.stringify(entry.payload), nowMs, nowMs, nowMs);
  return id;
}

export function dueOutbox(root: string, limit = 20, nowMs = Date.now()): OutboxRow[] {
  const db = openDb(root, false);
  if (!db) return [];
  const rows = db.prepare('SELECT * FROM sync_outbox WHERE status = ? AND next_retry_ms <= ? ORDER BY created_ms ASC LIMIT ?')
    .all('pending', nowMs, limit) as any[];
  return rows.map((r) => ({
    id: String(r.id),
    kind: String(r.kind),
    target_channel: String(r.target_channel),
    thread_ts: String(r.thread_ts || ''),
    card_id: String(r.card_id || ''),
    payload: JSON.parse(String(r.payload_json || '{}')),
    status: r.status,
    attempts: Number(r.attempts),
    next_retry_ms: Number(r.next_retry_ms),
    last_error: String(r.last_error || ''),
    slack_ts: String(r.slack_ts || ''),
  }));
}

export function markOutboxSent(root: string, id: string, slackTs: string, nowMs = Date.now()): void {
  const db = openDb(root, false);
  if (!db) return;
  db.prepare('UPDATE sync_outbox SET status = ?, slack_ts = ?, updated_ms = ? WHERE id = ?').run('sent', slackTs, nowMs, id);
}

export function markOutboxRetry(root: string, id: string, err: string, maxAttempts = 5, nowMs = Date.now()): void {
  const db = openDb(root, false);
  if (!db) return;
  const row = db.prepare('SELECT attempts FROM sync_outbox WHERE id = ?').get(id) as any;
  if (!row) return;
  const attempts = Number(row.attempts) + 1;
  if (attempts >= maxAttempts) {
    db.prepare('UPDATE sync_outbox SET status = ?, attempts = ?, last_error = ?, updated_ms = ? WHERE id = ?')
      .run('failed', attempts, err.slice(0, 300), nowMs, id);
  } else {
    const backoffMs = Math.min(30_000, 1000 * Math.pow(2, attempts - 1));
    db.prepare('UPDATE sync_outbox SET attempts = ?, next_retry_ms = ?, last_error = ?, updated_ms = ? WHERE id = ?')
      .run(attempts, nowMs + backoffMs, err.slice(0, 300), nowMs, id);
  }
}

export function listUndelivered(root: string, cardId?: string): OutboxRow[] {
  const db = openDb(root, false);
  if (!db) return [];
  const rows = cardId
    ? db.prepare('SELECT * FROM sync_outbox WHERE status = ? AND card_id = ? ORDER BY updated_ms DESC LIMIT 20').all('failed', cardId)
    : db.prepare('SELECT * FROM sync_outbox WHERE status = ? ORDER BY updated_ms DESC LIMIT 50').all('failed');
  return (rows as any[]).map((r) => ({
    id: String(r.id),
    kind: String(r.kind),
    target_channel: String(r.target_channel),
    thread_ts: String(r.thread_ts || ''),
    card_id: String(r.card_id || ''),
    payload: JSON.parse(String(r.payload_json || '{}')),
    status: r.status,
    attempts: Number(r.attempts),
    next_retry_ms: Number(r.next_retry_ms),
    last_error: String(r.last_error || ''),
    slack_ts: String(r.slack_ts || ''),
  }));
}
