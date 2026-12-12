import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaywrightTestConfig } from '@playwright/test';

/**
 * `playwright.bench.config.ts` reads `PH_BENCH_PORT` when it is imported, so each case loads a fresh
 * copy of the module with the variable set (or removed) first. The config is a plain object that
 * `defineConfig` returns; what is asserted is the contract the benchmark depends on, not
 * Playwright's own behaviour.
 */

const BENCH_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));
const REPOSITORY_ROOT = resolve(BENCH_DIRECTORY, '../..');

async function loadConfig(port: string | undefined): Promise<PlaywrightTestConfig> {
  vi.resetModules();
  vi.stubEnv('PH_BENCH_PORT', port);
  return (await import('../playwright.bench.config.ts')).default;
}

describe('playwright.bench.config', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('collects only *.bench.ts, so the default e2e run never meets a benchmark', async () => {
    const config = await loadConfig(undefined);
    expect(config.testMatch).toBe('**/*.bench.ts');
    expect(config.testDir).toBe('.');
  });

  it('runs one worker, serially, with no retries, and refuses a committed test.only', async () => {
    const config = await loadConfig(undefined);
    expect(config.workers).toBe(1);
    expect(config.fullyParallel).toBe(false);
    expect(config.retries).toBe(0);
    expect(config.forbidOnly).toBe(true);
  });

  it('allows ninety minutes for a test and reports with the list reporter', async () => {
    const config = await loadConfig(undefined);
    expect(config.timeout).toBe(90 * 60_000);
    expect(config.reporter).toEqual([['list']]);
  });

  it('runs one headless project on installed Google Chrome, so the browser process tree can be sampled', async () => {
    const config = await loadConfig(undefined);
    expect(config.projects).toEqual([{ name: 'Google Chrome', use: { channel: 'chrome' } }]);
    expect(config.use).toEqual({ baseURL: 'http://127.0.0.1:5199', headless: true });
  });

  it('writes its output outside the default e2e output directory', async () => {
    const config = await loadConfig(undefined);
    expect(config.outputDir).toBe('../../test-results/bench-output');
    // Relative to the config file: <repo>/test-results/bench-output.
    expect(resolve(BENCH_DIRECTORY, config.outputDir!)).toBe(join(REPOSITORY_ROOT, 'test-results', 'bench-output'));
  });

  it('starts its own Vite server on port 5199 by default, from the repository root, and never reuses one', async () => {
    const config = await loadConfig(undefined);
    expect(config.webServer).toEqual({
      command: 'npx vite --host 127.0.0.1 --port 5199 --strictPort',
      cwd: '../..',
      url: 'http://127.0.0.1:5199',
      reuseExistingServer: false,
      timeout: 180_000,
    });
    const cwd = resolve(BENCH_DIRECTORY, (config.webServer as { cwd: string }).cwd);
    expect(cwd).toBe(REPOSITORY_ROOT);
    expect(existsSync(join(cwd, 'vite.config.ts'))).toBe(true);
  });

  it('takes the port from PH_BENCH_PORT, for the base URL, the server URL and the Vite command alike', async () => {
    const config = await loadConfig('6123');
    expect(config.use!.baseURL).toBe('http://127.0.0.1:6123');
    expect(config.webServer).toMatchObject({
      command: 'npx vite --host 127.0.0.1 --port 6123 --strictPort',
      url: 'http://127.0.0.1:6123',
      reuseExistingServer: false,
    });
  });
});
