import { describe, expect, it } from 'vitest';

import {
  checkTmpSpace,
  resolveFloor,
  TMP_SPACE_EXIT_CODE,
  TMP_SPACE_FLOOR_BYTES,
  TMP_SPACE_FLOOR_ENV,
} from '../lib/tmp-space-preflight.mjs';
import { exitCodeFor, OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain } from '../publish-main.mjs';

const GIB = 1024 ** 3;
const stats = (bytes) => ({ bavail: bytes / 4096, bsize: 4096 });
const spaceByDir = (map) => (dir) => {
  if (!(dir in map)) throw new Error('ENOENT');
  return stats(map[dir]);
};

describe('checkTmpSpace', () => {
  it('passes when both directories have at least the floor', () => {
    const statfs = spaceByDir({ '/var/x': GIB, '/tmp': 5 * GIB });
    expect(checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} })).toEqual({ ok: true });
  });

  it('refuses when os.tmpdir() is below the floor', () => {
    const statfs = spaceByDir({ '/var/x': GIB - 4096, '/tmp': 5 * GIB });
    const result = checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('/var/x');
  });

  it('refuses when only /tmp is below the floor', () => {
    const statfs = spaceByDir({ '/var/x': 5 * GIB, '/tmp': 1024 });
    const result = checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('/tmp');
  });

  it('skips a directory that cannot be read', () => {
    expect(checkTmpSpace({ statfs: spaceByDir({ '/var/x': GIB }), tmpdir: () => '/var/x', env: {} })).toEqual({
      ok: true,
    });
  });

  it('honours the explicit env override and rejects a malformed one', () => {
    const statfs = spaceByDir({ '/tmp': 1024 * 1024 });
    const env = { [TMP_SPACE_FLOOR_ENV]: '1024' };
    expect(checkTmpSpace({ statfs, tmpdir: () => '/tmp', env })).toEqual({ ok: true });
    expect(() => resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '1GB' })).toThrow(/non-negative integer/);
    expect(resolveFloor({})).toBe(TMP_SPACE_FLOOR_BYTES);
  });

  it('has an exit code distinct from the outcome table', () => {
    const used = new Set(
      Object.values(OUTCOME)
        .filter((outcome) => outcome !== OUTCOME.TMP_SPACE_LOW)
        .map(exitCodeFor)
    );
    expect(used.has(TMP_SPACE_EXIT_CODE)).toBe(false);
    expect(exitCodeFor(OUTCOME.TMP_SPACE_LOW)).toBe(TMP_SPACE_EXIT_CODE);
  });
});

describe('publishMain wiring', () => {
  const sha = 'a'.repeat(40);
  const leaseSpy = () => {
    const calls = [];
    return {
      calls,
      guard: { lease: async () => (calls.push('lease'), { ok: false, reason: 'busy' }), waitForCi: async () => ({}) },
    };
  };
  const base = { git: () => '.git', proof: {} };

  it('refuses before the lease and any gate when space is low', async () => {
    const { calls, guard } = leaseSpy();
    const gate = () => {
      throw new Error('gate must not run');
    };
    const result = await publishMain(sha, {
      dependencies: { ...base, guard, gate, tmpSpace: () => ({ ok: false, reason: 'low' }) },
    });
    expect(result.outcome).toBe(OUTCOME.TMP_SPACE_LOW);
    expect(exitCodeFor(result.outcome)).toBe(TMP_SPACE_EXIT_CODE);
    expect(calls).toEqual([]);
  });

  it('proceeds to the lease when space is fine', async () => {
    const { calls, guard } = leaseSpy();
    const result = await publishMain(sha, { dependencies: { ...base, guard, tmpSpace: () => ({ ok: true }) } });
    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(calls).toEqual(['lease']);
  });
});
