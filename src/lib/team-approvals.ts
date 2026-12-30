// Team approvals ledger: data/decisions/approvals.jsonl, HMAC-chained with approvals.head in secretsDir().
// Kept separate from the personal single-user decisions/ledger.jsonl so personal invariants stay 100% intact while
// team mode supports:
//   - multi-member human attribution (`who`: member handle, never hardcoded "user")
//   - channel provenance (`source`: "web" | "slack")
//   - non-card governance approvals (`target_type`: "project_promote" | "project_archive" | "card_review" | "card_merge" | "card_ask")
//   - idempotent re-clicks by the same member + distinct multi-member approvals (e.g. Tier 2 peer review)
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { sameBytes } from './same-bytes.ts';
import { codeOf } from './unknown.ts';

export const APPROVAL_TARGET_TYPES = ['project_promote', 'project_archive', 'card_review', 'card_merge', 'card_ask'] as const;
export type ApprovalTargetType = typeof APPROVAL_TARGET_TYPES[number];
export type ApprovalSource = 'web' | 'slack';

export interface TeamApproval {
  v: 1;
  seq: number;
  at: string;
  who: string;
  source: ApprovalSource;
  session: string;
  target_type: ApprovalTargetType;
  target_id: string;
  revision: number;
  choice: string;
  scope: string;
  scope_hash: string;
  comment: string;
  prev: string;
  sig: string;
}

export interface AppendApprovalInput {
  who: string;
  source: ApprovalSource;
  session: string;
  target_type: ApprovalTargetType;
  target_id: string;
  revision: number;
  choice: string;
  scope: string;
  comment?: string;
}

const GENESIS = '0'.repeat(64);
const hashHex = (s: string) => createHash('sha256').update(s).digest('hex');
const hmacHex = (key: Buffer, s: string) => createHmac('sha256', key).update(s).digest('hex');

export function approvalsLedgerPath(root: string): string {
  return path.join(root, 'data', 'decisions', 'approvals.jsonl');
}

export function approvalEntryId(e: Pick<TeamApproval, 'seq' | 'at'>): string {
  return `A-${e.at.slice(0, 10).replace(/-/g, '')}-${String(e.seq).padStart(3, '0')}`;
}

function canonicalPayload(e: Omit<TeamApproval, 'sig'>): string {
  return JSON.stringify({
    v: e.v,
    seq: e.seq,
    at: e.at,
    who: e.who,
    source: e.source,
    session: e.session,
    target_type: e.target_type,
    target_id: e.target_id,
    revision: e.revision,
    choice: e.choice,
    scope: e.scope,
    scope_hash: e.scope_hash,
    comment: e.comment,
    prev: e.prev,
  });
}

function readHead(headFile: string): { seq: number; hash: string } | null {
  try {
    const raw = fs.readFileSync(headFile, 'utf8').trim(); // not-board: secrets head
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (Number.isInteger(j?.seq) && typeof j?.hash === 'string') return { seq: j.seq, hash: j.hash };
    throw new Error('corrupt approvals.head');
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw e;
  }
}

function atomicWriteFile(file: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // not-board: decisions ledger
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  const buf = Buffer.from(content, 'utf8');
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'w', mode); // not-board: decisions ledger
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.writeSync(fd, buf, offset, buf.length - offset); // not-board: decisions ledger
      if (n <= 0) throw new Error('short write while updating decisions ledger');
      offset += n;
    }
    fs.fsyncSync(fd); // not-board: decisions ledger
    fs.closeSync(fd); // not-board: decisions ledger
    fd = null;
    fs.renameSync(tmp, file); // not-board: decisions ledger
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } // not-board: decisions ledger
    try { fs.unlinkSync(tmp); } catch { /* ignore */ } // not-board: decisions ledger
    throw e;
  }
}

function writeHead(headFile: string, seq: number, hash: string): void {
  atomicWriteFile(headFile, JSON.stringify({ seq, hash }) + '\n', 0o600);
}

export function verifyApprovalsLedger(file: string, key: Buffer, headFile?: string): TeamApproval[] {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { // not-board: decisions ledger
    if (codeOf(e) === 'ENOENT') {
      const head = headFile ? readHead(headFile) : null;
      if (head && head.seq > 0) throw new Error(`approvals ledger missing (head expected seq ${head.seq})`);
      return [];
    }
    throw e;
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  const out: TeamApproval[] = [];
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e: TeamApproval;
    try { e = JSON.parse(lines[i]); } catch { throw new Error(`approvals line ${i + 1}: bad JSON`); }
    const expectedSeq = i + 1;
    if (e.v !== 1 || e.seq !== expectedSeq) throw new Error(`approvals line ${i + 1}: bad seq ${e.seq} (want ${expectedSeq})`);
    if (e.prev !== prev) throw new Error(`approvals line ${i + 1}: broken chain`);
    if (e.scope_hash !== hashHex(e.scope)) throw new Error(`approvals line ${i + 1}: scope_hash mismatch`);
    const { sig, ...rest } = e;
    const want = hmacHex(key, canonicalPayload(rest));
    if (typeof sig !== 'string' || !sameBytes(Buffer.from(sig), Buffer.from(want))) {
      throw new Error(`approvals line ${i + 1}: invalid signature`);
    }
    prev = hashHex(lines[i]);
    out.push(e);
  }
  if (headFile) {
    const head = readHead(headFile);
    if (head) {
      if (out.length < head.seq) throw new Error(`approvals ledger truncated (have ${out.length}, head is ${head.seq})`);
      if (out.length === head.seq && prev !== head.hash) throw new Error('approvals ledger head hash mismatch');
    }
  }
  return out;
}

/** Cross-process exclusive lock for approvals.jsonl + approvals.head so concurrent writers never collide on seq/prev. */
export function withLedgerLock<T>(file: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // not-board: decisions ledger
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5_000;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600); // not-board: decisions ledger lock
      fs.writeSync(fd, `${process.pid}\n`);
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lock); // not-board: decisions ledger lock
        if (Date.now() - st.mtimeMs > 30_000) {
          fs.unlinkSync(lock); // not-board: stale ledger lock
          continue;
        }
      } catch { continue; }
      if (Date.now() >= deadline) throw new Error('approvals ledger busy (lock timeout)');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lock); } catch { /* ignore */ } // not-board: decisions ledger lock
  }
}

export interface PreparedApproval {
  entry: TeamApproval;
  duplicate: boolean;
  line: string;
}

/** Validate the ledger and compute the next signed entry WITHOUT writing it yet (caller must hold withLedgerLock). */
export function prepareTeamApproval(
  file: string,
  key: Buffer,
  input: AppendApprovalInput,
  headFile?: string,
  now = new Date(),
): PreparedApproval {
  const existing = verifyApprovalsLedger(file, key, headFile);
  const scopeHash = hashHex(input.scope);
  // Check the member's LATEST decision on this exact target/revision/scope:
  // re-clicking the same choice is idempotent, while changing choice (e.g. approve -> reject)
  // appends a new superseding signed entry so mergeOkAt / audits reflect the latest choice.
  let latestByWho: TeamApproval | undefined;
  for (let i = existing.length - 1; i >= 0; i--) {
    const e = existing[i];
    if (
      e.target_type === input.target_type
      && e.target_id === input.target_id
      && e.revision === input.revision
      && e.scope_hash === scopeHash
      && e.who === input.who
    ) {
      latestByWho = e;
      break;
    }
  }
  if (latestByWho && latestByWho.choice === input.choice) {
    return { entry: latestByWho, duplicate: true, line: JSON.stringify(latestByWho) };
  }

  let prev = GENESIS;
  if (existing.length > 0) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); // not-board: decisions ledger
    prev = hashHex(lines[lines.length - 1]);
  }
  const base: Omit<TeamApproval, 'sig'> = {
    v: 1,
    seq: existing.length + 1,
    at: now.toISOString(),
    who: input.who,
    source: input.source,
    session: input.session,
    target_type: input.target_type,
    target_id: input.target_id,
    revision: input.revision,
    choice: input.choice,
    scope: input.scope,
    scope_hash: scopeHash,
    comment: String(input.comment || '').replace(/\s+/g, ' ').trim().slice(0, 400),
    prev,
  };
  const entry: TeamApproval = { ...base, sig: hmacHex(key, canonicalPayload(base)) };
  return { entry, duplicate: false, line: JSON.stringify(entry) };
}

/** Flush a previously prepared entry atomically via temp+fsync+rename (caller must hold withLedgerLock). */
export function commitPreparedApproval(file: string, prepared: PreparedApproval, headFile?: string): void {
  if (prepared.duplicate) return;
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch (e) { // not-board: decisions ledger
    if (codeOf(e) !== 'ENOENT') throw e;
  }
  const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
  atomicWriteFile(file, `${prefix}${prepared.line}\n`, 0o600);
  if (headFile) writeHead(headFile, prepared.entry.seq, hashHex(prepared.line));
}

/** Append an approval entry idempotently per (target_type, target_id, revision, scope_hash, who).
 *  If the same member already signed this exact target/revision/scope, returns `{ entry, duplicate: true }` without
 *  writing a second row. A different member signing the same target succeeds (supports multi-approver Tier 2). */
export function recordTeamApproval(
  file: string,
  key: Buffer,
  input: AppendApprovalInput,
  headFile?: string,
  now = new Date(),
): { entry: TeamApproval; duplicate: boolean } {
  return withLedgerLock(file, () => {
    const prepared = prepareTeamApproval(file, key, input, headFile, now);
    commitPreparedApproval(file, prepared, headFile);
    return { entry: prepared.entry, duplicate: prepared.duplicate };
  });
}

/** Find all verified approvals for one exact target/revision/scope. */
export function findTeamApprovals(
  file: string,
  key: Buffer,
  targetType: ApprovalTargetType,
  targetId: string,
  revision: number,
  scopeHash: string,
  headFile?: string,
): TeamApproval[] {
  return verifyApprovalsLedger(file, key, headFile).filter(
    (e) => e.target_type === targetType && e.target_id === targetId && e.revision === revision && e.scope_hash === scopeHash,
  );
}

/** Convert verified card_merge / card_review team approvals into the shape mergeOkAt expects. */
export function teamMergeLedgerEntries(file: string, key: Buffer, headFile?: string): Array<{ seq: number; card: string; who: string; choice: string; scope: string }> {
  return verifyApprovalsLedger(file, key, headFile)
    .filter((e) => e.target_type === 'card_merge' || e.target_type === 'card_review')
    .map((e) => ({ seq: e.seq, card: e.target_id, who: e.who, choice: e.choice, scope: e.scope }));
}
