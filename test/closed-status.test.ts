// The one closure rule: isClosedStatus (schema.ts). A card is closed when its status is done or cancelled, and no file
// in src/, bin/ or mcp/ spells that pair again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isClosedStatus } from '../src/lib/schema.ts';
import { holderOf } from '../src/lib/collab.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('isClosedStatus: done and cancelled only; unknown, empty and missing are not closed', () => {
  for (const s of ['done', 'cancelled']) assert.equal(isClosedStatus(s), true, s);
  for (const s of ['todo', 'doing', 'review', 'blocked-on-user', '', 'Done', 'canceled', undefined, null, 1]) assert.equal(isClosedStatus(s), false, String(s));
});

test('a closed card has no holder', () => {
  assert.equal(holderOf({ status: 'done', owner: 'a', claimed_by: 'a' }), '');
  assert.equal(holderOf({ status: 'cancelled', owner: 'a', claimed_by: 'a' }), '');
  assert.equal(holderOf({ status: 'doing', owner: 'a', claimed_by: '' }), 'a');
});

function* files(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* files(p); } else if (/\.(ts|mjs|js)$/.test(e.name) || dir.endsWith('bin')) yield p;
  }
}

test('no file spells the done/cancelled pair outside schema.ts', () => {
  const pair = [
    /'done'\s*,\s*'cancelled'/, /'cancelled'\s*,\s*'done'/,
    // the same value tested against both in one plain || or && (a closure check spelled again)
    /([\w.]+)\.status\s*([!=]==)\s*'done'\s*(\|\||&&)\s*\1\.status\s*\2\s*'cancelled'/,
    /([\w.]+)\.status\s*([!=]==)\s*'cancelled'\s*(\|\||&&)\s*\1\.status\s*\2\s*'done'/,
  ];
  // Allowed: full status lists and the transition table (a list of every status, not a closure check), and schema.ts
  // itself, which owns the rule. Every other line in every file is checked.
  const allow = new Set(['src/lib/schema.ts']);
  const listLine = /\b(STATUSES|COUNTED)\b\s*=|^\s*'?[\w-]+'?:\s*\[/;
  const hits: string[] = [];
  for (const top of ['src', 'bin', 'mcp']) {
    for (const f of files(path.join(ROOT, top))) {
      const rel = path.relative(ROOT, f);
      if (allow.has(rel)) continue;
      const text = fs.readFileSync(f, 'utf8');
      text.split('\n').forEach((line, i) => { if (!listLine.test(line) && pair.some((re) => re.test(line))) hits.push(`${rel}:${i + 1}`); });
    }
  }
  assert.deepEqual(hits, [], 'use isClosedStatus from src/lib/schema.ts');
});
