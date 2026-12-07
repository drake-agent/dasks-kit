// Real case: dasks-kit runs both personal and multi-member team boards (team-tokens, team-approvals, SQLite leases,
// transitions). Exhaustive BFS model checks + broken-config negative proofs + real SQLite write-trace checks prove
// exclusivity, token revocation/privilege separation, and idempotent tamper-evident approvals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireLease,
  activeLeaseFor,
  assertLeaseHeld,
  closeLeasesDb,
  releaseLease,
  renewLease,
  sweepExpiredLeases,
} from '../src/lib/leases-store.ts';
import { assertTransition } from '../src/lib/transitions.ts';
import {
  checkTeamToken,
  closeTeamTokensDb,
  issueTeamToken,
  revokeTeamToken,
} from '../src/lib/team-tokens.ts';
import { DEFAULT_TEAM, resolveMemberByLogin, teamConfigErrors } from '../src/lib/team.ts';
import {
  findTeamApprovals,
  recordTeamApproval,
  verifyApprovalsLedger,
} from '../src/lib/team-approvals.ts';
import { HttpError } from '../src/lib/write.ts';

interface ModelSpec<S> {
  name: string;
  init: S[];
  key: (s: S) => string;
  actions: (s: S) => { label: string; next: S }[];
  invariants: { name: string; check: (s: S, prev?: S, label?: string) => boolean }[];
}

function exploreModel<S>(spec: ModelSpec<S>): { states: number; violation?: { invariant: string; trace: string[] } } {
  const seen = new Set<string>();
  const queue: { state: S; trace: string[] }[] = [];
  for (const s0 of spec.init) {
    for (const inv of spec.invariants) {
      if (!inv.check(s0)) return { states: 1, violation: { invariant: inv.name, trace: ['INIT'] } };
    }
    const k = spec.key(s0);
    if (!seen.has(k)) { seen.add(k); queue.push({ state: s0, trace: [] }); }
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    for (const { label, next } of spec.actions(cur.state)) {
      for (const inv of spec.invariants) {
        if (!inv.check(next, cur.state, label)) return { states: seen.size, violation: { invariant: inv.name, trace: [...cur.trace, label] } };
      }
      const k = spec.key(next);
      if (!seen.has(k)) { seen.add(k); queue.push({ state: next, trace: [...cur.trace, label] }); }
    }
  }
  return { states: seen.size };
}

test('Model 1 [card-lifecycle-and-lease]: BFS proof + broken counterexamples + real SQLite lease write-trace', () => {
  interface LeaseState { holder: 'none' | 'A' | 'B'; expired: boolean; lastOp: string }
  const runModel = (brokenStaleRenew = false, brokenStealLive = false) => exploreModel<LeaseState>({
    name: 'leases',
    init: [{ holder: 'none', expired: false, lastOp: 'init' }],
    key: (s) => `${s.holder}|${s.expired ? 1 : 0}`,
    actions: (s) => {
      const out: { label: string; next: LeaseState }[] = [];
      for (const a of ['A', 'B'] as const) {
        if (s.holder === 'none' || s.expired || brokenStealLive) {
          out.push({ label: `acquire(${a})`, next: { holder: a, expired: false, lastOp: 'acquire' } });
        }
        if (s.holder === a && (!s.expired || brokenStaleRenew)) {
          out.push({ label: `renew(${a})`, next: { holder: a, expired: false, lastOp: 'renew' } });
        }
      }
      if (s.holder !== 'none' && !s.expired) out.push({ label: 'expire', next: { ...s, expired: true, lastOp: 'expire' } });
      if (s.holder !== 'none' && s.expired) out.push({ label: 'sweep', next: { holder: 'none', expired: false, lastOp: 'sweep' } });
      if (s.holder !== 'none') out.push({ label: `release(${s.holder})`, next: { holder: 'none', expired: false, lastOp: 'release' } });
      return out;
    },
    invariants: [
      { name: 'no-renew-after-expiry', check: (s, prev) => !(prev?.expired && s.lastOp === 'renew') },
      { name: 'no-steal-live-lease', check: (s, prev) => !(prev && prev.holder !== 'none' && !prev.expired && s.lastOp === 'acquire' && s.holder !== prev.holder) },
    ],
  });

  assert.equal(runModel().violation, undefined);
  assert.equal(runModel(true, false).violation?.invariant, 'no-renew-after-expiry');
  assert.equal(runModel(false, true).violation?.invariant, 'no-steal-live-lease');

  // Real SQLite write-trace check on leases-store.ts + transitions.ts
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-formal-leases-'));
  try {
    let now = 1_700_000_000_000;
    const acq = acquireLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'claude--drake', ttl_s: 60 }, now);
    assert.equal(acq.acquired, true);
    // Concurrent holder cannot steal live lease
    assert.throws(() => acquireLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'codex--mina', ttl_s: 60 }, now + 1000), HttpError);
    // Fencing check passes with exact lease_id and fails with wrong lease_id
    assert.equal(assertLeaseHeld(tmp, 'card', 'dash.t-one', 'claude--drake', acq.lease.lease_id, now + 1000).lease_id, acq.lease.lease_id);
    assert.throws(() => assertLeaseHeld(tmp, 'card', 'dash.t-one', 'claude--drake', '00000000-0000-0000-0000-000000000000', now + 1000), HttpError);
    // Renew works before expiry, fails after expiry
    const ren = renewLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'claude--drake', lease_id: acq.lease.lease_id, ttl_s: 60 }, now + 5000);
    assert.equal(ren.renewed, true);
    now += 120_000;
    assert.throws(() => renewLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'claude--drake', lease_id: acq.lease.lease_id, ttl_s: 60 }, now), HttpError);
    assert.equal(sweepExpiredLeases(tmp, now), 1); // sweeps the 1 expired lease row
    assert.equal(activeLeaseFor(tmp, 'card', 'dash.t-one', now), null);
    // Acquire + release round-trip
    const acq2 = acquireLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'codex--mina', ttl_s: 60 }, now);
    assert.equal(releaseLease(tmp, { kind: 'card', key: 'dash.t-one', holder: 'codex--mina', lease_id: acq2.lease.lease_id }, now).released, true);
    // Cancelled reopen refused without reopen=true
    assert.throws(() => assertTransition('cancelled', { status: 'doing', pr: '', result: '' }));
  } finally {
    closeLeasesDb(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Model 2 [team-identity-and-tokens]: BFS proof + broken counterexamples + real SQLite team-tokens trace', () => {
  interface TokenState { status: 'active' | 'expired' | 'revoked'; lastCheckOk: boolean; escalatedHumanApproval: boolean }
  const runModel = (brokenAcceptRevoked = false, brokenAllowHumanApproval = false) => exploreModel<TokenState>({
    name: 'team-tokens',
    init: [{ status: 'active', lastCheckOk: false, escalatedHumanApproval: false }],
    key: (s) => `${s.status}|${s.lastCheckOk ? 1 : 0}|${s.escalatedHumanApproval ? 1 : 0}`,
    actions: (s) => {
      const out: { label: string; next: TokenState }[] = [];
      if (s.status === 'active') {
        out.push({ label: 'expire', next: { status: 'expired', lastCheckOk: false, escalatedHumanApproval: false } });
        out.push({ label: 'revoke', next: { status: 'revoked', lastCheckOk: false, escalatedHumanApproval: false } });
        out.push({ label: 'check_ok', next: { ...s, lastCheckOk: true } });
        if (brokenAllowHumanApproval) out.push({ label: 'escalate_human', next: { ...s, escalatedHumanApproval: true } });
      }
      if (s.status === 'revoked' && brokenAcceptRevoked) {
        out.push({ label: 'check_revoked_bug', next: { ...s, lastCheckOk: true } });
      }
      return out;
    },
    invariants: [
      { name: 'revoked-or-expired-never-authenticates', check: (s) => !(s.status !== 'active' && s.lastCheckOk) },
      { name: 'agent-token-never-gains-human-approval', check: (s) => !s.escalatedHumanApproval },
    ],
  });

  assert.equal(runModel().violation, undefined);
  assert.equal(runModel(true, false).violation?.invariant, 'revoked-or-expired-never-authenticates');
  assert.equal(runModel(false, true).violation?.invariant, 'agent-token-never-gains-human-approval');

  // Real SQLite write-trace check on team-tokens.ts
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-formal-tokens-'));
  try {
    const now = 1_700_000_000_000;
    const issued = issueTeamToken(tmp, { ownerMember: 'drake', agentName: 'claude', scopes: ['read', 'write'], cardScope: 'dash.t-alpha', ttlSec: 120 }, now);
    // Valid check on matching card
    const c1 = checkTeamToken(tmp, issued.token, { cardId: 'dash.t-alpha', requiredScope: 'write', nowMs: now + 1000 });
    assert.equal(c1.ok, true);
    // Wrong card scope fails closed
    const cWrongCard = checkTeamToken(tmp, issued.token, { cardId: 'dash.t-other', requiredScope: 'write', nowMs: now + 1000 });
    assert.equal(cWrongCard.ok, false);
    // Session separator: '@' allowed, '-' refused (prevents collision with hyphenated handles like drake-west)
    const cAt = checkTeamToken(tmp, issued.token, { requestedActor: 'claude--drake@s1', cardId: 'dash.t-alpha', requiredScope: 'write', nowMs: now + 1000 });
    assert.equal(cAt.ok, true);
    if (cAt.ok) assert.equal(cAt.actor, 'claude--drake@s1');
    const cDash = checkTeamToken(tmp, issued.token, { requestedActor: 'claude--drake-west', cardId: 'dash.t-alpha', requiredScope: 'write', nowMs: now + 1000 });
    assert.equal(cDash.ok, false);
    if (!cDash.ok) assert.equal(cDash.reason, 'mismatch');
    // Tailscale login resolution: strict full-login match only (no local-part prefix guessing)
    const teamCfg = { ...DEFAULT_TEAM, mode: 'team' as const, owners: ['alex'], members: { alex: { name: 'Alex' } }, tailscale_host: 'board.tailnet.ts.net' };
    assert.equal(resolveMemberByLogin('alex@evil.com', teamCfg), null, 'missing login never falls back to local-part match');
    assert.ok(teamConfigErrors(teamCfg).some((e) => /login is required/.test(e)), 'tailscale_host requires explicit login on every member');
    const teamWithLogin = { ...teamCfg, members: { alex: { login: 'alex@acme.com', name: 'Alex' } } };
    assert.equal(resolveMemberByLogin('alex@acme.com', teamWithLogin), 'alex');
    assert.equal(resolveMemberByLogin('alex@evil.com', teamWithLogin), null);
    // Non-owner member cannot revoke drake's token (403)
    assert.throws(() => revokeTeamToken(tmp, issued.record.id, 'mina', false, now + 2000), (e: unknown) => e instanceof HttpError && e.status === 403);
    // Expired fails closed
    const cExp = checkTeamToken(tmp, issued.token, { cardId: 'dash.t-alpha', nowMs: now + 121_000 });
    assert.equal(cExp.ok, false);
    // Owner revocation permanently blocks token even before expiry
    revokeTeamToken(tmp, issued.record.id, 'drake', true, now + 3000);
    const cRev = checkTeamToken(tmp, issued.token, { cardId: 'dash.t-alpha', nowMs: now + 4000 });
    assert.equal(cRev.ok, false);
  } finally {
    closeTeamTokensDb(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Model 3 [team-and-personal-approvals]: BFS proof + broken counterexamples + real team-approvals write-trace', () => {
  interface AppState { drakeSigned: boolean; minaSigned: boolean; rows: number; tampered: boolean; verified: boolean }
  const runModel = (brokenDupRow = false, brokenVerifyTampered = false) => exploreModel<AppState>({
    name: 'team-approvals',
    init: [{ drakeSigned: false, minaSigned: false, rows: 0, tampered: false, verified: true }],
    key: (s) => `${s.drakeSigned ? 1 : 0}|${s.minaSigned ? 1 : 0}|${s.rows}|${s.tampered ? 1 : 0}|${s.verified ? 1 : 0}`,
    actions: (s) => {
      const out: { label: string; next: AppState }[] = [];
      if (!s.tampered) {
        if (!s.drakeSigned) out.push({ label: 'drake_sign', next: { ...s, drakeSigned: true, rows: s.rows + 1 } });
        else out.push({ label: 'drake_resign', next: { ...s, rows: brokenDupRow ? s.rows + 1 : s.rows } });
        if (!s.minaSigned) out.push({ label: 'mina_sign', next: { ...s, minaSigned: true, rows: s.rows + 1 } });
        if (s.rows > 0) out.push({ label: 'tamper', next: { ...s, tampered: true, verified: brokenVerifyTampered } });
      }
      return out;
    },
    invariants: [
      { name: 'idempotent-per-signer', check: (s) => s.rows <= (s.drakeSigned ? 1 : 0) + (s.minaSigned ? 1 : 0) },
      { name: 'tampered-ledger-never-verifies', check: (s) => !(s.tampered && s.verified) },
    ],
  });

  assert.equal(runModel().violation, undefined);
  assert.equal(runModel(true, false).violation?.invariant, 'idempotent-per-signer');
  assert.equal(runModel(false, true).violation?.invariant, 'tampered-ledger-never-verifies');

  // Real write-trace check on team-approvals.ts
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-formal-approvals-'));
  try {
    const key = randomBytes(32);
    const ledger = path.join(tmp, 'approvals.jsonl');
    const head = path.join(tmp, 'approvals.head');
    const a1 = recordTeamApproval(ledger, key, { who: 'drake', source: 'web', session: 's1', target_type: 'card_merge', target_id: 'dash.t-1', revision: 1, choice: 'approve', scope: 'card: dash.t-1\nrev: 1' }, head);
    assert.equal(a1.duplicate, false);
    // Same signer re-clicking is idempotent
    const a1Dup = recordTeamApproval(ledger, key, { who: 'drake', source: 'web', session: 's1', target_type: 'card_merge', target_id: 'dash.t-1', revision: 1, choice: 'approve', scope: 'card: dash.t-1\nrev: 1' }, head);
    assert.equal(a1Dup.duplicate, true);
    // Second peer signer succeeds
    const a2 = recordTeamApproval(ledger, key, { who: 'mina', source: 'slack', session: 's2', target_type: 'card_merge', target_id: 'dash.t-1', revision: 1, choice: 'approve', scope: 'card: dash.t-1\nrev: 1' }, head);
    assert.equal(a2.duplicate, false);
    assert.equal(findTeamApprovals(ledger, key, 'card_merge', 'dash.t-1', 1, a1.entry.scope_hash, head).length, 2);
    // Truncating ledger after head was written MUST throw on verifyApprovalsLedger
    fs.writeFileSync(ledger, '');
    assert.throws(() => verifyApprovalsLedger(ledger, key, head));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
