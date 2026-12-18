import { describe, expect, it } from 'vitest';
import config from '../../../vitest.e2e.config';

/**
 * The Istanbul report counts every file matching `coverage.include` that is not excluded, at zero
 * if no test loaded it, and `thresholds.perFile` then fails the CI coverage step for it. The
 * reachability gate in `helper-coverage.unit.test.ts` decides which files are runner entry points
 * (specs, unit tests and benchmarks) and leaves them out of its module universe; this checks that
 * the coverage report leaves out the same kinds of file, so the two cannot drift apart.
 */
const coverage = config.test!.coverage!;

describe('the e2e coverage universe', () => {
  it('covers the TypeScript files under e2e/', () => {
    expect(coverage.include).toEqual(['e2e/**/*.ts']);
  });

  it.each(['.spec.ts', '.test.ts', '.bench.ts', '.qualify.ts'])(
    'leaves out %s files, which are runner entry points',
    (suffix) => {
      expect(coverage.exclude).toContain(`e2e/**/*${suffix}`);
    }
  );

  it('leaves out the test-support directory and nothing else', () => {
    expect([...coverage.exclude!].sort()).toEqual([
      'e2e/**/*.bench.ts',
      'e2e/**/*.qualify.ts',
      'e2e/**/*.spec.ts',
      'e2e/**/*.test.ts',
      'e2e/**/__tests__/**',
    ]);
  });

  it('keeps the per-file floors the CI step enforces', () => {
    expect(coverage.thresholds).toMatchObject({
      perFile: true,
      statements: 50,
      branches: 50,
      functions: 35,
      lines: 50,
    });
  });
});
