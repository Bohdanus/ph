import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Node-only project for E2E helper and benchmark support unit tests.
 *
 * The app's root Vitest project uses jsdom and src/test/setup.ts. E2E helpers need Node
 * modules such as fs, sharp and pixelmatch. Benchmark support tests also stub browser globals
 * and inspect file URLs, so they cannot run in the app's jsdom setup.
 *
 * setupFiles is deliberately empty because src/test/setup.ts expects a DOM.
 *
 * The app alias is deliberately absent: these tests exercise E2E and benchmark support code,
 * not app source.
 */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    environment: 'node',
    // No `globals: true`: every unit file imports describe/it/expect from 'vitest'
    // explicitly, and `vitest/globals` is not in tsconfig.e2e.json `types`, so globals
    // would pass under vitest and then fail `npm run tsc` with no explanation.
    // Limit discovery to the Node-only E2E and benchmark support trees. A broad glob would
    // also move tests under src/ into Node, without jsdom or the app setup file.
    include: ['e2e/**/__tests__/**/*.unit.test.ts', 'scripts/e2e-bench/**/__tests__/**/*.unit.test.ts'],
    exclude: [...configDefaults.exclude],
    coverage: {
      provider: 'istanbul',
      reportOnFailure: true,
      include: ['e2e/**/*.ts'],
      // `*.bench.ts` are Playwright benchmark entry points, the same kind of file as a spec: they
      // call `test()` at module scope, so Vitest cannot import them and they can never be covered.
      // The gate's `isSuiteFile` excludes them from the module universe for the same reason.
      exclude: ['e2e/**/*.spec.ts', 'e2e/**/*.test.ts', 'e2e/**/*.bench.ts', 'e2e/**/__tests__/**'],
      reporter: ['text', 'json', 'html'],
      thresholds: {
        perFile: true,
        statements: 50,
        branches: 50,
        functions: 35,
        lines: 50,
      },
      // Separate from the app's ./coverage so the two runs cannot clobber each other.
      reportsDirectory: './coverage-e2e',
      // This include/exclude matches the source-module universe in
      // `helper-coverage.unit.test.ts`: e2e TypeScript modules and fixtures, but no specs,
      // unit tests or test-support files under __tests__.
      // On a complete run, `include` adds matching files that tests did not load, so per-file
      // thresholds can catch an unexecuted module at zero. The independent reachability gate
      // still checks the on-disk TypeScript graph, including type-only imports. Per-file floors
      // sit below the measured minimum (40% functions, 54.55% statements, 55.56% lines and
      // 57.14% branches) but catch a module regressing to zero.
      // `canvas-redraw.ts` is a pure re-export with no executable statements; its presence
      // is enforced by the independent reachability test, not an invented percentage.
    },
  },
});
