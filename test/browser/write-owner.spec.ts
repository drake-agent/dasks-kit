// Real case: a write still waiting for its answer or for a login was sent again once the next person had logged in, as theirs.
import type { Page, Route } from '@playwright/test';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';
import { HUMAN_PASS } from '../state-support.ts';

test.use({ teamBoard: true, expectedFailures: [/^40[13] \S+\/api\/(tasks|session)\b/] });
const CARD = '**/api/tasks/beta.t-login';
const REFUSED = { 401: { error: 'login required', login: true }, 403: { error: 'missing or wrong CSRF token' } };
const button = (page: Page) => page.locator('#auth-btn');
const title = (page: Page) => panel(page).locator('form[data-form="task"] [name="title"]');
const dialog = (page: Page) => page.locator('dialog.login');
const LEFT = /^Not saved: the login ended/;
async function logInFromMenu(page: Page) {
  if (!(await button(page).isVisible())) await moreButton(page).click();
  await button(page).click();
  await logIn(page);
  await expect(button(page)).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}
async function logOut(page: Page) {
  if (!(await button(page).isVisible())) await moreButton(page).click();
  await button(page).click();
  await expect(button(page)).toHaveAttribute('data-state', 'out');
}
/** Refuse the first write of the card with `status` once `until` is over; the board answers the later ones. */
async function refuseFirst(page: Page, status: 401 | 403, until: Promise<void> = Promise.resolve()) {
  const seen = { posts: 0 };
  await page.route(CARD, async (route: Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (seen.posts++) return route.fallback();
    await until; return route.fulfill({ status, json: REFUSED[status] });
  });
  return seen;
}
async function saveTitle(page: Page) {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').dispatchEvent('click');
  await panel(page).locator('[data-action="qv-full"]').click();
  await title(page).fill('Alex wrote this');
  return () => panel(page).locator('form[data-form="task"] [type="submit"]').click();
}
/** The session calls answer for mina from now on. */
const asMina = (page: Page) => page.route('**/api/session', (r) => r.fulfill({ json: { ok: true, logged_in: true, member: 'mina', role: 'member', team_mode: true, csrf: 'c-mina', expires_at: '2030-01-01T00:00:00Z' } }));

for (const status of [401, 403] as const) {
  test(`a write refused with ${status} after its person logged out is not sent again, nor for the next login`, async ({ page, board }) => {
    const save = await saveTitle(page);
    let release = () => {};
    const seen = await refuseFirst(page, status, new Promise<void>((done) => { release = done; }));
    await save();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await logOut(page);
    release();
    await expect(page.locator('#toast')).toHaveText(LEFT);
    await expect(dialog(page)).toHaveCount(0); // nobody is asked to log in for it
    await logInFromMenu(page);
    expect(seen.posts).toBe(1);
    expect((await board.card('beta.t-login')).title).toBe('Build the login page');
  });
  test(`a write refused with ${status} goes out once more for the same person`, async ({ page, board }) => {
    const save = await saveTitle(page);
    const seen = await refuseFirst(page, status);
    await save();
    if (status === 401) await logIn(page);
    await expect(page.locator('#toast')).toHaveText('Saved');
    expect(seen.posts).toBe(2);
    expect((await board.card('beta.t-login')).title).toBe('Alex wrote this');
  });
  test(`a write refused with ${status} is not sent as another person who has the session by then`, async ({ page }) => {
    const save = await saveTitle(page);
    const seen = await refuseFirst(page, status);
    if (status === 403) await asMina(page);
    await save();
    if (status === 401) {
      await expect(dialog(page)).toBeVisible();
      await asMina(page);
      await dialog(page).getByRole('textbox').fill(HUMAN_PASS);
      await dialog(page).locator('[type="submit"]').click();
    }
    await expect(page.locator('#toast')).toHaveText(LEFT);
    await expect(button(page)).toHaveAttribute('data-state', 'in');
    await expect(title(page)).not.toHaveValue('Alex wrote this');
    expect(seen.posts).toBe(1);
  });
}

test('a login asked for by a write does not send it when another tab logged out meanwhile', async ({ page, context }) => {
  const save = await saveTitle(page);
  const seen = await refuseFirst(page, 401);
  await save();
  await expect(dialog(page)).toBeVisible();
  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
  await other.close();
  await expect(title(page)).not.toHaveValue('Alex wrote this');
  await logIn(page);
  await expect(page.locator('#toast')).toHaveText(LEFT);
  expect(seen.posts).toBe(1);
});

test('a first login asked for by a write does not send it after a logout in another tab', async ({ page, context }) => {
  await page.goto('/#/board');
  let posts = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/tasks/beta.t-login')) posts++; });
  await cardOpener(page, 'beta.t-login').dispatchEvent('click');
  await panel(page).locator('[data-action="qv-full"]').click();
  await title(page).fill('Someone wrote this');
  await panel(page).locator('form[data-form="task"] [type="submit"]').click();
  await expect(dialog(page)).toBeVisible(); // nobody was seen logged in on this page yet
  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => localStorage.setItem('dasks.loggedOut', '1'));
  await other.close();
  await expect(title(page)).not.toHaveValue('Someone wrote this');
  await logIn(page);
  await expect(page.locator('#toast')).toHaveText(LEFT);
  expect(posts).toBe(1);
});

test.describe('alone', () => {
  test.use({ teamBoard: false });
  test('a move in two steps stops after the first when its person logged out between them', async ({ page }) => {
    let release = () => {}, moves = 0, decided = 0;
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/api/tasks/beta.t-ship', (r) => { if (r.request().method() === 'POST') moves++; return r.fallback(); });
    await page.route('**/api/decisions', async (r) => { const { card, choice } = r.request().postDataJSON(); decided++; await held; await r.fulfill({ status: 201, json: { card, choice } }); });
    await page.goto('/#/today');
    await logInFromMenu(page);
    await page.locator('.need[data-id="beta.t-ship"] [data-action="done"]').click();
    await expect.poll(() => decided).toBe(1);
    await logOut(page);
    release();
    await expect(page.locator('#toast')).toHaveText(LEFT);
    await expect(dialog(page)).toHaveCount(0);
    expect(moves).toBe(0);
  });
});

test.describe('quick picks', () => {
  test.use({ expectedFailures: [/^40[13] \S+\/api\/(asks\/beta\.t-ship\/answer|session)$/] });
  const item = { card: 'beta.t-ship', title: 'Launch day', app: 'beta', kind: 'taste', asked_at: new Date().toISOString(), lines: [], options: [{ key: 'A', text: 'Friday', effect: 'proceed' }, { key: 'B', text: 'Monday', effect: 'respec' }], rec: null, request: { ask: 'k1', revision: 1, scope: 'x', choices: ['A', 'B', 'none'] } };
  /** The page with made-up answers: `who` has the session, `next` logs in; the first answer is refused with `status` after `until`. */
  async function asks(page: Page, status: 401 | 403, until: Promise<void> = Promise.resolve()) {
    const s = { who: 'alex', next: 'alex', sent: [] as Record<string, unknown>[] };
    await page.route('**/api/session', (r) => {
      if (r.request().method() === 'POST') s.who = s.next;
      return s.who ? r.fulfill({ json: { ok: true, logged_in: true, member: s.who, role: 'member', team_mode: true, csrf: `c-${s.who}`, expires_at: '2030-01-01T00:00:00Z' } }) : r.fulfill({ status: 401, json: REFUSED[401] });
    });
    await page.route('**/api/asks', (r) => r.fulfill({ json: { items: [item] } }));
    await page.route('**/api/asks/beta.t-ship/answer', async (r) => {
      s.sent.push(r.request().postDataJSON());
      if (s.sent.length > 1) return r.fulfill({ json: { effect: 'respec', auto_ok: false, ask: { id: 'k1', answer: { choice: 'B', effect: 'respec', comment: r.request().postDataJSON().comment ?? '' } }, task: { id: item.card, version: 2 } } });
      await until; return r.fulfill({ status, json: REFUSED[status] });
    });
    const known = page.waitForResponse((r) => r.url().endsWith('/api/session'));
    await page.goto('/asks');
    await known;
    await page.locator('.ask-memo').fill('Alex thinks so');
    await page.locator('[data-choice="B"]').click();
    return s;
  }
  const send = (page: Page) => page.locator('.ask-send').click();
  const logInHere = async (page: Page) => { await dialog(page).locator('input').fill(HUMAN_PASS); await dialog(page).locator('[type="submit"]').click(); };
  async function logOutElsewhere(page: Page) {
    const other = await page.context().newPage();
    await other.goto('/fleet');
    await other.evaluate(() => localStorage.setItem('dasks.loggedOut', String(Date.now())));
    await other.close();
  }
  async function nothingOfAlex(page: Page) {
    await expect(page.locator('.ask-memo')).toHaveValue('');
    await expect(page.locator('[data-choice="B"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#asks')).not.toContainText('Launch day: B');
  }

  for (const status of [401, 403] as const) {
    test(`an answer refused with ${status} goes out once more for the same person`, async ({ page }) => {
      const s = await asks(page, status);
      await send(page);
      if (status === 401) await logInHere(page);
      await expect(page.locator('.ask-done')).toContainText('Launch day: B');
      expect(s.sent).toHaveLength(2);
      expect(s.sent[1]).toMatchObject({ choice: 'B', comment: 'Alex thinks so' });
    });
    test(`an answer refused with ${status} is neither sent nor shown for another person`, async ({ page }) => {
      const s = await asks(page, status);
      s.next = 'mina'; if (status === 403) s.who = 'mina';
      await send(page);
      if (status === 401) await logInHere(page);
      await expect(page.locator('.ask-err')).toHaveText(LEFT);
      await nothingOfAlex(page);
      expect(s.sent).toHaveLength(1);
    });
    test(`an answer refused with ${status} after a logout in another tab asks nobody to log in for it`, async ({ page }) => {
      let release = () => {};
      const s = await asks(page, status, new Promise<void>((done) => { release = done; }));
      await send(page);
      await expect.poll(() => s.sent.length).toBe(1);
      s.who = '';
      await logOutElsewhere(page);
      await nothingOfAlex(page);
      release();
      await expect(page.locator('.ask-err')).toHaveText(LEFT);
      await expect(dialog(page)).toHaveCount(0);
      expect(s.sent).toHaveLength(1);
    });
  }
  test('a logout in another tab while the login is asked for ends the answer; a first login sends it', async ({ page }) => {
    const s = await asks(page, 401);
    await send(page);
    await expect(dialog(page)).toBeVisible();
    await logOutElsewhere(page);
    await logInHere(page);
    await expect(page.locator('.ask-err')).toHaveText(LEFT);
    await nothingOfAlex(page);
    expect(s.sent).toHaveLength(1);

    s.who = ''; s.sent.length = 0; // nobody is logged in yet
    await page.reload();
    await page.locator('.ask-memo').fill('Typed before the login');
    await page.locator('[data-choice="B"]').click();
    await send(page);
    await logInHere(page);
    await expect(page.locator('.ask-done')).toContainText('Launch day: B');
    expect(s.sent[1]).toMatchObject({ comment: 'Typed before the login' });
  });
  test('a logout in another tab empties the page at once, also while the list is read again and an answer is on its way', async ({ page }) => {
    let answer = () => {}, list = () => {};
    const s = await asks(page, 401, new Promise<void>((done) => { answer = done; }));
    const oldSend = await page.locator('.ask-send').elementHandle(), oldChoice = await page.locator('[data-choice="B"]').elementHandle();
    await send(page);
    await expect(page.locator('.ask-send')).toHaveText('Sending…');
    const old = await page.locator('.ask-memo').elementHandle();
    const held = new Promise<void>((done) => { list = done; });
    let reads = 0;
    await page.route('**/api/asks', async (r) => { reads++; await held; await r.fallback(); });
    await logOutElsewhere(page);
    await expect.poll(() => reads).toBe(1); // asked for, not answered
    await nothingOfAlex(page);
    await expect(page.locator('.ask-memo')).toBeEnabled();
    await expect(page.locator('.ask-send')).toBeDisabled();
    await old!.evaluate((el) => { if (el instanceof HTMLInputElement) { el.value = 'Alex thinks so'; el.dispatchEvent(new Event('input')); } }); // the end of a composition
    for (const button of [oldChoice, oldSend]) await button!.evaluate((el) => { if (el instanceof HTMLElement) el.click(); });
    await nothingOfAlex(page);
    await expect(page.locator('.ask-send')).toBeDisabled();
    await expect(page.locator('.ask-send')).not.toHaveText('Sending…');
    expect(s.sent).toHaveLength(1);
    await page.locator('.ask-memo').fill('The next person');
    answer(); list();
    await expect.poll(() => s.sent.length).toBe(1);
    await expect(page.locator('.ask-memo')).toHaveValue('The next person');
    await page.locator('.ask-memo').fill('');
    await page.locator('.ask-memo').blur();
    await page.locator('[data-choice="A"]').click();
    await expect(page.locator('.ask-memo')).toHaveValue('');
    await expect(dialog(page)).toHaveCount(0);
  });
});
