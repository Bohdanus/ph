/**
 * The filter GPU qualification run (PEWORK-1029, audit B4): which specs it runs, its Playwright
 * configuration as a pure function of the shared one, and the reader of its JSON report.
 *
 * WHY A SECOND CONFIGURATION. GitHub CI is CPU-only: its WebGL2 is SwiftShader, so a CI "pass" of the
 * filter GPU specs says nothing about a real driver. Qualification is an ON-DEMAND LOCAL run on the
 * owner's laptop (later a GPU box): `npm run qualify:filters:local`. `playwright.filters-gpu.config.ts`
 * is its one-line caller; like `gpu-playwright-config.ts` this function copies the shared configuration
 * (headless default, `forbidOnly`, global setup, dev server, `failOnFlakyTests`) and changes only:
 *  1. `testMatch`: exactly `FILTER_QUALIFICATION_SPECS`, including the renderer probe, whose file name
 *     (`*.qualify.ts`) the default configuration never collects;
 *  2. `retries: 0`, one worker, serial: a pass after a retry is not a qualification;
 *  3. a JSON report at `FILTER_QUALIFICATION_RESULTS`, which the receipt is built from;
 *  4. `PH_FILTER_QUALIFY=strict` in the environment, which the probe reads.
 * No GPU launch flags are added: the run uses whatever GPU the browser picks, and the probe FAILS the
 * run when that renderer is not hardware. Under CI the function throws: CI has no GPU to qualify.
 */

/** The renderer probe: records the WebGL2 renderer and fails the run unless it is hardware. */
export const FILTER_QUALIFICATION_PROBE = 'e2e/filters-gpu/renderer-probe.qualify.ts';

/**
 * The specs a qualification runs (audit B, section 5, item 1, plus the probe). Repository paths, sorted.
 * All seven FILTER_MENU dialogs are covered: Gaussian Blur, Unsharp Mask, High Pass, Median, Dust & Scratches and
 * Surface Blur by the gaussian, sharpen and studio dialog specs, and Reduce Color Fringing by the defringe dialog
 * spec (PEWORK-1039, DF-6).
 */
export const FILTER_QUALIFICATION_SPECS: readonly string[] = Object.freeze(
  [
    'e2e/filter-contract-v2.spec.ts',
    'e2e/filter-defringe-dialog.spec.ts',
    'e2e/filter-gallery-invert.spec.ts',
    'e2e/filter-gaussian-dialog.spec.ts',
    'e2e/filter-gaussian-webgl2.spec.ts',
    'e2e/filter-pixel-cap.spec.ts',
    'e2e/filter-sharpen-dialog.spec.ts',
    'e2e/filter-studio-dialog.spec.ts',
    FILTER_QUALIFICATION_PROBE,
  ].sort()
);

export const FILTER_QUALIFY_ENV = 'PH_FILTER_QUALIFY';
export const FILTER_QUALIFY_STRICT = 'strict';
/** The annotation type under which the probe records its renderer input (JSON in `description`). */
export const FILTER_QUALIFY_PROBE_ANNOTATION = 'ph-filter-qualify-gpu';
/** Where the qualification run's JSON report goes (relative to the repository root; not committed). */
export const FILTER_QUALIFICATION_RESULTS = 'test-results/filter-qualification/results.json';

type ConfigLike = {
  testDir?: string;
  projects?: unknown[];
  reporter?: unknown;
  testMatch?: unknown;
};

/**
 * Whether `env` is a CI environment, for the qualification commands (the config here and
 * `scripts/qualify-filters.mjs`). FAIL-SAFE: any `CI` value other than unset, empty, `0` or `false` counts,
 * a superset of the repository's `isCi` (`scripts/lib/ci-flag.mjs`: `true` or `1`), so a CI that sets
 * `CI=yes` is refused too, and a local `CI=false` is not.
 */
export function isCiEnvironment(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env.CI;
  if (value === undefined) return false;
  return !['', '0', 'false'].includes(value.trim().toLowerCase());
}

/** The configuration of the qualification run, derived from the shared one. Throws under CI or with no projects. */
export function filtersQualificationConfig<T extends ConfigLike>(
  base: T,
  env: Record<string, string | undefined>
): T & {
  testMatch: string[];
  retries: 0;
  workers: 1;
  fullyParallel: false;
  reporter: unknown[];
} {
  if (isCiEnvironment(env)) {
    throw new Error(
      'filter GPU qualification is a local hardware run; CI has no GPU (its WebGL2 is software), so it is refused there'
    );
  }
  if (!Array.isArray(base.projects) || base.projects.length === 0) {
    throw new Error('the shared Playwright configuration has no projects, so there is no browser to qualify');
  }
  if (base.testDir !== './e2e') {
    throw new Error(
      `the shared configuration's testDir is ${String(base.testDir)}, not ./e2e; the spec list assumes it`
    );
  }
  env[FILTER_QUALIFY_ENV] = FILTER_QUALIFY_STRICT;
  return {
    ...base,
    // `**/` + the repository path: Playwright matches globs against absolute paths.
    testMatch: FILTER_QUALIFICATION_SPECS.map((spec) => `**/${spec}`),
    retries: 0,
    workers: 1,
    fullyParallel: false,
    reporter: [['list'], ['html', { open: 'never' }], ['json', { outputFile: FILTER_QUALIFICATION_RESULTS }]],
  };
}

// --------------------------------------------------------------------------------------------------
// Reading the JSON report.

export type SpecTotals = Readonly<{ file: string; passed: number; failed: number; skipped: number; flaky: number }>;
export type RunTotals = Readonly<{ passed: number; failed: number; skipped: number; flaky: number }>;

export type ResultsSummary =
  | Readonly<{
      ok: true;
      specs: readonly SpecTotals[];
      totals: RunTotals;
      /** Top-level errors (global setup, a file that failed to load). Any is a failed run. */
      runErrors: number;
      /** Descriptions of every `FILTER_QUALIFY_PROBE_ANNOTATION` annotation, in report order. */
      probeAnnotations: readonly string[];
    }>
  | Readonly<{ ok: false; reason: string }>;

/** Bounds of a report this reader walks. A qualification report has a few hundred tests. */
export const MAX_RESULTS_BYTES = 64 * 1024 * 1024;
const MAX_SUITE_DEPTH = 32;
const MAX_TESTS = 100_000;
const MAX_ANNOTATION_TEXT = 16 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

/** A report-relative spec file as a repository path, or null when it is not a plain relative path. */
export function repositorySpecPath(file: unknown, testDirPrefix = 'e2e/'): string | null {
  if (typeof file !== 'string' || file === '' || file.length > 256) return null;
  const normalized = file.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  if (normalized.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  if (!/^[A-Za-z0-9._/-]+$/.test(normalized)) return null;
  return `${testDirPrefix}${normalized}`;
}

class SummaryError extends Error {}

/**
 * Per-spec totals from a parsed Playwright JSON report. Fail closed: an unknown test status counts as a
 * failure, a report whose `stats` disagree with its tests is refused, and nothing in it is trusted to be
 * small (depth, test count and annotation text are bounded). Never throws.
 */
export function summarizePlaywrightResults(report: unknown, testDirPrefix = 'e2e/'): ResultsSummary {
  try {
    return summarize(report, testDirPrefix);
  } catch (error) {
    return Object.freeze({
      ok: false,
      reason: error instanceof SummaryError ? error.message : 'the report could not be read',
    });
  }
}

function summarize(report: unknown, testDirPrefix: string): ResultsSummary {
  if (!isRecord(report)) throw new SummaryError('the report is not an object');
  const suites = own(report, 'suites');
  if (!Array.isArray(suites)) throw new SummaryError('the report has no suites array');
  const errors = own(report, 'errors');
  if (errors !== undefined && !Array.isArray(errors)) throw new SummaryError('the report errors are not an array');
  const bySpec = new Map<string, { passed: number; failed: number; skipped: number; flaky: number }>();
  const probeAnnotations: string[] = [];
  let tests = 0;

  const visitSuite = (suite: unknown, depth: number, inheritedFile: string | null) => {
    if (depth > MAX_SUITE_DEPTH) throw new SummaryError('the report nests suites too deeply');
    if (!isRecord(suite)) throw new SummaryError('a suite is not an object');
    const suiteFile = own(suite, 'file');
    const file = suiteFile === undefined ? inheritedFile : repositorySpecPath(suiteFile, testDirPrefix);
    if (file === null) throw new SummaryError('a suite has no plain relative file');
    const specs = own(suite, 'specs') ?? [];
    if (!Array.isArray(specs)) throw new SummaryError('a suite specs field is not an array');
    for (const spec of specs) {
      if (!isRecord(spec)) throw new SummaryError('a spec is not an object');
      const specFileRaw = own(spec, 'file');
      const specFile = specFileRaw === undefined ? file : repositorySpecPath(specFileRaw, testDirPrefix);
      if (specFile === null) throw new SummaryError('a spec has no plain relative file');
      const specTests = own(spec, 'tests');
      if (!Array.isArray(specTests)) throw new SummaryError('a spec tests field is not an array');
      const counts = bySpec.get(specFile) ?? { passed: 0, failed: 0, skipped: 0, flaky: 0 };
      bySpec.set(specFile, counts);
      for (const test of specTests) {
        tests += 1;
        if (tests > MAX_TESTS) throw new SummaryError('the report has too many tests');
        if (!isRecord(test)) throw new SummaryError('a test is not an object');
        const status = own(test, 'status');
        if (status === 'expected') counts.passed += 1;
        else if (status === 'skipped') counts.skipped += 1;
        else if (status === 'flaky') counts.flaky += 1;
        else counts.failed += 1; // `unexpected`, and anything unknown: fail closed.
        collectAnnotations(own(test, 'annotations'));
        const results = own(test, 'results');
        if (Array.isArray(results)) {
          for (const result of results) if (isRecord(result)) collectAnnotations(own(result, 'annotations'));
        }
      }
    }
    const children = own(suite, 'suites') ?? [];
    if (!Array.isArray(children)) throw new SummaryError('a suite suites field is not an array');
    for (const child of children) visitSuite(child, depth + 1, file);
  };

  const seenAnnotations = new Set<string>();
  function collectAnnotations(list: unknown) {
    if (!Array.isArray(list)) return;
    for (const annotation of list) {
      if (!isRecord(annotation) || own(annotation, 'type') !== FILTER_QUALIFY_PROBE_ANNOTATION) continue;
      const description = own(annotation, 'description');
      if (typeof description !== 'string' || description.length > MAX_ANNOTATION_TEXT)
        throw new SummaryError('a probe annotation has no bounded text description');
      // The same annotation appears on the test and on its result; record each distinct one once.
      if (seenAnnotations.has(description)) continue;
      seenAnnotations.add(description);
      probeAnnotations.push(description);
    }
  }

  for (const suite of suites) visitSuite(suite, 0, null);

  const specs = [...bySpec.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, counts]) => Object.freeze({ file, ...counts }));
  const totals = specs.reduce(
    (sum, spec) => ({
      passed: sum.passed + spec.passed,
      failed: sum.failed + spec.failed,
      skipped: sum.skipped + spec.skipped,
      flaky: sum.flaky + spec.flaky,
    }),
    { passed: 0, failed: 0, skipped: 0, flaky: 0 }
  );
  const stats = own(report, 'stats');
  if (stats !== undefined) {
    if (!isRecord(stats)) throw new SummaryError('the report stats are not an object');
    const pairs: Array<[string, number]> = [
      ['expected', totals.passed],
      ['unexpected', totals.failed],
      ['skipped', totals.skipped],
      ['flaky', totals.flaky],
    ];
    for (const [key, counted] of pairs) {
      const stated = own(stats, key);
      if (stated !== counted) throw new SummaryError(`the report stats.${key} disagrees with its tests`);
    }
  }
  return Object.freeze({
    ok: true,
    specs: Object.freeze(specs),
    totals: Object.freeze(totals),
    runErrors: Array.isArray(errors) ? errors.length : 0,
    probeAnnotations: Object.freeze(probeAnnotations),
  });
}

/** Parse a report's text with a stated byte bound first. Never throws. */
export function summarizePlaywrightResultsText(text: unknown, testDirPrefix = 'e2e/'): ResultsSummary {
  if (typeof text !== 'string') return Object.freeze({ ok: false, reason: 'the report text is not a string' });
  // Every UTF-16 unit is at least one UTF-8 byte, so the length is a lower bound of the byte size.
  if (text.length > MAX_RESULTS_BYTES) return Object.freeze({ ok: false, reason: 'the report is too large' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return Object.freeze({ ok: false, reason: 'the report is not JSON' });
  }
  return summarizePlaywrightResults(parsed, testDirPrefix);
}

// --------------------------------------------------------------------------------------------------
// Machine labels (part of the receipt file name).

/** A machine label: lower-case letters, digits and dashes, 1..40, starting with a letter or digit. */
export const MACHINE_LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The label as given, if it is valid; otherwise null. No silent rewriting: a typo must be seen. */
export function machineLabel(value: unknown): string | null {
  return typeof value === 'string' && MACHINE_LABEL_PATTERN.test(value) ? value : null;
}
