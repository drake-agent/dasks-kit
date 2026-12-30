// Real case: a login page or a proxy answers the session calls with 200. Only the board's own answer logs a person in or out.
import type { Page } from '@playwright/test';
import { expect, moreButton, test } from './fixture.ts';
import { HUMAN_PASS } from '../state-support.ts';

// answered so on purpose
test.use({ expectedFailures: [/^401 \S+\/api\/(session\/logout|asks\/beta\.t-ship\/answer)$/] });

const REPLIES: [string, { contentType: string; body: string }][] = [
  ['HTML', { contentType: 'text/html', body: '<!doctype html><h1>Sign in to the proxy</h1>' }],
  ['{}', { contentType: 'application/json', body: '{}' }],
  ['null', { contentType: 'application/json', body: 'null' }],
];
async function answerPosts(page: Page, url: string, reply: { contentType: string; body: string }) {
  await page.route(url, (route) => (route.request().method() === 'POST' ? route.fulfill(reply) : route.fallback()));
}
const button = (page: Page) => page.locator('#auth-btn');

for (const [name, reply] of REPLIES) test(`a login and a logout answered 200 ${name} change nothing; the board's own answers do`, async ({ page }) => {
  await page.goto('/#/today');
  let comments = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/tasks/beta.t-ship')) comments++; });
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  const form = page.locator('form[data-form="comment"]'), note = form.locator('textarea'), dialog = page.locator('dialog.login'), toast = page.locator('#toast');
  await note.fill('Friday is better');
  await answerPosts(page, '**/api/session', reply);
  await form.locator('[type="submit"]').click();
  await dialog.getByRole('textbox').fill(HUMAN_PASS);
  await dialog.locator('[type="submit"]').click();
  await expect(dialog.locator('.login-err')).toHaveText('Could not log in.');
  await expect(button(page)).toHaveAttribute('data-state', 'out');
  await expect(note).toHaveValue('Friday is better');
  expect(comments).toBe(1); // the first one, answered 401: nothing was sent again
  await page.unroute('**/api/session');
  await dialog.getByRole('textbox').fill('wrong');
  await dialog.locator('[type="submit"]').click();
  await expect(dialog.locator('.login-err')).toHaveText('Wrong passphrase.');
  await dialog.getByRole('textbox').fill(HUMAN_PASS);
  await dialog.locator('[type="submit"]').click();
  await expect(toast).toHaveText('Comment added');
  expect(comments).toBe(2);
  await expect(button(page)).toHaveAttribute('data-state', 'in');

  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  await note.fill('Half a thought');
  await answerPosts(page, '**/api/session/logout', reply);
  await moreButton(page).click();
  await button(page).click();
  await expect(toast).toHaveText('Could not log out. Try again.');
  await expect(button(page)).toHaveAttribute('data-state', 'in');
  await expect(note).toHaveValue('Half a thought');
  expect(await page.evaluate(() => localStorage.getItem('dasks.loggedOut'))).toBeNull(); // no other tab was told
  await page.unroute('**/api/session/logout');
  await button(page).click();
  await expect(toast).toHaveText('Logged out');
  await expect(button(page)).toHaveAttribute('data-state', 'out');
  await expect(form).toHaveCount(0);
});

test('a session that is already over counts as logged out (401)', async ({ page }) => {
  await page.goto('/');
  await moreButton(page).click();
  await button(page).click();
  const dialog = page.locator('dialog.login');
  await dialog.getByRole('textbox').fill(HUMAN_PASS);
  await dialog.locator('[type="submit"]').click();
  await expect(button(page)).toHaveAttribute('data-state', 'in');
  if (!(await button(page).isVisible())) await moreButton(page).click(); // a click in the dialog closed the menu
  // it ends between the page's look at it and the logout
  await page.route('**/api/session/logout', async (route) => { await page.context().clearCookies(); await route.fulfill({ status: 401, json: { error: 'login required', login: true } }); });
  await button(page).click();
  await expect(page.locator('#toast')).toHaveText('Logged out');
  await expect(button(page)).toHaveAttribute('data-state', 'out');
});

test('the fleet page and a quick pick do not take such an answer for a login either', async ({ page }) => {
  const item = { card: 'beta.t-ship', title: 'Launch day', app: 'beta', kind: 'taste', asked_at: new Date().toISOString(), lines: [], options: [{ key: 'A', text: 'Friday', effect: 'proceed' }], rec: null, request: { ask: 'k1', revision: 1, scope: 'x', choices: ['A', 'none'] } };
  let answers = 0;
  await page.route('**/api/asks', (r) => r.fulfill({ json: { items: [item] } }));
  await page.route('**/api/asks/beta.t-ship/answer', (r) => { answers++; return r.fulfill({ status: 401, json: { error: 'login required', login: true } }); });
  for (const [, reply] of REPLIES) {
    await answerPosts(page, '**/api/session', reply);
    await page.goto('/fleet');
    await page.locator('#login-form input').fill(HUMAN_PASS);
    await page.locator('#login-form [type="submit"]').click();
    await expect(page.locator('#chat-err')).toHaveText('Could not log in.');
    await expect(page.locator('#chat-form')).toBeHidden();
    answers = 0;
    await page.goto('/asks');
    await page.locator('[data-choice="A"]').click();
    await page.locator('.ask-send').click();
    await page.locator('dialog.login input').fill(HUMAN_PASS);
    await page.locator('dialog.login [type="submit"]').click();
    await expect(page.locator('dialog.login .ask-err')).toHaveText('Could not log in.');
    expect(answers).toBe(1);
    await page.unroute('**/api/session');
  }
});
