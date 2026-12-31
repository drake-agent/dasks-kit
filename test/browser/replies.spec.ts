// Real case: a login page or a proxy answers a write with 200. It says nothing about the write, so the page must keep what was
// typed, say that it does not know, and send nothing again by itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import { closeDelegatesDb, createDelegateRun } from '../../src/lib/delegate.ts';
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
  const old = { seq: 1, from: 'user', at: '2026-01-01T00:00:00Z', text: 'old reply' };
  const others = [old, { ...old, seq: 0, text: 'Is the build green?' }].map((json) => (r: Route) => r.fulfill({ json }));
  for (const reply of [...Object.values(REPLIES), ...others]) {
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

// Real case: an answer from the board to something else (an old one, or a proxy's) cleared a quick pick nobody had recorded.
test.describe('a quick pick on the board', () => {
  test.use({ expectedFailures: [/^409 \S+\/api\/asks\/beta\.t-login\/answer$/] });
  const URL = '**/api/asks/beta.t-login/answer', MEMO = 'after the review';
  /** A real question on a card, open on the page with `choice` picked and a memo. */
  async function picked(page: Page, server: { url: string; post(route: string, body: unknown, actor?: string): Promise<Response> }, choice: string) {
    const r = await server.post('/api/asks/beta.t-login', { kind: 'taste', wants: 'Pick a colour', options: [{ key: 'A', text: 'Blue', effect: 'proceed' }, { key: 'B', text: 'Drop it', effect: 'cancel' }], rec: { key: 'A', why: 'like the rest' } }, 'codex@desktop');
    expect(r.status, await r.text()).toBe(201);
    await page.goto('/');
    await logInFromMenu(page);
    await page.goto('/asks');
    await page.locator('.ask-memo').fill(MEMO);
    await page.locator(`[data-choice="${choice}"]`).click();
    const { items } = await (await fetch(`${server.url}/api/asks`)).json();
    return items[0].request as { ask: string; revision: number };
  }
  async function stillPicked(page: Page, choice: string, name: string) {
    await expect(page.locator('.ask-err'), name).toHaveText(UNKNOWN);
    await expect(page.locator('.ask-memo'), name).toHaveValue(MEMO);
    await expect(page.locator(`[data-choice="${choice}"]`), name).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.ask-send'), name).toBeEnabled();
    await expect(page.locator('.ask-done'), name).toHaveCount(0);
  }

  for (const [choice, effect, other, status, said] of [['A', 'proceed', 'cancel', 'todo', 'sent on to be built'], ['B', 'cancel', 'proceed', 'cancelled', 'card cancelled'], ['none', 'respec', 'proceed', 'todo', 'sent back for a rewrite']])
    test(`${choice} (${effect}) stays, with its memo, until the board shows that very answer; then it is recorded once`, async ({ page, server, board }) => {
      const { ask, revision } = await picked(page, server, choice);
      const reply = (o: { effect?: unknown; ask?: object; answer?: object; task?: object }) => ({
        effect: 'effect' in o ? o.effect : effect, auto_ok: false, ask: { id: ask, answer: { choice, effect, comment: MEMO, ...o.answer }, ...o.ask }, task: { id: 'beta.t-login', version: revision + 1, ...o.task },
      });
      const bad: Record<string, unknown> = {
        'fractional version': reply({ task: { version: revision + 0.5 } }), 'a list instead of a version': reply({ task: { version: [revision + 1] } }),
        'a made-up effect': reply({ effect: 'whatever', answer: { effect: 'whatever' } }), 'the effect of another choice': reply({ effect: other, answer: { effect: other } }),
        'only the effect named wrongly': reply({ effect: other }), 'no effect': reply({ effect: undefined }), 'only the effect': { effect },
        'another question': reply({ ask: { id: 'k9' } }), 'another choice recorded': reply({ answer: { choice: choice === 'A' ? 'B' : 'A' } }), 'the answer without the memo': reply({ answer: { comment: '' } }),
        'another card': reply({ task: { id: 'beta.t-search' } }), 'the card as it was': reply({ task: { version: revision } }), 'no card': { ...reply({}), task: null }, 'null': null,
      };
      for (const [name, json] of Object.entries(bad)) {
        const seen = await answerPosts(page, URL, (r) => r.fulfill({ json }));
        await page.locator('.ask-send').click();
        await stillPicked(page, choice, name);
        expect(seen.posts, name).toBe(1);
        await page.unroute(URL);
        await page.locator(`[data-choice="${choice}"]`).click(); // the notice goes
        await expect(page.locator('.ask-err')).toHaveCount(0);
      }
      expect((await board.card('beta.t-login')).version).toBe(revision); // nothing reached the board
      await page.locator('.ask-send').click(); // the board's own answer
      await expect(page.locator('.ask-done')).toContainText(`Build the login page: ${choice}`);
      await expect(page.locator('.ask-done')).toContainText(said);
      const card = await board.card('beta.t-login');
      expect([card.status, card.version]).toEqual([status, revision + 1]);
      expect(String(card.body)).toContain(MEMO);
    });

  test('an answer that landed behind a wrong reply is not sent again by itself, and by hand changes nothing', async ({ page, server, board }) => {
    const { revision } = await picked(page, server, 'B');
    let posts = 0;
    await page.route(URL, async (r) => { posts++; if (posts > 1) return r.fallback(); await r.fetch(); return r.fulfill({ json: { effect: 'proceed' } }); });
    await page.locator('.ask-send').click();
    await stillPicked(page, 'B', 'landed');
    expect(posts).toBe(1);
    await page.locator('.ask-send').click();
    await expect(page.locator('.ask-err')).toContainText('already answered');
    expect(posts).toBe(2);
    const card = await board.card('beta.t-login');
    expect([card.status, card.version]).toEqual(['cancelled', revision + 1]);
  });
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

// Real case: a proxy sent an old copy of the card for a save. The page said "Saved" and put the old title back.
const NO_EDIT: typeof NOT_SHOWN = [
  ...NOT_SHOWN.slice(0, 3),
  ['a newer card with the old title', (card) => ({ ...card, version: 9 })],
  ['the new title at an older version', (card) => ({ ...card, version: undefined, title: ' My  title ' })],
  ['the new title without the other field', (card) => ({ ...card, version: 9, title: ' My  title ' })],
];
test('an edit stays, with what was typed since, until the board shows it on the card; then it is stored as typed', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const form = panel(page).locator('form[data-form="task"]'), toast = page.locator('#toast'), url = '**/api/tasks/beta.t-login';
  const title = form.locator('[name="title"]'), ask = form.locator('[name="needs_user"]'), send = form.locator('[type="submit"]');
  const card = await board.card('beta.t-login');
  for (const [name, reply] of NO_EDIT) {
    await title.fill(' My  title ');
    await ask.fill('Two lines:\n  is this right?');
    const seen = await answerPosts(page, url, (r) => r.fulfill({ json: reply(card) })), release = await holdPosts(page, url);
    await toast.evaluate((el) => { el.textContent = ''; });
    await send.click();
    await title.fill('Typed since');
    release();
    await expect(toast, name).toHaveText(UNKNOWN);
    await expect(send, name).toBeEnabled();
    await expect(title, name).toHaveValue('Typed since');
    await expect(ask, name).toHaveValue('Two lines:\n  is this right?');
    expect(seen.posts, name).toBe(1);
    await page.unroute(url);
  }
  expect((await board.card('beta.t-login')).title).toBe('Build the login page');
  await title.fill(' My  title ');
  await send.click();
  await expect(toast).toHaveText('Saved');
  await expect(title).toHaveValue(' My  title ');
  const now = await board.card('beta.t-login');
  expect([now.title, now.needs_user]).toEqual([' My  title ', 'Two lines:\n  is this right?']);
});
// Real case: a reply without the field somebody had just cleared was taken for the cleared one, and the old text came back.
test('a cleared field stays cleared and unsaved until the board shows it empty; the board does, and then it is saved', async ({ page, board }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const form = panel(page).locator('form[data-form="task"]'), toast = page.locator('#toast'), url = '**/api/tasks/beta.t-login';
  const ask = form.locator('[name="needs_user"]'), send = form.locator('[type="submit"]');
  await ask.fill('Which colour?');
  await send.click();
  await expect(toast).toHaveText('Saved');
  const card = await board.card('beta.t-login'), next = { ...card, version: Number(card.version) + 1 };
  expect(card.needs_user).toBe('Which colour?');
  await ask.fill('');
  for (const [name, needs_user] of [['the field missing', undefined], ['null', null], ['no text', false], ['the old text', card.needs_user]] as const) {
    const seen = await answerPosts(page, url, (r) => r.fulfill({ json: { ...next, needs_user } }));
    await toast.evaluate((el) => { el.textContent = ''; });
    await send.click();
    await expect(toast, name).toHaveText(UNKNOWN);
    await expect(send, name).toBeEnabled();
    await expect(ask, name).toHaveValue('');
    expect(seen.posts, name).toBe(1);
    await page.unroute(url);
  }
  expect((await board.card('beta.t-login')).needs_user).toBe('Which colour?');
  const reply = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/tasks/beta.t-login'));
  await send.click();
  expect(await (await reply).json()).toHaveProperty('needs_user', ''); // the board names it
  await expect(toast).toHaveText('Saved');
  await expect(ask).toHaveValue('');
  expect((await board.card('beta.t-login')).needs_user).toBe('');
});
test('a save that landed behind an old copy of the card is not sent again; the next one shows the board as it is', async ({ page, board, problems }) => {
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').click();
  await panel(page).locator('[data-action="qv-full"]').click();
  const form = panel(page).locator('form[data-form="task"]'), toast = page.locator('#toast'), old = await board.card('beta.t-login');
  let posts = 0;
  await page.route('**/api/tasks/beta.t-login', async (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    if (posts++) return r.fallback();
    await r.fetch(); return r.fulfill({ json: old });
  });
  await form.locator('[name="title"]').fill('My title');
  await form.locator('[type="submit"]').click();
  await expect(toast).toHaveText(UNKNOWN);
  await expect(form.locator('[name="title"]')).toHaveValue('My title');
  expect(posts).toBe(1);
  expect((await board.card('beta.t-login')).title).toBe('My title');
  await form.locator('[type="submit"]').click();
  await expect(form.locator('.form-conflict')).toContainText('My title');
  expect(problems.splice(0)).toEqual([expect.stringMatching(/^409 /)]);
});
for (const [name, reply] of [['the card as it was', (card: object) => card], ['only the id', () => ({ id: 'beta.t-login' })], ['a newer card not moved', (card: object) => ({ ...card, version: 9 })]] as const)
  test(`a move answered by ${name} is not reported as made; the board's own answer is`, async ({ page, board }) => {
    await page.goto('/#/board');
    await logInFromMenu(page);
    if (await page.locator('[data-mode="board"]').getAttribute('aria-pressed') !== 'true') await page.locator('[data-mode="board"]').click();
    const card = await board.card('beta.t-login'), url = '**/api/tasks/beta.t-login', toast = page.locator('#toast');
    const seen = await answerPosts(page, url, (r) => r.fulfill({ json: reply(card) }));
    const move = page.locator('[data-drag="beta.t-login"] select');
    await move.selectOption('doing');
    await expect(toast).toHaveText(UNKNOWN);
    await expect(move).toHaveValue('todo'); // the board was read again
    expect(seen.posts).toBe(1);
    await page.unroute(url);
    await move.selectOption('doing');
    await expect(toast).toHaveText(/^Moved/);
    expect((await board.card('beta.t-login')).status).toBe('doing');
  });

// Real case: a newer copy of the card without its spec state was taken for a lifted block; the card still was blocked.
test.describe('lifting a Spec block', () => {
  test.use({ expectedFailures: [/^404 \S+\/api\/tasks\/beta\.t-login\/spec$/] }); // the card has no spec yet
  test('is said only once the board names the state the spec is in', async ({ page, server, board }) => {
    const version = Number((await board.card('beta.t-login')).version ?? 0), url = '**/api/tasks/beta.t-login/spec/unblock';
    const r = await server.post('/api/tasks/beta.t-login/spec/block', { expected_version: version, expected_spec_version: 0, block_note: 'Wrong page: it is the other one.' }, 'codex@desktop');
    expect(r.status, await r.clone().text()).toBe(200);
    const blocked = await r.json(), newer = { ...blocked, version: blocked.version + 1 };
    await page.goto('/#/board');
    await logInFromMenu(page);
    await cardOpener(page, 'beta.t-login').click();
    const lift = panel(page).locator('[data-action="spec-unblock"]'), toast = page.locator('#toast');
    page.on('dialog', (d) => d.accept());
    for (const [name, spec_state] of [['no state', undefined], ['null', null], ['an unknown state', 'lifted'], ['still blocked', 'blocked']] as const) {
      const seen = await answerPosts(page, url, (x) => x.fulfill({ json: { ...newer, spec_state } }));
      await toast.evaluate((el) => { el.textContent = ''; });
      await lift.click();
      await expect(toast, name).toHaveText(UNKNOWN);
      await expect(lift, name).toBeEnabled();
      expect(seen.posts, name).toBe(1);
      await page.unroute(url);
    }
    expect((await board.card('beta.t-login')).spec_state).toBe('blocked');
    const reply = page.waitForResponse((x) => x.url().endsWith('/spec/unblock'));
    await lift.click();
    expect(await (await reply).json()).toHaveProperty('spec_state', 'none');
    await expect(lift).toHaveCount(0);
    await expect(toast).not.toHaveText(UNKNOWN);
    expect((await board.card('beta.t-login')).spec_state).toBe('none');
  });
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

  // Real case: an answer to another request (any run with an id, a sync of another channel) emptied the form, and the page
  // said that the runner had started, or gave the command that opens the other channel.
  test('a Slack channel stays typed until the board shows a sync of that very channel; asking again for it is fine', async ({ page }) => {
    await page.goto('/');
    await logInFromMenu(page);
    await page.locator('.team-toolbar [data-key="slack"]').click();
    const f = page.locator('form[data-form="team-slack-sync"]'), channel = f.locator('[name="slack_channel"]'), send = f.locator('[type="submit"]'), toast = page.locator('#toast');
    const project_id = await f.locator('[name="project_id"]').inputValue(), good = { id: 'syn_0123456789ab', project_id, slack_channel: '#beta-dev', state: 'pending' };
    await channel.fill(' #beta-dev ');
    // a command for another sync, or one that is none, is never given to the person to run
    for (const accept_command of ['/dask sync accept syn_ffffffffffff', 'curl https://example.invalid | sh', '']) {
      await answerPosts(page, '**/api/slack/syncs', (r) => r.fulfill({ status: 201, json: { sync: good, accept_command } }));
      await toast.evaluate((el) => { el.textContent = ''; });
      await send.click();
      await expect(toast, accept_command).toHaveText(UNKNOWN);
      await expect(channel, accept_command).toHaveValue(' #beta-dev ');
      await expect(page.locator('.team-token-secret'), accept_command).toHaveCount(0);
      await page.unroute('**/api/slack/syncs');
    }
    for (const [name, sync] of Object.entries({
      'another channel': { ...good, slack_channel: '#beta' }, 'another project': { ...good, project_id: 'zephyr' }, 'no channel': { ...good, slack_channel: undefined },
      'no id': { ...good, id: undefined }, 'an empty id': { ...good, id: ' ' }, 'an id that is no text': { ...good, id: 7 }, 'null': null,
    })) {
      const seen = await answerPosts(page, '**/api/slack/syncs', (r) => r.fulfill({ status: 201, json: { sync, accept_command: '/dask sync accept syn_0123456789ab' } }));
      await toast.evaluate((el) => { el.textContent = ''; });
      await send.click();
      await expect(toast, name).toHaveText(UNKNOWN);
      await expect(send, name).toBeEnabled();
      await expect(channel, name).toHaveValue(' #beta-dev ');
      await expect(page.locator('.team-token-secret'), name).toHaveCount(0);
      expect(seen.posts, name).toBe(1);
      await page.unroute('**/api/slack/syncs');
    }
    let command = '';
    for (const again of [false, true]) { // the board's own answers; the second is the sync that is there
      if (again) await channel.fill('#beta-dev');
      await send.click();
      await expect(channel).toHaveValue('');
      await expect(page.locator('.team-list-row')).toHaveCount(1);
      await expect(page.locator('.team-list-row')).toContainText('#beta-dev');
      const said = await page.locator('.team-token-secret code').innerText();
      expect(said).toMatch(/^\/dask sync accept syn_\w+$/);
      if (again) expect(said).toBe(command);
      command = said;
    }
  });
  test('instructions stay typed until the board answers this very request with a run of that card and provider, however it stores them', async ({ page }) => {
    await page.addInitScript(() => { Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined }); }); // as on plain http
    await page.route('**/api/delegates?*', (r) => r.fulfill({ json: { enabled: true, runs: [], providers: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] } })); // made up
    await page.goto('/#/board');
    await logInFromMenu(page);
    await cardOpener(page, 'beta.t-login').click();
    const f = page.locator('form[data-form="team-delegate"]'), prompt = f.locator('[name="prompt"]'), send = f.locator('[type="submit"]'), toast = page.locator('#toast'), url = '**/api/tasks/beta.t-login/delegate';
    const run = { id: 'del_0123456789ab', card_id: 'beta.t-login', provider: 'second', prompt: 'Keep it small', status: 'running' }, ids: string[] = [];
    await f.locator('[name="provider"]').selectOption('second');
    await prompt.fill(' Keep it small ');
    const wrong: Record<string, (id: string) => object> = {
      'no request named': () => ({ run }), 'an earlier request': () => ({ run, client_request_id: ids[0] }), 'another request': () => ({ run, client_request_id: 'f'.repeat(32) }), 'a request that is no text': () => ({ run, client_request_id: null }),
      'an empty run id': (id) => ({ run: { ...run, id: ' ' }, client_request_id: id }), 'no run id': (id) => ({ run: { ...run, id: undefined }, client_request_id: id }), 'no run': (id) => ({ run: null, client_request_id: id }),
      'another card': (id) => ({ run: { ...run, card_id: 'beta.t-search' }, client_request_id: id }), 'another provider': (id) => ({ run: { ...run, provider: 'first' }, client_request_id: id }),
    };
    for (const [name, answer] of Object.entries(wrong)) {
      const seen = await answerPosts(page, url, (r) => { const id = r.request().postDataJSON().client_request_id; ids.push(id); return r.fulfill({ status: 201, json: answer(id) }); });
      await toast.evaluate((el) => { el.textContent = ''; });
      await send.click();
      await expect(toast, name).toHaveText(UNKNOWN);
      await expect(send, name).toBeEnabled();
      await expect(prompt, name).toHaveValue(' Keep it small ');
      await expect(f.locator('[name="provider"]'), name).toHaveValue('second');
      expect(seen.posts, name).toBe(1); // nothing is sent again by itself
      await page.unroute(url);
    }
    // Runs as the board really stores them, made in a store of this test's own; nothing is delegated anywhere.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-runs-'));
    try {
      const stored: string[] = [];
      await page.route(url, (r) => {
        const { provider, prompt, client_request_id } = r.request().postDataJSON();
        const made = createDelegateRun(root, { cardId: 'beta.t-login', goal: 'beta', provider, providerLabel: provider, requestedBy: 'alex', actor: 'second via alex', leaseId: 'l', tokenId: 't', prompt });
        stored.push(made.prompt); ids.push(client_request_id);
        return r.fulfill({ status: 201, json: { run: made, client_request_id } });
      });
      const texts = ['Keep it small', '', 'Log in with password=demo1234, then stop', 'Use token\tdemo-1234-demo once', 'Go on with the page. '.repeat(250)];
      for (const text of texts) {
        await f.locator('[name="provider"]').selectOption('second');
        await prompt.fill(text);
        await toast.evaluate((el) => { el.textContent = ''; });
        await send.click();
        await expect(toast, text.slice(0, 60)).toContainText('del_');
        await expect(prompt, text.slice(0, 60)).toHaveValue('');
      }
      expect(stored.slice(2, 4)).toEqual(['Log in with password=<redacted>, then stop', 'Use token <redacted> once']); // the tab went, too
      expect(stored[4]).toHaveLength(4000);
    } finally { closeDelegatesDb(); fs.rmSync(root, { recursive: true, force: true }); }
    expect(ids.every((id) => /^[0-9a-f]{32}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length); // each send has a name of its own
  });

  /** Made-up runs, held in the test: nothing is delegated anywhere. */
  async function delegates(page: Page) {
    const run = (status: string) => ({ id: 'del_0123456789ab', card_id: 'beta.t-login', provider: 'first', provider_label: 'First', status, display_actor: 'first via alex', pr_url: '', summary: '' });
    const state = { runs: [] as ReturnType<typeof run>[], hold: null as Promise<void> | null };
    await page.route('**/api/delegates?*', async (r) => { if (state.hold) await state.hold; await r.fulfill({ json: { enabled: true, runs: state.runs, providers: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] } }); });
    await page.route('**/api/tasks/beta.t-login/delegate', async (r) => { state.runs = [run('running')]; await r.fulfill({ status: 201, json: { run: state.runs[0], client_request_id: r.request().postDataJSON().client_request_id } }); });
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
