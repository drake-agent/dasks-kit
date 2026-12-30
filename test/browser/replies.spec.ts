// Real case: a login page or a proxy answers a write with 200. It says nothing about the write, so the page must keep what was
// typed, say that it does not know, and send nothing again by itself.
import type { Page, Route } from '@playwright/test';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

const UNKNOWN = /^The board did not confirm this/;
const REPLIES = {
  'a login page': (r: Route) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>Sign in to the proxy</h1>' }),
  'an empty object': (r: Route) => r.fulfill({ json: {} }),
};
/** Answer every POST to `url` with `reply`; returns how many came. */
async function answerPosts(page: Page, url: string, reply: (r: Route) => Promise<void>) {
  const seen = { posts: 0 };
  await page.route(url, (route) => { if (route.request().method() !== 'POST') return route.fallback(); seen.posts++; return reply(route); });
  return seen;
}
async function logInFromMenu(page: Page) {
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await logIn(page);
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}

for (const [name, reply] of Object.entries(REPLIES)) test(`a comment and a card edit answered by ${name} stay as typed; sent again by hand they land`, async ({ page, board }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  const comment = page.locator('form[data-form="comment"]'), toast = page.locator('#toast');
  await comment.locator('textarea').fill('Friday is better');
  const ship = await answerPosts(page, '**/api/tasks/beta.t-ship', reply);
  await comment.locator('[type="submit"]').click();
  await expect(toast).toHaveText(UNKNOWN);
  await expect(comment.locator('textarea')).toHaveValue('Friday is better');
  await expect(comment.locator('[type="submit"]')).toBeEnabled();
  expect(ship.posts).toBe(1);
  await page.unroute('**/api/tasks/beta.t-ship');
  await comment.locator('[type="submit"]').click();
  await expect(toast).toHaveText('Comment added');
  await expect(comment).toHaveCount(0);

  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const edit = panel(page).locator('form[data-form="task"]');
  await edit.locator('[name="title"]').fill('Build the sign-in page');
  const login = await answerPosts(page, '**/api/tasks/beta.t-login', reply);
  await edit.locator('[type="submit"]').click();
  await expect(toast).toHaveText(UNKNOWN);
  await board.agentEdits('beta.t-search', { title: 'Add fuzzy search' });
  await expect(cardOpener(page, 'beta.t-search')).toContainText('Add fuzzy search');
  await expect(edit.locator('[name="title"]')).toHaveValue('Build the sign-in page'); // still unsaved, so a redraw keeps it
  expect(login.posts).toBe(1);
});

test('a move that was not confirmed is not reported as made', async ({ page }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  const seen = await answerPosts(page, '**/api/decisions', REPLIES['an empty object']);
  const done = page.locator('.need[data-id="beta.t-ship"] [data-action="done"]');
  await done.click();
  await expect(page.locator('#toast')).toHaveText(UNKNOWN);
  await expect(page.locator('.answered')).toHaveCount(0);
  await expect(done).toBeEnabled(); // the card was read again
  expect(seen.posts).toBe(1);
  await page.unroute('**/api/decisions');
  await done.click(); // the board's own answers count
  await expect(page.locator('.answered')).toContainText('Pick the launch day');
});

test('a captain message without an answer from the board stays in the box', async ({ page }) => {
  await page.goto('/fleet');
  await page.locator('#login-form input').fill('dasks test login phrase 7');
  await page.locator('#login-form [type="submit"]').click();
  const box = page.locator('#chat-form textarea');
  await box.fill('Is the build green?');
  for (const reply of Object.values(REPLIES)) {
    const seen = await answerPosts(page, '**/api/captain/chat', reply);
    await page.locator('#chat-form [type="submit"]').click();
    await expect(page.locator('#chat-err')).toHaveText(UNKNOWN);
    await expect(box).toHaveValue('Is the build green?');
    expect(seen.posts).toBe(1);
    await page.unroute('**/api/captain/chat');
    await page.locator('#chat-err').evaluate((el) => { el.textContent = ''; });
  }
  await page.locator('#chat-form [type="submit"]').click();
  await expect(box).toHaveValue('');
  await expect(page.locator('#chat')).toContainText('Is the build green?');
});

test('a quick pick without an answer from the board keeps the pick and the memo, in Korean too', async ({ page }) => {
  const item = { card: 'beta.t-ship', title: 'Launch day', app: 'beta', kind: 'taste', asked_at: new Date().toISOString(), lines: [], options: [{ key: 'A', text: 'Friday', effect: 'proceed' }, { key: 'B', text: 'Monday', effect: 'respec' }], rec: null, request: { ask: 'k1', revision: 1, scope: 'x', choices: ['A', 'B', 'none'] } };
  await page.route('**/api/asks', (r) => r.fulfill({ json: { items: [item] } }));
  const seen = await answerPosts(page, '**/api/asks/beta.t-ship/answer', REPLIES['a login page']);
  await page.goto('/asks?lang=ko');
  await page.locator('.ask-memo').fill('after the review');
  await page.locator('[data-choice="B"]').click();
  await page.locator('.ask-send').click();
  await expect(page.locator('.ask-err')).toHaveText(/^보드가 확인해 주지 않아서/);
  await expect(page.locator('.ask-memo')).toHaveValue('after the review');
  await expect(page.locator('[data-choice="B"]')).toHaveAttribute('aria-pressed', 'true');
  expect(seen.posts).toBe(1);
});

test.describe('team tools', () => {
  test.use({ teamBoard: true });
  for (const [name, reply] of Object.entries(REPLIES)) test(`answered by ${name}, a proposal, a token, a channel and a delegation stay as typed`, async ({ page }) => {
    await page.route('**/api/delegates?*', (r) => r.fulfill({ json: { enabled: true, runs: [], providers: [{ id: 'first', label: 'First' }] } })); // made up
    await page.goto('/');
    await logInFromMenu(page);
    const toast = page.locator('#toast');
    const typed: [string, string, string, Record<string, string>][] = [
      ['propose', 'team-propose', '**/api/projects', { id: 'atlas', title: 'Atlas', why: 'Try it' }],
      ['tokens', 'team-token', '**/api/team/tokens', { note: 'laptop' }],
      ['slack', 'team-slack-sync', '**/api/slack/syncs', { slack_channel: '#beta-dev' }],
    ];
    for (const [tool, form, url, fields] of typed) {
      await page.locator(`.team-toolbar [data-key="${tool}"]`).click();
      const f = page.locator(`form[data-form="${form}"]`);
      for (const [k, v] of Object.entries(fields)) await f.locator(`[name="${k}"]`).fill(v);
      const seen = await answerPosts(page, url, reply);
      await f.locator('[type="submit"]').click();
      await expect(toast).toHaveText(UNKNOWN);
      await expect(f.locator('[type="submit"]')).toBeEnabled();
      for (const [k, v] of Object.entries(fields)) await expect(f.locator(`[name="${k}"]`)).toHaveValue(v);
      expect(seen.posts).toBe(1);
      await toast.evaluate((el) => { el.textContent = ''; });
    }
    await expect(page.locator('.team-token-secret')).toHaveCount(0);
    await page.goto('/#/board');
    await cardOpener(page, 'beta.t-login').click();
    const delegate = page.locator('form[data-form="team-delegate"]');
    await delegate.locator('[name="prompt"]').fill('Keep it small');
    const seen = await answerPosts(page, '**/api/tasks/beta.t-login/delegate', reply);
    await delegate.locator('[type="submit"]').click();
    await expect(toast).toHaveText(UNKNOWN);
    await expect(delegate.locator('[name="prompt"]')).toHaveValue('Keep it small');
    expect(seen.posts).toBe(1);
  });
});
