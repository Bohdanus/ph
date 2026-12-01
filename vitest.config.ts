import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    environment: 'jsdom',
    pool: 'vmThreads',
    // Hosted runners have limited CPU; avoid oversubscribing CPU-heavy test workers.
    maxWorkers: process.env.CI === 'true' ? 2 : 4,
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
        'src/tools/descriptions/types.ts',
        'src/tools/text.ts',
        'src/util/type-utils.ts',
        'src/util/text.ts',
        'src/components/**/types.ts',
        'src/components/**/icons/*.tsx',
        'src/main.tsx',
        'src/tools/descriptions/index.ts',
      ],
      thresholds: {
        lines: 30,
        functions: 30,
        branches: 30,
        statements: 30,
        perFile: true,
        global: {
          lines: 0,
          functions: 0,
          branches: 0,
          statements: 0,
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
});
