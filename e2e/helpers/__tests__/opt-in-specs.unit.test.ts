import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaywrightTestConfig } from '@playwright/test';

import {
  LEAK_AUDIT_ENV,
  LEAK_AUDIT_SPEC_GLOB,
  REAL_PHOTO_ENV,
  REAL_PHOTO_SPEC_GLOB,
  optInSpecIgnores,
} from '../../global-setup/opt-in-specs';

/**
 * The leak audit is collected only when `PH_LEAK_AUDIT=1`. What is pinned here is the whole chain a person or a
 * CI job relies on: the pure rule, the real `playwright.config.ts` that applies it, the npm script and the
 * focused workflow that set the variable, and the full CI workflow that must not.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SPEC = 'gpu-harness-leak-audit.spec.ts';
const PHOTO_SPEC = 'filter-real-photo.spec.ts';

/** Every `.spec.ts` under `e2e/`, repo-relative, always with `/` separators (the Windows runner joins with `\`). */
function specFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return specFiles(path);
    return entry.isFile() && entry.name.endsWith('.spec.ts')
      ? [path.slice(REPO_ROOT.length).replaceAll('\\', '/')]
      : [];
  });
}

async function loadConfig(value: string | undefined): Promise<PlaywrightTestConfig> {
  vi.resetModules();
  vi.stubEnv(LEAK_AUDIT_ENV, value);
  vi.stubEnv(REAL_PHOTO_ENV, undefined);
  return (await import('../../../playwright.config.ts')).default;
}

describe('optInSpecIgnores', () => {
  it('ignores the leak audit unless the variable is exactly 1', () => {
    expect(optInSpecIgnores({})).toEqual([LEAK_AUDIT_SPEC_GLOB, REAL_PHOTO_SPEC_GLOB]);
    expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: undefined })).toEqual([LEAK_AUDIT_SPEC_GLOB, REAL_PHOTO_SPEC_GLOB]);
    for (const value of ['', '0', 'true', 'yes', ' 1', '1 ', '2']) {
      expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: value }), `PH_LEAK_AUDIT=${JSON.stringify(value)}`).toEqual([
        LEAK_AUDIT_SPEC_GLOB,
        REAL_PHOTO_SPEC_GLOB,
      ]);
    }
    expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: '1' })).toEqual([REAL_PHOTO_SPEC_GLOB]);
  });

  it('collects the real-photo spec for any non-empty PH_REAL_PHOTO_PATH, and only that', () => {
    expect(REAL_PHOTO_ENV).toBe('PH_REAL_PHOTO_PATH');
    expect(optInSpecIgnores({ [REAL_PHOTO_ENV]: '' })).toContain(REAL_PHOTO_SPEC_GLOB);
    expect(optInSpecIgnores({ [REAL_PHOTO_ENV]: undefined })).toContain(REAL_PHOTO_SPEC_GLOB);
    expect(optInSpecIgnores({ [REAL_PHOTO_ENV]: '/photos/khwa-ttu.jpg' })).toEqual([LEAK_AUDIT_SPEC_GLOB]);
    expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: '1', [REAL_PHOTO_ENV]: '/photos/khwa-ttu.jpg' })).toEqual([]);
  });

  it('names the real-photo spec by one exact file name, and that file is the only spec with that name', () => {
    expect(REAL_PHOTO_SPEC_GLOB).toBe(`**/${PHOTO_SPEC}`);
    const withThatName = specFiles(join(REPO_ROOT, 'e2e')).filter((file) => file.endsWith(`/${PHOTO_SPEC}`));
    expect(withThatName).toEqual([`e2e/${PHOTO_SPEC}`]);
  });

  it('names the variable PH_LEAK_AUDIT', () => {
    expect(LEAK_AUDIT_ENV).toBe('PH_LEAK_AUDIT');
  });

  it('is a glob of one exact file name, and that file is the only spec with that name', () => {
    expect(LEAK_AUDIT_SPEC_GLOB).toBe(`**/${SPEC}`);
    expect(existsSync(join(REPO_ROOT, 'e2e', SPEC))).toBe(true);
    const withThatName = specFiles(join(REPO_ROOT, 'e2e')).filter((file) => file.endsWith(`/${SPEC}`));
    expect(withThatName).toEqual([`e2e/${SPEC}`]);
  });
});

describe('playwright.config.ts', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the leak audit out of a default run and keeps the three unit-test rules', async () => {
    const config = await loadConfig(undefined);
    expect(config.testIgnore).toEqual([
      '**/__tests__/**',
      '**/*.unit.spec.ts',
      '**/*.unit.test.ts',
      `**/${SPEC}`,
      `**/${PHOTO_SPEC}`,
    ]);
  });

  it('collects the leak audit when PH_LEAK_AUDIT=1, and then ignores only the unit-test rules and the real-photo spec', async () => {
    const config = await loadConfig('1');
    expect(config.testIgnore).toEqual([
      '**/__tests__/**',
      '**/*.unit.spec.ts',
      '**/*.unit.test.ts',
      `**/${PHOTO_SPEC}`,
    ]);
  });

  it('leaves the leak audit out for any other value', async () => {
    for (const value of ['0', 'true', '']) {
      const config = await loadConfig(value);
      expect(config.testIgnore, `PH_LEAK_AUDIT=${JSON.stringify(value)}`).toContain(`**/${SPEC}`);
    }
  });
});

describe('who sets PH_LEAK_AUDIT', () => {
  const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');

  it('is set by the npm script that runs the leak audit, which names the spec', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['test:e2e:leak-audit']).toBe(`PH_LEAK_AUDIT=1 node scripts/e2e-run.mjs e2e/${SPEC}`);
  });

  it('is set by the focused workflow, which runs one named spec', () => {
    const workflow = read('.github/workflows/focused-e2e.yml');
    expect(workflow).toMatch(/^ {10}PH_LEAK_AUDIT: '1'$/m);
    // On the run step that names the spec, not somewhere unrelated.
    const step = workflow.slice(workflow.indexOf('- name: Run focused Playwright spec'));
    expect(step.indexOf("PH_LEAK_AUDIT: '1'")).toBeGreaterThan(-1);
    expect(step.indexOf("PH_LEAK_AUDIT: '1'")).toBeLessThan(step.indexOf('npx playwright test --workers=1'));
  });

  it('is never set by the full CI workflow, so the default shards do not run the audit', () => {
    expect(read('.github/workflows/ci.yml')).not.toContain('PH_LEAK_AUDIT');
    expect(read('.github/workflows/capture-linux-baselines.yml')).not.toContain('PH_LEAK_AUDIT');
  });
});
