// An appended block (append_block) makes room by archiving older notes before it drops any of its own lines; a
// block-only write that still keeps no line is refused with 413 and a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { notesArchiveRelPath, readTask, updateTask } from '../src/lib/write.ts';
import { task, tempRepo } from './helpers.ts';

const notes = (n: number) => Array.from({ length: n }, (_, i) => `- 2026-10-10 10:${String(i % 60).padStart(2, '0')} bot: note ${i} ${'x'.repeat(100)}`).join('\n');
const LINES = Array.from({ length: 40 }, (_, i) => `log line ${i} ${'y'.repeat(80)}`);

test('a block keeps all its lines when archiving older notes makes the room', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-noisy', body: `\n## Context\nx\n\n## Notes\n${notes(60)}\n` })]);
  try {
    const t = updateTask(root, 'beta.t-noisy', {}, 'runner@m', { appendBlock: { heading: 'Job failure', lines: LINES } });
    assert.ok(t.body.includes(LINES[0]), 'the oldest block line stays');
    assert.ok(t.body.includes(LINES[39]));
    assert.match(t.body, /older notes: data\/notes/);
    assert.ok(fs.readFileSync(path.join(root, notesArchiveRelPath('beta.t-noisy')), 'utf8').includes('note 0 '), 'the old notes are in the archive');
  } finally { cleanup(); }
});

test('a block-only write with no room for one line is refused 413 with the reason; with a note it lands without the block', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-full', body: `\n## Context\n${'z'.repeat(7800)}\n` })]);
  try {
    const before = readTask(root, 'beta.t-full').version;
    assert.throws(() => updateTask(root, 'beta.t-full', {}, 'runner@m', { appendBlock: { heading: 'Job failure', lines: [`one ${'y'.repeat(290)}`, `two ${'y'.repeat(290)}`] } }),
      (e: any) => e.status === 413 && e.data?.rule === 'block-fit' && /no room for the block "Job failure"/.test(e.message));
    assert.equal(readTask(root, 'beta.t-full').version, before, 'nothing written');
    const warnings: string[] = [];
    const t = updateTask(root, 'beta.t-full', {}, 'runner@m', { appendNote: 'run ended', appendBlock: { heading: 'Job failure', lines: [`one ${'y'.repeat(290)}`] }, warnings });
    assert.ok(t.body.includes('run ended'));
    assert.ok(!t.body.includes('## Job failure'));
    assert.ok(warnings.some((w) => /block "Job failure" not added/.test(w)), warnings.join('; '));
  } finally { cleanup(); }
});

test('a block whose log has its own "## Notes" lines is not read as the card notes: the card body is never cut', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-lognotes', body: `\n## Context\n${'z'.repeat(7600)}\nEND-OF-BODY\n` })]);
  try {
    const lines = ['## Notes', ...Array.from({ length: 12 }, (_, i) => `- log bullet ${i} ${'q'.repeat(60)}`)];
    const t = updateTask(root, 'beta.t-lognotes', {}, 'runner@m', { appendBlock: { heading: 'Job failure', lines } });
    assert.ok(t.body.includes('END-OF-BODY'), 'the card body keeps its end');
    assert.ok(readTask(root, 'beta.t-lognotes').body.includes('END-OF-BODY'), 'on disk too');
    assert.ok(t.body.includes('log bullet 11 '), 'the newest block line stays');
    assert.ok(!/older notes: /.test(t.body), 'no block line is archived as a note');
  } finally { cleanup(); }
});
