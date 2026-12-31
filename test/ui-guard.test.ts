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

const styledButton = '<button style="color:#fff">Save</button>';

test('Real case: a developer renames a button that has only a style and adds a plain button with the old words', (t) => {
  const before = { 'a.html': `${styledButton}\n<hr>\n` };
  const after = { 'a.html': `${styledButton.replace('Save', 'Save draft')}\n<hr>\n<button>Save</button>\n` };
  const r = guard(t, before, after);
  passes(r);
  assert.match(r.out, /no new UI mistakes/);
  passes(guard(t, before, after, 'a.html'));
});

test('Real case: a developer renames and disables a button and adds another with the old words', (t) => {
  passes(guard(t, { 'a.html': `${saveButton}<hr>\n` },
    { 'a.html': `${renamedButton.replace(' style', ' disabled style')}<hr>\n<button type="button">Save</button>\n` }));
});

test('Real case: a developer makes the same rename and addition in two far places of a page', (t) => {
  const edited = `${styledButton.replace('Save', 'Save draft')}\n<button>Save</button>`;
  const between = `\n<p>${'text '.repeat(45)}</p>\n`;
  passes(guard(t, { 'a.html': styledButton + between + styledButton }, { 'a.html': edited + between + edited }));
});

test('Real case: a developer adds a coloured button after a plain one that stays', (t) => {
  const r = guard(t, { 'a.html': '<button>Save</button>\n' }, { 'a.html': '<button>Save</button>\n<button style="color:#fff">Go</button>\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /a\.html:2:/);
});

const otherDraft = '<button id="other">Save draft</button>\n';

test('Real case: a developer gives a button the words of another one on the page and adds one with the old words', (t) => {
  passes(guard(t, { 'a.html': `${styledButton}\n<hr>\n${otherDraft}` },
    { 'a.html': `${styledButton.replace('Save', 'Save draft')}\n<hr>\n<button>Save</button>\n${otherDraft}` }));
});

test('Real case: in that same edit the added button has its own colour, and only that one is reported', (t) => {
  const r = guard(t, { 'a.html': `${styledButton}\n<hr>\n${otherDraft}` },
    { 'a.html': `${styledButton.replace('Save', 'Save draft')}\n<hr>\n<button style="color:#000">Save</button>\n${otherDraft}` });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /color-token: 1 new/);
  assert.deepEqual(r.out.match(/a\.html:\d+/g), ['a.html:3']);
});

const movedColour = (first: string, last: string) => ({ 'a.html': `${first}\n<hr>\n${last}\n` });
const relabelled = '<button type="submit" aria-label="Save draft">Save draft</button>';
const newSave = '<button type="button" style="color:#fff">Save</button>';

for (const [how, after, line] of [
  ['below it', movedColour(relabelled, newSave), 3],
  ['above it', movedColour(newSave, relabelled), 1],
  ['below it, and the old one got no label', movedColour('<button type="submit">Save draft</button>', newSave), 3],
] as const) {
  test(`Real case: a developer moves the colour of a renamed button to a new button of another type with the old words, ${how}`, (t) => {
    const before = { 'a.html': line === 1 ? `<hr>\n${saveButton}` : `${saveButton}<hr>\n` };
    for (const r of [guard(t, before, after), guard(t, before, after, 'a.html')]) {
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(r.out.match(/a\.html:\d+/g), [`a.html:${line}`]);
    }
  });
}

// Known limit: scripts/ui-guard.py is the design system's file, copied byte for byte, and it lets these three new colours pass.
// A fix belongs in the design system; when a copy brings one, the case here expects a failure again.
const submit = '<button type="submit">Submit</button>';
const spaced = (html: string) => html.replace('color:#fff', 'color: #fff');
for (const [how, before, after] of [
  ['below it, and the old one got other words', `${saveButton}<hr>\n`, movedColour(submit, newSave)],
  ['above it, and the old one got other words', `<hr>\n${saveButton}`, movedColour(newSave, submit)],
  ['below it, and the colour is written with a space', `${spaced(saveButton)}<hr>\n`, movedColour(relabelled, spaced(newSave))],
] as const) {
  test(`Known limit of the shared guard: a colour moved from a renamed button to a new button of another type with the old words passes, ${how}`, (t) => {
    passes(guard(t, { 'a.html': before }, after));
    passes(guard(t, { 'a.html': before }, after, 'a.html'));
  });
}

test('Real case: a developer changes only the type of a coloured button and adds a plain one of the old type', (t) => {
  passes(guard(t, { 'a.html': `${saveButton}<hr>\n` }, movedColour(newSave, '<button type="submit">Send</button>')));
  passes(guard(t, { 'a.html': saveButton }, { 'a.html': `${newSave}\n<button type="submit">Send</button>\n` }));
});

const lucide = (path: string) => '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
  + `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide"><path d="${path}"></path></svg>`;
const short = (path: string) => `<svg viewBox="0 0 24 24"><path d="${path}"></path></svg>`;
const CROSS = 'M18 6 6 18M6 6l12 12', TRASH = 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14';
const icons = [short(CROSS), short(TRASH)] as const;
const lucides = [lucide(CROSS), lucide(TRASH)] as const;
const plain = '<button>', typed = '<button type="button">', several = '<button\n  type="button"\n  data-role="tool"\n>';
const iconButton = (open: string, icon: string) => `${open}\n  ${icon}\n</button>\n`;
const withName = (open: string) => open.replace('<button', '<button aria-label="Close"');
const TEXT = '<p>One</p>\n<p>Two</p>\n';
type Page = (old: string, added: string) => string;
const atTheEnd: Page = (old, added) => old + TEXT + added;
const above: Page = (old, added) => added + TEXT + old;
const nextBelow: Page = (old, added) => old + added + TEXT;
const nextAbove: Page = (old, added) => added + old + TEXT;
const component: Page = (old, added) => `export const Bar = () => (\n<div>\n${atTheEnd(old, added)}</div>\n);\n`;

/** Both ways to run the guard on one page. */
const bothWays = (t: TestContext, file: string, before: string, after: string) =>
  [guard(t, { [file]: before }, { [file]: after }), guard(t, { [file]: before }, { [file]: after }, file)] as const;

const addedIcons: [string, string, readonly [string, string], Page, string][] = [
  ['at the end, both icons with the same long start', plain, lucides, atTheEnd, 'a.html'],
  ['at the end, both icons with the same long start and a type', typed, lucides, atTheEnd, 'a.html'],
  ['at the end of a component', plain, icons, component, 'a.jsx'],
  ['at the end, both icons with the same digits and other coordinates', plain, [short('M2 12L22 12'), short('M21 2L22 12')], atTheEnd, 'a.html'],
];
for (const [kind, open] of [['bare tags', plain], ['tags with a type', typed], ['tags over several lines', several]] as const) {
  for (const [where, page] of [['at the end', atTheEnd], ['above it', above], ['right below it', nextBelow], ['right above it', nextAbove]] as const) {
    addedIcons.push([`${where}, ${kind}`, open, icons, page, 'a.html']);
  }
}
for (const [how, open, [cross, trash], page, file] of addedIcons) {
  test(`Real case: a developer names an icon button and adds a nameless one with another icon, ${how}`, (t) => {
    const added = iconButton(open, trash);
    const after = page(iconButton(withName(open), cross), added);
    const line = after.slice(0, after.indexOf(added)).split('\n').length;
    const [base, hook] = bothWays(t, file, page(iconButton(open, cross), ''), after);
    assert.match(base.out, /FAIL icon-button-label: 1 new/);
    for (const r of [base, hook]) {
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(r.out.match(/a\.(?:html|jsx):\d+/g), [`${file}:${line}`]);
    }
  });
}

for (const open of [plain, typed, several]) {
  for (const [size, [cross, trash]] of [['short', icons], ['long', lucides]] as const) {
    const old = iconButton(open, cross);
    for (const [what, after] of [
      ['only names it', iconButton(withName(open), cross) + TEXT],
      ['only moves it to the end', TEXT + old],
      ['only changes its icon', iconButton(open, trash) + TEXT],
      ['only disables it', iconButton(open.replace('<button', '<button disabled'), cross) + TEXT],
      ['leaves it and adds a named one with another icon', old + TEXT + iconButton(withName(open), trash)],
    ] as const) {
      test(`Real case: a developer with an old nameless icon button ${what}, ${open.replace(/\s+/g, ' ')} with a ${size} icon`, (t) => {
        const [base, hook] = bothWays(t, 'a.html', old + TEXT, after);
        passes(base);
        assert.match(base.out, /no new UI mistakes/);
        passes(hook);
      });
    }
  }
}
