// Browser tests (npm run test:browser): the real board server on a throwaway repo, driven in Chromium at two sizes.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'test/browser',
  outputDir: 'dist/browser-results',
  forbidOnly: !!process.env.CI,
  retries: 0, // a flaky interaction is a bug to fix, not to run again
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  // Each size runs every *.spec.ts here but the other size's own: a new file runs on both without being listed anywhere.
  projects: [
    { name: 'desktop', testIgnore: 'mobile.spec.ts', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', testIgnore: 'desktop.spec.ts', use: { ...devices['Pixel 7'] } },
  ],
});
