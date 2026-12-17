import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';
import { totalmem } from 'node:os';
import { isCi } from './scripts/lib/ci-flag.mjs';
import { resolveVitestMaxWorkers } from './scripts/lib/vitest-worker-policy.mjs';
import { toolCachePaths } from './scripts/lib/tool-cache.mjs';

const LOW_MEMORY_WORKER_LIMIT = 8 * 1024 ** 3;
const hostMemoryBytes = totalmem();
// Caches live in this checkout, never in a `node_modules` that a symlink may share with another worktree.
const toolCache = toolCachePaths(import.meta.dirname);
const constrainedWorkerHost =
  isCi(process.env) || process.platform === 'win32' || hostMemoryBytes <= LOW_MEMORY_WORKER_LIMIT;
export default defineConfig({
  // Vitest keeps its results cache under this, in `vitest/`.
  cacheDir: toolCache.vite,
  // A task worktree commonly shares the main checkout's `node_modules` through a symlink. Vite refuses to serve files (the
  // `?url` wasm imports of the AVIF codec) that resolve outside the worktree root, so every spec importing them failed to
  // load there. Mirror vite.config.ts: allow this root and the shared checkout's `node_modules` (.kilo/worktrees/<name>/ -> root).
  server: {
    fs: {
      allow: [path.resolve(import.meta.dirname), path.resolve(import.meta.dirname, '..', '..', '..', 'node_modules')],
    },
  },
  test: {
    fsModuleCachePath: toolCache.vitestModules,
    environment: 'jsdom',
    // A wide run (more than a couple of dozen spec files, so every unfiltered run) must go through the suite queue.
    globalSetup: ['./scripts/vitest-suite-guard.mjs'],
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
