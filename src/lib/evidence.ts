// Structured verification evidence per card: data/evidence/<goal>/<slug>.json.
// Stored outside the markdown task frontmatter so task files stay scalar and within MAX_TASK_BYTES (4 KB), while
// humans review concrete proof (CI commit SHA, deterministic checks, screenshots/logs/PRs) instead of raw diffs.
import path from 'node:path';
import { TASK_ID_RE } from './schema.ts';
import { commitFiles, HttpError, isoLocal, readTask, safeAbs, withRepoLock } from './write.ts';
import { hasKeyShape } from './secret-shapes.ts';
import { redact } from './redact.ts';
import { activeLeaseFor, assertLeaseHeld } from './leases-store.ts';
import { isHumanActor } from './team.ts';
import { prLogFile, type PrStamp, prStamp } from './pr-links.ts';
import * as boardFiles from './board-files.ts';

function looksLikeSecret(text: string): boolean {
  if (!text) return false;
  return hasKeyShape(text) || redact(text) !== text;
}

export const CHECK_STATUSES = ['pass', 'fail', 'skip'] as const;
export type CheckStatus = typeof CHECK_STATUSES[number];
export const ARTIFACT_KINDS = ['screenshot', 'log', 'trace', 'pr', 'link'] as const;
export type ArtifactKind = typeof ARTIFACT_KINDS[number];

export interface EvidenceCheck {
  name: string;
  status: CheckStatus;
  detail?: string;
}

export interface EvidenceArtifact {
  kind: ArtifactKind;
  label: string;
  url: string;
}

export interface EvidenceBundle {
  card: string;
  card_version: number;
  ci_sha?: string;
  checks: EvidenceCheck[];
  artifacts: EvidenceArtifact[];
  summary: string;
  recorded_by: string;
  recorded_at: string;
}

export interface WriteEvidenceInput {
  ci_sha?: string;
  checks?: unknown;
  artifacts?: unknown;
  summary?: string;
  expected_version?: number;
  lease_id?: string;
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_CHECKS = 40;
const MAX_ARTIFACTS = 20;

export function evidenceRelPath(cardId: string): string {
  const m = TASK_ID_RE.exec(cardId);
  if (!m) throw new HttpError(400, `bad task id "${cardId}"`);
  return path.join('data', 'evidence', m[1], `${m[2]}.json`);
}

/** The stored bundle without the PR it was recorded on: that is for the handoff (pr-links.ts), and may name a PR the card
 *  dropped. Bundles of one kit version also hold a swap count. */
function withoutPrStamp(stored: EvidenceBundle & Partial<PrStamp> & { pr_replaced?: unknown }): EvidenceBundle {
  const { card_pr: _pr, pr_replaced: _count, ...bundle } = stored;
  return bundle;
}

export function readEvidence(root: string, cardId: string): EvidenceBundle | null {
  let rel: string;
  try { rel = evidenceRelPath(cardId); } catch { return null; }
  const abs = safeAbs(root, rel);
  if (!boardFiles.existsSync(abs)) return null;
  try {
    const j = JSON.parse(boardFiles.readFileSync(abs, 'utf8'));
    if (j && typeof j === 'object' && j.card === cardId && Array.isArray(j.checks)) return withoutPrStamp(j);
    return null;
  } catch { return null; }
}

function normChecks(raw: unknown): EvidenceCheck[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'checks must be a list of {name, status, detail?}');
  if (raw.length > MAX_CHECKS) throw new HttpError(400, `at most ${MAX_CHECKS} checks per evidence bundle`);
  const out: EvidenceCheck[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, 'each check must be an object');
    const name = String((item as any).name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const status = String((item as any).status ?? '').trim();
    const detail = (item as any).detail !== undefined ? String((item as any).detail).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (!name) throw new HttpError(400, 'check name is required');
    if (!(CHECK_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, `check status must be ${CHECK_STATUSES.join('|')}`);
    if (looksLikeSecret(name) || looksLikeSecret(detail)) throw new HttpError(400, 'evidence text looks like a secret');
    out.push({ name, status: status as CheckStatus, ...(detail ? { detail } : {}) });
  }
  return out;
}

function normArtifacts(raw: unknown): EvidenceArtifact[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'artifacts must be a list of {kind, label, url}');
  if (raw.length > MAX_ARTIFACTS) throw new HttpError(400, `at most ${MAX_ARTIFACTS} artifacts per evidence bundle`);
  const out: EvidenceArtifact[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(400, 'each artifact must be an object');
    const kind = String((item as any).kind ?? '').trim();
    const label = String((item as any).label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const url = String((item as any).url ?? '').trim().slice(0, 600);
    if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, `artifact kind must be ${ARTIFACT_KINDS.join('|')}`);
    if (!label) throw new HttpError(400, 'artifact label is required');
    if (!url || /[\r\n\0]/.test(url) || !/^(?:https?:\/\/|\/|data\/|artifacts\/)/i.test(url)) {
      throw new HttpError(400, 'artifact url must be an http(s) URL or safe relative path');
    }
    if (looksLikeSecret(label) || looksLikeSecret(url)) throw new HttpError(400, 'artifact looks like a secret');
    out.push({ kind: kind as ArtifactKind, label, url });
  }
  return out;
}

export function writeEvidence(
  root: string,
  cardId: string,
  input: WriteEvidenceInput,
  actor: string,
  opts: { requireLease?: boolean; now?: Date } = {},
): EvidenceBundle {
  const rel = evidenceRelPath(cardId);
  const ciSha = input.ci_sha !== undefined ? String(input.ci_sha).trim() : '';
  if (ciSha && !SHA_RE.test(ciSha)) throw new HttpError(400, 'ci_sha must be 7-40 hex characters');
  const checks = normChecks(input.checks);
  const artifacts = normArtifacts(input.artifacts);
  const summary = String(input.summary ?? '').replace(/\r/g, '').trim().slice(0, 1000);
  if (looksLikeSecret(summary)) throw new HttpError(400, 'evidence summary looks like a secret');
  if (!checks.length && !artifacts.length && !summary && !ciSha) {
    throw new HttpError(400, 'provide at least one of ci_sha, checks, artifacts, or summary');
  }

  return withRepoLock(root, () => {
    const cur = readTask(root, cardId);
    const curVer = Number(cur.version || 0);
    if (input.expected_version !== undefined && input.expected_version !== curVer) {
      throw new HttpError(409, `version conflict: card is at version ${curVer}, sent ${input.expected_version}`, { current_version: curVer });
    }
    const existingLease = !isHumanActor(actor) ? activeLeaseFor(root, 'card', cardId) : null;
    if (opts.requireLease || input.lease_id || existingLease) {
      assertLeaseHeld(root, 'card', cardId, actor, String(input.lease_id || ''));
    }
    const bundle: EvidenceBundle & PrStamp = {
      card: cardId,
      card_version: curVer,
      ...(ciSha ? { ci_sha: ciSha.toLowerCase() } : {}),
      checks,
      artifacts,
      summary,
      recorded_by: actor,
      recorded_at: isoLocal(opts.now),
      ...prStamp(cur),
    };
    commitFiles(root, [{ rel, content: JSON.stringify(bundle, null, 2) + '\n' }, ...(cur.pr && !bundle.ci_sha ? [] : prLogFile(root, cur, { head: bundle.ci_sha, at: bundle.recorded_at }))], `${actor}: ${cardId} evidence recorded`);
    return withoutPrStamp(bundle);
  });
}
