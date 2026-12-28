import { describe, expect, it } from 'vitest';
import { pushGateEnvironment, resolveVitestMaxWorkers, slotlessVitestWorkers } from '../lib/vitest-worker-policy.mjs';

describe('Vitest worker policy', () => {
  it('limits CI, Windows, and low-memory hosts while keeping larger hosts at four workers', () => {
    expect(resolveVitestMaxWorkers({ env: {}, platform: 'win32' })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: { CI: 'true' }, platform: 'linux' })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: { CI: '1' }, platform: 'linux' })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: { CI: 'yes' }, platform: 'linux' })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: { CI: 'TRUE' }, platform: 'linux' })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: { CI: 'false' }, platform: 'linux', memoryBytes: 8 * 1024 ** 3 + 1 })).toBe(
      4
    );
    expect(resolveVitestMaxWorkers({ env: { CI: '  ' }, platform: 'linux', memoryBytes: 8 * 1024 ** 3 + 1 })).toBe(4);
    expect(resolveVitestMaxWorkers({ env: {}, platform: 'linux', memoryBytes: 8 * 1024 ** 3 })).toBe(2);
    expect(resolveVitestMaxWorkers({ env: {}, platform: 'linux', memoryBytes: 8 * 1024 ** 3 + 1 })).toBe(4);
  });

  it('honors a valid explicit worker override', () => {
    expect(resolveVitestMaxWorkers({ env: { VITEST_MAX_WORKERS: '1' }, platform: 'win32' })).toBe(1);
    expect(resolveVitestMaxWorkers({ env: { VITEST_MAX_WORKERS: '3' }, platform: 'linux' })).toBe(3);
    for (const value of ['abc', '', '0', '-1', '2.5']) {
      expect(resolveVitestMaxWorkers({ env: { VITEST_MAX_WORKERS: value }, platform: 'win32' })).toBe(2);
    }
  });

  it('caps a run that holds no slot at two workers, one on Windows, and accepts a lower value', () => {
    for (const [asked, posix, windows] of [
      [undefined, 2, 1],
      ['10', 2, 1],
      ['2', 2, 1],
      ['1', 1, 1],
      ['0', 2, 1],
      ['half', 2, 1],
    ]) {
      const env = asked === undefined ? {} : { VITEST_MAX_WORKERS: asked };
      expect(slotlessVitestWorkers({ env, platform: 'darwin' }), asked).toBe(posix);
      expect(slotlessVitestWorkers({ env, platform: 'linux' }), asked).toBe(posix);
      expect(slotlessVitestWorkers({ env, platform: 'win32' }), asked).toBe(windows);
    }
  });

  it('sets one worker only for a local Windows push gate', () => {
    expect(pushGateEnvironment({ env: { PATH: 'path' }, platform: 'win32' })).toEqual({
      PATH: 'path',
      VITEST_MAX_WORKERS: '1',
    });
    expect(pushGateEnvironment({ env: { CI: 'true', PATH: 'path' }, platform: 'win32' })).toEqual({
      CI: 'true',
      PATH: 'path',
    });
    expect(pushGateEnvironment({ env: { CI: '1' }, platform: 'win32' })).toEqual({ CI: '1' });
    expect(pushGateEnvironment({ env: { VITEST_MAX_WORKERS: '' }, platform: 'win32' })).toEqual({
      VITEST_MAX_WORKERS: '1',
    });
    expect(pushGateEnvironment({ env: { CI: 'false' }, platform: 'win32' })).toEqual({
      CI: 'false',
      VITEST_MAX_WORKERS: '1',
    });
    expect(pushGateEnvironment({ env: { PATH: 'path' }, platform: 'linux' })).toEqual({ PATH: 'path' });
  });

  it('preserves an explicit push-gate worker override', () => {
    expect(pushGateEnvironment({ env: { VITEST_MAX_WORKERS: '2' }, platform: 'win32' })).toEqual({
      VITEST_MAX_WORKERS: '2',
    });
  });
});
