// Phase 2 Cloud Delegate adapter (opt-in, official projects only, BYO-Agent remains default).
//
// Security & governance invariants:
//   - Only a logged-in human teammate may dispatch a cloud delegate; the human stays card owner.
//   - Official projects only (`assertOfficialForSharedResource` -> 403 `project_not_official` on proposed/archived).
//   - Each delegated run gets a dedicated single-use, card-scoped, TTL-bounded team token (`<provider>--<member>@<short>`)
//     plus a SQLite runtime lease (`lease_id`) so stale/cancelled cloud runners are fenced off with 409.
//   - Webhook payloads are HMAC-SHA256 signed (`X-Dasks-Signature: sha256=<hex>`) and SSRF-checked (metadata IPs blocked).
//   - Terminal callback states (`completed`/`failed`) and manual `cancel` immediately revoke the run's token and release its lease.
//   - Zero external runtime dependencies: Node 22 built-in `node:sqlite`, `fetch`, `node:crypto`, and `node:child_process`.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { secretsDir } from './auth.ts';
import { sameBytes } from './same-bytes.ts';
import { redact } from './redact.ts';
import { displayActor, isSafeDelegateUrl, type DelegateProviderConfig, type TeamConfig } from './team.ts';
import { HttpError } from './write.ts';

const sqliteModule = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type DelegateRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export const ACTIVE_DELEGATE_STATUSES = new Set<DelegateRunStatus>(['queued', 'running']);

export interface DelegateRunRecord {
  id: string;
  card_id: string;
  goal: string;
  provider: string;
  provider_label: string;
  requested_by: string;
  actor: string;
  display_actor: string;
  lease_id: string;
  token_id: string;
  prompt: string;
  status: DelegateRunStatus;
  external_ref: string;
  summary: string;
  pr_url: string;
  error: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface DelegateProviderSummary {
  id: string;
  label: string;
  type: 'webhook' | 'command';
  ttl_s: number;
}

const SCHEMA = `
PRAGMA busy_timeout = 15000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS delegate_runs (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_label TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL,
  actor TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  external_ref TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  pr_url TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  finished_ms INTEGER
);
CREATE INDEX IF NOT EXISTS delegate_runs_card ON delegate_runs (card_id, created_ms DESC);
CREATE INDEX IF NOT EXISTS delegate_runs_member ON delegate_runs (requested_by, created_ms DESC);
`;

const dbs = new Map<string, DatabaseSync>();

function dbPath(root: string): string {
  return path.join(root, 'run', 'delegates.db');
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

export function closeDelegatesDb(root?: string): void {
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

function toRecord(row: any): DelegateRunRecord {
  return {
    id: String(row.id),
    card_id: String(row.card_id),
    goal: String(row.goal),
    provider: String(row.provider),
    provider_label: String(row.provider_label || row.provider),
    requested_by: String(row.requested_by),
    actor: String(row.actor),
    display_actor: displayActor(String(row.actor)),
    lease_id: String(row.lease_id),
    token_id: String(row.token_id),
    prompt: String(row.prompt || ''),
    status: String(row.status) as DelegateRunStatus,
    external_ref: String(row.external_ref || ''),
    summary: String(row.summary || ''),
    pr_url: String(row.pr_url || ''),
    error: String(row.error || ''),
    created_at: new Date(Number(row.created_ms)).toISOString(),
    updated_at: new Date(Number(row.updated_ms)).toISOString(),
    finished_at: row.finished_ms ? new Date(Number(row.finished_ms)).toISOString() : null,
  };
}

export function listDelegateProviders(team: TeamConfig): DelegateProviderSummary[] {
  if (!team.delegates?.enabled) return [];
  return Object.entries(team.delegates.providers || {}).map(([id, p]) => ({
    id,
    label: (p.label || id).trim(),
    type: p.type,
    ttl_s: p.ttl_s ?? 1800,
  }));
}

export function listDelegateRuns(root: string, opts: { cardId?: string; member?: string; limit?: number } = {}): DelegateRunRecord[] {
  const db = openDb(root, false);
  if (!db) return [];
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  if (opts.cardId) {
    return db.prepare('SELECT * FROM delegate_runs WHERE card_id = ? ORDER BY created_ms DESC LIMIT ?').all(opts.cardId, limit).map(toRecord);
  }
  if (opts.member) {
    return db.prepare('SELECT * FROM delegate_runs WHERE requested_by = ? ORDER BY created_ms DESC LIMIT ?').all(opts.member, limit).map(toRecord);
  }
  return db.prepare('SELECT * FROM delegate_runs ORDER BY created_ms DESC LIMIT ?').all(limit).map(toRecord);
}

export function readDelegateRun(root: string, runId: string): DelegateRunRecord | null {
  const db = openDb(root, false);
  if (!db) return null;
  const row = db.prepare('SELECT * FROM delegate_runs WHERE id = ?').get(runId);
  return row ? toRecord(row) : null;
}

export function checkDelegateQuotas(root: string, member: string, team: TeamConfig, nowMs = Date.now()): void {
  const db = openDb(root, false);
  if (!db) return;
  const active = Number((db.prepare("SELECT COUNT(*) AS n FROM delegate_runs WHERE requested_by = ? AND status IN ('queued','running')").get(member) as any)?.n || 0);
  if (active >= team.delegates.max_concurrent_per_member) {
    throw new HttpError(429, `member "${member}" already has ${active}/${team.delegates.max_concurrent_per_member} active cloud delegate runs`, {
      rule: 'delegate_concurrency_cap', active, cap: team.delegates.max_concurrent_per_member,
    });
  }
  if (team.delegates.daily_limit_per_member > 0) {
    const startOfDayUtc = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate());
    const today = Number((db.prepare('SELECT COUNT(*) AS n FROM delegate_runs WHERE requested_by = ? AND created_ms >= ?').get(member, startOfDayUtc) as any)?.n || 0);
    if (today >= team.delegates.daily_limit_per_member) {
      throw new HttpError(429, `member "${member}" reached daily cloud delegate limit (${today}/${team.delegates.daily_limit_per_member})`, {
        rule: 'delegate_daily_cap', today, cap: team.delegates.daily_limit_per_member,
      });
    }
  }
}

export function createDelegateRun(
  root: string,
  input: {
    id?: string;
    cardId: string;
    goal: string;
    provider: string;
    providerLabel: string;
    requestedBy: string;
    actor: string;
    leaseId: string;
    tokenId: string;
    prompt: string;
  },
  nowMs = Date.now(),
): DelegateRunRecord {
  const db = openDb(root, true)!;
  const id = input.id || `del_${randomBytes(6).toString('hex')}`;
  db.prepare(`
    INSERT INTO delegate_runs
      (id, card_id, goal, provider, provider_label, requested_by, actor, lease_id, token_id, prompt, status, created_ms, updated_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
  `).run(
    id, input.cardId, input.goal, input.provider, input.providerLabel,
    input.requestedBy, input.actor, input.leaseId, input.tokenId,
    redact(input.prompt).slice(0, 4000), nowMs, nowMs,
  );
  return readDelegateRun(root, id)!;
}

export function updateDelegateRun(
  root: string,
  runId: string,
  patch: { status?: DelegateRunStatus; external_ref?: string; summary?: string; pr_url?: string; error?: string },
  nowMs = Date.now(),
): DelegateRunRecord | null {
  const db = openDb(root, false);
  if (!db) return null;
  const cur = readDelegateRun(root, runId);
  if (!cur) return null;
  const status = patch.status ?? cur.status;
  const terminal = status === 'completed' || status === 'failed' || status === 'cancelled';
  db.prepare(`
    UPDATE delegate_runs
    SET status = ?, external_ref = ?, summary = ?, pr_url = ?, error = ?, updated_ms = ?, finished_ms = COALESCE(finished_ms, ?)
    WHERE id = ?
  `).run(
    status,
    patch.external_ref !== undefined ? String(patch.external_ref).slice(0, 200) : cur.external_ref,
    patch.summary !== undefined ? redact(String(patch.summary)).slice(0, 2000) : cur.summary,
    patch.pr_url !== undefined ? String(patch.pr_url).slice(0, 400) : cur.pr_url,
    patch.error !== undefined ? redact(String(patch.error)).slice(0, 1000) : cur.error,
    nowMs,
    terminal ? nowMs : null,
    runId,
  );
  return readDelegateRun(root, runId);
}

/** Sign outbound webhook payloads or verify inbound callback signatures (`sha256=<hex>`). */
export function signDelegatePayload(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function verifyDelegateSignature(rawBody: string, headerSig: string, secret: string): boolean {
  if (!secret || !headerSig || !headerSig.startsWith('sha256=')) return false;
  const expected = signDelegatePayload(rawBody, secret);
  return sameBytes(Buffer.from(expected), Buffer.from(headerSig));
}

/** Read provider signing secret from env (`DASKS_DELEGATE_SECRET_<UPPER>` / `DASKS_DELEGATE_SECRET`) or `<secretsDir()>/delegates.json`. */
export function loadDelegateSecret(providerId: string, provider: DelegateProviderConfig): string {
  const key = (provider.secret_key || providerId).trim();
  const envKey = `DASKS_DELEGATE_SECRET_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (process.env[envKey]) return String(process.env[envKey]);
  if (process.env.DASKS_DELEGATE_SECRET) return String(process.env.DASKS_DELEGATE_SECRET);
  try {
    const file = path.join(secretsDir(), 'delegates.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')); // not-board: delegate provider secrets outside data/
    if (raw && typeof raw[key] === 'string') return raw[key];
  } catch { /* optional */ }
  return '';
}

export interface DispatchPayload {
  event: 'delegate.start';
  run_id: string;
  card_id: string;
  goal: string;
  title: string;
  repo: string;
  prompt: string;
  requested_by: string;
  actor: string;
  display_actor: string;
  lease_id: string;
  token: string;
  callback_url: string;
  board_url: string;
  expires_at: string;
}

/** Dispatch a cloud delegate run via signed webhook POST or admin-configured command. */
export async function dispatchDelegateRun(
  providerId: string,
  provider: DelegateProviderConfig,
  payload: DispatchPayload,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ external_ref: string }> {
  if (provider.type === 'webhook') {
    if (!provider.url || !isSafeDelegateUrl(provider.url)) {
      throw new HttpError(400, `delegate provider "${providerId}" has an invalid webhook URL`);
    }
    const rawBody = JSON.stringify(payload);
    const secret = loadDelegateSecret(providerId, provider);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Dasks-Run-Id': payload.run_id,
      'X-Dasks-Lease-Id': payload.lease_id,
    };
    if (secret) headers['X-Dasks-Signature'] = signDelegatePayload(rawBody, secret);
    const f = opts.fetchImpl ?? fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 15_000);
    try {
      const res = await f(provider.url, { method: 'POST', headers, body: rawBody, signal: ac.signal });
      const text = await res.text();
      if (!res.ok) {
        throw new HttpError(502, `delegate provider "${providerId}" returned HTTP ${res.status}: ${redact(text).slice(0, 200)}`);
      }
      let ref = '';
      try {
        const j = JSON.parse(text);
        if (typeof j?.external_ref === 'string') ref = j.external_ref;
        else if (typeof j?.id === 'string') ref = j.id;
      } catch { /* plain text ack */ }
      return { external_ref: ref };
    } catch (e: any) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, `delegate provider "${providerId}" unreachable: ${e?.message || e}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // type === 'command': spawn admin-configured executable (never shell: true), pass JSON payload on stdin
  const argv = provider.command || [];
  if (!argv.length) throw new HttpError(400, `delegate provider "${providerId}" command is empty`);
  const child = spawn(argv[0], argv.slice(1), {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    env: {
      ...process.env,
      DASKS_DELEGATE_RUN_ID: payload.run_id,
      DASKS_CARD_ID: payload.card_id,
      DASKS_LEASE_ID: payload.lease_id,
      DASKS_ACTOR: payload.actor,
      DASKS_TOKEN: payload.token,
      DASKS_CALLBACK_URL: payload.callback_url,
    },
  });
  child.stdin?.end(JSON.stringify(payload) + '\n');
  child.unref();
  return { external_ref: child.pid ? `pid:${child.pid}` : '' };
}

/** Best-effort cancel webhook notification when a human cancels an active cloud delegate run. */
export async function notifyDelegateCancel(
  providerId: string,
  provider: DelegateProviderConfig,
  run: DelegateRunRecord,
  cancelledBy: string,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  if (provider.type !== 'webhook') return;
  const target = provider.cancel_url || provider.url;
  if (!target || !isSafeDelegateUrl(target)) return;
  const rawBody = JSON.stringify({
    event: 'delegate.cancel',
    run_id: run.id,
    card_id: run.card_id,
    lease_id: run.lease_id,
    external_ref: run.external_ref,
    cancelled_by: cancelledBy,
  });
  const secret = loadDelegateSecret(providerId, provider);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Dasks-Run-Id': run.id,
  };
  if (secret) headers['X-Dasks-Signature'] = signDelegatePayload(rawBody, secret);
  try {
    const f = opts.fetchImpl ?? fetch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5_000);
    await f(target, { method: 'POST', headers, body: rawBody, signal: ac.signal }).finally(() => clearTimeout(timer));
  } catch { /* best effort: token is already revoked & lease released locally */ }
}
