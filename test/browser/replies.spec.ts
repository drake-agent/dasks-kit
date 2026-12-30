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
/** Hold every POST to `url` until the returned function is called; then the next handler answers. */
async function holdPosts(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => { if (route.request().method() === 'POST') await held; await route.fallback(); });
  return release;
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

// An answer can be well-formed and still not show the change: only the id, another card, the card without the comment.
const NOT_SHOWN: [string, (card: Record<string, unknown>) => unknown][] = [
  ['only the id', (card) => ({ id: card.id })],
  ['another card', (card) => ({ ...card, id: 'beta.t-login', version: '9' })],
  ['the card as it was', (card) => card],
  ['a newer card without the comment', (card) => ({ ...card, version: '9' })],
];
test('a comment stays until the board shows it on the card; a long one of several lines counts as the board keeps it', async ({ page, board }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  const comment = page.locator('form[data-form="comment"]'), toast = page.locator('#toast'), card = await board.card('beta.t-ship');
  await comment.locator('textarea').fill('Friday is better');
  for (const [name, reply] of NOT_SHOWN) {
    const seen = await answerPosts(page, '**/api/tasks/beta.t-ship', (r) => r.fulfill({ json: reply(card) }));
    await comment.locator('[type="submit"]').click();
    await expect(toast, name).toHaveText(UNKNOWN);
    await expect(comment.locator('textarea'), name).toHaveValue('Friday is better');
    expect(seen.posts, name).toBe(1);
    await page.unroute('**/api/tasks/beta.t-ship');
    await toast.evaluate((el) => { el.textContent = ''; });
  }
  await comment.locator('textarea').fill(`Two reasons:\n  the team is in: ${'아주 긴 설명 '.repeat(90)}`);
  await comment.locator('[type="submit"]').click();
  await expect(toast).toHaveText('Comment added');
  await expect(comment).toHaveCount(0);
});

test('a captain message typed while another is on its way stays', async ({ page }) => {
  await page.goto('/fleet');
  await page.locator('#login-form input').fill('dasks test login phrase 7');
  await page.locator('#login-form [type="submit"]').click();
  const box = page.locator('#chat-form textarea');
  const release = await holdPosts(page, '**/api/captain/chat');
  await box.fill('First');
  await page.locator('#chat-form [type="submit"]').click();
  await box.fill('Second');
  release();
  await expect(page.locator('#chat')).toContainText('First');
  await expect(box).toHaveValue('Second');
});

test.describe('team board', () => {
  test.use({ teamBoard: true });
  test('a proposal stays until the board shows it whole; a comment as a member lands', async ({ page }) => {
    await page.goto('/#/today');
    await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
    await page.locator('form[data-form="comment"] textarea').fill('Friday: the team is in');
    await page.locator('form[data-form="comment"] [type="submit"]').click();
    await logIn(page);
    const toast = page.locator('#toast');
    await expect(toast).toHaveText('Comment added');

    await page.locator('.team-toolbar [data-key="propose"]').click();
    const f = page.locator('form[data-form="team-propose"]');
    const typed = { id: 'atlas', title: 'Atlas  sign-in', why: 'Try it', repo: 'https://github.com/example/atlas' };
    for (const [k, v] of Object.entries(typed)) await f.locator(`[name="${k}"]`).fill(v);
    // the fields of a real answer (src/lib/projects.ts summarizeProject)
    const real = { id: 'atlas', title: 'Atlas sign-in', why: 'Try it', owner: 'alex', repo: typed.repo, lifecycle: 'proposed', proposed_by: 'alex', proposed_at: '2026-12-30T10:00:00+09:00', approved_by: '', approved_at: '', approval_id: '', archive_reason: '', slack_channel: '', version: 1 };
    for (const project of [{ id: 'atlas' }, { ...real, id: 'zephyr' }, { ...real, why: 'Something else' }, { ...real, repo: '' }]) {
      const seen = await answerPosts(page, '**/api/projects', (r) => r.fulfill({ status: 201, json: { ok: true, project } }));
      await f.locator('[type="submit"]').click();
      await expect(toast).toHaveText(UNKNOWN);
      for (const [k, v] of Object.entries(typed)) await expect(f.locator(`[name="${k}"]`)).toHaveValue(v);
      expect(seen.posts).toBe(1);
      await page.unroute('**/api/projects');
      await toast.evaluate((el) => { el.textContent = ''; });
    }
    await f.locator('[type="submit"]').click(); // the real board
    await expect(toast).toContainText('atlas');
    await expect(f).toHaveCount(0);
  });

  /** Made-up runs, held in the test: nothing is delegated anywhere. */
  async function delegates(page: Page) {
    const run = (status: string) => ({ id: 'del_0123456789ab', card_id: 'beta.t-login', provider: 'first', provider_label: 'First', status, display_actor: 'first via alex', pr_url: '', summary: '' });
    const state = { runs: [] as ReturnType<typeof run>[], hold: null as Promise<void> | null };
    await page.route('**/api/delegates?*', async (r) => { if (state.hold) await state.hold; await r.fulfill({ json: { enabled: true, runs: state.runs, providers: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] } }); });
    await page.route('**/api/tasks/beta.t-login/delegate', async (r) => { state.runs = [run('running')]; await r.fulfill({ status: 201, json: { run: state.runs[0] } }); });
    await page.route('**/api/delegates/*/cancel', async (r) => { state.runs = [run('cancelled')]; await r.fulfill({ json: { run: state.runs[0] } }); });
    await page.goto('/#/board');
    await logInFromMenu(page);
    await cardOpener(page, 'beta.t-login').click();
    const form = page.locator('form[data-form="team-delegate"]');
    return { state, form, prompt: form.locator('[name="prompt"]'), send: form.locator('[type="submit"]'), runs: page.locator('.del-run') };
  }
  test('instructions typed while a run is being started stay beside it, and through its cancel', async ({ page }) => {
    const d = await delegates(page);
    const release = await holdPosts(page, '**/api/tasks/beta.t-login/delegate');
    await d.prompt.fill('First');
    await d.send.click();
    await expect(d.send).toBeDisabled();
    await d.form.locator('[name="provider"]').selectOption('second');
    await d.prompt.fill('Second');
    release();
    await expect(d.runs).toContainText('running');
    await expect(d.prompt).toHaveValue('Second');
    await expect(d.prompt).toBeFocused();
    await expect(d.form.locator('[name="provider"]')).toHaveValue('second');
    await expect(d.send).toBeEnabled();
    await page.locator('[data-action="team-delegate-cancel"]').click();
    await expect(d.runs).toContainText('cancelled');
    await expect(d.runs).toHaveCount(1);
    await expect(d.prompt).toHaveValue('Second');
  });
  test('instructions typed while the runs are being read again stay', async ({ page }) => {
    const d = await delegates(page);
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    d.state.hold = held;
    await page.route('**/api/board', async (r) => { await held; await r.fallback(); }); // nor has the board redrawn the panel yet
    await d.prompt.fill('First');
    await d.send.click();
    await expect(page.locator('#toast')).toContainText('del_0123456789ab');
    await expect(d.prompt).toHaveValue(''); // sent and settled
    await d.prompt.fill('Third');
    release();
    await expect(d.runs).toContainText('running');
    await expect(d.prompt).toHaveValue('Third');
  });
  test('with nothing newer typed, the running run replaces the form as before', async ({ page }) => {
    const d = await delegates(page);
    await d.prompt.fill('First');
    await d.send.click();
    await expect(d.runs).toContainText('running');
    await expect(d.form).toHaveCount(0);
    await page.locator('[data-action="team-delegate-cancel"]').click();
    await expect(d.prompt).toHaveValue('');
  });
});
