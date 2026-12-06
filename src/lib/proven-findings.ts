import { HttpError } from './write.ts';

export const FINDING_SEVERITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const PROOF_KINDS = ['test', 'command', 'static-invariant', 'unproven'] as const;
export type ProofKind = (typeof PROOF_KINDS)[number];

export const PROVEN_REVIEW_MODES = ['shadow', 'enforce'] as const;
export type ProvenReviewMode = (typeof PROVEN_REVIEW_MODES)[number];

export const ALWAYS_BLOCK_TAGS = new Set(['security', 'data-loss', 'approval', 'money']);
export const MAX_FINDINGS = 200;

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const FINDING_ID_RE = /^[A-Za-z0-9._-]{1,40}$/;

export interface ReviewFinding {
  id: string;
  severity: FindingSeverity;
  file: string;
  line?: number;
  summary: string;
  tag?: string;
  proof_kind: ProofKind;
  proof_command?: string;
  proof_output?: string;
}

export interface FindingsEvaluation {
  mode: ProvenReviewMode;
  total: number;
  proven_blocking: number;
  unproven_blocking: number;
  advisory: number;
  effective_blocking: number;
  would_downgrade: string[];
  downgraded: string[];
}

const bad = (msg: string) => new HttpError(400, msg);

function cleanStr(v: unknown, field: string, max: number, required = true): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${field} must be a non-empty string`);
    return undefined;
  }
  if (typeof v !== 'string') throw bad(`${field} must be a string`);
  if (v.length > max) throw bad(`${field} exceeds ${max} characters`);
  if (CONTROL_RE.test(v)) throw bad(`${field} must not contain control characters`);
  if (!v.isWellFormed()) throw bad(`${field} is not valid Unicode (lone surrogate)`);
  return v;
}

export function validateFindings(raw: unknown): ReviewFinding[] {
  if (!Array.isArray(raw)) throw bad('findings must be an array');
  if (raw.length > MAX_FINDINGS) throw bad(`findings cannot exceed ${MAX_FINDINGS} entries`);
  const seen = new Set<string>();
  const out: ReviewFinding[] = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const where = `findings[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw bad(`${where} must be an object`);
    }
    const o = item as Record<string, unknown>;
    const id = cleanStr(o.id, `${where}.id`, 40, true)!;
    if (!FINDING_ID_RE.test(id)) throw bad(`${where}.id must match [A-Za-z0-9._-]{1,40}`);
    if (seen.has(id)) throw bad(`${where}.id "${id}" is duplicated`);
    seen.add(id);

    const severity = o.severity;
    if (typeof severity !== 'string' || !(FINDING_SEVERITIES as readonly string[]).includes(severity)) {
      throw bad(`${where}.severity must be one of ${FINDING_SEVERITIES.join(' | ')}`);
    }
    const file = cleanStr(o.file, `${where}.file`, 300, true)!;
    let line: number | undefined;
    if (o.line !== undefined && o.line !== null) {
      if (typeof o.line !== 'number' || !Number.isInteger(o.line) || o.line < 1 || o.line > 1_000_000) {
        throw bad(`${where}.line must be a positive integer`);
      }
      line = o.line;
    }
    const summary = cleanStr(o.summary, `${where}.summary`, 1000, true)!;
    const tagRaw = cleanStr(o.tag, `${where}.tag`, 40, false);
    const tag = tagRaw ? tagRaw.trim().toLowerCase().replace(/\s+/g, '-') : undefined;

    const proofKind = o.proof_kind;
    if (typeof proofKind !== 'string' || !(PROOF_KINDS as readonly string[]).includes(proofKind)) {
      throw bad(`${where}.proof_kind must be one of ${PROOF_KINDS.join(' | ')}`);
    }
    const proofCommand = cleanStr(o.proof_command, `${where}.proof_command`, 500, false);
    const proofOutput = cleanStr(o.proof_output, `${where}.proof_output`, 4000, false);

    if ((proofKind === 'test' || proofKind === 'command') && !proofOutput) {
      throw bad(`${where}: proof_kind "${proofKind}" requires a non-empty proof_output`);
    }

    out.push({
      id,
      severity: severity as FindingSeverity,
      file,
      ...(line !== undefined ? { line } : {}),
      summary,
      ...(tag ? { tag } : {}),
      proof_kind: proofKind as ProofKind,
      ...(proofCommand ? { proof_command: proofCommand } : {}),
      ...(proofOutput ? { proof_output: proofOutput } : {}),
    });
  }
  return out;
}

export function isFindingProven(f: ReviewFinding): boolean {
  if (f.tag && ALWAYS_BLOCK_TAGS.has(f.tag)) return true;
  if (f.proof_kind === 'test' || f.proof_kind === 'command') return Boolean(f.proof_output?.trim());
  if (f.proof_kind === 'static-invariant') return Boolean(f.proof_output?.trim() || f.proof_command?.trim());
  return false;
}

export function evaluateFindings(findings: readonly ReviewFinding[], mode: ProvenReviewMode = 'shadow'): FindingsEvaluation {
  let provenBlocking = 0;
  let unprovenBlocking = 0;
  let advisory = 0;
  const wouldDowngrade: string[] = [];
  const downgraded: string[] = [];

  for (const f of findings) {
    const high = f.severity === 'P0' || f.severity === 'P1' || (f.tag !== undefined && ALWAYS_BLOCK_TAGS.has(f.tag));
    if (!high) {
      advisory++;
      continue;
    }
    if (isFindingProven(f)) {
      provenBlocking++;
    } else {
      unprovenBlocking++;
      wouldDowngrade.push(f.id);
      if (mode === 'enforce') {
        downgraded.push(f.id);
        advisory++;
      }
    }
  }

  const effectiveBlocking = mode === 'enforce' ? provenBlocking : provenBlocking + unprovenBlocking;
  return {
    mode,
    total: findings.length,
    proven_blocking: provenBlocking,
    unproven_blocking: unprovenBlocking,
    advisory,
    effective_blocking: effectiveBlocking,
    would_downgrade: wouldDowngrade,
    downgraded,
  };
}

export interface ProofRateRow {
  reviewer: string;
  runs: number;
  total_findings: number;
  proven: number;
  unproven: number;
  proof_rate: number;
}

export function summarizeProofRates(rows: ReadonlyArray<{ reviewer?: unknown; findings?: unknown }>): ProofRateRow[] {
  const acc: Record<string, { runs: number; total: number; proven: number; unproven: number }> = Object.create(null);
  for (const row of rows) {
    const reviewer = typeof row.reviewer === 'string' && row.reviewer.trim() ? row.reviewer.trim() : 'unknown';
    const findings = Array.isArray(row.findings) ? (row.findings as ReviewFinding[]) : [];
    const cur = acc[reviewer] ?? (acc[reviewer] = { runs: 0, total: 0, proven: 0, unproven: 0 });
    cur.runs++;
    for (const f of findings) {
      if (!f || typeof f !== 'object') continue;
      cur.total++;
      if (isFindingProven(f)) cur.proven++;
      else cur.unproven++;
    }
  }
  return Object.keys(acc)
    .sort()
    .map((reviewer) => {
      const s = acc[reviewer];
      return {
        reviewer,
        runs: s.runs,
        total_findings: s.total,
        proven: s.proven,
        unproven: s.unproven,
        proof_rate: s.total > 0 ? Math.round((s.proven / s.total) * 1000) / 1000 : 1,
      };
    });
}
