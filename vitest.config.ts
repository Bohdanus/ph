import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';
import { totalmem } from 'node:os';
import { isCi } from './scripts/lib/ci-flag.mjs';
import { resolveVitestMaxWorkers } from './scripts/lib/vitest-worker-policy.mjs';

const LOW_MEMORY_WORKER_LIMIT = 8 * 1024 ** 3;
const hostMemoryBytes = totalmem();
const constrainedWorkerHost =
  isCi(process.env) || process.platform === 'win32' || hostMemoryBytes <= LOW_MEMORY_WORKER_LIMIT;
export default defineConfig({
  test: {
    environment: 'jsdom',
    pool: 'vmThreads',
    // Keep CI and constrained-host limits while preserving explicit worker overrides.
    maxWorkers: resolveVitestMaxWorkers({
      memoryBytes: constrainedWorkerHost ? LOW_MEMORY_WORKER_LIMIT : hostMemoryBytes,
    }),
    isolate: true,
    // The 5 s default is too tight for the CPU-heavy suites (tile codec, smudge, dodge/burn,
    // large-raster transforms, exhaustive selection masks): some take 4+ s when idle and time out
    // under the load of several agents, which failed the full pre-push gate on docs-only changes.
    // A 30 s ceiling still catches a hang. Per-file `vi.setConfig({ testTimeout })` overrides still
    // apply (suite-budgets.test.mjs checks them); speed-critical cases assert their own timings.
    testTimeout: 30_000,
    // Vitest 5 changed the `clearMocks` default to `true`; this suite already depends on that
    // behaviour, so it is stated here rather than inherited from an unstated version, and it
    // survives a major bump that flips the default back.
    clearMocks: true,
    // The default discovery also sees Playwright specs under e2e/. Keep them out of the app
    // jsdom project. The dedicated Node project runs E2E helper and benchmark support unit
    // tests; Playwright specs remain with the Playwright runner.
    exclude: [...configDefaults.exclude, '**/.kilo/**', 'e2e/**', 'scripts/e2e-bench/**'],
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    coverage: {
      provider: 'v8',
      // Keep partial coverage output available when an assertion fails so CI can
      // upload diagnostic evidence from the same run.
      reportOnFailure: true,
      // Include every app module, not only modules imported by the unit tests.
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      reporter: ['text', 'lcov'],
      reportsDirectory: './coverage',
      // `e2e/**` is listed so app coverage stays a measure of `src/`. The e2e helper
      // modules have their own coverage report from `vitest.e2e.config.ts`.
      exclude: [
        'node_modules/',
        'src/**/*.{test,spec}.{ts,tsx}',
        'src/**/__tests__/**',
        'src/**/fixtures/**',
        'src/test/**',
        'src/**/*.d.ts',
        'e2e/**',
      ],
      thresholds: {
        lines: 90,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
});
