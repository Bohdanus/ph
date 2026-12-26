import { PHOTO_STAGE_ENV, PHOTO_SPEC_GLOB, photoStage, PHOTO_SIZES } from '../../global-setup/photo-stage';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaywrightTestConfig } from '@playwright/test';

import {
  LEAK_AUDIT_ENV,
  LEAK_AUDIT_SPEC_GLOB,
  PATCH_PHOTO_POC_ENV,
  PATCH_PHOTO_POC_SPEC_GLOB,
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

async function loadConfig(value: string | undefined, patch?: string): Promise<PlaywrightTestConfig> {
  vi.resetModules();
  vi.stubEnv(LEAK_AUDIT_ENV, value);
  vi.stubEnv(REAL_PHOTO_ENV, undefined);
  vi.stubEnv(PHOTO_STAGE_ENV, undefined);
  vi.stubEnv(PATCH_PHOTO_POC_ENV, patch);
  return (await import('../../../playwright.config.ts')).default;
}

describe('optInSpecIgnores', () => {
  it('omits all optional specs by default', () => {
    expect(optInSpecIgnores({})).toEqual([
      PHOTO_SPEC_GLOB,
      LEAK_AUDIT_SPEC_GLOB,
      REAL_PHOTO_SPEC_GLOB,
      PATCH_PHOTO_POC_SPEC_GLOB,
    ]);
  });

  it('collects only the requested photo stage and rejects unknown values', () => {
    for (const stage of ['poc', 'initial']) {
      expect(optInSpecIgnores({ [PHOTO_STAGE_ENV]: stage })).toEqual([
        LEAK_AUDIT_SPEC_GLOB,
        REAL_PHOTO_SPEC_GLOB,
        PATCH_PHOTO_POC_SPEC_GLOB,
      ]);
    }
    for (const stage of ['0', 'true', 'POC', 'initial ']) {
      expect(() => photoStage(stage)).toThrow(PHOTO_STAGE_ENV);
    }
    expect(PHOTO_SIZES.poc.width * PHOTO_SIZES.poc.height).toBe(12_000_000);
    expect(PHOTO_SIZES.initial.width * PHOTO_SIZES.initial.height).toBe(24_000_000);
    expect(PHOTO_SPEC_GLOB).toBe('**/photo-lifecycle.spec.ts');
    expect(specFiles(join(REPO_ROOT, 'e2e')).filter((f) => f.endsWith('/photo-lifecycle.spec.ts'))).toEqual([
      'e2e/photo-lifecycle.spec.ts',
    ]);
  });

  it('collects the Patch qualification only on an explicit opt-in', async () => {
    expect(PATCH_PHOTO_POC_SPEC_GLOB).toBe('**/patch-photo-poc.spec.ts');
    for (const value of ['', '0', 'true', ' 1']) {
      expect(optInSpecIgnores({ [PATCH_PHOTO_POC_ENV]: value })).toContain(PATCH_PHOTO_POC_SPEC_GLOB);
    }
    const config = await loadConfig(undefined, '1');
    expect(config.testIgnore).not.toContain(PATCH_PHOTO_POC_SPEC_GLOB);
    expect(config.testIgnore).toContain(PHOTO_SPEC_GLOB);
    expect(config.testIgnore).toContain(LEAK_AUDIT_SPEC_GLOB);
    expect(specFiles(join(REPO_ROOT, 'e2e')).filter((f) => f.endsWith('/patch-photo-poc.spec.ts'))).toEqual([
      'e2e/patch-photo-poc.spec.ts',
    ]);
  });

  it('keeps the existing opt-ins independent', () => {
    expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: '1' })).toEqual([
      PHOTO_SPEC_GLOB,
      REAL_PHOTO_SPEC_GLOB,
      PATCH_PHOTO_POC_SPEC_GLOB,
    ]);
    for (const value of ['', '0', 'true', ' 1']) {
      expect(optInSpecIgnores({ [LEAK_AUDIT_ENV]: value })).toContain(LEAK_AUDIT_SPEC_GLOB);
    }
    expect(optInSpecIgnores({ [REAL_PHOTO_ENV]: '/photos/photo.jpg' })).toEqual([
      PHOTO_SPEC_GLOB,
      LEAK_AUDIT_SPEC_GLOB,
      PATCH_PHOTO_POC_SPEC_GLOB,
    ]);
    expect(
      optInSpecIgnores({
        [LEAK_AUDIT_ENV]: '1',
        [REAL_PHOTO_ENV]: '/photos/photo.jpg',
        [PHOTO_STAGE_ENV]: 'poc',
        [PATCH_PHOTO_POC_ENV]: '1',
      })
    ).toEqual([]);
    expect(REAL_PHOTO_ENV).toBe('PH_REAL_PHOTO_PATH');
    expect(LEAK_AUDIT_ENV).toBe('PH_LEAK_AUDIT');
    expect(REAL_PHOTO_SPEC_GLOB).toBe('**/filter-real-photo.spec.ts');
    expect(LEAK_AUDIT_SPEC_GLOB).toBe('**/gpu-harness-leak-audit.spec.ts');
    expect(specFiles(join(REPO_ROOT, 'e2e')).filter((f) => f.endsWith('/filter-real-photo.spec.ts'))).toEqual([
      'e2e/filter-real-photo.spec.ts',
    ]);
    expect(specFiles(join(REPO_ROOT, 'e2e')).filter((f) => f.endsWith('/gpu-harness-leak-audit.spec.ts'))).toEqual([
      'e2e/gpu-harness-leak-audit.spec.ts',
    ]);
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
      PHOTO_SPEC_GLOB,
      `**/${SPEC}`,
      `**/${PHOTO_SPEC}`,
      PATCH_PHOTO_POC_SPEC_GLOB,
    ]);
  });

  it('collects the leak audit when PH_LEAK_AUDIT=1, and then ignores only the unit-test rules and the real-photo spec', async () => {
    const config = await loadConfig('1');
    expect(config.testIgnore).toEqual([
      '**/__tests__/**',
      '**/*.unit.spec.ts',
      '**/*.unit.test.ts',
      PHOTO_SPEC_GLOB,
      `**/${PHOTO_SPEC}`,
      PATCH_PHOTO_POC_SPEC_GLOB,
    ]);
  });

  it('leaves the leak audit out for any other value', async () => {
    for (const value of ['0', 'true', '']) {
      const config = await loadConfig(value);
      expect(config.testIgnore, `PH_LEAK_AUDIT=${JSON.stringify(value)}`).toContain(`**/${SPEC}`);
    }
  });
});

/** A Windows checkout can have CRLF line ends, which the `\n` and `$` below would not match. */
const withLf = (text: string) => text.replaceAll('\r\n', '\n');

/** The focused workflow sets the opt-in on the very step that runs the one named spec under Playwright. */
function expectFocusedStep(text: string): void {
  const workflow = withLf(text);
  expect(workflow).toMatch(/^ {10}PH_LEAK_AUDIT: '1'$/m);
  const start = workflow.indexOf('      - name: Run focused Playwright spec');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = workflow.indexOf('\n      - ', start + 1);
  expect(end).toBeGreaterThan(start);
  const step = workflow.slice(start, end);
  const env = step.match(/^ {8}env:\n((?: {10}.*\n)*)/m)?.[1];
  expect(env).toMatch(/^ {10}PH_LEAK_AUDIT: '1'$/m);
  const run = step.match(/^ {8}run: (.+)$/m)?.[1];
  expect(run).toMatch(/playwright/i);
  expect(run).toContain('--workers=1');
  expect(run).toContain('$E2E_SPEC');
}

describe('who sets PH_LEAK_AUDIT', () => {
  const read = (path: string) => withLf(readFileSync(join(REPO_ROOT, path), 'utf8'));
  const focusedWorkflow = () => read('.github/workflows/focused-e2e.yml');

  it('is set by the npm script that runs the leak audit, which names the spec', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['test:e2e:leak-audit']).toBe(`PH_LEAK_AUDIT=1 node scripts/e2e-run.mjs e2e/${SPEC}`);
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('is set by the focused workflow, which runs one named spec (%s checkout)', (_name, lineEnd) => {
    expectFocusedStep(focusedWorkflow().replaceAll('\n', lineEnd));
  });

  const optIn = "          PH_LEAK_AUDIT: '1'\n";
  it.each<[string, (workflow: string) => string]>([
    ['the opt-in is missing', (w) => w.replace(optIn, '')],
    ['the opt-in moves to another step', (w) => `${w.replace(optIn, '')}      - name: Other\n        env:\n${optIn}`],
    ['the workers change', (w) => w.replaceAll('--workers=1', '--workers=2')],
    ['no spec is named', (w) => w.replaceAll('$E2E_SPEC', 'e2e')],
  ])('the focused workflow check fails when %s', (_name, change) => {
    const workflow = focusedWorkflow();
    const changed = change(workflow);
    expect(changed).not.toBe(workflow);
    expect(() => expectFocusedStep(changed)).toThrow();
  });

  it('is never set by the full CI workflow, so the default shards do not run the audit', () => {
    expect(read('.github/workflows/ci.yml')).not.toContain('PH_LEAK_AUDIT');
    expect(read('.github/workflows/capture-linux-baselines.yml')).not.toContain('PH_LEAK_AUDIT');
  });
});
