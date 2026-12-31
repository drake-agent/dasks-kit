// What people do on the board at any screen size: open every page, read and change a card, switch language and theme.
import { cardOpener, expect, logIn, moreButton, openView, panel, test } from './fixture.ts';

test('every board screen opens from the navigation and survives a reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.home-wrap')).toBeVisible();
  const screens: Record<string, string> = { today: '.today', board: '.board-chips', goals: '.goals-layout', connections: '.conn', review: '.rv-note', home: '.home-wrap' };
  for (const [view, mark] of Object.entries(screens)) {
    await openView(page, view);
    await expect(page.locator(`#main ${mark}`)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${view}$`));
    await expect(page.locator(`a[data-view="${view}"][aria-current="page"]`).first()).toBeAttached();
    await expect(page.locator('#more-menu')).toBeHidden();
  }
  await openView(page, 'board');
  await page.reload();
  await expect(page.locator('#main .board-chips')).toBeVisible();
  await expect(page.locator('#live')).toHaveClass(/\bon\b/);
});

test('the other pages start: quick picks and the fleet, with the shared top bar', async ({ page }) => {
  for (const [path, view] of [['/asks', 'asks'], ['/fleet', 'fleet']]) {
    await page.goto(path);
    await expect(page.locator('body')).toHaveClass(/has-chrome/);
    await expect(page.locator(`a[data-view="${view}"][aria-current="page"]`).first()).toBeAttached();
    await expect(page.getByRole('heading', { level: 1 })).not.toBeEmpty();
  }
  await expect(page.locator('#machines li')).toHaveCount(1); // "no runner has sent a heartbeat yet"
  await openView(page, 'home');
  await expect(page.locator('.home-wrap')).toBeVisible();
});

test('a card opens in the panel, in quick view and in full, and Escape gives the focus back', async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  await expect(panel(page)).toHaveClass(/\bopen\b/);
  await expect(panel(page).locator('#panel-title')).toHaveText('Build the login page');
  await expect(panel(page).locator('.activity .empty, .activity .acts')).toBeVisible();
  await expect(panel(page).locator('[data-action="close-panel"]')).toBeFocused();
  await panel(page).locator('[data-action="qv-full"]').click();
  await expect(panel(page).locator('form[data-form="task"]')).toBeVisible();
  await panel(page).locator('[data-action="qv-back"]').click();
  await expect(panel(page).locator('form[data-form="task"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(cardOpener(page, 'beta.t-login')).toBeFocused();
});

// Real case: the card loads while its alarm file is unreadable. The panel must distinguish that from no alarms.
test('an unavailable alarm list leaves the card open with a visible warning', async ({ page }) => {
  await page.route('**/api/tasks/beta.t-login', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), alarms: [], alarms_unavailable: true } });
  });
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const row = panel(page).locator('[data-alarm="beta.t-login"]');
  await expect(row).toBeVisible();
  await expect(row).toHaveText('Could not load alarms');
});

test('a card opened by its link shows on Goals', async ({ page }) => {
  await page.goto('/#/card/beta.t-login');
  await expect(page).toHaveURL(/#\/goals$/);
  await expect(panel(page).locator('#panel-title')).toHaveText('Build the login page');
});

test('saving a card asks for the login once, then writes to the board', async ({ page, board }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const form = panel(page).locator('form[data-form="task"]');
  await form.locator('[name="priority"]').selectOption('p0');
  await form.locator('button[type="submit"]').click();
  await logIn(page);
  await expect(page.locator('#toast')).toHaveText('Saved');
  expect((await board.card('beta.t-login')).priority).toBe('p0');
  // logged in now: the next change goes straight through, and the header says so
  await panel(page).locator('form[data-form="task"] [name="owner"]').fill('mina');
  await panel(page).locator('form[data-form="task"] button[type="submit"]').click();
  await expect.poll(async () => (await board.card('beta.t-login')).owner).toBe('mina');
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
});

test('an agent\'s change appears by itself; a form being edited keeps what was typed', async ({ page, board }) => {
  await page.goto('/#/board');
  await expect(page.locator('#live')).toHaveClass(/\bon\b/);
  await board.agentEdits('beta.t-search', { title: 'Add fuzzy search' });
  await expect(cardOpener(page, 'beta.t-search')).toContainText('Add fuzzy search');
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const title = panel(page).locator('form[data-form="task"] [name="title"]');
  await title.fill('My half-typed title');
  await board.agentEdits('beta.t-login', { title: 'Build the sign-in page' });
  await expect(cardOpener(page, 'beta.t-login')).toContainText('Build the sign-in page');
  await expect(title).toHaveValue('My half-typed title');
});

test('a comment typed while another is on its way stays; one sent alone closes', async ({ page }) => {
  await page.goto('/#/today');
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  const form = page.locator('form[data-form="comment"]'), note = form.locator('textarea'), send = form.locator('[type="submit"]');
  await note.fill('Ask the team');
  await send.click();
  await logIn(page);
  await expect(page.locator('#toast')).toHaveText('Comment added');
  await expect(form).toHaveCount(0);

  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route('**/api/tasks/beta.t-ship', async (route) => { if (route.request().method() === 'POST') await held; await route.continue(); });
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  await note.fill('First');
  await send.click();
  await expect(send).toBeDisabled();
  await note.fill('Second');
  release();
  await expect(send).toBeEnabled();
  await expect(note).toHaveValue('Second');
  await expect(note).toBeFocused();
});

test('Korean: the whole page switches, stays after a reload and on the other pages', async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').waitFor();
  await moreButton(page).click();
  await page.locator('#more-menu [data-lang="ko"]').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.locator('#main h1')).toHaveText('보드');
  await expect(cardOpener(page, 'beta.t-login')).toContainText('로그인 화면 만들기');
  await expect(page.locator('a[data-view="home"]').filter({ visible: true })).toHaveText('홈');
  await page.reload();
  await expect(page.locator('#main h1')).toHaveText('보드');
  await page.goto('/asks');
  await expect(page.locator('#asks-title')).toHaveText('바로 고르기');
  await page.goto('/?lang=en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('the theme choice shows, applies and stays', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'dark');
  await moreButton(page).click();
  const day = page.locator('#more-menu [data-set-theme="light"]');
  await day.click();
  await expect(day).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'light');
  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-mode', 'light');
});

test('board search keeps the focus while it filters; a project scope is remembered', async ({ page }) => {
  await page.goto('/#/board');
  const search = page.locator('.board-q');
  await search.click();
  await page.keyboard.type('guide');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('guide');
  await expect(cardOpener(page, 'alpha.t-docs')).toBeVisible();
  await expect(cardOpener(page, 'beta.t-login')).toHaveCount(0);
  await search.fill('');
  await page.locator('[data-action="scope-chip"][data-scope="beta"]').click();
  await expect(cardOpener(page, 'alpha.t-docs')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[data-scope="beta"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(cardOpener(page, 'beta.t-login')).toBeVisible();
  await expect(cardOpener(page, 'alpha.t-docs')).toHaveCount(0);
});

test('a project page opens from Home, draws its widgets, opens cards and leads back', async ({ page }) => {
  await page.goto('/');
  await page.locator('.pr-app[href="/p/beta"]').click();
  await expect(page).toHaveURL(/\/p\/beta$/);
  await expect(page.locator('.phead h1')).toHaveText('beta');
  await expect(page.locator('.pw-work')).toBeVisible();
  await expect(page.locator('.pw-deps .dg-node')).toHaveCount(2);
  await expect(page.locator('#main .empty', { hasText: 'failed' })).toHaveCount(0);
  await page.reload();
  await cardOpener(page, 'beta.t-ship').click();
  await expect(panel(page).locator('.qv-needs')).toContainText('Friday or Monday?');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  // a menu link leaves the project page for the board
  await moreButton(page).click();
  await page.locator('#more-menu a[data-view="goals"]').click();
  await expect(page.locator('.goals-layout')).toBeVisible();
  await expect(page).toHaveURL(/\/#\/goals$/);
});

test.describe('with the board API down', () => {
  test.use({ expectedFailures: [/^503 \S+\/api\/board$/] });
  test('the page says it could not load instead of staying blank', async ({ page }) => {
    await page.route('**/api/board', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"board is restarting"}' }));
    await page.goto('/');
    await expect(page.locator('#main')).toHaveText('Could not load the board: board is restarting');
  });
});

// Real case: a merge left its conflict marks in one stored run result, and no card of the board could be opened.
for (const [lang, says] of [['en', 'may be incomplete'], ['ko', '빠졌을 수 있어요']] as const) test(`a damaged run result: the card opens, and one line above its activity says so (${lang})`, async ({ page, board }) => {
  const rel = `data/outcomes/${'0'.repeat(64)}.json`, line = panel(page).locator('.activity > p.muted');
  board.file(rel, '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n');
  await page.goto(`/?lang=${lang}#/board`);
  await cardOpener(page, 'beta.t-login').click();
  await expect(line).toHaveCount(1);
  await expect(line).toContainText(says);
  await expect(panel(page).locator('.activity .empty, .activity .acts')).toBeVisible();
  board.file(rel, null);
  await expect.poll(async () => (await board.card('beta.t-login')).outcomes_incomplete).toBeUndefined();
  await page.keyboard.press('Escape');
  await page.reload();
  await cardOpener(page, 'beta.t-login').click();
  await expect(panel(page).locator('.activity .empty, .activity .acts')).toBeVisible();
  await expect(line).toHaveCount(0);
});
