import { existsSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FILTER_QUALIFICATION_PROBE,
  FILTER_QUALIFICATION_RESULTS,
  FILTER_QUALIFICATION_SPECS,
  FILTER_QUALIFY_ENV,
  FILTER_QUALIFY_PROBE_ANNOTATION,
  filtersQualificationConfig,
  machineLabel,
  MAX_RESULTS_BYTES,
  qualificationAppProblem,
  repositorySpecPath,
  summarizePlaywrightResults,
  summarizePlaywrightResultsText,
  isCiEnvironment,
} from '../filter-qualification.ts';

// See gpu-playwright-config.test.ts: the real configurations only call `defineConfig` and read `devices`.
vi.mock('@playwright/test', () => ({
  defineConfig: <T>(config: T): T => config,
  devices: new Proxy({}, { get: () => ({}) }),
}));

const ROOT = path.resolve(import.meta.dirname, '../../../..');

const base = () => ({
  testDir: './e2e',
  forbidOnly: true,
  retries: 2,
  workers: 4,
  fullyParallel: true,
  failOnFlakyTests: true,
  globalSetup: './e2e/global-setup.ts',
  reporter: [['list']],
  use: { headless: true },
  webServer: { command: 'npm run dev', reuseExistingServer: false },
  projects: [{ name: 'Google Chrome', use: { channel: 'chrome', launchOptions: { args: ['--existing'] } } }],
});

describe('the qualification spec list', () => {
  it('is the eight filter GPU specs (all seven FILTER_MENU dialogs among them) and the probe, sorted, each a file in the repository', () => {
    expect(FILTER_QUALIFICATION_SPECS).toEqual([
      'e2e/filter-contract-v2.spec.ts',
      'e2e/filter-defringe-dialog.spec.ts',
      'e2e/filter-gallery-invert.spec.ts',
      'e2e/filter-gaussian-dialog.spec.ts',
      'e2e/filter-gaussian-webgl2.spec.ts',
      'e2e/filter-pixel-cap.spec.ts',
      'e2e/filter-sharpen-dialog.spec.ts',
      'e2e/filter-studio-dialog.spec.ts',
      'e2e/filters-gpu/renderer-probe.qualify.ts',
    ]);
    for (const spec of FILTER_QUALIFICATION_SPECS) expect(existsSync(path.join(ROOT, spec)), spec).toBe(true);
    expect(Object.isFrozen(FILTER_QUALIFICATION_SPECS)).toBe(true);
  });

  it('keeps the probe out of the default collection: its name is not *.spec.* or *.test.*', () => {
    // Playwright's default testMatch, which playwright.config.ts does not override.
    const defaultMatch = /\.(spec|test)\.[cm]?[jt]sx?$/;
    expect(defaultMatch.test(FILTER_QUALIFICATION_PROBE)).toBe(false);
    expect(defaultMatch.test('e2e/filter-pixel-cap.spec.ts')).toBe(true);
  });
});

describe('filtersQualificationConfig', () => {
  afterEach(() => {
    delete process.env[FILTER_QUALIFY_ENV];
  });

  it('runs exactly the spec list, with no retry, one worker, serially, and a JSON report', () => {
    const env: Record<string, string | undefined> = {};
    const config = filtersQualificationConfig(base(), env);
    expect(config.testMatch).toEqual(FILTER_QUALIFICATION_SPECS.map((spec) => `**/${spec}`));
    expect(config.retries).toBe(0);
    expect(config.workers).toBe(1);
    expect(config.fullyParallel).toBe(false);
    expect(config.reporter).toContainEqual(['json', { outputFile: FILTER_QUALIFICATION_RESULTS }]);
    expect(env[FILTER_QUALIFY_ENV]).toBe('strict');
  });

  it('keeps every guard of the shared configuration and adds no launch flag', () => {
    const shared = base();
    const config = filtersQualificationConfig(shared, {});
    expect(config.forbidOnly).toBe(true);
    expect(config.failOnFlakyTests).toBe(true);
    expect(config.globalSetup).toBe(shared.globalSetup);
    expect(config.webServer).toEqual(shared.webServer);
    expect(config.use).toEqual({ headless: true });
    expect(config.projects).toEqual(shared.projects);
  });

  it('refuses under CI, whatever the value, and sets nothing', () => {
    for (const ci of ['true', '1', 'yes', 'TRUE', ' on ']) {
      const env: Record<string, string | undefined> = { CI: ci };
      expect(() => filtersQualificationConfig(base(), env)).toThrow(/local hardware run/);
      expect(env[FILTER_QUALIFY_ENV]).toBeUndefined();
    }
  });

  it('runs locally when CI is unset, empty, 0 or false', () => {
    for (const ci of [undefined, '', '0', 'false', ' False ']) {
      const env: Record<string, string | undefined> = { CI: ci };
      expect(() => filtersQualificationConfig(base(), env)).not.toThrow();
    }
  });

  it('isCiEnvironment is a fail-safe superset of the repository isCi', async () => {
    const { isCi } = (await import('../../../../scripts/lib/ci-flag.mjs')) as { isCi: (env: object) => boolean };
    for (const ci of [undefined, '', '0', 'false', 'true', '1', 'yes', 'True', 'no']) {
      if (isCi({ CI: ci })) expect(isCiEnvironment({ CI: ci })).toBe(true);
    }
    expect(isCiEnvironment({ CI: 'yes' })).toBe(true);
    expect(isCiEnvironment({ CI: 'false' })).toBe(false);
    expect(isCiEnvironment({})).toBe(false);
  });

  it('refuses a configuration with no projects, or another testDir', () => {
    expect(() => filtersQualificationConfig({ ...base(), projects: [] }, {})).toThrow(/no projects/);
    expect(() => filtersQualificationConfig({ ...base(), testDir: './tests' }, {})).toThrow(/testDir/);
  });

  describe('binds the run to the app its own web server starts (PEWORK-1469)', () => {
    const SERVER = 'http://127.0.0.1:5173';
    const aimed = (baseURL: unknown, webServer: unknown = { command: 'npm run dev', url: SERVER }) => ({
      ...base(),
      use: { headless: true, baseURL },
      webServer,
    });

    it.each([
      ['the same address', SERVER],
      ['the same address with the root path spelled out', `${SERVER}/`],
    ])('accepts a base URL that is %s as the started server, and sets the strict flag', (_label, baseURL) => {
      const env: Record<string, string | undefined> = {};
      expect(() => filtersQualificationConfig(aimed(baseURL), env)).not.toThrow();
      expect(env[FILTER_QUALIFY_ENV]).toBe('strict');
    });

    it.each([
      ['an external https site', 'https://staging.example.com'],
      ['another port on the same loopback address', 'http://127.0.0.1:5174'],
      ['localhost, which can resolve to another server', 'http://localhost:5173'],
      ['a path below the started server', `${SERVER}/other-app`],
      ['credentials in front of the started server', 'http://user:secret@127.0.0.1:5173'],
      ['an empty string', ''],
      ['a value that is not a string', 5173],
    ])('refuses a base URL aimed at %s, and sets nothing', (_label, baseURL) => {
      const env: Record<string, string | undefined> = {};
      expect(() => filtersQualificationConfig(aimed(baseURL), env)).toThrow(/not the app this run starts/);
      expect(env[FILTER_QUALIFY_ENV]).toBeUndefined();
    });

    it.each([
      ['no url', { command: 'npm run dev' }],
      ['a list of servers', [{ command: 'npm run dev', url: SERVER }]],
      ['no web server', null],
    ])('refuses a base URL when the web server states %s, because nothing proves what it starts', (_label, server) => {
      const env: Record<string, string | undefined> = {};
      expect(() => filtersQualificationConfig(aimed(SERVER, server), env)).toThrow(/not the app this run starts/);
      expect(env[FILTER_QUALIFY_ENV]).toBeUndefined();
    });

    it('looks at each project too, because a project base URL overrides the top-level one', () => {
      const withProject = (baseURL: unknown) => ({
        ...aimed(SERVER),
        projects: [{ name: 'Google Chrome', use: { channel: 'chrome', baseURL } }],
      });
      expect(() => filtersQualificationConfig(withProject(SERVER), {})).not.toThrow();
      for (const elsewhere of ['https://staging.example.com', 'http://127.0.0.1:5174', 7]) {
        const env: Record<string, string | undefined> = {};
        expect(() => filtersQualificationConfig(withProject(elsewhere), env)).toThrow(/not the app this run starts/);
        expect(env[FILTER_QUALIFY_ENV]).toBeUndefined();
      }
    });

    it('accepts the default-port address without a PLAYWRIGHT_PORT, because the server address is on the configuration', () => {
      expect(() => filtersQualificationConfig(aimed(SERVER), {})).not.toThrow();
    });

    it('does not name the refused value, which may carry credentials', () => {
      expect.assertions(1);
      try {
        filtersQualificationConfig(aimed('http://user:secret@elsewhere.example'), {});
      } catch (error) {
        expect(String(error)).not.toMatch(/secret|elsewhere/);
      }
    });
  });
});

describe('qualificationAppProblem (PEWORK-1469)', () => {
  it.each([
    ['nothing set', {}],
    ['only a port', { PLAYWRIGHT_PORT: '5173' }],
    ['the started server', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173', PLAYWRIGHT_PORT: '5173' }],
    [
      'the started server with a trailing slash',
      { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:41999/', PLAYWRIGHT_PORT: '41999' },
    ],
  ])('lets the run proceed with %s', (_label, env) => {
    expect(qualificationAppProblem(env)).toBeNull();
  });

  it.each([
    ['an external site', { PLAYWRIGHT_BASE_URL: 'https://staging.example.com', PLAYWRIGHT_PORT: '5173' }],
    ['another loopback port', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5174', PLAYWRIGHT_PORT: '5173' }],
    ['localhost', { PLAYWRIGHT_BASE_URL: 'http://localhost:5173', PLAYWRIGHT_PORT: '5173' }],
    ['https on the right port', { PLAYWRIGHT_BASE_URL: 'https://127.0.0.1:5173', PLAYWRIGHT_PORT: '5173' }],
    ['a path', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173/app', PLAYWRIGHT_PORT: '5173' }],
    ['a query string', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173/?x=1', PLAYWRIGHT_PORT: '5173' }],
    ['an empty value', { PLAYWRIGHT_BASE_URL: '', PLAYWRIGHT_PORT: '5173' }],
    ['text that is no URL', { PLAYWRIGHT_BASE_URL: 'not a url', PLAYWRIGHT_PORT: '5173' }],
  ])('refuses a base URL aimed at %s', (_label, env) => {
    expect(qualificationAppProblem(env)).toMatch(/not http:\/\/127\.0\.0\.1:<PLAYWRIGHT_PORT>/);
  });

  it.each([
    ['no port', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173' }],
    ['an empty port', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173', PLAYWRIGHT_PORT: '' }],
    ['a port that is text', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173', PLAYWRIGHT_PORT: '5173x' }],
    ['a port too long to be one', { PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:5173', PLAYWRIGHT_PORT: '517300' }],
  ])('refuses a base URL given with %s, since it cannot name the started server', (_label, env) => {
    expect(qualificationAppProblem(env)).toMatch(/PLAYWRIGHT_PORT that is a port number/);
  });

  it('does not echo the base URL, which may carry credentials', () => {
    const env = { PLAYWRIGHT_BASE_URL: 'http://user:secret@elsewhere.example', PLAYWRIGHT_PORT: '5173' };
    expect(qualificationAppProblem(env)).not.toMatch(/secret|elsewhere/);
  });
});

describe('playwright.filters-gpu.config.ts, the real file', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env[FILTER_QUALIFY_ENV];
    vi.resetModules();
  });

  it('derives from the real shared configuration', async () => {
    vi.stubEnv('CI', '');
    const shared = (await import('../../../../playwright.config.ts')).default;
    const derived = (await import('../../../../playwright.filters-gpu.config.ts')).default;
    expect(derived.globalSetup).toBe(shared.globalSetup);
    expect(derived.webServer).toEqual(shared.webServer);
    expect(derived.forbidOnly).toBe(true);
    expect(derived.retries).toBe(0);
    expect(derived.testMatch).toHaveLength(FILTER_QUALIFICATION_SPECS.length);
    expect(process.env[FILTER_QUALIFY_ENV]).toBe('strict');
  });

  it('refuses to load when the shared configuration was aimed at another app (PEWORK-1469)', async () => {
    vi.stubEnv('CI', '');
    vi.stubEnv('PLAYWRIGHT_PORT', '');
    vi.stubEnv('PLAYWRIGHT_BASE_URL', 'https://staging.example.com');
    await expect(import('../../../../playwright.filters-gpu.config.ts')).rejects.toThrow(/not the app this run starts/);
    expect(process.env[FILTER_QUALIFY_ENV]).toBeUndefined();
  });

  it('refuses another loopback port, and loads when the base URL is the started server (PEWORK-1469)', async () => {
    vi.stubEnv('CI', '');
    vi.stubEnv('PLAYWRIGHT_PORT', '41999');
    vi.stubEnv('PLAYWRIGHT_BASE_URL', 'http://127.0.0.1:41998');
    await expect(import('../../../../playwright.filters-gpu.config.ts')).rejects.toThrow(/not the app this run starts/);

    vi.resetModules();
    vi.stubEnv('PLAYWRIGHT_BASE_URL', 'http://127.0.0.1:41999');
    const derived = (await import('../../../../playwright.filters-gpu.config.ts')).default;
    expect(derived.use?.baseURL).toBe('http://127.0.0.1:41999');
    expect(process.env[FILTER_QUALIFY_ENV]).toBe('strict');
  });
});

// ------------------------------------------------------------------------------------------------
// The JSON report reader. Reports are written by hand in Playwright's JSONReport shape.

const test = (status: string, annotations: unknown[] = []) => ({ status, annotations, results: [] });
const report = (suites: unknown[], stats?: Record<string, number>) => ({
  suites,
  errors: [],
  ...(stats ? { stats } : {}),
});

describe('summarizePlaywrightResults', () => {
  it('counts per spec file, nested describes included, and sums the totals', () => {
    const summary = summarizePlaywrightResults(
      report(
        [
          {
            file: 'b.spec.ts',
            specs: [{ file: 'b.spec.ts', tests: [test('expected'), test('expected')] }],
            suites: [{ specs: [{ tests: [test('flaky')] }] }],
          },
          { file: 'a.spec.ts', specs: [{ tests: [test('skipped'), test('unexpected')] }] },
        ],
        { expected: 2, unexpected: 1, skipped: 1, flaky: 1 }
      )
    );
    expect(summary).toEqual({
      ok: true,
      specs: [
        { file: 'e2e/a.spec.ts', passed: 0, failed: 1, skipped: 1, flaky: 0 },
        { file: 'e2e/b.spec.ts', passed: 2, failed: 0, skipped: 0, flaky: 1 },
      ],
      totals: { passed: 2, failed: 1, skipped: 1, flaky: 1 },
      runErrors: 0,
      probeAnnotations: [],
    });
  });

  it('counts an unknown status as a failure', () => {
    const summary = summarizePlaywrightResults(
      report([{ file: 'a.spec.ts', specs: [{ tests: [test('interrupted')] }] }])
    );
    expect(summary).toMatchObject({ ok: true, totals: { passed: 0, failed: 1 } });
  });

  it('counts top-level errors', () => {
    const summary = summarizePlaywrightResults({ suites: [], errors: [{ message: 'global setup' }] });
    expect(summary).toMatchObject({ ok: true, runErrors: 1, specs: [] });
  });

  it('refuses a report whose stats disagree with its tests', () => {
    const summary = summarizePlaywrightResults(
      report([{ file: 'a.spec.ts', specs: [{ tests: [test('expected')] }] }], {
        expected: 2,
        unexpected: 0,
        skipped: 0,
        flaky: 0,
      })
    );
    expect(summary).toEqual({ ok: false, reason: 'the report stats.expected disagrees with its tests' });
  });

  it('collects the probe annotations once each, from the test and its results', () => {
    const note = { type: FILTER_QUALIFY_PROBE_ANNOTATION, description: '{"x":1}' };
    const summary = summarizePlaywrightResults(
      report([
        {
          file: 'filters-gpu/renderer-probe.qualify.ts',
          specs: [
            {
              tests: [
                {
                  status: 'expected',
                  annotations: [note, { type: 'gl-renderer', description: 'other' }],
                  results: [{ annotations: [note] }],
                },
              ],
            },
          ],
        },
      ])
    );
    expect(summary).toMatchObject({
      ok: true,
      specs: [{ file: 'e2e/filters-gpu/renderer-probe.qualify.ts', passed: 1 }],
      probeAnnotations: ['{"x":1}'],
    });
  });

  it.each([
    ['a non-object', 42, 'the report is not an object'],
    ['no suites', {}, 'the report has no suites array'],
    ['errors not an array', { suites: [], errors: 'x' }, 'the report errors are not an array'],
    ['a top suite with no file', report([{ specs: [] }]), 'a suite has no plain relative file'],
    ['a traversal path', report([{ file: '../x.spec.ts', specs: [] }]), 'a suite has no plain relative file'],
    ['an absolute path', report([{ file: '/x.spec.ts', specs: [] }]), 'a suite has no plain relative file'],
    ['a spec with no tests', report([{ file: 'a.spec.ts', specs: [{}] }]), 'a spec tests field is not an array'],
    [
      'a probe annotation with no text',
      report([
        { file: 'a.spec.ts', specs: [{ tests: [test('expected', [{ type: FILTER_QUALIFY_PROBE_ANNOTATION }])] }] },
      ]),
      'a probe annotation has no bounded text description',
    ],
  ])('refuses %s', (_, value, reason) => {
    expect(summarizePlaywrightResults(value)).toEqual({ ok: false, reason });
  });

  it('refuses a suite nesting bomb without recursing forever', () => {
    let suite: Record<string, unknown> = { specs: [] };
    for (let i = 0; i < 100; i += 1) suite = { specs: [], suites: [suite] };
    expect(summarizePlaywrightResults(report([{ file: 'a.spec.ts', ...suite }]))).toEqual({
      ok: false,
      reason: 'the report nests suites too deeply',
    });
  });

  it('never throws on a hostile getter', () => {
    const hostile = {
      get suites() {
        throw new Error('boom');
      },
    };
    expect(summarizePlaywrightResults(hostile)).toEqual({ ok: false, reason: 'the report could not be read' });
  });

  it('reads text with a bound before parsing', () => {
    expect(summarizePlaywrightResultsText(42)).toEqual({ ok: false, reason: 'the report text is not a string' });
    expect(summarizePlaywrightResultsText('{')).toEqual({ ok: false, reason: 'the report is not JSON' });
    expect(summarizePlaywrightResultsText(' '.repeat(MAX_RESULTS_BYTES + 1))).toEqual({
      ok: false,
      reason: 'the report is too large',
    });
    expect(summarizePlaywrightResultsText(JSON.stringify(report([])))).toMatchObject({ ok: true });
  });
});

describe('repositorySpecPath and machineLabel', () => {
  it('maps a plain report path under e2e/ and refuses anything else', () => {
    expect(repositorySpecPath('a/b.spec.ts')).toBe('e2e/a/b.spec.ts');
    expect(repositorySpecPath('a\\b.spec.ts')).toBe('e2e/a/b.spec.ts');
    for (const bad of ['', '/a', 'C:/a', 'a//b', './a', 'a/../b', 'a b', 7, 'x'.repeat(257)])
      expect(repositorySpecPath(bad)).toBeNull();
  });

  it('accepts only lower-case letters, digits and dashes, 1..40, not starting with a dash', () => {
    for (const good of ['owner-laptop', 'gpu-box-1', 'a', '0', 'x'.repeat(40)]) expect(machineLabel(good)).toBe(good);
    for (const bad of ['', '-a', 'Owner', 'a_b', 'a.b', 'a b', 'x'.repeat(41), 7, null])
      expect(machineLabel(bad)).toBeNull();
  });
});
