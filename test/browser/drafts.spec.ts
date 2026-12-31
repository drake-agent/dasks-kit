// Real case: text was lost when its form left the screen for a reason its writer did not choose, and an approval signed a
// pull request nobody had seen.
import type { Page } from '@playwright/test';
import { cardOpener, expect, logIn, moreButton, openView, panel, test } from './fixture.ts';
import { HUMAN_PASS } from '../state-support.ts';

test.use({ expectedFailures: [/^409 \S+\/api\/(tasks|decisions)\b/] });
const PR = (n: number) => `https://github.com/example-org/beta/pull/${n}`;
const ASK = 'Merge this? If approved, search goes live.';
const IN_REVIEW = { status: 'review', pr: PR(1), pr_summary: 'Adds search', needs_user: ASK, what: 'Search', why: 'To find cards', do: ASK, rec: 'Approve', after: 'It ships' };
const button = (page: Page) => page.locator('#auth-btn');
const toast = (page: Page) => page.locator('#toast');
const field = (page: Page, form: string, name: string) => page.locator(`form[data-form="${form}"] [name="${name}"]`);
const submit = (page: Page, form: string) => page.locator(`form[data-form="${form}"] [type="submit"]`);
const select = (page: Page, id: string) => cardOpener(page, id).dispatchEvent('click'); // on a phone the sheet covers it
async function logInFromMenu(page: Page) {
  if (!(await button(page).isVisible())) await moreButton(page).click();
  await button(page).click();
  await logIn(page);
  await expect(button(page)).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}
async function openFull(page: Page, id: string) {
  await select(page, id);
  await panel(page).locator(`[data-action="qv-full"][data-id="${id}"]`).click();
}
async function holdPosts(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => { if (route.request().method() === 'POST') await held; await route.fallback(); });
  return release;
}
/** Another person closes the card that asks the user, and the page hears of it. */
async function closedElsewhere(page: Page, server: { url: string }) {
  const r = await page.request.get(`${server.url}/api/decisions/request/beta.t-ship`), want = await r.json(), s = await (await page.request.get(`${server.url}/api/session`)).json();
  const headers = { Origin: server.url, 'X-Dasks-Actor': s.member ?? 'user', 'X-Dasks-CSRF': s.csrf };
  const signed = await page.request.post(`${server.url}/api/decisions`, { headers, data: { card: want.card, revision: want.revision, scope: want.scope, choice: 'approve' } });
  expect(signed.ok(), await signed.text()).toBe(true);
  const done = await page.request.post(`${server.url}/api/tasks/beta.t-ship`, { headers, data: { status: 'done', expected_version: want.revision } });
  expect(done.ok(), await done.text()).toBe(true);
}

test('a comment stays, and can be sent, when someone closes its card; cancelling it lets the card go', async ({ page, server, board }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  const comment = page.locator('[data-action="comment"][data-id="beta.t-ship"]'), item = page.locator('.need[data-id="beta.t-ship"]');
  await comment.click();
  await field(page, 'comment', 'note').fill('Friday, because');
  await closedElsewhere(page, server);
  await expect(item.locator('.st-done')).toBeVisible();
  await expect(field(page, 'comment', 'note')).toHaveValue('Friday, because');
  await expect(field(page, 'comment', 'note')).toBeFocused();
  await openView(page, 'goals'); // and through another view
  await openView(page, 'today');
  await expect(field(page, 'comment', 'note')).toHaveValue('Friday, because');
  await submit(page, 'comment').click();
  await expect(toast(page)).toHaveText('Comment added');
  await expect(item).toHaveCount(0);
  expect(String((await board.card('beta.t-ship')).body)).toContain('Friday, because');
});
test('a comment on its way when the card closes: newer text stays, cancel ends it', async ({ page, server }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  await field(page, 'comment', 'note').fill('First');
  const release = await holdPosts(page, '**/api/tasks/beta.t-ship');
  await submit(page, 'comment').click();
  await field(page, 'comment', 'note').fill('Second');
  await closedElsewhere(page, server);
  await expect(page.locator('.need[data-id="beta.t-ship"] .st-done')).toBeVisible();
  await expect(submit(page, 'comment')).toBeDisabled(); // still on its way
  release();
  await expect(toast(page)).toHaveText('Comment added');
  await expect(field(page, 'comment', 'note')).toHaveValue('Second');
  await expect(submit(page, 'comment')).toBeEnabled();
  await page.locator('[data-action="cancel-comment"]').click();
  await expect(page.locator('.need[data-id="beta.t-ship"]')).toHaveCount(0);
  await openView(page, 'goals');
  await openView(page, 'today');
  await expect(page.locator('form[data-form="comment"]')).toHaveCount(0);
});
test('beside a kept comment of a closed card, Comment on another card goes to that card', async ({ page, server, board }) => {
  await board.agentEdits('beta.t-search', IN_REVIEW);
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  await field(page, 'comment', 'note').fill('For the launch');
  await closedElsewhere(page, server);
  await expect(page.locator('.need[data-id="beta.t-ship"] .st-done')).toBeVisible();
  await page.locator('[data-action="comment"][data-id="beta.t-search"]').click();
  const text = (id: string) => page.locator(`form[data-form="comment"][data-id="${id}"] textarea`);
  await expect(text('beta.t-search')).toBeFocused();
  await expect(text('beta.t-ship')).toHaveValue('For the launch');
});
test('edits and a note wait while another card or none is open, and go with a discard or a logout', async ({ page }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('My title');
  await field(page, 'note', 'note').fill('Half a note');
  await openFull(page, 'beta.t-search');
  await expect(field(page, 'task', 'title')).toHaveValue('Add search');
  await select(page, 'beta.t-login'); // opens in full at once, as edits wait there
  await expect(field(page, 'task', 'title')).toHaveValue('My title');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await select(page, 'beta.t-login');
  await expect(field(page, 'note', 'note')).toHaveValue('Half a note');
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  await expect(field(page, 'task', 'title')).toHaveValue('Build the login page');
  await expect(field(page, 'note', 'note')).toHaveValue('');

  // A discard is about the card in the panel: what waits for another one stays.
  await openFull(page, 'beta.t-search');
  await field(page, 'task', 'title').fill('Search title');
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('Not this');
  page.once('dialog', (d) => d.accept());
  await panel(page).locator('[data-action="qv-back"]').click();
  await select(page, 'beta.t-search');
  await expect(field(page, 'task', 'title')).toHaveValue('Search title');

  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('Private title');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await moreButton(page).click();
  await button(page).click();
  await expect(button(page)).toHaveAttribute('data-state', 'out');
  await page.keyboard.press('Escape');
  await openFull(page, 'beta.t-login');
  await expect(field(page, 'task', 'title')).toHaveValue('Build the login page');
});
test('Escape and Tab in the login belong to the login: the panel under it keeps its edit', async ({ page }) => {
  await page.goto('/#/board');
  await openFull(page, 'beta.t-login');
  await field(page, 'task', 'title').fill('My title');
  await submit(page, 'task').click(); // nobody is logged in
  const dialog = page.locator('dialog.login');
  await expect(dialog.getByRole('textbox')).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('#panel'))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(panel(page)).toHaveClass(/\bopen\b/);
  await expect(field(page, 'task', 'title')).toHaveValue('My title');
  await submit(page, 'task').click();
  await dialog.getByRole('textbox').fill(HUMAN_PASS);
  await page.keyboard.press('Enter');
  await expect(toast(page)).toHaveText('Saved');
});
test('Escape in a login opened from the menu closes the login, not the menu', async ({ page }) => {
  await page.goto('/#/board');
  await moreButton(page).click();
  await button(page).click();
  await expect(page.locator('dialog.login')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog.login')).toHaveCount(0);
  await expect(page.locator('#more-menu')).toBeVisible();
});

test.describe('what a button on the screen means', () => {
  /** The search card in review with PR 1, on a page whose board answers can be made to wait after the board itself. */
  async function inReview(page: Page, board: { agentEdits(id: string, body: Record<string, unknown>): Promise<void> }) {
    await board.agentEdits('beta.t-search', IN_REVIEW);
    await page.goto('/#/today');
    await logInFromMenu(page);
    await expect(page.locator('.need[data-id="beta.t-search"]')).toContainText('pull/1');
  }
  /** The page has the new board and waits for the summary: the screen is still the old one. */
  async function halfLoaded(page: Page, change: () => Promise<void>) {
    let release = () => {}, waiting = false;
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/api/summary', async (r) => { waiting = true; await held; await r.fallback(); });
    await change();
    await expect.poll(() => waiting).toBe(true);
    return release;
  }
  test('an approval signs the pull request on the screen or nothing', async ({ page, board }) => {
    await inReview(page, board);
    const signed: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [];
    page.on('request', (r) => { if (r.method() !== 'POST') return; if (r.url().endsWith('/api/decisions')) signed.push(r.postDataJSON()); if (r.url().endsWith('/api/tasks/beta.t-search')) writes.push(r.postDataJSON()); });
    const release = await halfLoaded(page, () => board.agentEdits('beta.t-search', { pr: PR(2) }));
    const item = page.locator('.need[data-id="beta.t-search"]');
    await expect(item).toContainText('pull/1');
    await item.locator('[data-action="approve"]').click();
    await expect.poll(() => signed.length).toBe(1);
    expect(String(signed[0].scope)).toContain('pull/1');
    release();
    await expect(toast(page)).toHaveText(/changed meanwhile/);
    expect(writes).toEqual([]);
    expect((await board.card('beta.t-search')).status).toBe('review');
    await expect(item).toContainText('pull/2');
    await item.locator('[data-action="approve"]').click(); // now seen, so now meant
    await expect(toast(page)).toHaveText('Approved');
    expect(String(signed[1].scope)).toContain('pull/2');
    expect(String(writes[0].note)).toContain('pull/2');
  });
  test('Done answers the question on the screen, also while a syllable holds the redraw back', async ({ page, board }) => {
    await inReview(page, board);
    await page.locator('[data-action="comment"][data-id="beta.t-search"]').click();
    const signed: Record<string, unknown>[] = [];
    page.on('request', (r) => { if (r.url().endsWith('/api/decisions')) signed.push(r.postDataJSON()); });
    const ime = await page.context().newCDPSession(page);
    await field(page, 'comment', 'note').focus();
    await ime.send('Input.imeSetComposition', { text: '하', selectionStart: 1, selectionEnd: 1 });
    const loaded = page.waitForResponse((r) => r.url().endsWith('/api/summary'));
    await board.agentEdits('beta.t-ship', { needs_user: 'Launch on Monday? If approved, it ships that day.' });
    await loaded;
    await page.evaluate(() => new Promise((r) => { setTimeout(r); }));
    const done = page.locator('.need[data-id="beta.t-ship"]');
    await expect(done).toContainText('Friday or Monday?');
    await done.locator('[data-action="done"]').dispatchEvent('click'); // the composition is not ended by a click elsewhere
    await expect.poll(() => signed.length).toBe(1);
    expect(String(signed[0].scope)).toContain('Friday or Monday?');
    await expect(toast(page)).toHaveText(/changed meanwhile/);
    expect((await board.card('beta.t-ship')).status).toBe('blocked-on-user');
  });
  test('a move on the board names the version on the screen', async ({ page, board }) => {
    await page.goto('/#/board');
    await logInFromMenu(page);
    if (await page.locator('[data-mode="board"]').getAttribute('aria-pressed') !== 'true') await page.locator('[data-mode="board"]').click();
    const before = Number((await board.card('beta.t-login')).version ?? 0);
    const release = await halfLoaded(page, () => board.agentEdits('beta.t-login', { title: 'Another job now' }));
    const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/tasks/beta.t-login'));
    await page.locator('[data-drag="beta.t-login"] select').evaluate((el) => { if (el instanceof HTMLSelectElement) { el.value = 'doing'; el.dispatchEvent(new Event('change', { bubbles: true })); } });
    expect(Number((await sent).postDataJSON().expected_version)).toBe(before);
    release();
    await expect(toast(page)).toHaveText(/changed meanwhile/);
    expect((await board.card('beta.t-login')).status).toBe('todo');
  });
});

test.describe('team board', () => {
  test.use({ teamBoard: true });
  /** Made-up runners and runs: nothing is delegated anywhere. */
  async function delegates(page: Page) {
    const state = { runs: [] as Record<string, unknown>[] };
    const run = { id: 'del_0123456789ab', card_id: 'beta.t-login', provider: 'second', provider_label: 'Second', status: 'running', display_actor: 'second via alex', pr_url: '', summary: '' };
    await page.route('**/api/delegates?*', (r) => r.fulfill({ json: { enabled: true, runs: state.runs, providers: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] } }));
    await page.route('**/api/tasks/beta.t-login/delegate', (r) => { state.runs = [run]; return r.fulfill({ status: 201, json: { run, client_request_id: r.request().postDataJSON().client_request_id } }); });
    await page.goto('/#/board');
    await logInFromMenu(page);
    await select(page, 'beta.t-login');
    await field(page, 'team-delegate', 'provider').selectOption('second');
    await field(page, 'team-delegate', 'prompt').fill('Keep it small');
  }
  test('instructions for a runner go along into the full card, to another card and back', async ({ page }) => {
    await delegates(page);
    const kept = async () => { await expect(field(page, 'team-delegate', 'prompt')).toHaveValue('Keep it small'); await expect(field(page, 'team-delegate', 'provider')).toHaveValue('second'); };
    await panel(page).locator('[data-action="qv-full"]').click();
    await expect(field(page, 'task', 'title')).toBeVisible();
    await kept();
    await openFull(page, 'beta.t-search');
    await expect(field(page, 'team-delegate', 'prompt')).toHaveValue('');
    await select(page, 'beta.t-login');
    await kept();
  });
  test('sent instructions keep their state through the change: newer text stays beside the run, else the form goes', async ({ page }) => {
    await delegates(page);
    const release = await holdPosts(page, '**/api/tasks/beta.t-login/delegate');
    await submit(page, 'team-delegate').click();
    await panel(page).locator('[data-action="qv-full"]').click();
    await expect(submit(page, 'team-delegate')).toBeDisabled();
    await field(page, 'team-delegate', 'prompt').fill('For the next run');
    await panel(page).locator('.close').click();
    await expect(panel(page)).toBeHidden();
    await select(page, 'beta.t-login');
    await expect(submit(page, 'team-delegate')).toBeDisabled();
    release();
    await expect(page.locator('.del-run')).toContainText('running');
    await expect(field(page, 'team-delegate', 'prompt')).toHaveValue('For the next run');
    await expect(submit(page, 'team-delegate')).toBeEnabled();
    await panel(page).locator('.close').click();
    await expect(panel(page)).toBeHidden();
    await select(page, 'beta.t-login'); // the run is active, so no form is drawn: the kept one stands in
    await expect(field(page, 'team-delegate', 'prompt')).toHaveValue('For the next run');
  });
  test('a proposal waits while a view without the tools is open', async ({ page }) => {
    await page.goto('/');
    await page.locator('.team-toolbar [data-key="propose"]').click();
    await field(page, 'team-propose', 'why').fill('Try it');
    await openView(page, 'board');
    await openView(page, 'home');
    await expect(field(page, 'team-propose', 'why')).toHaveValue('Try it');
  });
});
