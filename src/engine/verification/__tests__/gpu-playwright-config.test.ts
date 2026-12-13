import { afterEach, describe, expect, it, vi } from 'vitest';

import { GPU_HARNESS_ENV, GPU_PROFILE_ENV, SOFTWARE_ADAPTER_ARGS, WEBGL2_ONLY_ARGS } from '../launch-profile.ts';
import { GPU_HARNESS_SPEC_GLOB, gpuHarnessConfig } from '../gpu-playwright-config.ts';

/**
 * The real configurations are loaded below, and both only call `defineConfig` (which returns its
 * argument) and read `devices` from `@playwright/test`. The real package refuses to be loaded a second
 * time in one Node process ("Requiring @playwright/test second time"), and the `vmThreads` pool reuses a
 * worker for several files, so this file must not load it when `src/__tests__/harness-integrity.test.ts`
 * has, whichever worker each lands in. Stubbing the package here keeps both the configurations real and
 * this file independent of how the pool schedules it. `devices` answers every device name with an empty
 * descriptor: nothing asserted here depends on a device's own settings.
 */
vi.mock('@playwright/test', () => ({
  defineConfig: <T>(config: T): T => config,
  devices: new Proxy({}, { get: () => ({}) }),
}));

const base = () => ({
  testDir: './e2e',
  forbidOnly: true,
  timeout: 30_000,
  globalSetup: './e2e/global-setup.ts',
  use: { headless: true, baseURL: 'http://127.0.0.1:5173' },
  webServer: { command: 'npm run dev', reuseExistingServer: false },
  projects: [
    {
      name: 'Google Chrome',
      use: {
        channel: 'chrome',
        viewport: { width: 1280, height: 720 },
        launchOptions: { executablePath: '/x/chrome', args: ['--existing'] },
      },
    },
  ],
});

/** The launch flags of a derived project. The function's own type does not narrow them, so the test reads them as data. */
const argsOf = (project: unknown): string[] | undefined =>
  (project as { use?: { launchOptions?: { args?: string[] } } }).use?.launchOptions?.args;

describe('gpuHarnessConfig', () => {
  it('adds the software launch flags after the flags the project already had, and keeps every other launch option', () => {
    const env: Record<string, string | undefined> = { [GPU_PROFILE_ENV]: 'software' };
    const config = gpuHarnessConfig(base(), env);
    const project = config.projects[0]!;
    expect(project.use.launchOptions.args).toEqual(['--existing', ...SOFTWARE_ADAPTER_ARGS]);
    expect(project.use.launchOptions.executablePath).toBe('/x/chrome');
    expect(project.use.channel).toBe('chrome');
    expect(project.use.viewport).toEqual({ width: 1280, height: 720 });
    expect(project.name).toBe('Google Chrome');
  });

  it('adds the webgl2 launch flags, none of which enable a WebGPU adapter, and records the profile for the worker', () => {
    const env: Record<string, string | undefined> = { [GPU_PROFILE_ENV]: 'webgl2' };
    const config = gpuHarnessConfig(base(), env);
    expect(config.projects[0]!.use.launchOptions.args).toEqual(['--existing', ...WEBGL2_ONLY_ARGS]);
    expect(env[GPU_PROFILE_ENV]).toBe('webgl2');
    expect(env[GPU_HARNESS_ENV]).toBe('strict');
    expect(config.testMatch).toBe(GPU_HARNESS_SPEC_GLOB);
  });

  it('adds no flags for the auto profile, and for an unset or empty profile', () => {
    for (const value of ['auto', undefined, '']) {
      const env: Record<string, string | undefined> = { [GPU_PROFILE_ENV]: value };
      const config = gpuHarnessConfig(base(), env);
      expect(config.projects[0]!.use.launchOptions.args, String(value)).toEqual(['--existing']);
    }
  });

  it('creates the launch options of a project that had none', () => {
    const bare = { projects: [{ name: 'p' }] };
    const config = gpuHarnessConfig(bare, { [GPU_PROFILE_ENV]: 'software' });
    expect(argsOf(config.projects[0])).toEqual([...SOFTWARE_ADAPTER_ARGS]);
  });

  it('gives every project the flags, not just the first', () => {
    const two = { projects: [{ use: {} }, { use: { launchOptions: { args: ['--b'] } } }] };
    const config = gpuHarnessConfig(two, { [GPU_PROFILE_ENV]: 'software' });
    expect(config.projects.map(argsOf)).toEqual([[...SOFTWARE_ADAPTER_ARGS], ['--b', ...SOFTWARE_ADAPTER_ARGS]]);
  });

  it('marks the run strict and records the resolved profile in the environment, whatever it held before', () => {
    const env: Record<string, string | undefined> = { [GPU_PROFILE_ENV]: 'software', [GPU_HARNESS_ENV]: 'lenient' };
    gpuHarnessConfig(base(), env);
    expect(env[GPU_HARNESS_ENV]).toBe('strict');
    expect(env[GPU_PROFILE_ENV]).toBe('software');
    const unset: Record<string, string | undefined> = {};
    gpuHarnessConfig(base(), unset);
    expect(unset).toEqual({ [GPU_HARNESS_ENV]: 'strict', [GPU_PROFILE_ENV]: 'auto' });
  });

  it('limits the run to the harness spec and keeps every guard of the shared configuration', () => {
    const config = gpuHarnessConfig(base(), {});
    expect(config.testMatch).toBe(GPU_HARNESS_SPEC_GLOB);
    expect(GPU_HARNESS_SPEC_GLOB).toBe('**/gpu-verification-harness.spec.ts');
    expect(config.forbidOnly).toBe(true);
    expect(config.globalSetup).toBe('./e2e/global-setup.ts');
    expect(config.webServer).toEqual({ command: 'npm run dev', reuseExistingServer: false });
    expect(config.use.headless).toBe(true);
    expect(config.timeout).toBe(30_000);
  });

  it('does not change the shared configuration it was given', () => {
    const shared = base();
    const before = JSON.stringify(shared);
    gpuHarnessConfig(shared, { [GPU_PROFILE_ENV]: 'software' });
    expect(JSON.stringify(shared)).toBe(before);
    expect(shared.projects[0]!.use.launchOptions.args).toEqual(['--existing']);
  });

  it('throws on a profile it does not know, naming it, and leaves the environment alone', () => {
    const env: Record<string, string | undefined> = { [GPU_PROFILE_ENV]: 'sofware' };
    expect(() => gpuHarnessConfig(base(), env)).toThrow(/"sofware"/);
    expect(env[GPU_HARNESS_ENV]).toBeUndefined();
    expect(env[GPU_PROFILE_ENV]).toBe('sofware');
  });

  it('throws when the shared configuration has no project to launch a browser for', () => {
    expect(() => gpuHarnessConfig({}, {})).toThrow(/no projects/);
    expect(() => gpuHarnessConfig({ projects: [] }, {})).toThrow(/no projects/);
  });
});

describe('playwright.gpu.config.ts, the real file', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    // The real file writes the strict flag into `process.env` itself, which `unstubAllEnvs` does not undo.
    delete process.env[GPU_HARNESS_ENV];
    vi.resetModules();
  });

  it('derives from the real shared configuration: its guards intact, the software flags added', async () => {
    vi.stubEnv(GPU_PROFILE_ENV, 'software');
    const shared = (await import('../../../../playwright.config.ts')).default;
    const gpu = (await import('../../../../playwright.gpu.config.ts')).default;
    expect(gpu.forbidOnly).toBe(true);
    expect(gpu.globalSetup).toBe(shared.globalSetup);
    expect(gpu.webServer).toEqual(shared.webServer);
    expect(gpu.testMatch).toBe(GPU_HARNESS_SPEC_GLOB);
    expect(gpu.projects).toHaveLength(shared.projects!.length);
    for (const project of gpu.projects!) {
      expect(project.use!.launchOptions!.args).toEqual(expect.arrayContaining([...SOFTWARE_ADAPTER_ARGS]));
      expect(project.use!.headless ?? gpu.use!.headless).not.toBe(false);
    }
    expect(process.env[GPU_HARNESS_ENV]).toBe('strict');
  });

  it('refuses to load for a profile it does not know', async () => {
    vi.stubEnv(GPU_PROFILE_ENV, 'hardware');
    await expect(import('../../../../playwright.gpu.config.ts')).rejects.toThrow(/"hardware"/);
  });
});
