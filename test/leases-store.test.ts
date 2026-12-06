import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireLease,
  closeLeasesDb,
  leasesDbPath,
  listLeases,
  MAX_PER_HOLDER_LEASES,
  releaseLease,
  renewLease,
  sweepExpiredLeases,
} from '../src/lib/leases-store.ts';

function tempBoard() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-leases-'));
  return { root, cleanup: () => { closeLeasesDb(root); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('leases: idle list and sweep do not create run/leases.db', () => {
  const { root, cleanup } = tempBoard();
  try {
    assert.deepEqual(listLeases(root), []);
    assert.equal(sweepExpiredLeases(root), 0);
    assert.equal(fs.existsSync(leasesDbPath(root)), false);
  } finally { cleanup(); }
});

test('leases: acquire, idempotent re-acquire, conflict 409, renew/release fencing token enforcement', () => {
  const { root, cleanup } = tempBoard();
  try {
    const t0 = 1_700_000_000_000;
    const first = acquireLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', ttl_s: 60 }, t0);
    assert.equal(first.acquired, true);
    assert.equal(first.renewed, false);
    assert.ok(first.lease.lease_id);

    const same = acquireLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', ttl_s: 120 }, t0 + 10_000);
    assert.equal(same.renewed, true);
    assert.equal(same.lease.lease_id, first.lease.lease_id);

    assert.throws(
      () => acquireLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box2', ttl_s: 60 }, t0 + 10_000),
      (e: any) => e.status === 409,
    );

    assert.throws(
      () => renewLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', lease_id: undefined, ttl_s: 60 }, t0 + 20_000),
      (e: any) => e.status === 400,
    );
    const renewed = renewLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', lease_id: first.lease.lease_id, ttl_s: 60 }, t0 + 20_000);
    assert.equal(renewed.lease.lease_id, first.lease.lease_id);

    const tLater = t0 + 200_000;
    const second = acquireLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', ttl_s: 60 }, tLater);
    assert.notEqual(second.lease.lease_id, first.lease.lease_id);

    assert.throws(
      () => renewLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', lease_id: first.lease.lease_id, ttl_s: 60 }, tLater + 1000),
      (e: any) => e.status === 409 && e.data?.rule === 'stale-lease',
    );
    assert.throws(
      () => releaseLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', lease_id: first.lease.lease_id }, tLater + 1000),
      (e: any) => e.status === 409 && e.data?.rule === 'stale-lease',
    );

    const rel = releaseLease(root, { kind: 'card', key: 'demo.t-1', holder: 'runner@box1', lease_id: second.lease.lease_id }, tLater + 2000);
    assert.equal(rel.released, true);
    assert.deepEqual(listLeases(root, 'card', tLater + 2000), []);
  } finally { cleanup(); }
});

test('leases: human force release works without lease_id; TTL and per-holder caps enforced', () => {
  const { root, cleanup } = tempBoard();
  try {
    const t0 = 1_700_000_000_000;
    acquireLease(root, { kind: 'captain', key: 'main', holder: 'captain@box1', ttl_s: 300 }, t0);
    const forced = releaseLease(root, { kind: 'captain', key: 'main', holder: 'user', force: true }, t0 + 1000);
    assert.equal(forced.released, true);

    assert.throws(
      () => acquireLease(root, { kind: 'runner', key: 'box1', holder: 'runner@box1', ttl_s: 901 }, t0),
      (e: any) => e.status === 400,
    );

    for (let i = 0; i < MAX_PER_HOLDER_LEASES; i++) {
      acquireLease(root, { kind: 'generic', key: `k-${i}`, holder: 'runner@flood', ttl_s: 60 }, t0);
    }
    assert.throws(
      () => acquireLease(root, { kind: 'generic', key: 'k-overflow', holder: 'runner@flood', ttl_s: 60 }, t0),
      (e: any) => e.status === 429,
    );
  } finally { cleanup(); }
});
