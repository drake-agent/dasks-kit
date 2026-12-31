// The guard every browser test runs under: it reports a request the network lost, and stays quiet when a page moves on or
// the event stream reconnects.
import { expect, test } from './fixture.ts';

for (const [how, error] of [['connectionreset', 'net::ERR_CONNECTION_RESET'], ['aborted', 'net::ERR_ABORTED']]) test(`a request lost while its page stays is a problem: ${how}`, async ({ page, problems }) => {
  await page.route('**/api/summary', (route) => route.abort(how));
  await page.goto('/');
  await expect(page.locator('.home-wrap')).toBeVisible();
  await expect.poll(() => problems.length).toBeGreaterThan(0);
  for (const p of problems.splice(0)) expect(p).toMatch(new RegExp(`^${error} \\S+/api/summary$`));
});

test('leaving a page with a request open, and a stream that comes back, are no problem', async ({ page, problems }) => {
  let streams = 0;
  await page.route('**/api/events', async (route) => {
    streams++;
    if (streams === 1) await route.fulfill({ contentType: 'text/event-stream', body: 'retry: 50\n\n' }); // up, then cut
    else if (streams === 2) await route.abort('connectionreset');
    else await route.continue();
  });
  await page.goto('/');
  await expect.poll(() => streams).toBeGreaterThan(1);
  let held = false;
  await page.route('**/api/board', () => { held = true; }); // never answered
  await page.goto('/#/today');
  await page.reload({ waitUntil: 'commit' });
  await expect.poll(() => held).toBe(true);
  await page.goto('/asks');
  await expect(page.locator('#asks-title')).not.toBeEmpty();
  expect(problems).toEqual([]);
});
