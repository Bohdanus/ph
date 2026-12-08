import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { assertPinnedProjectExecutables, pinPlaywrightBrowserConfig } from '../pin-playwright-browser-config.mjs';

vi.setConfig({ testTimeout: 15_000 });

const legacyConfig = (newline = '\n', projectNames = ['Google Chrome', 'Google Chrome HiDPI']) => {
  const projects = projectNames.flatMap((name) => [
    '    {',
    `      name: '${name}',`,
    '      use: {',
    "        channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',",
    '      },',
    '    },',
  ]);

  return [
    'const testBaseUrl = configuredBaseUrl ?? baseUrl;',
    'export default defineConfig({',
    '  projects: [',
    ...projects,
    '  ],',
    '});',
    '',
  ].join(newline);
};

describe('pinPlaywrightBrowserConfig', () => {
  it('pins both legacy Chrome projects and preserves CRLF source formatting', () => {
    const pinned = pinPlaywrightBrowserConfig(legacyConfig('\r\n'));

    expect(pinned).toContain('const pinnedChromePath = process.env.PLAYWRIGHT_CHROME_PATH;');
    expect(pinned.match(/^\s*\.\.\.browserSelection,/gm)).toHaveLength(2);
    expect(pinned).not.toContain("channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome'");
    expect(pinned.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('pins the supported single Google Chrome project layout', () => {
    const pinned = pinPlaywrightBrowserConfig(legacyConfig('\n', ['Google Chrome']));

    expect(pinned.match(/^\s*\.\.\.browserSelection,/gm)).toHaveLength(1);
    expect(pinned).not.toContain("channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome'");
  });

  it('leaves an already pinned source config unchanged', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const source = readFileSync(path.join(root, 'playwright.config.ts'), 'utf8');

    expect(pinPlaywrightBrowserConfig(source)).toBe(source);
  });

  it('fails closed when the source config does not have the expected two Chrome projects', () => {
    const unsupported = legacyConfig().replace("      channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',\n", '');

    expect(() => pinPlaywrightBrowserConfig(unsupported)).toThrow(/refusing to run unpinned/);
  });

  it('rejects a declaration-only override that does not select the pinned executable', () => {
    const pinned = pinPlaywrightBrowserConfig(legacyConfig());
    const malformed = pinned.replace(
      '    ? { launchOptions: { executablePath: pinnedChromePath } }',
      "    ? { channel: configuredChannel ?? 'chrome' }"
    );

    expect(() => pinPlaywrightBrowserConfig(malformed)).toThrow(/partial or unsupported pinned-browser override/);
  });

  it('rejects project launch options that would override the pinned executable path', () => {
    const pinned = pinPlaywrightBrowserConfig(legacyConfig());
    const overridden = pinned.replace(
      '        ...browserSelection,\n      },',
      "        ...browserSelection,\n        launchOptions: { args: ['--custom-browser-arg'] },\n      },"
    );

    expect(overridden).not.toBe(pinned);
    expect(() => pinPlaywrightBrowserConfig(overridden)).toThrow(/partial or unsupported pinned-browser override/);
  });

  it('rejects a browser-selection spread outside the project use object', () => {
    const pinned = pinPlaywrightBrowserConfig(legacyConfig());
    const moved = pinned.replace(
      '        ...browserSelection,\n      },\n    },',
      '      },\n      metadata: {\n        ...browserSelection,\n      },\n    },'
    );

    expect(moved).not.toBe(pinned);
    expect(() => pinPlaywrightBrowserConfig(moved)).toThrow(/partial or unsupported pinned-browser override/);
  });

  it('fails closed when an additional non-Chrome project could run unpinned', () => {
    const unsupported = legacyConfig('\n', ['Google Chrome', 'Google Chrome HiDPI', 'Chromium']);

    expect(() => pinPlaywrightBrowserConfig(unsupported)).toThrow(/Unsupported Playwright project/);
  });

  it('requires every resolved Playwright project to use the exact pinned executable', () => {
    const expectedPath = path.resolve('chrome-for-testing');
    const projects = [
      { project: { name: 'Google Chrome', use: { launchOptions: { executablePath: expectedPath } } } },
      { project: { name: 'Google Chrome HiDPI', use: { launchOptions: { executablePath: expectedPath } } } },
    ];

    expect(() => assertPinnedProjectExecutables(projects, expectedPath)).not.toThrow();
    expect(() => assertPinnedProjectExecutables(projects, '')).toThrow(/absolute path/);
    expect(() =>
      assertPinnedProjectExecutables(
        [...projects, { project: { name: 'Extra', use: { launchOptions: { executablePath: 'other-chrome' } } } }],
        expectedPath
      )
    ).toThrow(/Extra.*pinned Chrome executable/);
  });

  it('restores an older source config exactly after the workflow apply/restore commands', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const temporaryRoot = path.resolve(tmpdir());
    const directory = mkdtempSync(path.join(temporaryRoot, 'pinned-playwright-config-'));
    const configPath = path.join(directory, 'playwright.config.ts');
    const symlinkTargetPath = path.join(directory, 'symlink-target.txt');
    const runnerTemp = path.join(directory, 'runner-temp');
    mkdirSync(runnerTemp);
    writeFileSync(configPath, legacyConfig('\r\n'), 'utf8');
    writeFileSync(symlinkTargetPath, 'symlink target must remain untouched', 'utf8');
    const original = readFileSync(configPath);
    const environment = {
      ...process.env,
      PLAYWRIGHT_CONFIG_FILE: configPath,
      RUNNER_TEMP: runnerTemp,
    };
    const cli = path.join(root, 'scripts/pin-playwright-browser-config.mjs');

    try {
      const apply = spawnSync(process.execPath, [cli, 'apply'], { cwd: root, env: environment, encoding: 'utf8' });
      expect(apply.status, apply.stderr).toBe(0);
      expect(readFileSync(configPath, 'utf8')).toContain(
        'const pinnedChromePath = process.env.PLAYWRIGHT_CHROME_PATH;'
      );

      rmSync(configPath);
      let replacedWithSymlink = false;
      try {
        symlinkSync(symlinkTargetPath, configPath, 'file');
        replacedWithSymlink = true;
      } catch (error) {
        if (!['EACCES', 'EINVAL', 'ENOTSUP', 'EPERM', 'UNKNOWN'].includes(error.code)) throw error;
        writeFileSync(configPath, 'mutated regular config entry', 'utf8');
      }

      const restore = spawnSync(process.execPath, [cli, 'restore'], { cwd: root, env: environment, encoding: 'utf8' });
      expect(restore.status, restore.stderr).toBe(0);
      expect(readFileSync(configPath)).toEqual(original);
      expect(lstatSync(configPath).isSymbolicLink()).toBe(false);
      if (replacedWithSymlink) {
        expect(readFileSync(symlinkTargetPath, 'utf8')).toBe('symlink target must remain untouched');
      }
    } finally {
      const relativeDirectory = path.relative(temporaryRoot, path.resolve(directory));
      if (relativeDirectory === '' || relativeDirectory === '..' || relativeDirectory.startsWith(`..${path.sep}`)) {
        throw new Error('Temporary test directory escaped the OS temp root');
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the trusted browser patcher as CI stages it', () => {
  // CI sparse-checks out ONLY this file from the trusted workflow ref and copies it alone into
  // $RUNNER_TEMP (ci.yml, focused-e2e.yml, capture-linux-baselines.yml,
  // capture-platform-export-baselines.yml). A relative import there fails with
  // ERR_MODULE_NOT_FOUND before Playwright starts, so the file must depend on node: built-ins only.
  const source = path.join(import.meta.dirname, '..', 'pin-playwright-browser-config.mjs');

  it('imports nothing but node: built-ins', () => {
    const specifiers = [
      ...readFileSync(source, 'utf8').matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier.startsWith('node:'))).toEqual([]);
  });

  it('runs when copied alone into an otherwise empty directory', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ph-trusted-patcher-'));
    try {
      const staged = path.join(directory, 'pin-playwright-browser-config.mjs');
      writeFileSync(staged, readFileSync(source));
      const result = spawnSync(process.execPath, [staged, 'not-a-mode'], { cwd: directory, encoding: 'utf8' });
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
      expect(result.stderr).toContain('Usage: node pin-playwright-browser-config.mjs <apply|restore|verify>');
      expect(result.status).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
