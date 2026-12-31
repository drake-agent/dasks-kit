// Browser tests (npm run test:browser): the real board server on a throwaway repo, driven in Chromium at two sizes.
import { defineConfig, devices } from '@playwright/test';

const SHARED = ['board.spec.ts', 'team.spec.ts', 'replies.spec.ts', 'drafts.spec.ts', 'conflicts.spec.ts', 'write-owner.spec.ts', 'session-replies.spec.ts', 'kept.spec.ts', 'fixture.spec.ts'];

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
  // Each size runs the shared interactions (board, team, replies, fixture) and its own.
  projects: [
    { name: 'desktop', testMatch: [...SHARED, 'desktop.spec.ts'], use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    { name: 'mobile', testMatch: [...SHARED, 'mobile.spec.ts'], use: { ...devices['Pixel 7'] } },
  ],
});
