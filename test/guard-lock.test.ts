// Real case: autonomous agents can silence failing tests with .skip()/@ts-ignore or weaken guard files unless CI locks
// risk-paths.txt and bans unauthorized test skips and TypeScript suppressions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const PROTECTED_GUARDS = [
  'risk-paths.txt',
  'contract/golden-paths.json',
  '.github/workflows/**',
  'scripts/golden-paths-lock.ts',
  'scripts/test-run.ts',
  'test/guard-lock.test.ts',
  'test/golden-paths-drift.test.ts',
  'test/formal-state-machines.test.ts',
  'test/fuzz-boundaries.test.ts',
  'test/board-files-seam.test.ts',
  'test/design.test.ts',
] as const;

const ALLOWED_TEST_SKIPS: Readonly<Record<string, number>> = {
  'test/agent-tokens-cli.test.ts': 1,
  'test/contract.test.ts': 1,
  'test/db-copy.test.ts': 1,
  'test/keep-work.test.ts': 1,
  'test/test-run.test.ts': 2,
};

const ALLOWED_TS_SUPPRESSIONS: Readonly<Record<string, number>> = {
  'test/done-ticker.test.ts': 1,
};

const SKIP_CALL_RE = /\b(?:test|it|describe|suite|t)\.(?:skip|todo|only)\s*\(/;
const SKIP_OPT_RE = /\b(?:test|it|describe|suite)\s*\([^)]*,\s*\{[^}]*\b(?:skip|todo|only)\s*:(?!\s*false\b)/;
const TS_SUPPRESS_RE = /(?:\/\/|\/\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/;

function parseRiskPaths(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split('\n')) {
    const clean = raw.replace(/#.*/, '').trim();
    if (clean) out.add(clean);
  }
  return out;
}

function walkFiles(dir: string, exts: RegExp, out: string[] = []): string[] {
  const absDir = path.join(ROOT, dir);
  if (!fs.existsSync(absDir)) return out;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'fixtures' || ent.name === 'dist') continue;
    const rel = `${dir}/${ent.name}`;
    if (ent.isDirectory()) walkFiles(rel, exts, out);
    else if (exts.test(ent.name)) out.push(rel);
  }
  return out;
}

function scanTestBypassLines(text: string): { line: number; text: string }[] {
  const hits: { line: number; text: string }[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    if (SKIP_CALL_RE.test(line) || SKIP_OPT_RE.test(line)) hits.push({ line: i + 1, text: trimmed.slice(0, 120) });
  }
  return hits;
}

function scanTsSuppressLines(text: string): { line: number; text: string }[] {
  const hits: { line: number; text: string }[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (TS_SUPPRESS_RE.test(lines[i])) hits.push({ line: i + 1, text: lines[i].trim().slice(0, 120) });
  }
  return hits;
}

test('risk-paths.txt protects itself, all guard tests, CI scripts, and golden-path contract with no stale entries', () => {
  const entries = parseRiskPaths(fs.readFileSync(path.join(ROOT, 'risk-paths.txt'), 'utf8'));
  const missing = PROTECTED_GUARDS.filter((p) => !entries.has(p));
  assert.deepEqual(missing, [], `Add missing guard path(s) to risk-paths.txt:\n  ${missing.join('\n  ')}`);
  const stale = [...entries].filter((p) => !p.includes('*') && !fs.existsSync(path.join(ROOT, p)));
  assert.deepEqual(stale, [], `Stale entries in risk-paths.txt:\n  ${stale.join('\n  ')}`);
});

test('no unauthorized test.skip, t.skip, todo, or .only bypass exists in test/', () => {
  const violations: string[] = [];
  for (const rel of walkFiles('test', /\.(?:test|e2e)\.(?:ts|js|mjs)$/)) {
    const hits = scanTestBypassLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    const allowed = ALLOWED_TEST_SKIPS[rel] ?? 0;
    if (hits.length > allowed) {
      for (const h of hits) violations.push(`${rel}:${h.line}: ${h.text}`);
    }
  }
  assert.deepEqual(violations, [], `Fix tests instead of adding skip/todo/only bypasses:\n  ${violations.join('\n  ')}`);
});

test('no new TypeScript suppression directives exist in src/, bin/, scripts/, or test/', () => {
  const violations: string[] = [];
  for (const dir of ['src', 'bin', 'scripts', 'test']) {
    for (const rel of walkFiles(dir, /\.(?:ts|mts|cts)$/)) {
      const hits = scanTsSuppressLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      const allowed = ALLOWED_TS_SUPPRESSIONS[rel] ?? 0;
      if (hits.length > allowed) {
        for (const h of hits) violations.push(`${rel}:${h.line}: ${h.text}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Remove new TS suppression directives:\n  ${violations.join('\n  ')}`);
});

test('negative self-test: guard scanners catch synthetic skip, .only, and TS suppression tampering', () => {
  const skipSample = `test('broken', (t) => { t.${'skip'}('flaky'); });\ntest.${'only'}('one', () => {});`;
  assert.equal(scanTestBypassLines(skipSample).length, 2);
  assert.equal(scanTestBypassLines(`test('ok', { skip: false }, () => {});`).length, 0);
  assert.equal(scanTsSuppressLines(`// ${'@ts-' + 'ignore'} hack\n`).length, 1);
  assert.equal(scanTsSuppressLines(`const ok = 1;\n`).length, 0);
});
