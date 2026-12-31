// Real case: an access proxy in front of the board answered a refresh with its own page, and the questions, a card's log or the
// fleet were replaced by an error or by nothing; its 401 to a logout read as "Logged out" and threw an unsent comment away.
import type { Page, Route } from '@playwright/test';
import { HUMAN_PASS } from '../state-support.ts';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

const LOGIN_PAGE = { contentType: 'text/html', body: '<!doctype html><h1>Sign in to the proxy</h1>' };
const BAD = {
  'a login page': (r: Route) => r.fulfill(LOGIN_PAGE), 'a login page with 401': (r: Route) => r.fulfill({ ...LOGIN_PAGE, status: 401 }), 'a server error': (r: Route) => r.fulfill({ status: 502, json: { message: 'bad gateway' } }),
  'an empty object': (r: Route) => r.fulfill({ json: {} }), 'no connection': (r: Route) => r.abort('connectionrefused'),
};
const MISSED = /^Could not refresh\. This is from \d{1,2}:\d{2} [AP]M\.$/;
test.use({ expectedFailures: [/^(401|404|502|net::ERR_CONNECTION_REFUSED) \S+\/api\/(asks|asks\/beta\.t-login\/answer|fleet|captain\/chat|session\/logout|session|delegates\?card=\S+|tasks\/beta\.t-(login|search)(\/evidence)?)$/] });

async function logInFromMenu(page: Page) {
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await logIn(page);
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}
/** The page looks again, as when its tab is shown again. */
const lookAgain = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
const ask = (server: { post(route: string, body: unknown, actor?: string): Promise<Response> }, id: string, wants: string) =>
  server.post(`/api/asks/${id}`, { kind: 'taste', wants, options: [{ key: 'A', text: 'Blue', effect: 'proceed' }], rec: { key: 'A', why: 'like the rest' } }, 'codex@desktop');

for (const [name, reply] of Object.entries(BAD).filter(([n]) => n !== 'an empty object')) test(`a logout answered by ${name}: still logged in, the comment stays, no other tab is told`, async ({ page }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('[data-action="comment"][data-id="beta.t-ship"]').click();
  const note = page.locator('form[data-form="comment"] textarea'), button = page.locator('#auth-btn');
  await note.fill('Half a thought');
  await page.route('**/api/session/logout', reply);
  await moreButton(page).click();
  await button.click();
  await expect(page.locator('#toast')).toHaveText('Could not log out. Try again.');
  await expect(button).toHaveAttribute('data-state', 'in');
  await expect(note).toHaveValue('Half a thought');
  expect(await page.evaluate(() => localStorage.getItem('dasks.loggedOut'))).toBeNull();
  await page.unroute('**/api/session/logout');
  await button.click(); // the board's own answer
  await expect(page.locator('#toast')).toHaveText('Logged out');
  await expect(note).toHaveCount(0);
});

test('the questions stay when the list cannot be read again, with a line that says so, until it can', async ({ page, server }) => {
  expect((await ask(server, 'beta.t-login', 'Pick a colour')).status).toBe(201);
  await page.goto('/asks');
  const item = page.locator('.ask-item[id="beta.t-login"]'), missed = page.locator('[data-missed]');
  await expect(item).toBeVisible();
  await expect(missed).toHaveCount(0);
  for (const [name, reply] of Object.entries(BAD)) {
    await page.route('**/api/asks', reply);
    await lookAgain(page);
    await expect(missed, name).toHaveText(MISSED);
    await expect(item, name).toBeVisible();
    await expect(page.locator('.ask-count'), name).toHaveText(/^1 /);
    await page.unroute('**/api/asks');
    await lookAgain(page);
    await expect(missed, name).toHaveCount(0);
  }
  await page.goto('/asks?lang=ko');
  await expect(item).toBeVisible();
  await page.route('**/api/asks', BAD['a server error']);
  await lookAgain(page);
  await expect(missed).toHaveText(/^새로 고치지 못했어요\. (오전|오후) \d{1,2}:\d{2}에 받은 내용이에요\.$/);
});
test('the questions: a first load that fails is an error; what one person had is not kept for the next', async ({ page, server }) => {
  expect((await ask(server, 'beta.t-login', 'Pick a colour')).status).toBe(201);
  await page.route('**/api/asks', BAD['a login page']);
  await page.goto('/asks');
  await expect(page.locator('#asks')).toHaveAttribute('data-state', 'error');
  await page.unroute('**/api/asks');
  await page.locator('.ask-empty button').click();
  await expect(page.locator('.ask-item')).toHaveCount(1);
  await page.route('**/api/asks', BAD['a login page']);
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'dasks.loggedOut' })));
  await expect(page.locator('#asks')).toHaveAttribute('data-state', 'error');
  await expect(page.locator('.ask-item')).toHaveCount(0);
});

test("a quick pick refused by a proxy's 401 asks nobody to log in, and stays", async ({ page, server }) => {
  expect((await ask(server, 'beta.t-login', 'Pick a colour')).status).toBe(201);
  await page.goto('/asks');
  await page.route('**/api/asks/beta.t-login/answer', BAD['a login page with 401']);
  await page.locator('.ask-memo').fill('after the review');
  await page.locator('.ask-send').click();
  await expect(page.locator('.ask-err')).toContainText('HTTP 401');
  await expect(page.locator('dialog.login')).toHaveCount(0);
  await expect(page.locator('.ask-memo')).toHaveValue('after the review');
});

for (const [name, reply] of Object.entries(BAD)) test(`a card's log and evidence stay when they are read again and ${name} answers`, async ({ page, server, board }) => {
  await board.agentEdits('beta.t-login', { note: 'Form is done' });
  const sent = await server.post('/api/tasks/beta.t-login/evidence', { checks: [{ name: 'unit tests', status: 'pass' }], summary: 'All green' }, 'codex@desktop');
  expect(sent.status, await sent.text()).toBe(200);
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  const log = panel(page).locator('[data-activity="beta.t-login"]'), evidence = panel(page).locator('[data-evidence="beta.t-login"]');
  await expect(log.locator('.acts')).toBeVisible();
  await expect(evidence).toContainText('unit tests');
  const acts = await log.locator('.acts').innerText(), reads = [/\/api\/tasks\/beta\.t-login$/, /\/api\/tasks\/beta\.t-login\/evidence$/];
  for (const url of reads) await page.route(url, reply);
  await panel(page).locator('[data-action="qv-full"]').click(); // drawn anew, and read again
  await expect(log.locator('[data-missed]')).toHaveText(MISSED);
  await expect(evidence.locator('[data-missed]')).toHaveText(MISSED);
  await expect(log.locator('.acts')).toBeVisible();
  await expect(evidence).toContainText('unit tests');
  // another card shows its own first-load state, nothing of this one
  await page.route(/\/api\/tasks\/beta\.t-search(\/evidence)?$/, reply);
  await page.keyboard.press('Escape');
  await cardOpener(page, 'beta.t-search').click();
  await expect(panel(page).locator('[data-activity="beta.t-search"] .empty')).not.toHaveText(/^Loading/);
  await expect(panel(page).locator('[data-missed], [data-activity] .acts')).toHaveCount(0);
  await expect(panel(page)).not.toContainText('unit tests');
  for (const url of reads) await page.unroute(url);
  await page.keyboard.press('Escape');
  await cardOpener(page, 'beta.t-login').click();
  await expect(log.locator('.acts')).toHaveText(acts, { useInnerText: true });
  await expect(panel(page).locator('[data-missed]')).toHaveCount(0);
});
test('a card read for one person is not kept for the next', async ({ page, board }) => {
  await board.agentEdits('beta.t-login', { note: 'Form is done' });
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').click();
  const log = panel(page).locator('[data-activity="beta.t-login"]');
  await expect(log.locator('.acts')).toBeVisible();
  await page.route(/\/api\/tasks\/beta\.t-login$/, BAD['a server error']);
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'dasks.loggedOut' })));
  await expect(log).toHaveText('HTTP 502');
  await expect(panel(page).locator('[data-missed]')).toHaveCount(0);
});
test("the board's own refusal is not kept past: a card that is gone says so", async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  const log = panel(page).locator('[data-activity="beta.t-login"]');
  await expect(log.locator('.acts, .empty')).toBeVisible();
  await page.route(/\/api\/tasks\/beta\.t-login$/, (r) => r.fulfill({ status: 404, json: { error: 'not found' } }));
  await panel(page).locator('[data-action="qv-full"]').click();
  await expect(log).toHaveText('not found');
});

test('the fleet and the captain chat stay when they cannot be read again; a first load that fails is an error', async ({ page, server }) => {
  const beat = await server.post('/api/fleet/heartbeat', { machine: 'mini', harnesses: ['codex'], slots: 2, cards: [], version: '1.0.0' }, 'runner@mini');
  expect(beat.status, await beat.text()).toBe(200);
  await page.clock.install();
  await page.goto('/fleet');
  const machine = page.locator('#machines .fleet-machine'), missed = page.locator('#missed'), captain = page.locator('#captain');
  await expect(machine).toHaveCount(1);
  await expect(missed).toBeHidden();
  const said = await captain.innerText();
  for (const [name, reply] of Object.entries(BAD)) {
    await page.route('**/api/fleet', reply);
    await page.clock.runFor(10_000);
    await expect(missed, name).toHaveText(MISSED);
    await expect(machine, name).toContainText('mini');
    await expect(captain, name).toHaveText(said);
    await page.unroute('**/api/fleet');
    await page.clock.runFor(10_000);
    await expect(missed, name).toBeHidden();
  }
  await page.route('**/api/fleet', BAD['a server error']);
  await page.goto('/fleet?lang=en');
  await expect(captain).toHaveText('Could not load the fleet. (502)');
  await expect(missed).toBeHidden();
});
test("the fleet page: a proxy's 401 does not hide the chat box of somebody who is logged in", async ({ page }) => {
  await page.goto('/fleet');
  await page.locator('#login-form input').fill(HUMAN_PASS);
  await page.locator('#login-form [type="submit"]').click();
  const box = page.locator('#chat-form textarea');
  await box.fill('Is it green?');
  for (const url of ['**/api/captain/chat', '**/api/session']) await page.route(url, BAD['a login page with 401']);
  await page.locator('#chat-form [type="submit"]').click();
  await expect(page.locator('#chat-err')).toHaveText('Not sent: 401');
  await expect(box).toBeVisible();
  await expect(box).toHaveValue('Is it green?');
});

test.describe('team board', () => {
  test.use({ teamBoard: true });
  test('the runs of a card stay when they cannot be read again', async ({ page }) => {
    const run = { id: 'del_1', card_id: 'beta.t-login', provider: 'first', provider_label: 'First', status: 'running', display_actor: 'first via alex', pr_url: '', summary: '' }, url = '**/api/delegates?*';
    await page.route(url, (r) => r.fulfill({ json: { enabled: true, runs: [run], providers: [{ id: 'first', label: 'First' }] } })); // made up
    await page.goto('/#/board');
    await cardOpener(page, 'beta.t-login').click();
    const slot = panel(page).locator('[data-delegate="beta.t-login"]');
    await expect(slot.locator('.del-run')).toHaveCount(1);
    await page.route(url, BAD['a login page']);
    await panel(page).locator('[data-action="qv-full"]').click();
    await expect(slot.locator('.del-run')).toHaveCount(1);
    await expect(slot.locator('[data-missed]')).toHaveText(MISSED);
  });
});
