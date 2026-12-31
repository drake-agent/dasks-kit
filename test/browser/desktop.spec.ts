// Wide screens: the panel sits beside a board that stays usable, cards move by mouse, and the keyboard reaches everything.
import { cardOpener, expect, logIn, moreButton, panel, test } from './fixture.ts';

test('the panel is not modal: another card opens while it is up', async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').click();
  await expect(panel(page)).toHaveAttribute('aria-modal', 'false');
  await cardOpener(page, 'beta.t-ship').click();
  await expect(panel(page).locator('#panel-title')).toHaveText('Pick the launch day');
});

test('a card dragged to another column moves there', async ({ page, board }) => {
  await page.goto('/#/board');
  await page.locator('[data-drag="beta.t-search"]').dragTo(page.locator('.col[data-drop="doing"]'));
  await logIn(page);
  await expect(page.locator('#toast')).toHaveText('Moved to Doing');
  await expect(page.locator('.col[data-drop="doing"] [data-drag="beta.t-search"]')).toBeVisible();
  expect((await board.card('beta.t-search')).status).toBe('doing');
});

test('keyboard: Enter opens a card; the More menu opens, closes on Escape and gives the focus back', async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').focus();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toHaveClass(/\bopen\b/);
  // Escape with the menu open closes the menu only, then the panel
  await moreButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#more-menu')).toBeVisible();
  await expect(page.locator('#more-menu a').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#more-menu')).toBeHidden();
  await expect(moreButton(page)).toBeFocused();
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
});
