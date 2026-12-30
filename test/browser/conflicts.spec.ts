// Real case: a save refused with 409 cleared the whole panel: the edits, a half-written note, a prompt, even another card's.
import type { Page } from '@playwright/test';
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
  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
  await other.close();
  await expect(field(page, name, key)).toHaveValue(before);
  const next = name === 'task' ? 'owner' : 'title';
  await field(page, name, next).fill('next-edit');
  answer.release();
  await expect(toast(page)).toHaveText('Saved');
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
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await openFull(page, 'beta.t-ship');
  await field(page, 'task', 'title').fill('New draft');
  // Every notice from here on: one that fades by itself was still shown.
  await toast(page).evaluate((el) => {
    const said: string[] = []; Object.assign(window, { said });
    new MutationObserver(() => said.push(el.textContent ?? '')).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const refused = page.waitForResponse((r) => r.status() === 409);
  release();
  expect(await (await refused).json()).toHaveProperty('decision_request');
  await page.waitForTimeout(500); // nothing is to come: give a wrong notice the time to show
  expect(await page.evaluate(() => (window as unknown as { said: string[] }).said)).toEqual([]);
  await expect(field(page, 'task', 'title')).toHaveValue('New draft');
});
