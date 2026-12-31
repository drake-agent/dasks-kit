// Real case: an access proxy in front of the board answered a refresh with its own page, and the questions, a card's log or the
// fleet were replaced by an error or by nothing; its 401 to a logout read as "Logged out" and threw an unsent comment away.
import type { Page, Route } from '@playwright/test';
import { HUMAN_PASS } from '../state-support.ts';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

const LOGIN_PAGE = { contentType: 'text/html', body: '<!doctype html><h1>Sign in to the proxy</h1>' };
const BAD = {
  'a login page': (r: Route) => r.fulfill(LOGIN_PAGE), 'a login page with 401': (r: Route) => r.fulfill({ ...LOGIN_PAGE, status: 401 }), 'a server error': (r: Route) => r.fulfill({ status: 502, json: { message: 'bad gateway' } }),
  'an empty object': (r: Route) => r.fulfill({ json: {} }), "a proxy's JSON 401": (r: Route) => r.fulfill({ status: 401, json: { error: 'unauthorized' } }), 'an empty 401': (r: Route) => r.fulfill({ status: 401, json: {} }),
  "a proxy's 404": (r: Route) => r.fulfill({ status: 404, json: { error: 'not found' } }), "a proxy's 403": (r: Route) => r.fulfill({ status: 403, json: { error: 'forbidden', message: 'no policy' } }), 'no connection': (r: Route) => r.abort('connectionrefused'),
};
const MISSED = /^Could not refresh\. This is from \d{1,2}:\d{2} [AP]M\.$/;
test.use({ expectedFailures: [/^(401|403|404|502|net::ERR_CONNECTION_REFUSED) \S+\/api\/(asks|asks\/beta\.t-login\/answer|fleet|captain\/chat(\?since=\d+)?|session\/logout|session|delegates\?card=\S+|tasks\/beta\.t-(login|search)(\/evidence)?)$/] });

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
  await page.route(/\/api\/tasks\/beta\.t-login$/, (r) => r.fulfill({ status: 404, json: { error: 'not found', close: ['beta.t-search'], hint: 'list ids with GET /api/tasks?fields=id' } }));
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

// Real case: the fleet page stayed open while the board could not be reached for some hours and the captain wrote on. The board answers with
// the first 200 messages it has not shown, and the page went on from the last one there is: it never showed those between.
for (const had of [0, 1]) test(`the captain chat, ${had ? 'with' : 'without'} a message before, shows every one written while it could not be read, also more than one answer holds`, async ({ page, server }) => {
  const said = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `message ${from + i}`), captain = 'codex@desktop';
  const { lease_id } = await (await server.post('/api/captain/lease', { ttl_sec: 600 }, captain)).json();
  const write = async (from: number, to: number) => { for (const text of said(from, to)) expect((await server.post('/api/captain/chat', { text, lease_id }, captain)).status).toBe(201); };
  await write(1, had);
  await page.clock.install();
  await page.goto('/fleet');
  const shown = page.locator('#chat .fleet-text'), chat = /\/api\/captain\/chat\?/;
  await expect(page.locator('#chat li')).toHaveCount(1); // the message, or the line that there is none
  await expect(shown).toHaveText(said(1, had));
  await page.route(chat, BAD['a server error']);
  await page.clock.runFor(10_000);
  await expect(page.locator('#missed')).toHaveText(MISSED);
  await write(had + 1, 402);
  await page.unroute(chat);
  await page.clock.runFor(10_000);
  await expect(shown).toHaveCount(402);
  expect(await shown.allInnerTexts()).toEqual(said(1, 402));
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
    for (const [name, reply] of Object.entries(BAD)) {
      await page.unroute(url);
      await page.route(url, reply);
      await panel(page).locator('[data-action^="qv-"]').first().click(); // quick view and full card in turn
      await expect(slot.locator('[data-missed]'), name).toHaveText(MISSED);
      await expect(slot.locator('.del-run'), name).toHaveCount(1);
    }
  });
});

// Real case: two requests for the same list were under way, and the answer to the first came last: the page went back in time.
test.describe('an answer that a later request overtook', () => {
  /** Holds the first request to `url` from now on, answered as the board was then, until the returned function is called. */
  async function holdFirst(page: Page, url: string | RegExp) {
    let release = () => {}, asked = 0, first = false, done = () => {};
    const held = new Promise<void>((r) => { release = r; }), over = new Promise<void>((r) => { done = r; });
    await page.route(url, async (route) => {
      if (first) return route.fallback();
      first = true;
      const response = await route.fetch(); asked++;
      await held; await route.fulfill({ response }); done();
    });
    return { asked: () => asked, release: async () => { release(); await over; await page.evaluate(() => new Promise((r) => setTimeout(r, 50))); } };
  }
  test('the questions', async ({ page, server }) => {
    await page.goto('/asks');
    await expect(page.locator('#asks')).toHaveAttribute('data-state', 'empty');
    const old = await holdFirst(page, '**/api/asks');
    await lookAgain(page);
    await expect.poll(old.asked).toBe(1);
    expect((await ask(server, 'beta.t-login', 'Pick a colour')).status).toBe(201);
    await lookAgain(page);
    await expect(page.locator('.ask-item')).toHaveCount(1);
    await old.release();
    expect(await page.locator('.ask-item').count()).toBe(1); // at once: a later read would mend it
  });
  test('the fleet; and two reads from the same message on show it once', async ({ page, server }) => {
    const beat = (machine: string) => server.post('/api/fleet/heartbeat', { machine, harnesses: ['codex'], slots: 2, cards: [], version: '1.0.0' }, `runner@${machine}`);
    expect((await beat('mini')).status).toBe(200);
    await page.clock.install();
    await page.goto('/fleet');
    await page.locator('#login-form input').fill(HUMAN_PASS);
    await page.locator('#login-form [type="submit"]').click();
    await expect(page.locator('#machines .fleet-machine')).toHaveCount(1);
    const old = await holdFirst(page, '**/api/fleet');
    await page.clock.runFor(10_000);
    await expect.poll(old.asked).toBe(1);
    expect((await beat('studio')).status).toBe(200);
    await page.clock.runFor(10_000);
    await expect(page.locator('#machines .fleet-machine')).toHaveCount(2);
    await old.release();
    expect(await page.locator('#machines .fleet-machine').count()).toBe(2); // at once: a later read would mend it

    // the clock's read and the one after sending both ask from the same message on, and both answers have the new one
    let open = () => {}, reads = 0, before = new Promise<void>((done) => { open = done; });
    await page.route(/\/api\/captain\/chat\?/, async (route) => {
      reads++;
      const mine = before; let over = () => {};
      before = new Promise<void>((done) => { over = done; });
      await mine; await route.fulfill({ response: await route.fetch() });
      await page.evaluate(() => new Promise((r) => { r(null); })); over();
    });
    await page.clock.runFor(10_000);
    await expect.poll(() => reads).toBe(1);
    await page.locator('#chat-form textarea').fill('Is it green?');
    await page.locator('#chat-form [type="submit"]').click();
    await expect.poll(() => reads).toBe(2);
    open();
    await expect(page.locator('#chat .fleet-text')).toHaveText(['Is it green?']);
    await before; // both are in
    await expect(page.locator('#chat .fleet-text')).toHaveText(['Is it green?']);
  });
});

// Real case: the one open question could not be read (its spec folder was unreadable), and the page said "Nothing to decide".
test('questions the board could not read are named, with or without others; only without any is there nothing to decide', async ({ page, server }) => {
  expect((await ask(server, 'beta.t-login', 'Pick a colour')).status).toBe(201);
  let unread: string[] = [], left = true;
  await page.route('**/api/asks', async (r) => { // as src/routes/open-asks.ts says it
    const response = await r.fetch(), doc = await response.json(), items = left ? doc.items : [];
    await r.fulfill({ response, json: { ...doc, items, count: items.length, ...(unread.length ? { unavailable: unread.map((card) => ({ card, error: 'the spec of this card is unreadable right now' })) } : {}) } });
  });
  const line = page.locator('[data-unread]'), clear = page.locator('.ask-clear'), item = page.locator('.ask-item');
  await page.goto('/asks');
  await expect(item).toHaveCount(1);
  await expect(line).toHaveCount(0);
  unread = ['beta.t-ship'];
  await lookAgain(page);
  await expect(line).toHaveText('These decisions could not be read right now (1): beta.t-ship');
  await expect(item).toHaveCount(1);
  left = false; unread = ['beta.t-login', 'beta.t-ship'];
  await lookAgain(page);
  await expect(line).toHaveText('These decisions could not be read right now (2): beta.t-login, beta.t-ship');
  await expect(item).toHaveCount(0);
  await expect(clear).toHaveCount(0);
  await page.goto('/asks?lang=ko');
  await expect(line).toHaveText('지금 읽지 못한 결정이 2개 있어요: beta.t-login, beta.t-ship');
  await expect(clear).toHaveCount(0);
  unread = [];
  await lookAgain(page);
  await expect(clear).toBeVisible();
  await expect(line).toHaveCount(0);
});
