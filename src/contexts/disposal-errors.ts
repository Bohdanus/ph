import { pageView } from './open-physical-scope.ts';

/**
 * Complete independent cleanup obligations and surface every failure afterwards. The steps are release callbacks, so they run in a
 * release phase of the page: while one executes no Store of the page admits an owner write, a file takes no custody and an allocating
 * topology command does not begin, however the callback was reached. The phase ends before the failures are thrown, and when a step
 * throws.
 */
export function finishDisposals(steps: Iterable<() => void>): void {
  const failures: unknown[] = [];
  pageView().runRelease(() => {
    for (const step of steps) {
      try {
        step();
      } catch (error) {
        failures.push(error);
      }
    }
  });
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Multiple resource disposals failed');
}
