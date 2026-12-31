// Invariants a card body keeps: one Notes section on a CRLF card, the newest claim lock line survives note archiving,
// a rethink link is read whatever its markdown, and PR #0 is no PR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTask, updateTask } from '../src/lib/write.ts';
import { openClaim } from '../src/lib/outcome-run.ts';
import { rethinkOf } from '../src/lib/rethink.ts';
import { cardPr, PR_URL_RE } from '../src/lib/pr-status.ts';
import { task, tempRepo } from './helpers.ts';

test('a note on a CRLF card lands in its one Notes section, not a second one at the end', () => {
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-crlf' })]);
  try {
    updateTask(root, 'beta.t-crlf', {}, 'bot', { body: '\r\n## Context\r\nx\r\n\r\n## Notes\r\n- old note\r\n\r\n## After\r\ny\r\n' });
    const b = updateTask(root, 'beta.t-crlf', {}, 'bot', { appendNote: 'new note' }).body;
    assert.equal(b.match(/## Notes/g)?.length, 1, JSON.stringify(b));
    assert.ok(b.indexOf('new note') < b.indexOf('## After'), 'the note is inside the Notes section');
  } finally { cleanup(); }
});

test('archiving older notes keeps the newest claim lock line, so the card still says who holds it', () => {
  const filler = Array.from({ length: 70 }, (_, i) => `- 2026-10-10 11:00 bot: progress ${i} ${'x'.repeat(100)}`).join('\n');
  const body = `\n## Context\nx\n\n## Notes\n- 2026-10-10 10:00 human-claude@m: claim: #human-claude-1 closed (done)\n- 2026-10-10 10:01 human-claude@m: claim: #human-claude-2 open (human, m, claude)\n${filler}\n`;
  const { root, cleanup } = tempRepo([task({ id: 'beta.t-locked', body })]);
  try {
    assert.equal(openClaim(readTask(root, 'beta.t-locked').body), 'human-claude-2');
    const t = updateTask(root, 'beta.t-locked', {}, 'bot', { appendNote: 'one more' });
    assert.match(t.body, /older notes: data\/notes/, 'notes were archived');
    assert.equal(openClaim(t.body), 'human-claude-2', 'the open lock is still read from the body');
    assert.ok(!t.body.includes('progress 0 '), 'older notes moved');
  } finally { cleanup(); }
});

test('a rethink link is read with bold, a bullet or a code span around it', () => {
  for (const line of ['rethink: beta.t-old', '**rethink:** beta.t-old', '**rethink**: beta.t-old', '- rethink: beta.t-old', 'rethink: `beta.t-old`']) {
    assert.equal(rethinkOf(`text\n${line}\nmore`), 'beta.t-old', line);
  }
  assert.equal(rethinkOf('we should rethink: beta.t-old'), null, 'prose is not a link');
});

test('PR #0 is no PR', () => {
  assert.equal(cardPr('https://github.com/o/r/pull/0'), null);
  assert.equal(PR_URL_RE.test('https://github.com/o/r/pull/0'), false);
  assert.equal(cardPr('https://github.com/o/r/pull/10'), 'https://github.com/o/r/pull/10');
});
