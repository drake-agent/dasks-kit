import fs from 'node:fs';
import { configFile } from './config.ts';
import { HttpError } from './write.ts';
import { PROVEN_REVIEW_MODES, type ProvenReviewMode } from './proven-findings.ts';
import { codeOf, messageOf } from './unknown.ts';

export interface BreakerPolicy {
  enabled: boolean;
  threshold: number;
}

export interface RunnerPolicy {
  max_parallel: number;
  poll_minutes: number;
  hold_import_overlap: boolean;
  split_heavy_queue: boolean;
  max_heavy_parallel: number;
  proven_review_mode: ProvenReviewMode;
  breaker: BreakerPolicy;
}

export interface ResolvedRunnerPolicy extends RunnerPolicy {
  host: string;
  source: 'default' | 'host';
}

export const DEFAULT_RUNNER_POLICY: RunnerPolicy = {
  max_parallel: 2,
  poll_minutes: 5,
  hold_import_overlap: true,
  split_heavy_queue: false,
  max_heavy_parallel: 1,
  proven_review_mode: 'shadow',
  breaker: {
    enabled: true,
    threshold: 2,
  },
};

const HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function normalizeHost(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'default';
  if (!HOST_RE.test(s) || FORBIDDEN_KEYS.has(s)) {
    throw new HttpError(400, 'host must be 1-64 characters of letters, digits, ., _ or -');
  }
  return s;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function sanitizePolicyPatch(raw: unknown): Partial<RunnerPolicy> {
  if (!isPlainObject(raw)) return {};
  const out: Partial<RunnerPolicy> = {};
  if (Object.hasOwn(raw, 'max_parallel')) {
    const v = raw.max_parallel;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 32) out.max_parallel = v;
  }
  if (Object.hasOwn(raw, 'poll_minutes')) {
    const v = raw.poll_minutes;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1440) out.poll_minutes = v;
  }
  if (Object.hasOwn(raw, 'hold_import_overlap') && typeof raw.hold_import_overlap === 'boolean') {
    out.hold_import_overlap = raw.hold_import_overlap;
  }
  if (Object.hasOwn(raw, 'split_heavy_queue') && typeof raw.split_heavy_queue === 'boolean') {
    out.split_heavy_queue = raw.split_heavy_queue;
  }
  if (Object.hasOwn(raw, 'max_heavy_parallel')) {
    const v = raw.max_heavy_parallel;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 16) out.max_heavy_parallel = v;
  }
  if (Object.hasOwn(raw, 'proven_review_mode')) {
    const v = raw.proven_review_mode;
    if (typeof v === 'string' && (PROVEN_REVIEW_MODES as readonly string[]).includes(v)) {
      out.proven_review_mode = v as ProvenReviewMode;
    }
  }
  if (Object.hasOwn(raw, 'breaker') && isPlainObject(raw.breaker)) {
    const b = raw.breaker;
    const enabled = Object.hasOwn(b, 'enabled') && typeof b.enabled === 'boolean' ? b.enabled : undefined;
    const threshold = Object.hasOwn(b, 'threshold') && typeof b.threshold === 'number' && Number.isInteger(b.threshold) && b.threshold >= 1 && b.threshold <= 20
      ? b.threshold
      : undefined;
    if (enabled !== undefined || threshold !== undefined) {
      out.breaker = {
        enabled: enabled ?? DEFAULT_RUNNER_POLICY.breaker.enabled,
        threshold: threshold ?? DEFAULT_RUNNER_POLICY.breaker.threshold,
      };
    }
  }
  return out;
}

function mergePolicy(base: RunnerPolicy, patch: Partial<RunnerPolicy>): RunnerPolicy {
  return {
    ...base,
    ...patch,
    breaker: {
      ...base.breaker,
      ...(patch.breaker ?? {}),
    },
  };
}

/** GET /api/runner-config as a runner reads it: null from a board that serves no policy; a value it does not know is the
 *  default. */
export function policyReply(v: unknown): ResolvedRunnerPolicy | null {
  if (!isPlainObject(v) || typeof v.hold_import_overlap !== 'boolean') return null;
  return { ...mergePolicy(DEFAULT_RUNNER_POLICY, sanitizePolicyPatch(v)), host: String(v.host ?? ''), source: v.source === 'host' ? 'host' : 'default' };
}

export function resolveRunnerConfig(root: string, hostParam?: string | null): ResolvedRunnerPolicy {
  const host = normalizeHost(hostParam);
  const file = configFile(root);
  let doc: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed)) throw new Error('config.json root must be a JSON object');
    doc = parsed;
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') {
      throw new HttpError(503, `runner config unavailable: ${file} is unreadable (${messageOf(e)})`);
    }
  }

  let effective: RunnerPolicy = { ...DEFAULT_RUNNER_POLICY, breaker: { ...DEFAULT_RUNNER_POLICY.breaker } };
  if (Object.hasOwn(doc, 'runner')) {
    effective = mergePolicy(effective, sanitizePolicyPatch(doc.runner));
  }

  let source: 'default' | 'host' = 'default';
  if (Object.hasOwn(doc, 'runners') && isPlainObject(doc.runners)) {
    const runners = doc.runners;
    if (Object.hasOwn(runners, 'default')) {
      effective = mergePolicy(effective, sanitizePolicyPatch(runners.default));
    }
    if (host !== 'default' && Object.hasOwn(runners, 'hosts') && isPlainObject(runners.hosts)) {
      const hosts = runners.hosts;
      if (Object.hasOwn(hosts, host)) {
        effective = mergePolicy(effective, sanitizePolicyPatch(hosts[host]));
        source = 'host';
      }
    }
  }

  return { host, source, ...effective };
}
