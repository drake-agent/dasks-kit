import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { codeOf } from './unknown.ts';

export const DEFAULT_BREAKER_THRESHOLD = 2;
export const DEFAULT_CANCEL_COOLDOWN_MS = 2 * 60 * 60_000;
export const MAX_BREAKER_ENTRIES = 500;
export const MIN_FAILURE_ELAPSED_MS = 15_000;

export interface BreakerEntry {
  card: string;
  fingerprint: string;
  failures: number;
  tripped: boolean;
  last_at: string;
  last_reason: string;
  cancel_guard?: boolean;
  expires_at?: string;
}

export interface BreakerState {
  version: 1;
  entries: Record<string, BreakerEntry>;
}

export interface FingerprintInput {
  status?: string;
  lane?: string;
  title?: string;
  body?: string;
  specText?: string;
  touches?: string[] | string;
  spec_state?: string;
}

const fileChains = new Map<string, Promise<unknown>>();
function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const prev = fileChains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  fileChains.set(key, next);
  next.finally(() => { if (fileChains.get(key) === next) fileChains.delete(key); });
  return next;
}

const RUNNER_NOTE_LINE = /^\s*-\s+\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?\s+(?:runner|claude|codex)@[^\s:]+\s*:/i;
const ARCHIVE_MARKER_LINE = /^\s*-\s+\(\d+\s+older\s+notes?:/i;
const BREAKER_NOTE_LINE = /^\s*-\s+.*circuit-breaker:/i;

export function normalizeBodyForFingerprint(body: string): string {
  return String(body ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !RUNNER_NOTE_LINE.test(line) && !ARCHIVE_MARKER_LINE.test(line) && !BREAKER_NOTE_LINE.test(line))
    .join('\n')
    .trim();
}

export function cardFingerprint(input: FingerprintInput): string {
  const touches = Array.isArray(input.touches)
    ? [...input.touches].map((s) => s.trim()).filter(Boolean).sort().join(',')
    : String(input.touches ?? '').trim();
  const content = input.specText && input.specText.trim()
    ? `spec:${input.specText.replace(/\r\n/g, '\n').trim()}`
    : `body:${normalizeBodyForFingerprint(input.body ?? '')}`;
  const payload = JSON.stringify({
    status: String(input.status ?? '').trim(),
    lane: String(input.lane ?? '').trim(),
    title: String(input.title ?? '').trim(),
    spec_state: String(input.spec_state ?? '').trim(),
    touches,
    content,
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

const TRANSIENT_STOP_RE = /rate[ _-]?limit|usage limit|quota|too many requests|\b429\b|\b50[0234]\b|econnrefused|econnreset|etimedout|enotfound|network|socket hang up|runner (?:was )?stopped|runner restarted|sigterm|sigint|fenced|stale-run|could not (?:set up|confirm)|board did not answer|gitleaks is not installed/i;
const CANCEL_GUARD_RE = /cancel[- ]?guard|not cancelled|open dependenc|waiting on dep|supersed/i;
const EXPLICIT_FAILURE_RE = /result:\s*stopped|exited\s+[1-9]|no commits|gitleaks flagged|timeout:/i;

export function shouldIgnoreStop(reason: string, elapsedMs?: number): boolean {
  const r = String(reason ?? '').trim();
  if (!r) return true;
  if (TRANSIENT_STOP_RE.test(r)) return true;
  if (typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < MIN_FAILURE_ELAPSED_MS && !EXPLICIT_FAILURE_RE.test(r)) {
    return true;
  }
  return false;
}

export function isCancelGuardStop(reason: string): boolean {
  return CANCEL_GUARD_RE.test(String(reason ?? ''));
}

export function emptyBreakerState(): BreakerState {
  return { version: 1, entries: {} };
}

export function loadBreaker(file: string): BreakerState {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (codeOf(e) === 'ENOENT') return emptyBreakerState(); throw e; }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.entries !== 'object' || !parsed.entries || Array.isArray(parsed.entries)) {
      return emptyBreakerState();
    }
    const entries: Record<string, BreakerEntry> = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const e = v as Partial<BreakerEntry>;
      if (typeof e.card !== 'string' || typeof e.fingerprint !== 'string' || typeof e.failures !== 'number' || !Number.isInteger(e.failures) || typeof e.tripped !== 'boolean') continue;
      entries[k] = {
        card: e.card,
        fingerprint: e.fingerprint,
        failures: Math.max(0, e.failures),
        tripped: e.tripped,
        last_at: typeof e.last_at === 'string' ? e.last_at : '',
        last_reason: typeof e.last_reason === 'string' ? e.last_reason : '',
        ...(e.cancel_guard ? { cancel_guard: true } : {}),
        ...(typeof e.expires_at === 'string' ? { expires_at: e.expires_at } : {}),
      };
    }
    return { version: 1, entries };
  } catch {
    return emptyBreakerState();
  }
}

export function trimBreakerEntries(entries: Record<string, BreakerEntry>, max = MAX_BREAKER_ENTRIES): Record<string, BreakerEntry> {
  const list = Object.entries(entries);
  if (list.length <= max) return entries;
  list.sort(([, a], [, b]) => {
    if (a.tripped !== b.tripped) return a.tripped ? -1 : 1;
    return Date.parse(b.last_at || '1970-01-01T00:00:00Z') - Date.parse(a.last_at || '1970-01-01T00:00:00Z');
  });
  return Object.fromEntries(list.slice(0, max));
}

export function saveBreaker(file: string, state: BreakerState): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const trimmed: BreakerState = { version: 1, entries: trimBreakerEntries(state.entries) };
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function isBreakerTripped(entry: BreakerEntry | undefined, currentFingerprint: string, nowMs = Date.now()): boolean {
  if (!entry || !entry.tripped) return false;
  if (entry.fingerprint !== currentFingerprint) return false;
  if (entry.expires_at) {
    const exp = Date.parse(entry.expires_at);
    if (Number.isFinite(exp) && nowMs >= exp) return false;
  }
  return true;
}

export interface RecordFailureOpts {
  file: string;
  card: string;
  reason: string;
  elapsedMs?: number;
  threshold?: number;
  cancelCooldownMs?: number;
  now?: Date;
  getFingerprint: () => Promise<string> | string;
  postTripNote?: (note: string) => Promise<void>;
}

export interface RecordFailureResult {
  ignored: boolean;
  tripped: boolean;
  newlyTripped: boolean;
  entry?: BreakerEntry;
}

export function recordBreakerFailure(opts: RecordFailureOpts): Promise<RecordFailureResult> {
  return withFileLock(opts.file, async () => {
    if (shouldIgnoreStop(opts.reason, opts.elapsedMs)) {
      return { ignored: true, tripped: false, newlyTripped: false };
    }
    const threshold = Math.max(1, Math.floor(opts.threshold ?? DEFAULT_BREAKER_THRESHOLD));
    const now = opts.now ?? new Date();
    const nowIso = now.toISOString();
    const fpBefore = await opts.getFingerprint();
    const state = loadBreaker(opts.file);
    const prev = state.entries[opts.card];
    const sameFp = prev && prev.fingerprint === fpBefore && (!prev.expires_at || Date.parse(prev.expires_at) > now.getTime());
    const failures = sameFp ? prev.failures + 1 : 1;
    const cancelGuard = isCancelGuardStop(opts.reason);
    const tripped = failures >= threshold;
    const newlyTripped = tripped && !(sameFp && prev.tripped);

    let fpFinal = fpBefore;
    if (newlyTripped && opts.postTripNote) {
      const note = cancelGuard
        ? `circuit-breaker: paused for ${Math.round((opts.cancelCooldownMs ?? DEFAULT_CANCEL_COOLDOWN_MS) / 60_000)}m after ${failures} consecutive cancel-guard stops (${opts.reason.slice(0, 180)}).`
        : `circuit-breaker: parked after ${failures} consecutive failed runs on unchanged card text (${opts.reason.slice(0, 180)}). Edit the card or spec to re-arm.`;
      try {
        await opts.postTripNote(note);
        fpFinal = await opts.getFingerprint();
      } catch {
      }
    }

    const entry: BreakerEntry = {
      card: opts.card,
      fingerprint: fpFinal,
      failures,
      tripped,
      last_at: nowIso,
      last_reason: opts.reason.slice(0, 300),
      ...(cancelGuard ? { cancel_guard: true } : {}),
      ...(tripped && cancelGuard ? { expires_at: new Date(now.getTime() + (opts.cancelCooldownMs ?? DEFAULT_CANCEL_COOLDOWN_MS)).toISOString() } : {}),
    };
    state.entries[opts.card] = entry;
    saveBreaker(opts.file, state);
    return { ignored: false, tripped, newlyTripped, entry };
  });
}

export function recordBreakerSuccess(file: string, card: string): Promise<void> {
  return withFileLock(file, async () => {
    const state = loadBreaker(file);
    if (!(card in state.entries)) return;
    delete state.entries[card];
    saveBreaker(file, state);
  });
}
