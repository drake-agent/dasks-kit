// Team mode on the SQLite store: what is typed into a workspace tool survives the board's own redraws, and goes when the
// form is sent, closed or belongs to another project.
import type { Page } from '@playwright/test';
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

test.use({ teamBoard: true });

const form = (page: Page, name: string) => page.locator(`form[data-form="${name}"]`);
const tool = (page: Page, key: string) => page.locator(`.team-toolbar [data-key="${key}"]`);
const caret = (page: Page) => page.evaluate(() => { const el = document.activeElement; return el instanceof HTMLInputElement ? [el.name, el.selectionStart, el.selectionEnd] : null; });
/** Mark the drawn screen, let something redraw it, and wait until the mark is gone. */
async function redrawnBy(page: Page, change: () => Promise<void>) {
  await page.locator('#main > *').first().evaluate((el) => el.setAttribute('data-old', ''));
  await change();
  await expect(page.locator('#main > [data-old]')).toHaveCount(0);
}
async function logInFromMenu(page: Page) {
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await logIn(page);
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
  await page.keyboard.press('Escape');
}
async function propose(page: Page, id: string) {
  await tool(page, 'propose').click();
  for (const [k, v] of [['id', id], ['title', `Project ${id}`], ['why', 'Try it']]) await form(page, 'team-propose').locator(`[name="${k}"]`).fill(v);
  await form(page, 'team-propose').locator('[type="submit"]').click();
}

test('a half-written proposal keeps its text, focus and selection through the minute tick and a live change', async ({ page, board }) => {
  await page.clock.install();
  await page.goto('/');
  await tool(page, 'propose').click();
  const why = form(page, 'team-propose').locator('[name="why"]');
  await form(page, 'team-propose').locator('[name="id"]').fill('atlas');
  await why.fill('Repro draft');
  await why.evaluate((el) => { if (el instanceof HTMLInputElement) el.setSelectionRange(2, 7); });
  await redrawnBy(page, () => page.clock.fastForward(61_000));
  await expect(why).toHaveValue('Repro draft');
  expect(await caret(page)).toEqual(['why', 2, 7]);
  await redrawnBy(page, async () => { await board.agentEdits('beta.t-search', { title: 'Add fuzzy search' }); await expect(page.locator('#live')).toHaveClass(/on/); await page.clock.runFor(1000); });
  await expect(why).toHaveValue('Repro draft');
  expect(await caret(page)).toEqual(['why', 2, 7]);
  // another tool has none of it, and closing the form drops it
  await tool(page, 'slack').click();
  await expect(form(page, 'team-propose')).toHaveCount(0);
  await tool(page, 'propose').click();
  await expect(why).toHaveValue('');
  await why.fill('Second thoughts');
  await page.locator('.team-tool-head [data-action="team-tool"]').click();
  await tool(page, 'propose').click();
  await expect(why).toHaveValue('');
});

test('a syllable being composed is not cut by a redraw; the redraw comes when it is done', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  await tool(page, 'propose').click();
  const why = form(page, 'team-propose').locator('[name="why"]');
  await why.focus();
  const ime = await page.context().newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: '하', selectionStart: 1, selectionEnd: 1 });
  await page.locator('#main > *').first().evaluate((el) => el.setAttribute('data-old', ''));
  await page.clock.fastForward(61_000);
  await expect(page.locator('#main > [data-old]')).toHaveCount(1);
  await ime.send('Input.insertText', { text: '한' });
  await expect(page.locator('#main > [data-old]')).toHaveCount(0);
  await expect(why).toHaveValue('한');
  await expect(why).toBeFocused();
});

test('a sent form starts empty again; text typed while it was on its way stays', async ({ page }) => {
  await page.goto('/');
  await propose(page, 'atlas');
  await logIn(page);
  await expect(page.locator('#toast')).toContainText('atlas');
  await expect(form(page, 'team-propose')).toHaveCount(0);
  await tool(page, 'propose').click();
  await expect(form(page, 'team-propose').locator('[name="title"]')).toHaveValue('');

  await tool(page, 'tokens').click();
  const note = form(page, 'team-token').locator('[name="note"]'), send = form(page, 'team-token').locator('[type="submit"]');
  await form(page, 'team-token').locator('[name="agent"]').selectOption('codex');
  await note.fill('laptop');
  await send.click();
  await expect(page.locator('.team-list-row')).toHaveCount(1);
  await expect(note).toHaveValue('');
  await expect(form(page, 'team-token').locator('[name="agent"]')).toHaveValue('claude');

  const release = await holdPost(page, '**/api/team/tokens');
  await note.fill('desktop');
  await send.click();
  await expect(send).toBeDisabled();
  await note.fill('for the next one');
  release();
  await expect(page.locator('.team-list-row')).toHaveCount(2);
  await expect(note).toHaveValue('for the next one');
  await expect(send).toBeEnabled();
});

test.describe('refused', () => {
test.use({ expectedFailures: [/^422 \S+\/api\/projects$/] });
test('a refused proposal keeps the form as typed', async ({ page }) => {
  await page.goto('/');
  await logInFromMenu(page);
  await page.route('**/api/projects', (route) => route.fulfill({ status: 422, contentType: 'application/json', body: '{"error":"not now"}' }));
  await propose(page, 'atlas');
  await expect(page.locator('#toast')).toHaveText('not now');
  await expect(form(page, 'team-propose').locator('[name="why"]')).toHaveValue('Try it');
  await expect(form(page, 'team-propose').locator('[type="submit"]')).toBeEnabled();
});
});

/** An official project, proposed and approved on the page. */
async function official(page: Page, id: string) {
  await propose(page, id);
  const approve = page.locator(`[data-action="project-approve"][data-id="${id}"]`);
  await approve.click();
  await expect(approve).toHaveCount(0);
}
const slack = (page: Page) => ({ project: form(page, 'team-slack-sync').locator('[name="project_id"]'), channel: form(page, 'team-slack-sync').locator('[name="slack_channel"]'), send: form(page, 'team-slack-sync').locator('[type="submit"]') });
/** Hold every POST to `url` until the returned function is called. */
async function holdPost(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route(url, async (route) => { if (route.request().method() === 'POST') await held; await route.continue(); });
  return release;
}
async function logOut(page: Page) {
  await moreButton(page).click();
  await page.locator('#auth-btn').click();
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
  await page.keyboard.press('Escape');
}

test('a channel typed for one project never moves to another', async ({ page, board }) => {
  let archived = false; // from then on the board no longer offers zephyr
  await page.route('**/api/board', async (route) => {
    const r = await route.fetch();
    if (!archived) return route.fulfill({ response: r });
    const data = await r.json();
    return route.fulfill({ response: r, json: { ...data, projects: data.projects.filter((p: { id: string }) => p.id !== 'zephyr') } });
  });
  await page.goto('/');
  await logInFromMenu(page);
  await official(page, 'zephyr');
  await tool(page, 'slack').click();
  const { project, channel } = slack(page);
  await project.selectOption('zephyr');
  await channel.fill('#zephyr-dev');
  await redrawnBy(page, () => page.evaluate(() => { location.hash = '#/today'; }));
  await expect(channel).toHaveValue('#zephyr-dev');
  archived = true;
  await board.agentEdits('beta.t-login', { title: 'Build the sign-in page' });
  await expect(project.locator('option[value="zephyr"]')).toHaveCount(0);
  await expect(channel).toHaveValue('');
});

test('text typed while a form is on its way keeps the project it was typed for', async ({ page }) => {
  await page.goto('/');
  await logInFromMenu(page);
  await official(page, 'zephyr');
  await tool(page, 'slack').click();
  const { project, channel, send } = slack(page);
  await expect(project).not.toHaveValue('zephyr'); // it is not the first choice
  await project.selectOption('zephyr');
  await channel.fill('#second-launch');
  const release = await holdPost(page, '**/api/slack/syncs');
  await send.click();
  await expect(send).toBeDisabled();
  await channel.fill('#second-followup');
  release();
  await expect(page.locator('.team-list-row')).toContainText('#second-launch');
  await expect(send).toBeEnabled();
  await expect(project).toHaveValue('zephyr');
  await expect(channel).toHaveValue('#second-followup');
});

test('a late answer leaves alone a form that was closed and opened again', async ({ page }) => {
  await page.goto('/');
  await logInFromMenu(page);
  const release = await holdPost(page, '**/api/projects');
  await propose(page, 'atlas');
  await tool(page, 'propose').click();
  await expect(form(page, 'team-propose')).toHaveCount(0);
  await tool(page, 'propose').click();
  // the very same text: only which form it is tells the two apart
  for (const [k, v] of [['id', 'atlas'], ['title', 'Project atlas'], ['why', 'Try it']]) await form(page, 'team-propose').locator(`[name="${k}"]`).fill(v);
  await expect(form(page, 'team-propose').locator('[type="submit"]')).toBeEnabled();
  release();
  await expect(page.locator('#toast')).toContainText('atlas');
  await expect(page.locator('[data-action="project-approve"][data-id="atlas"]')).toBeVisible();
  await expect(form(page, 'team-propose').locator('[name="why"]')).toHaveValue('Try it');
});

test('logging out takes what was typed and what only that person may see; so does another tab\'s logout', async ({ page, context }) => {
  await page.goto('/');
  await logInFromMenu(page);
  await tool(page, 'tokens').click();
  await form(page, 'team-token').locator('[type="submit"]').click();
  await expect(page.locator('.team-token-secret')).toBeVisible();
  await logOut(page);
  await expect(page.locator('.team-token-secret')).toHaveCount(0);
  await expect(form(page, 'team-token')).toHaveCount(0);
  await logInFromMenu(page);
  await expect(page.locator('.team-token-secret')).toHaveCount(0);

  await tool(page, 'propose').click();
  const why = form(page, 'team-propose').locator('[name="why"]');
  await why.fill('Private plan');
  await logOut(page);
  await expect(why).toHaveValue('');
  await redrawnBy(page, () => page.evaluate(() => { location.hash = '#/today'; }));
  await expect(why).toHaveValue('');

  await logInFromMenu(page);
  await why.fill('Private plan');
  const other = await context.newPage();
  await other.goto('/');
  await expect(other.locator('#auth-btn')).toHaveAttribute('data-state', 'in');
  await logOut(other);
  await expect(why).toHaveValue('');
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
});

test('logging in draws at once what this person may do', async ({ page }) => {
  await page.goto('/#/today');
  const comment = page.locator('[data-action="comment"][data-id="beta.t-ship"]');
  await expect(comment).toBeVisible();
  await tool(page, 'tokens').click();
  await expect(form(page, 'team-token')).toHaveCount(0); // needs a login
  await logInFromMenu(page);
  await expect(comment).toHaveCount(0); // the card waits on its owner, not on alex
  await expect(form(page, 'team-token')).toBeVisible();
});

test('a lapsed session and the same person back redraw what they may do, and give back what they typed', async ({ page, context, board }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await tool(page, 'tokens').click();
  const comment = page.locator('[data-action="comment"][data-id="beta.t-ship"]'), note = form(page, 'team-token').locator('[name="note"]');
  await note.fill('laptop');
  await expect(comment).toHaveCount(0);
  await page.route('**/api/board', () => {}); // no board answer from here on: only the login state can redraw the page
  await context.clearCookies();
  await board.agentEdits('beta.t-search', { title: 'Add fuzzy search' });
  await expect(page.locator('#auth-btn')).toHaveAttribute('data-state', 'out');
  await expect(comment).toBeVisible();
  await expect(form(page, 'team-token')).toHaveCount(0);
  await logInFromMenu(page);
  await expect(comment).toHaveCount(0);
  await expect(note).toHaveValue('laptop');
  // logged out in earnest while the form is away, the text is not kept
  await logOut(page);
  await logInFromMenu(page);
  await expect(note).toHaveValue('');
});

test('logging in keeps what was typed before it; a lapsed session keeps it for the same person, not for another', async ({ page, board }) => {
  let session: { status: number; json: Record<string, unknown> } | null = null;
  await page.route('**/api/session', (route) => (session && route.request().method() === 'GET' ? route.fulfill(session) : route.continue()));
  await page.goto('/');
  await tool(page, 'propose').click();
  const why = form(page, 'team-propose').locator('[name="why"]'), button = page.locator('#auth-btn');
  await why.fill('Before login');
  await logInFromMenu(page);
  await expect(why).toHaveValue('Before login');
  session = { status: 401, json: { error: 'login required', login: true } };
  await redrawnBy(page, () => board.agentEdits('beta.t-search', { title: 'Add fuzzy search' }));
  await expect(button).toHaveAttribute('data-state', 'out');
  await expect(why).toHaveValue('Before login');
  session = { status: 200, json: { logged_in: true, member: 'alex', role: 'owner', team_mode: true, csrf: 'x' } };
  await redrawnBy(page, () => board.agentEdits('beta.t-search', { title: 'Add search again' }));
  await expect(button).toHaveAttribute('data-state', 'in');
  await expect(why).toHaveValue('Before login');
  session = { status: 200, json: { logged_in: true, member: 'mina', role: 'member', team_mode: true, csrf: 'y' } };
  await board.agentEdits('beta.t-search', { title: 'Add search once more' });
  await expect(why).toHaveValue('');
});

test('a runner picked for a card stays picked through live changes; an untouched choice lets the panel refresh', async ({ page, board }) => {
  // made-up runners: nothing is delegated anywhere
  await page.route('**/api/delegates?*', (route) => route.fulfill({ json: { enabled: true, runs: [], providers: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] } }));
  let sent: unknown = null;
  await page.route('**/api/tasks/beta.t-login/delegate', (route) => { sent = route.request().postDataJSON(); const { provider, client_request_id } = route.request().postDataJSON(); return route.fulfill({ json: { run: { id: 'r1', card_id: 'beta.t-login', provider }, client_request_id } }); });
  await page.goto('/#/board');
  await logInFromMenu(page);
  await cardOpener(page, 'beta.t-login').click();
  const runner = form(page, 'team-delegate').locator('[name="provider"]');
  await expect(runner).toHaveValue('first');
  await board.agentEdits('beta.t-login', { title: 'Build the sign-in page' });
  await expect(panel(page).locator('#panel-title')).toHaveText('Build the sign-in page');
  await expect(runner).toHaveValue('first');
  await runner.selectOption('second');
  await runner.blur();
  await board.agentEdits('beta.t-login', { title: 'Build the log-in page' });
  await expect(cardOpener(page, 'beta.t-login')).toContainText('Build the log-in page'); // the board drew it, so the panel had its turn
  await expect(runner).toHaveValue('second');
  await form(page, 'team-delegate').locator('[type="submit"]').click();
  await expect(page.locator('#toast')).toContainText('r1');
  expect(sent).toEqual({ provider: 'second', prompt: '', client_request_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
  await expect(panel(page).locator('#panel-title')).toHaveText('Build the log-in page');
});

// Real case: a run ended just before Cancel was pressed, and the page said that it was cancelled.
for (const [status, said] of [['completed', 'Not cancelled: the run had already ended (completed)'], ['cancelled', 'Cloud delegate cancelled']])
  test(`Cancel on a run that is ${status} by then says so, and the panel shows it`, async ({ page }) => {
    const run = (now: string) => ({ id: 'del_1', card_id: 'beta.t-login', provider: 'first', provider_label: 'First', status: now, display_actor: 'first via alex', pr_url: '', summary: '' });
    let now = 'running';
    await page.route('**/api/delegates?*', (route) => route.fulfill({ json: { enabled: true, runs: [run(now)], providers: [{ id: 'first', label: 'First' }] } }));
    await page.route('**/api/delegates/del_1/cancel', (route) => { now = status; return route.fulfill({ json: { run: run(now), ...(status === 'completed' ? { already_finished: true } : {}) } }); });
    await page.goto('/#/board');
    await logInFromMenu(page);
    await cardOpener(page, 'beta.t-login').click();
    await panel(page).locator('[data-action="team-delegate-cancel"]').click();
    await expect(page.locator('#toast')).toHaveText(said);
    await expect(panel(page).locator('.del-run .chip')).toHaveText(status);
    await expect(panel(page).locator('[data-action="team-delegate-cancel"]')).toHaveCount(0);
  });

// Real case: a bare {ok:true}, or the project as another decision left it, was told as "approved".
test('an approval or an archiving is told only once the board shows that very project decided, in its next version', async ({ page }) => {
  await page.goto('/#/today');
  await logInFromMenu(page);
  await page.locator('.team-toolbar [data-key="propose"]').click();
  const f = form(page, 'team-propose'), toast = page.locator('#toast');
  for (const [k, v] of Object.entries({ id: 'atlas', title: 'Atlas', why: 'Try it' })) await f.locator(`[name="${k}"]`).fill(v);
  await f.locator('[type="submit"]').click();
  for (const [action, lifecycle, other] of [['approve', 'official', 'archived'], ['archive', 'archived', 'official']]) {
    const button = page.locator(`[data-action="project-${action}"][data-id="atlas"]`), url = `**/api/projects/atlas/${action}`;
    await expect(button).toBeVisible();
    for (const project of [undefined, { id: 'atlas', lifecycle: other, version: 2 }, { id: 'beta', lifecycle, version: 2 }, { id: 'atlas', lifecycle, version: 1 }, { id: 'atlas', lifecycle, version: 3 }]) {
      const what = `${action} ${JSON.stringify(project)}`;
      await page.route(url, (route) => route.fulfill({ json: { ok: true, project } }));
      await toast.evaluate((el) => { el.textContent = ''; });
      await button.click();
      await expect(toast, what).toHaveText(/^The board did not confirm this/);
      await expect(button, what).toBeEnabled();
      await page.unroute(url);
    }
  }
  const approve = page.locator('[data-action="project-approve"][data-id="atlas"]');
  await approve.click(); // the board's own answer
  await expect(toast).toContainText('atlas');
  await expect(approve).toHaveCount(0);
});
