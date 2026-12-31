// Real case: a save refused with 409 cleared the whole panel: the edits, a half-written note, a prompt, even another card's.
import type { Page, Route } from '@playwright/test';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

test.use({ expectedFailures: [/^409 \S+\/api\/(tasks|nodes)\/[\w.-]+$/] });
const form = (page: Page, name: string) => panel(page).locator(`form[data-form="${name}"]`);
const field = (page: Page, name: string, key: string) => form(page, name).locator(`[name="${key}"]`);
const save = (page: Page, name: string) => form(page, name).locator('[type="submit"]');
const conflict = (page: Page) => panel(page).locator('.form-conflict');
const toast = (page: Page) => page.locator('#toast');
async function logInFromMenu(page: Page) {
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await logIn(page);
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}
/** Log out in another tab. As in a real logout the session ends first: a live reload of `page` asks who is logged in, and a
 *  session still open would log it in again. */
async function logOutElsewhere(page: Page) {
  const other = await page.context().newPage();
  await other.goto('/asks');
  await page.context().clearCookies();
  await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
  await other.close();
}
/** Select on the page behind the panel (on a phone the sheet covers it). */
const select = (page: Page, id: string) => cardOpener(page, id).dispatchEvent('click');
async function openFull(page: Page, id: string) {
  await select(page, id);
  // a card whose edits wait opens in full at once
  await panel(page).locator(`[data-action="qv-full"][data-id="${id}"], form[data-form="task"][data-id="${id}"]`).waitFor();
  if (!(await form(page, 'task').count())) await panel(page).locator('[data-action="qv-full"]').click();
  await expect(form(page, 'task')).toHaveAttribute('data-id', id);
}
/** Hold every POST to `url` until the returned function is called. */
async function holdPosts(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => { if (route.request().method() === 'POST') await held; await route.fallback(); });
  return release;
}

/** The page's own state of what the form `name` is sending: `handled` waits until its answer, refusal or not, was dealt with to
 *  the end (whileSending), and a notice about it was shown. Take it before the form is emptied. */
async function sending(page: Page, name: string) {
  const drafts = await page.evaluateHandle("import('/app-drafts.js')");
  const draft = await drafts.evaluateHandle((m, f) => (m as { draftOf(f: unknown): { sending: boolean } }).draftOf(f), await form(page, name).elementHandle());
  expect(await draft.evaluate((d) => d.sending)).toBe(true);
  return { handled: () => expect.poll(() => draft.evaluate((d) => d.sending)).toBe(false) };
}
/** Every notice from here on, also one that fades by itself. */
async function notices(page: Page) {
  const said = await toast(page).evaluateHandle((el) => {
    const texts: string[] = [];
    new MutationObserver(() => texts.push(el.textContent ?? '')).observe(el, { childList: true, characterData: true, subtree: true });
    return texts;
  });
  return () => said.jsonValue();
}

test('a card that changed meanwhile: every edit stays, the board\'s values show, and only a choice lets a save through', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'note', 'note').fill('Half a note');
  await field(page, 'task', 'title').fill('My title');
  await board.agentEdits('beta.t-login', { title: 'Their title', owner: 'mina', lane: 'codex' });
  const release = await holdPosts(page, '**/api/tasks/beta.t-login');
  await save(page, 'task').click();
  await field(page, 'task', 'title').fill('My later title'); // while the save is on its way
  release();
  await expect(conflict(page)).toContainText('Their title');
  await expect(conflict(page)).toContainText('mina');
  await expect(field(page, 'task', 'title')).toHaveValue('My later title');
  await expect(field(page, 'note', 'note')).toHaveValue('Half a note');
  await expect(panel(page).locator('[data-action="conflict-theirs"]')).toBeInViewport();
  expect(await toast(page).isHidden()).toBe(true); // immediately, before the sign-in notice would time out
  const again = page.waitForResponse((r) => r.status() === 409);
  await save(page, 'task').click(); // no choice made: refused again
  await again;
  await expect(save(page, 'task')).toBeEnabled();
  expect((await board.card('beta.t-login')).title).toBe('Their title');

  await panel(page).locator('[data-action="conflict-mine"]').click();
  await expect(conflict(page)).toHaveCount(0);
  await expect(field(page, 'task', 'owner')).toHaveValue('mina');
  await expect(field(page, 'task', 'lane')).toHaveValue('codex');
  await board.agentEdits('beta.t-login', { priority: 'p0' }); // changed once more after the choice: guarded as before
  await save(page, 'task').click();
  await expect(conflict(page)).toContainText('p0');
  await panel(page).locator('[data-action="conflict-mine"]').click();
  await save(page, 'task').click();
  await expect(toast(page)).toHaveText('Saved');
  const now = await board.card('beta.t-login');
  expect([now.title, now.owner, now.lane, now.priority]).toEqual(['My later title', 'mina', 'codex', 'p0']);
  await expect(field(page, 'note', 'note')).toHaveValue('Half a note');
});

test('taking the board\'s values drops the edits; a change outside the form is said as such', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('My title');
  await board.agentEdits('beta.t-login', { note: 'a note only' });
  await save(page, 'task').click();
  await expect(conflict(page)).toContainText('Another part of this item changed');
  await panel(page).locator('[data-action="conflict-theirs"]').click();
  await expect(field(page, 'task', 'title')).toHaveValue('Build the login page');
  await expect(conflict(page)).toHaveCount(0);
});

test('a refusal that comes late leaves another card alone; the refused edits are there when the card opens again', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('My title');
  await board.agentEdits('beta.t-login', { title: 'Their title' });
  const release = await holdPosts(page, '**/api/tasks/beta.t-login');
  await save(page, 'task').click();
  await field(page, 'task', 'title').fill('My later title');
  await openFull(page, 'beta.t-search');
  await field(page, 'note', 'note').fill('For the search card');
  release();
  await expect(toast(page)).toHaveText(/^Changes to “Their title” prevented the save/);
  await expect(field(page, 'note', 'note')).toHaveValue('For the search card');
  await expect(field(page, 'note', 'note')).toBeFocused();
  await expect(conflict(page)).toHaveCount(0);
  await field(page, 'note', 'note').fill('');
  await openFull(page, 'beta.t-login');
  await expect(field(page, 'task', 'title')).toHaveValue('My later title');
  await expect(conflict(page)).toContainText('Their title');
  await panel(page).locator('[data-action="conflict-mine"]').click();
  await save(page, 'task').click();
  await expect(toast(page)).toHaveText('Saved');
  expect((await board.card('beta.t-login')).title).toBe('My later title');
});

// Real case: a person saves a card, changes their mind and discards, then writes something new while the first save is still
// on its way. Its refusal belongs to the discarded text, so it must not touch the new one.
for (const way of ['opening another card', 'closing the panel']) test(`a refusal of a discarded save leaves the newer text alone, after ${way}`, async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('Old draft');
  await board.agentEdits('beta.t-login', { title: 'Their title' });
  const release = await holdPosts(page, '**/api/tasks/beta.t-login');
  await save(page, 'task').click();
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await expect(form(page, 'task')).toHaveCount(0);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('New draft');
  if (way === 'opening another card') await openFull(page, 'beta.t-search');
  else { await page.keyboard.press('Escape'); await expect(panel(page)).toBeHidden(); }
  // Every notice from here on, however short.
  await toast(page).evaluate((el) => {
    const said: string[] = []; Object.assign(window, { said });
    new MutationObserver(() => said.push(el.textContent ?? '')).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const answered = page.waitForResponse((r) => r.status() === 409);
  // The refusal reads the card, then the page reloads the board: once that is in, the refusal is dealt with.
  const reloaded = answered.then(() => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/board'));
  release();
  await reloaded;
  await openFull(page, 'beta.t-login');
  await expect(field(page, 'task', 'title')).toHaveValue('New draft');
  await expect(conflict(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { said: string[] }).said.filter((x) => x.includes('prevented the save')))).toEqual([]);
});

for (const [kind, id, key, mine, theirs] of [['goal', 'beta', 'why', 'My reason', 'Their reason'], ['milestone', 'beta.m1', 'done_criteria', 'My check', 'Their check']]) test(`a ${kind} that changed meanwhile keeps the edits, on screen and after another panel`, async ({ page, server }) => {
  const theirsNow = async (value: string) => { const r = await server.post(`/api/nodes/${id}`, { [key]: key === 'done_criteria' ? [value] : value }, 'codex@desktop'); expect(r.status, await r.text()).toBe(200); };
  await page.goto('/#/goals');
  await logInFromMenu(page);
  await page.locator('[data-action="toggle"][data-id="beta"]').click();
  await select(page, id);
  await field(page, 'node', key).fill(mine);
  await theirsNow(theirs);
  await save(page, 'node').click();
  await expect(conflict(page)).toContainText(theirs);
  await expect(field(page, 'node', key)).toHaveValue(mine);
  await panel(page).locator('[data-action="conflict-mine"]').click();

  await theirsNow(`${theirs} 2`);
  const release = await holdPosts(page, `**/api/nodes/${id}`);
  await save(page, 'node').click();
  await field(page, 'node', key).fill(`${mine} 2`);
  await select(page, 'alpha');
  await field(page, 'node', 'why').fill('For alpha');
  release();
  await expect(toast(page)).toHaveText(/prevented the save\. Reopen it to review your edits/);
  await expect(field(page, 'node', 'why')).toHaveValue('For alpha');
  await select(page, id);
  await expect(field(page, 'node', key)).toHaveValue(`${mine} 2`);
  await expect(conflict(page)).toContainText(`${theirs} 2`);
  await panel(page).locator('[data-action="conflict-mine"]').click();
  await save(page, 'node').click();
  await expect(toast(page)).toHaveText('Saved');
  await page.reload();
  await select(page, id);
  await expect(field(page, 'node', key)).toHaveValue(`${mine} 2`);
});

/** Let requests of `method` to `url` reach the board, and hold its answers until released. */
async function holdAnswers(page: Page, url: string, method: string) {
  let release = () => {}, waiting = 0;
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    const response = await route.fetch(); waiting++;
    await held; await route.fulfill({ response });
  });
  return { release, reached: () => expect.poll(() => waiting).toBeGreaterThan(0) };
}
for (const late of ['refusal', 'reading of the card after a refusal', 'success']) test(`edits typed after a discard stay when the discarded save gets its answer: a late ${late}`, async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('Discarded title');
  if (late !== 'success') await board.agentEdits('beta.t-login', { title: 'Their title' });
  const answer = await holdAnswers(page, '**/api/tasks/beta.t-login', late.startsWith('reading') ? 'GET' : 'POST');
  await save(page, 'task').click();
  await answer.reached();
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  await field(page, 'task', 'title').fill('My new title');
  const version = await form(page, 'task').getAttribute('data-version');
  await openFull(page, 'beta.t-search');
  await field(page, 'note', 'note').fill('For the search card');
  const redrawn = page.waitForResponse((r) => r.url().endsWith('/api/summary')); // the load after the answer was dealt with
  answer.release();
  await redrawn;
  await expect(field(page, 'note', 'note')).toHaveValue('For the search card');
  await openFull(page, 'beta.t-login');
  await expect(field(page, 'task', 'title')).toHaveValue('My new title');
  await expect(conflict(page)).toHaveCount(0);
  await expect(form(page, 'task')).toHaveAttribute('data-version', String(version));
  // The live update from the first write may already have arrived before this draft opened.
  // Change the board after the new edit so the save must conflict in either ordering.
  await board.agentEdits('beta.t-login', { title: 'Edited after reopening' });
  await save(page, 'task').click();
  await expect(conflict(page)).toContainText('Edited after reopening');
  await expect(field(page, 'task', 'title')).toHaveValue('My new title');
  expect((await board.card('beta.t-login')).title).toBe('Edited after reopening');
});
for (const [kind, id, name, key] of [['card', 'beta.t-login', 'task', 'title'], ['goal', 'beta', 'node', 'why']]) test(`a ${kind} saved before a logout in another tab leaves the form of the next person alone`, async ({ page, context }) => {
  await page.goto(name === 'task' ? '/#/board' : '/#/goals');
  await logInFromMenu(page);
  await (name === 'task' ? openFull(page, id) : select(page, id));
  const before = await field(page, name, key).inputValue();
  await field(page, name, key).fill('Of the first person');
  const answer = await holdAnswers(page, `**/api/${name === 'task' ? 'tasks' : 'nodes'}/${id}`, 'POST');
  await form(page, name).evaluate((f) => { if (f instanceof HTMLFormElement) f.requestSubmit(); }); // as Enter does: the focus stays
  await answer.reached();
  const first = await sending(page, name);
  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
  await other.close();
  await expect(field(page, name, key)).toHaveValue(before);
  const next = name === 'task' ? 'owner' : 'title';
  await field(page, name, next).fill('next-edit');
  const said = await notices(page);
  answer.release();
  await first.handled();
  expect(await said()).toEqual([]); // the first person's "Saved" would read as if this edit were
  await expect(field(page, name, next)).toBeFocused();
  await expect(form(page, name)).not.toHaveAttribute('data-base', /Of the first person/);
  const reply = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/' + id));
  await save(page, name).click();
  const response = await reply;
  expect(response.status()).toBe(name === 'task' ? 409 : 200);
  const sent = response.request().postDataJSON();
  expect(sent).toHaveProperty(next, 'next-edit');
  expect(sent).not.toHaveProperty(key);
});

test('a refusal after the logout brings nothing back for the next login', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('Private title');
  await board.agentEdits('beta.t-login', { title: 'Their title' });
  let release = () => {}, refused = false;
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/tasks/beta.t-login', async (route) => { // refused before the logout, heard of after it
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch(); refused = response.status() === 409;
    await held; await route.fulfill({ response });
  });
  const answered = page.waitForResponse((r) => r.status() === 409);
  await save(page, 'task').click();
  await expect.poll(() => refused).toBe(true);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
  await page.keyboard.press('Escape');
  release();
  await answered;
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await expect(field(page, 'task', 'title')).toHaveValue('Their title');
  await expect(conflict(page)).toHaveCount(0);
});

test.describe('team board', () => {
  test.use({ teamBoard: true });
  test('a refused save leaves the instructions for a runner in the same panel', async ({ page, board }) => {
    await page.route('**/api/delegates?*', (r) => r.fulfill({ json: { enabled: true, runs: [], providers: [{ id: 'first', label: 'First' }] } })); // made up
    await page.goto('/#/board');
    await logInFromMenu(page);
    await openFull(page, 'beta.t-login');
    await field(page, 'team-delegate', 'prompt').fill('Keep it small');
    await field(page, 'task', 'title').fill('My title');
    await board.agentEdits('beta.t-login', { title: 'Their title' });
    await save(page, 'task').click();
    await expect(conflict(page)).toContainText('Their title');
    await expect(field(page, 'team-delegate', 'prompt')).toHaveValue('Keep it small');
  });

  for (const [how, kept] of [['the same person logs in again', 'laptop'], ['another tab logs out first', '']]) test(`a token form off the screen in a lapse is not lost to a redraw of the panel: ${how}`, async ({ page, context, board }) => {
    let runs = 0;
    await page.route('**/api/delegates?*', (r) => { runs++; return r.fulfill({ json: { enabled: true, runs: [], providers: [{ id: 'first', label: 'First' }] } }); });
    await page.goto('/#/today');
    await logInFromMenu(page);
    await page.locator('.team-toolbar [data-key="tokens"]').click();
    const note = page.locator('form[data-form="team-token"] [name="note"]');
    await note.fill('laptop');
    await page.locator('#main [data-action="select"][data-id="beta.t-search"], #main [data-action="select"][data-id="alpha.t-docs"]').first().dispatchEvent('click');
    await expect(form(page, 'team-delegate')).toBeVisible();
    await context.clearCookies();
    const before = runs;
    await board.agentEdits('beta.t-search', { title: 'Add fuzzy search' });
    await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
    await expect(note).toHaveCount(0);
    await expect.poll(() => runs).toBeGreaterThan(before);
    await expect(form(page, 'team-delegate')).toBeVisible();
    if (!kept) {
      const other = await context.newPage();
      await other.goto('/');
      await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
      await other.close();
    }
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await logInFromMenu(page);
    await expect(note).toHaveValue(kept);
  });
});

for (const [kind, first, other, name, key] of [['card', 'beta.t-login', 'beta.t-search', 'task', 'title'], ['goal', 'beta', 'alpha', 'node', 'why']]) test(`a ${kind} saved late does not take the focus from another panel`, async ({ page }) => {
  const open = (id: string) => (name === 'task' ? openFull(page, id) : select(page, id));
  await page.goto(name === 'task' ? '/#/board' : '/#/goals');
  await logInFromMenu(page);
  await open(first);
  await field(page, name, key).fill('Mine');
  const release = await holdPosts(page, name === 'task' ? `**/api/tasks/${first}` : `**/api/nodes/${first}`);
  await save(page, name).click();
  await open(other);
  await field(page, name, key).fill('Typed in the other one');
  release();
  await expect(toast(page)).toHaveText('Saved');
  await expect(field(page, name, key)).toBeFocused();
  await expect(field(page, name, key)).toHaveValue('Typed in the other one');
});

// Real case: a person marks a card done, thinks better of it and discards, then writes something else; the board refuses the
// move only now, and its reason would read as if it were about the new text.
test('the late reason for a refused status of a discarded save is not shown over newer text', async ({ page }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-ship');
  await field(page, 'task', 'status').selectOption('done');
  const release = await holdPosts(page, '**/api/tasks/beta.t-ship');
  await save(page, 'task').click();
  const refusal = await sending(page, 'task');
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await openFull(page, 'beta.t-ship');
  await field(page, 'task', 'title').fill('New draft');
  const said = await notices(page);
  const refused = page.waitForResponse((r) => r.status() === 409);
  release();
  expect(await (await refused).json()).toHaveProperty('decision_request');
  await refusal.handled();
  expect(await said()).toEqual([]);
  await expect(field(page, 'task', 'title')).toHaveValue('New draft');
});

// Real case: a save fails only after its text was discarded, or after its person logged out; the error then read as if it were
// about the text, or the person, there now.
test.describe('an error that comes late', () => {
  test.use({ expectedFailures: [/^(400|409|500) \S+\/api\/(tasks\/beta\.t-login|board)$/] });
  const FAILS = {
    'a value the board does not take': { post: { status: 400, json: { error: 'Late: not a title' } }, then: '' },
    'a refusal whose card cannot be read': { post: { status: 409, json: { error: 'stale' } }, then: '/api/tasks/beta.t-login' },
    'a save after which the board cannot be read': { post: { status: 200, json: { id: 'beta.t-login', version: 1, title: 'Sent title' } }, then: '/api/board' },
  };
  for (const [what, { post, then }] of Object.entries(FAILS)) for (const end of ['still edited', 'discarded', 'left by a logout in another tab']) test(`${what}: the form is ${end}`, async ({ page, context }) => {
    await page.goto('/#/board');
    await logInFromMenu(page);
    await openFull(page, 'beta.t-login');
    await field(page, 'task', 'title').fill('Sent title');
    let release = () => {}, answered = false;
    const held = new Promise<void>((done) => { release = done; });
    await page.route((url) => ['/api/tasks/beta.t-login', '/api/board'].includes(url.pathname), async (route) => {
      if (route.request().method() === 'POST') { await held; answered = true; return route.fulfill(post); }
      return answered && new URL(route.request().url()).pathname === then ? route.fulfill({ status: 500, json: { error: 'Late: cannot be read' } }) : route.fallback();
    });
    await save(page, 'task').click();
    const answer = await sending(page, 'task');
    if (end === 'discarded') {
      page.once('dialog', (d) => d.accept());
      await panel(page).locator('[data-action="qv-back"]').click();
      await openFull(page, 'beta.t-login');
    } else if (end !== 'still edited') {
      const other = await context.newPage();
      await other.goto('/');
      await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
      await other.close();
      await expect(field(page, 'task', 'title')).toHaveValue('Build the login page');
    }
    await field(page, 'task', 'title').fill('Typed since');
    const said = await notices(page);
    release();
    await answer.handled();
    // Polled: a save the board took is no longer sending while the board is read again, and that read is what fails here.
    await expect.poll(async () => (await said()).filter((s) => s.startsWith('Late: '))).toEqual(end === 'still edited' ? [then ? 'Late: cannot be read' : 'Late: not a title'] : []);
    await expect(field(page, 'task', 'title')).toHaveValue('Typed since');
  });

  test('a save that may have landed is told to the one who discarded it', async ({ page }) => {
    await page.goto('/#/board');
    await logInFromMenu(page);
    await openFull(page, 'beta.t-login');
    await field(page, 'task', 'title').fill('Sent title');
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/api/tasks/beta.t-login', async (route) => { if (route.request().method() !== 'POST') return route.fallback(); await held; return route.fulfill({ status: 200, contentType: 'text/html', body: '<html>Sign in</html>' }); });
    await save(page, 'task').click();
    page.once('dialog', (d) => d.accept());
    await panel(page).locator('[data-action="qv-back"]').click();
    release();
    await expect(toast(page)).toHaveText(/^The board did not confirm this/);
  });

  test('a login closed after a logout in another tab still says that it is needed', async ({ page, context }) => {
    await page.goto('/#/board');
    await openFull(page, 'beta.t-login');
    await field(page, 'task', 'title').fill('My title');
    await save(page, 'task').click(); // nobody is logged in
    const login = page.locator('dialog.login');
    await expect(login).toBeVisible();
    const other = await context.newPage();
    await other.goto('/');
    await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
    await other.close();
    await expect(field(page, 'task', 'title')).toHaveValue('Build the login page');
    await login.locator('[data-login="cancel"]').click();
    await expect(toast(page)).toHaveText('Login needed');
  });
});

// Real case: a proxy sent an earlier {"ok":true} for an edit of a goal. The page said "Saved" and put the old text back.
test.describe('an edit of a goal or milestone counts once the board has it', () => {
  test.use({ expectedFailures: [/^(409 \S+\/api\/nodes\/beta(\.m1)?|(503|net::ERR_FAILED) \S+\/api\/board)$/] });
  const UNKNOWN = /^The board did not confirm this/;
  async function openNode(page: Page, id: string) {
    await page.goto('/#/goals');
    await logInFromMenu(page);
    await page.locator('[data-action="toggle"][data-id="beta"]').click();
    await select(page, id);
  }
  /** The goal or milestone as the server has it. */
  async function stored(server: { url: string }, id: string) {
    const { goals } = await (await fetch(`${server.url}/api/board`)).json();
    return goals.flatMap((g: { milestones: object[] }) => [g, ...g.milestones]).find((x: { id: string }) => x.id === id);
  }
  /** Count the saves of `id`; `answer` deals with the first one. */
  async function firstSave(page: Page, id: string, answer: (route: Route) => Promise<void>) {
    const seen = { posts: 0 };
    await page.route(`**/api/nodes/${id}`, (route) => (seen.posts++ ? route.fallback() : answer(route)));
    return seen;
  }

  for (const [kind, id, key, typed, kept] of [['goal', 'beta', 'why', ' Two  lines:\n  why it is ', ' Two  lines:\n  why it is '], ['milestone', 'beta.m1', 'done_criteria', '  One  check \n\n Another ', ['One  check', 'Another']]] as const)
    test(`an old answer to the edit of a ${kind}: it stays, with what was typed since; sent again by hand it is stored`, async ({ page, server }) => {
      await openNode(page, id);
      const before = await stored(server, id);
      let release = () => {};
      const held = new Promise<void>((done) => { release = done; });
      const seen = await firstSave(page, id, async (r) => { await held; await r.fulfill({ json: { ok: true } }); });
      await field(page, 'node', key).fill('Sent first');
      await save(page, 'node').click();
      await field(page, 'node', key).fill(typed);
      release();
      await expect(toast(page)).toHaveText(UNKNOWN);
      await expect(save(page, 'node')).toBeEnabled();
      await expect(field(page, 'node', key)).toHaveValue(typed);
      expect(seen.posts).toBe(1);
      expect(await stored(server, id)).toEqual(before);
      await save(page, 'node').click();
      await expect(toast(page)).toHaveText('Saved');
      await expect(field(page, 'node', key)).toHaveValue(typeof kept === 'string' ? kept : kept.join('\n'));
      expect((await stored(server, id))[key]).toEqual(kept);
      expect(seen.posts).toBe(2);
    });

  const UNREAD: Record<string, (r: Route) => Promise<void>> = {
    'an error': (r) => r.fulfill({ status: 503, json: { error: 'restarting' } }),
    'no answer': (r) => r.abort('failed'),
    'a login page': (r) => r.fulfill({ contentType: 'text/html', body: '<h1>Sign in</h1>' }),
    'an empty object': (r) => r.fulfill({ json: {} }),
  };
  for (const [how, answer] of Object.entries(UNREAD)) test(`an edit that landed, with ${how} when it is read back, is not sent again and shows as the board has it at the next save`, async ({ page, server }) => {
    await openNode(page, 'beta');
    let landed = false;
    await page.route('**/api/board', (r) => (landed ? answer(r) : r.fallback()));
    const seen = await firstSave(page, 'beta', async (r) => { const response = await r.fetch(); landed = true; await r.fulfill({ response }); });
    await field(page, 'node', 'why').fill('My reason');
    const said = await notices(page);
    await save(page, 'node').click();
    await expect.poll(async () => (await said()).some((s) => UNKNOWN.test(s))).toBe(true);
    expect(await said()).not.toContain('Saved');
    await expect(field(page, 'node', 'why')).toHaveValue('My reason');
    expect(seen.posts).toBe(1);
    expect((await stored(server, 'beta')).why).toBe('My reason');
    await page.unroute('**/api/board');
    await save(page, 'node').click();
    await expect(conflict(page)).toContainText('My reason');
  });

  test('one of two fields changed by someone else right after the save: not reported as saved', async ({ page, server }) => {
    await openNode(page, 'beta');
    await firstSave(page, 'beta', async (r) => {
      const response = await r.fetch();
      expect((await server.post('/api/nodes/beta', { title: 'Their title' }, 'codex@desktop')).status).toBe(200);
      await r.fulfill({ response });
    });
    await field(page, 'node', 'title').fill('My title');
    await field(page, 'node', 'why').fill('My reason');
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText(UNKNOWN);
    await expect(field(page, 'node', 'title')).toHaveValue('My title');
    await expect(field(page, 'node', 'why')).toHaveValue('My reason');
  });

  for (const next of ['another goal opened', 'a logout in another tab']) test(`${next} while the edit is read back: nothing there is touched`, async ({ page, context }) => {
    await openNode(page, 'beta');
    let sent = false, reading = false, release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/api/board', async (r) => { if (sent) { reading = true; await held; } await r.fallback(); });
    const seen = await firstSave(page, 'beta', async (r) => { sent = true; await r.fulfill({ json: { ok: true } }); });
    const before = await field(page, 'node', 'why').inputValue();
    await field(page, 'node', 'why').fill('My reason');
    await save(page, 'node').click();
    const answer = await sending(page, 'node');
    await expect.poll(() => reading).toBe(true);
    const left = next.startsWith('a logout');
    if (left) {
      const other = await context.newPage();
      await other.goto('/asks');
      await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
      await other.close();
      await expect(field(page, 'node', 'why')).toHaveValue(before);
    } else await select(page, 'alpha');
    await field(page, 'node', 'why').fill('Typed since');
    const said = await notices(page);
    release();
    await answer.handled();
    expect((await said()).filter((s) => UNKNOWN.test(s) || s === 'Saved')).toEqual(left ? [] : [expect.stringMatching(UNKNOWN)]);
    await expect(field(page, 'node', 'why')).toHaveValue('Typed since');
    expect(seen.posts).toBe(1);
    if (left) return;
    await select(page, 'beta');
    await expect(field(page, 'node', 'why')).toHaveValue('My reason');
  });

  const without = (b: { goals: { id: string; why?: string }[] }) => { delete b.goals.find((g) => g.id === 'beta')!.why; return b; };
  for (const stale of ['without the field', 'from before the text was written']) test(`a cleared text is not saved by an old ok and a board ${stale}; sent again by hand it is`, async ({ page, server }) => {
    const board = async () => (await fetch(`${server.url}/api/board`)).json();
    expect((await server.post('/api/nodes/beta', { why: '' }, 'codex@desktop')).status).toBe(200);
    const old = await board();
    expect((await server.post('/api/nodes/beta', { why: 'Keep this' }, 'codex@desktop')).status).toBe(200);
    await openNode(page, 'beta');
    const why = field(page, 'node', 'why');
    await expect(why).toHaveValue('Keep this');
    const shown = stale === 'without the field' ? without(await board()) : old;
    let reads = 0;
    const seen = await firstSave(page, 'beta', async (r) => {
      await page.route('**/api/board', (x) => { reads++; return x.fulfill({ json: shown }); }, { times: 1 });
      await r.fulfill({ json: { ok: true } });
    });
    await why.fill('');
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText(UNKNOWN);
    await expect(why).toHaveValue('');
    expect([seen.posts, reads]).toEqual([1, 1]);
    expect((await stored(server, 'beta')).why).toBe('Keep this');
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText('Saved');
    await expect(why).toHaveValue('');
    expect((await stored(server, 'beta')).why).toBe('');
  });

  /** Save the title "first" and, while it is read back, put the old one back; then the reading fails. */
  async function undoneInDoubt(page: Page, landed: boolean) {
    await openNode(page, 'beta');
    const title = field(page, 'node', 'title'), before = await title.inputValue();
    let release = () => {}, reading = false;
    const held = new Promise<void>((done) => { release = done; });
    const seen = await firstSave(page, 'beta', async (r) => {
      const response = landed ? await r.fetch() : null;
      await page.route('**/api/board', async (x) => { reading = true; await held; await x.fulfill({ status: 503, json: { error: 'restarting' } }); });
      await (response ? r.fulfill({ response }) : r.fulfill({ json: { ok: true } }));
    });
    await title.fill('first');
    await save(page, 'node').click();
    const answer = await sending(page, 'node');
    await expect.poll(() => reading).toBe(true);
    await title.fill(before);
    const said = await notices(page);
    release();
    await answer.handled();
    expect((await said()).some((x) => UNKNOWN.test(x))).toBe(true);
    await page.unroute('**/api/board');
    expect(seen.posts).toBe(1);
    return { title, before, seen };
  }
  for (const choice of ['mine', 'theirs']) test(`a title put back while its save is in doubt is unsaved, also after another panel; the save by hand asks, and takes ${choice}`, async ({ page, server }) => {
    const { title, before, seen } = await undoneInDoubt(page, true);
    await select(page, 'alpha');
    await expect(title).not.toHaveValue(before);
    await panel(page).locator('.close').focus(); // a field with the focus would hold the redraw back
    expect((await server.post('/api/nodes/alpha', { why: 'A live redraw' }, 'codex@desktop')).status).toBe(200);
    await expect(field(page, 'node', 'why')).toHaveValue('A live redraw');
    await select(page, 'beta');
    await expect(title).toHaveValue(before);
    await save(page, 'node').click();
    await expect(conflict(page)).toContainText('first');
    await expect(title).toHaveValue(before);
    expect(seen.posts).toBe(2);
    await panel(page).locator(`[data-action="conflict-${choice}"]`).click();
    await expect(title).toHaveValue(choice === 'mine' ? before : 'first');
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText(choice === 'mine' ? 'Saved' : 'No changes');
    expect((await stored(server, 'beta')).title).toBe(choice === 'mine' ? before : 'first');
  });
  test('a title put back after a save that never landed: the save by hand settles it, and nothing is unsaved then', async ({ page, server }) => {
    const { title, before, seen } = await undoneInDoubt(page, false);
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText('Saved');
    expect(seen.posts).toBe(2);
    expect((await stored(server, 'beta')).title).toBe(before);
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText('No changes');
    await expect(title).toHaveValue(before);
  });
  for (const end of ['a logout in another tab', 'nothing']) test(`${end} before the board confirms an edit it has: "Saved" is said ${end === 'nothing' ? 'to its writer' : 'to nobody'}`, async ({ page, server }) => {
    await openNode(page, 'beta');
    let release = () => {}, read = false;
    const held = new Promise<void>((done) => { release = done; });
    await firstSave(page, 'beta', async (r) => {
      const response = await r.fetch();
      await page.route('**/api/board', async (x) => { const good = await x.fetch(); read = true; await held; await x.fulfill({ response: good }); }, { times: 1 });
      await r.fulfill({ response });
    });
    const title = field(page, 'node', 'title'), left = end !== 'nothing';
    await title.fill('first');
    await save(page, 'node').click();
    const answer = await sending(page, 'node');
    await expect.poll(() => read).toBe(true);
    if (left) {
      await logOutElsewhere(page);
      await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
      await expect(save(page, 'node')).toBeEnabled();
    }
    await title.fill('new owner text');
    const said = await notices(page);
    release();
    await answer.handled();
    expect(await said()).toEqual(left ? [] : ['Saved']);
    await expect(title).toHaveValue('new owner text');
    expect((await stored(server, 'beta')).title).toBe('first');
  });
  test('a save in doubt leaves nothing for the next person after a logout', async ({ page }) => {
    const { seen } = await undoneInDoubt(page, true);
    await logOutElsewhere(page);
    await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
    await save(page, 'node').click();
    await expect(toast(page)).toHaveText('No changes');
    expect(seen.posts).toBe(1);
  });
});
test.describe('a card save in doubt', () => {
  for (const landed of [true, false]) test(`a title put back while its save ${landed ? 'landed unconfirmed' : 'never landed'} is unsaved until the board answers, or until it is discarded`, async ({ page, board }) => {
    await page.goto('/#/board');
    await logInFromMenu(page);
    await openFull(page, 'beta.t-login');
    const title = field(page, 'task', 'title'), before = await title.inputValue();
    let posts = 0;
    await page.route('**/api/tasks/beta.t-login', async (r) => {
      if (r.request().method() !== 'POST' || posts++) return r.fallback();
      if (landed) await r.fetch();
      await r.fulfill({ json: { id: 'beta.t-login' } });
    });
    await title.fill('first');
    await save(page, 'task').click();
    await expect(toast(page)).toHaveText(/^The board did not confirm this/);
    await title.fill(before);
    await openFull(page, 'beta.t-search');
    await openFull(page, 'beta.t-login');
    await expect(title).toHaveValue(before);
    await save(page, 'task').click();
    if (landed) {
      await expect(conflict(page)).toContainText('first');
      page.once('dialog', (d) => d.accept());
      await panel(page).locator('[data-action="qv-back"]').click();
      await openFull(page, 'beta.t-login');
      await expect(title).toHaveValue('first');
      await expect(conflict(page)).toHaveCount(0);
    } else await expect(toast(page)).toHaveText('Saved');
    expect(posts).toBe(2);
    expect((await board.card('beta.t-login')).title).toBe(landed ? 'first' : before);
  });
});
