// Keep generated LLM bundles and cross-file operational rules aligned so docs never self-contradict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildLlmsFull, LLMS_FULL_SOURCES } from '../scripts/build-llms-full.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('llms-full.txt matches live source files (run `node scripts/build-llms-full.ts` after doc/skill edits)', () => {
  const actual = fs.readFileSync(path.join(ROOT, 'llms-full.txt'), 'utf8');
  const expected = buildLlmsFull(ROOT);
  assert.equal(actual, expected, 'llms-full.txt drifted from source docs/skills; regenerate with `node scripts/build-llms-full.ts`');
  assert.ok(LLMS_FULL_SOURCES.includes('docs/team.md'), 'Team Mode guide is included in llms-full.txt');
});

test('docs and skills have no stale MCP tool-count or message-approval contradictions', () => {
  const mcpSnapshot = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/mcp-tools.snapshot.json'), 'utf8'));
  const expectedTools = Array.isArray(mcpSnapshot) ? mcpSnapshot.length : Object.keys(mcpSnapshot).length;
  for (const rel of ['FOR_AGENTS.md', 'llms.txt', 'llms-full.txt', 'docs/README.md', 'docs/reference/index.md']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/\b36 tools\b/i.test(text), `${rel} still references stale "36 tools" (actual MCP count: ${expectedTools})`);
  }
  const dasksSkill = fs.readFileSync(path.join(ROOT, 'skills/dasks/SKILL.md'), 'utf8');
  assert.ok(!/human user's own messages approve anything/i.test(dasksSkill), 'skills/dasks/SKILL.md must not say messages approve anything');
});
