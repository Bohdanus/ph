import { guardPlaywrightExecution } from '../../scripts/lib/e2e-memory-config-guard.mjs';
import { defineConfig } from '@playwright/test';

/**
 * PEWORK-242 benchmark config, separate from `playwright.config.ts` so the default e2e suite never
 * collects the benchmark (it matches only `*.bench.ts`, and only in this directory). The benchmark
 * launches system Chrome itself (`chromium.launchServer({ channel: 'chrome' })`) so it can sample
 * the browser's process tree; this config only provides the dev server and the base URL.
 *
 *   PH_BENCH=1 node scripts/ph-heavy.mjs bench -- npx playwright test -c e2e/bench/playwright.bench.config.ts
 */
const port = process.env.PH_BENCH_PORT ?? '5199';
const baseURL = `http://127.0.0.1:${port}`;

guardPlaywrightExecution();

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.bench.ts',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  timeout: 90 * 60_000,
  reporter: [['list']],
  outputDir: '../../test-results/bench-output',
  use: { baseURL, headless: true },
  projects: [{ name: 'Google Chrome', use: { channel: 'chrome' } }],
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: '../..',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
