// Phones: the bottom bar, the card panel as a modal sheet, the records drawer, and no sideways scroll.
import { cardOpener, expect, openView, panel, test } from './fixture.ts';

test('the card sheet is modal: Tab stays in it and a tap beside it closes it', async ({ page }) => {
  await page.goto('/#/board');
  await cardOpener(page, 'beta.t-login').tap();
  await expect(panel(page)).toHaveAttribute('aria-modal', 'true');
  await expect(panel(page).locator('[data-action="close-panel"]')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(panel(page).locator('[data-action="qv-full"]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel(page).locator('[data-action="close-panel"]')).toBeFocused();
  await page.locator('#scrim').dispatchEvent('click'); // a tall sheet can cover the whole scrim
  await expect(panel(page)).toBeHidden();
});

test('the records drawer opens over Home and gives the focus back', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-action="drawer-open"]').tap();
  await expect(page.locator('#home-side')).toHaveAttribute('aria-modal', 'true');
  await expect(page.locator('#home-side [data-action="drawer-close"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#home-side')).not.toHaveAttribute('aria-modal', 'true');
  await expect(page.locator('[data-action="drawer-open"]')).toBeFocused();
});

test('no screen scrolls sideways', async ({ page }) => {
  await page.goto('/');
  for (const view of ['home', 'today', 'board', 'goals', 'review']) {
    await openView(page, view);
    await expect(page.locator(`a[data-view="${view}"][aria-current="page"]`).first()).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), view).toBeLessThanOrEqual(0);
  }
});
