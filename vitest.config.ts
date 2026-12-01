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
    // Keep the WSL push-gate limit while preserving explicit overrides in the shared policy.
    maxWorkers: resolveVitestMaxWorkers({
      memoryBytes: constrainedWorkerHost ? LOW_MEMORY_WORKER_LIMIT : hostMemoryBytes,
    }),
    isolate: true,
    // Vitest 5 changed the `clearMocks` default to `true`; this suite already depends on that
    // behaviour, so it is stated here rather than inherited from an unstated version, and it
    // survives a major bump that flips the default back.
    clearMocks: true,
    // `include` is left at the Vitest default (`**/*.{test,spec}.?(c|m)[jt]s?(x)`),
    // which also matches the Playwright specs under `e2e/`. Without this exclusion
    // `npm test` would load the browser-driven specs under `e2e/` into jsdom. The e2e helper unit
    // tests have the same problem for a different reason: they need Node's `fs`
    // and `sharp`, not a DOM. Both are run by their own project:
    // `vitest.e2e.config.ts`, driven by `npm run test:e2e:unit`.
    exclude: [...configDefaults.exclude, '**/.kilo/**', 'e2e/**'],
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      reportOnFailure: true,
      // Include unloaded app files so an unimported module is visible at zero. The e2e
      // helper modules have a separate report from `vitest.e2e.config.ts`.
      exclude: [
        'node_modules/',
        'src/**/*.d.ts',
        'src/**/*.{test,spec}.{ts,tsx}',
        'src/**/__tests__/**',
        'src/**/fixtures/**',
        'src/test/setup.ts',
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
