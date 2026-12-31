// Real case: the UI guard let a fixed mistake pay for a new one, and later blamed old lines that were only edited in place.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const GUARD = path.resolve(import.meta.dirname, '../scripts/ui-guard.py');
type Files = Record<string, string>;

/** The guard's verdict on a change from `before` to `after`, through the command line or the hook for one edited file. */
function guard(t: TestContext, before: Files, after: Files, edited?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { GITHUB_EVENT_NAME: _event, ...env } = process.env;
  const run = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env });
  const write = (files: Files) => { for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text); };
  const git = (...args: string[]) => {
    const done = run('git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args);
    assert.equal(done.status, 0, done.stderr);
  };
  git('init', '-q');
  write(before);
  git('add', '.');
  git('commit', '-q', '-m', 'before');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write(after);
  const done = run('python3', '-B', GUARD, ...(edited ? ['--edited', edited] : ['--base', 'HEAD']));
  return { status: done.status, out: done.stdout + done.stderr };
}

const passes = (r: { status: number | null; out: string }) => assert.equal(r.status, 0, r.out);
const twoColours = (a: string, b: string) => `.a {\n  color: ${a};\n}\n.b {\n  color: ${b};\n}\n`;

test('fixing one nameless button and adding another fails on the new line', (t) => {
  const r = guard(t,
    { 'a.html': '<button><svg></svg></button>\n<p>text</p>\n<p>more</p>\n' },
    { 'a.html': '<button aria-label="Close"><svg></svg></button>\n<p>text</p>\n<p>more</p>\n<button class="x"><svg></svg></button>\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /FAIL icon-button-label: 1 new/);
  assert.match(r.out, /a\.html:4:/);
});

test('changing only the first of two equal old lines is allowed, in the comparison and in the edit hook', (t) => {
  const before = { 'app.css': twoColours('#fff', '#fff') };
  const after = { 'app.css': twoColours('#000', '#fff') };
  passes(guard(t, before, after));
  passes(guard(t, before, after, 'app.css'));
});

test('old lines edited in place in two files are allowed when one becomes what the other was', (t) => {
  const before = { 'a.css': twoColours('#111', '#222'), 'b.css': twoColours('#333', '#444') };
  const after = { 'a.css': twoColours('#333', '#222'), 'b.css': twoColours('#555', '#444') };
  passes(guard(t, before, after));
  passes(guard(t, before, after, 'a.css'));
  passes(guard(t, before, after, 'b.css'));
});

const saveButton = '<button type="submit" style="color:#fff">Save</button>\n';
const renamedButton = saveButton.replace('Save', 'Save draft');

test('an old button that gets new words keeps its old colour when a new button takes its old words', (t) => {
  const before = { 'a.html': `${saveButton}<hr>\n` };
  const after = { 'a.html': `${renamedButton}<hr>\n<button type="button">Save</button>\n` };
  passes(guard(t, before, after));
  passes(guard(t, before, after, 'a.html'));
});

test('the same edit in two places of a page is allowed, where no button is the only one of its kind', (t) => {
  const page = (buttons: string) => `${buttons}<hr>\n<p>text</p>\n<hr>\n${buttons}`;
  passes(guard(t, { 'a.html': page(saveButton) }, { 'a.html': page(`<button type="button">Save</button>\n${renamedButton}`) }));
});

test('a new button that takes the old words and the old colour fails when the old button lost its colour', (t) => {
  const r = guard(t, { 'a.html': `${saveButton}<hr>\n` },
    { 'a.html': '<button type="submit">Save draft</button>\n<hr>\n<button type="button" style="color:#fff">Save</button>\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /a\.html:3:/);
});
