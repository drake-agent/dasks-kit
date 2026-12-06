// Real case: dasks-kit exposes Team Mode boundaries (Tailscale FQDN, delegate webhook URLs, agent actor formatting,
// self-service team tokens, and SQLite leases) to untrusted inputs; seeded fuzzing proves fail-closed behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatAgentActor,
  FQDN_RE,
  isSafeDelegateUrl,
  MEMBER_RE,
  parseAgentActor,
} from '../src/lib/team.ts';
import { closeTeamTokensDb, issueTeamToken } from '../src/lib/team-tokens.ts';
import { acquireLease, closeLeasesDb, releaseLease } from '../src/lib/leases-store.ts';
import { HttpError } from '../src/lib/write.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randChars(r: () => number, alphabet: string, lo: number, hi: number): string {
  const n = lo + Math.floor(r() * (hi - lo + 1));
  let s = '';
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(r() * alphabet.length)];
  return s;
}

test('Fuzz 1 [team.ts]: delegate SSRF URL guard rejects metadata/wildcard/creds/public-http URLs and actor round-trips cleanly', () => {
  const r = mulberry32(20261206);
  const badUrls = [
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://[fe80::1]/hook',
    'https://0.0.0.0/hook',
    'https://[::]/hook',
    'https://' + 'u' + ':' + 'p' + '@runner.example.com/hook',
    'http://runner.example.com/webhooks/dasks',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '',
  ];
  for (const u of badUrls) assert.equal(isSafeDelegateUrl(u), false, `SSRF URL accepted: ${u}`);
  assert.equal(isSafeDelegateUrl('https://runner.example.com/webhooks/dasks'), true);
  assert.equal(isSafeDelegateUrl('http://127.0.0.1:4747/hook'), true);
  assert.equal(isSafeDelegateUrl('http://studio.tailnet.ts.net/hook'), true);

  for (let i = 0; i < 80; i++) {
    const agent = `a${randChars(r, 'abcdefghijklmnopqrstuvwxyz0123456789', 2, 8)}`;
    const member = `m${randChars(r, 'abcdefghijklmnopqrstuvwxyz0123456789', 2, 8)}`;
    assert.equal(MEMBER_RE.test(member), true);
    const formatted = formatAgentActor(agent, member);
    assert.doesNotMatch(formatted, /\s/);
    const parsed = parseAgentActor(formatted);
    assert.deepEqual(parsed, { agent, via: member });
    assert.equal(FQDN_RE.test(`${member}.tailnet.ts.net`), true);
    assert.equal(FQDN_RE.test(`${member} bad host`), false);
  }
});

test('Fuzz 2 [team-tokens.ts]: adversarial handles, scopes, cardScopes, and TTLs fail closed with 400', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fuzz-tokens-'));
  try {
    const badInputs = [
      { ownerMember: 'user', agentName: 'claude' },
      { ownerMember: '../evil', agentName: 'claude' },
      { ownerMember: 'drake', agentName: 'claude via evil' },
      { ownerMember: 'drake', agentName: 'claude', scopes: ['admin'] },
      { ownerMember: 'drake', agentName: 'claude', scopes: ['approve'] },
      { ownerMember: 'drake', agentName: 'claude', cardScope: 'bad/card/id' },
      { ownerMember: 'drake', agentName: 'claude', projectScope: 'BAD_PROJ' },
      { ownerMember: 'drake', agentName: 'claude', ttlSec: 5 },
      { ownerMember: 'drake', agentName: 'claude', ttlSec: 999_999_999 },
    ];
    for (const input of badInputs) {
      assert.throws(() => issueTeamToken(tmp, input), (e: unknown) => e instanceof HttpError && e.status === 400);
    }
  } finally {
    closeTeamTokensDb(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Fuzz 3 [leases-store.ts]: SQLi/special-char keys, invalid kinds, and bad TTLs throw 400 while valid keys round-trip', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-fuzz-leases-'));
  try {
    const r = mulberry32(20261209);
    for (const bad of [
      { kind: 'evil', key: 'k', holder: 'claude--drake' },
      { kind: 'card', key: 'a\x00b', holder: 'claude--drake' },
      { kind: 'card', key: "dash.t-1'; DROP TABLE leases; --", holder: 'claude--drake' },
      { kind: 'card', key: 'dash.t-1 space', holder: 'claude--drake' },
      { kind: 'card', key: 'k', holder: 'claude--drake', ttl_s: 1 },
    ]) {
      assert.throws(() => acquireLease(tmp, bad), (e: unknown) => e instanceof HttpError && e.status === 400);
    }
    for (let i = 0; i < 30; i++) {
      const key = `dash.t-${randChars(r, 'abcdefghijklmnopqrstuvwxyz0123456789', 3, 12)}`;
      const acq = acquireLease(tmp, { kind: 'card', key, holder: 'claude--drake', ttl_s: 60 }, 10_000);
      assert.equal(acq.lease.key, key);
      assert.equal(releaseLease(tmp, { kind: 'card', key, holder: 'claude--drake', lease_id: acq.lease.lease_id }, 10_500).released, true);
    }
  } finally {
    closeLeasesDb(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
