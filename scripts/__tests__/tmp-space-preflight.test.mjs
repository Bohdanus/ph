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
    const statfs = spaceByDir({ '/var/x': 5 * GIB, '/tmp': 4096 });
    const result = checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('/tmp');
    expect(result.reason).toContain('MiB free');
  });

  it('skips a directory that cannot be read', () => {
    expect(checkTmpSpace({ statfs: spaceByDir({ '/var/x': GIB }), tmpdir: () => '/var/x', env: {} })).toEqual({
      ok: true,
    });
  });

  describe('which directories it checks', () => {
    const recording = (map) => {
      const asked = [];
      const statfs = (dir) => {
        asked.push(dir);
        return spaceByDir(map)(dir);
      };
      return { asked, statfs };
    };

    it('checks os.tmpdir() and /tmp when TMPDIR is unset, and treats an empty TMPDIR as unset', () => {
      for (const env of [{}, { TMPDIR: '' }]) {
        const { asked, statfs } = recording({ '/var/x': 5 * GIB, '/tmp': 5 * GIB });
        expect(checkTmpSpace({ statfs, tmpdir: () => '/var/x', env })).toEqual({ ok: true });
        expect(asked).toEqual(['/var/x', '/tmp']);
      }
    });

    it('does not look at /tmp once TMPDIR is set: the documented remedy is to point TMPDIR at a real disk', () => {
      const { asked, statfs } = recording({ '/data/tmp': 5 * GIB, '/tmp': 4096 });
      expect(checkTmpSpace({ statfs, tmpdir: () => '/data/tmp', env: { TMPDIR: '/data/tmp' } })).toEqual({ ok: true });
      expect(asked).not.toContain('/tmp');
    });

    it('checks both os.tmpdir() and the TMPDIR directory when they differ, and refuses on either', () => {
      const map = { '/data/a': 5 * GIB, '/data/b': 5 * GIB, '/tmp': 5 * GIB };
      expect(checkTmpSpace({ statfs: spaceByDir(map), tmpdir: () => '/data/a', env: { TMPDIR: '/data/b' } })).toEqual({
        ok: true,
      });
      const lowB = checkTmpSpace({
        statfs: spaceByDir({ ...map, '/data/b': 4096 }),
        tmpdir: () => '/data/a',
        env: { TMPDIR: '/data/b' },
      });
      expect(lowB).toMatchObject({ ok: false });
      expect(lowB.reason).toContain('/data/b');
      const lowA = checkTmpSpace({
        statfs: spaceByDir({ ...map, '/data/a': 4096 }),
        tmpdir: () => '/data/a',
        env: { TMPDIR: '/data/b' },
      });
      expect(lowA.reason).toContain('/data/a');
    });
  });

  describe('a statfs answer it cannot use', () => {
    const stats = (value) => () => value;

    it.each([
      ['no bavail', { bsize: 4096 }],
      ['no bsize', { bavail: 1_000_000 }],
      ['a NaN bavail', { bavail: Number.NaN, bsize: 4096 }],
      ['a text bsize', { bavail: 1_000_000, bsize: 'x' }],
      ['an infinite count', { bavail: Infinity, bsize: 4096 }],
      ['a negative count', { bavail: -1, bsize: 4096 }],
      ['no object at all', undefined],
    ])('fails CLOSED with its own reason for %s', (_label, answer) => {
      const result = checkTmpSpace({ statfs: stats(answer), tmpdir: () => '/var/x', env: {} });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('/var/x');
      expect(result.reason).toContain('could not be determined');
      expect(result.reason).not.toContain('MiB free');
    });

    it('still passes on a real answer from a healthy host, including bigint counts, and a real zero is plain "low"', () => {
      expect(
        checkTmpSpace({ statfs: stats({ bavail: 5n * 1024n ** 3n, bsize: 1n }), tmpdir: () => '/var/x', env: {} })
      ).toEqual({ ok: true });
      const full = checkTmpSpace({ statfs: stats({ bavail: 0, bsize: 4096 }), tmpdir: () => '/var/x', env: {} });
      expect(full.ok).toBe(false);
      expect(full.reason).toContain('0 MiB free');
    });

    it.each([
      ['ENOENT', 'ENOENT'],
      ['EACCES', 'EACCES'],
      ['ENOSYS', 'ENOSYS'],
    ])(
      'never blocks on a statfs ERROR (%s): the preflight is a guard, not a gate on a host that cannot answer',
      (_l, code) => {
        const statfs = () => {
          throw Object.assign(new Error(code), { code });
        };
        expect(checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} })).toEqual({ ok: true });
      }
    );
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
  // No remotes exist here: the delivery state cannot be read, which must never soften a refusal.
  const base = {
    git: () => '.git',
    proof: { load: () => null },
    destinations: () => {
      throw new Error('no remotes in this unit test');
    },
  };

  it('refuses before the lease and any gate when space is low and nothing says the candidate needs no gate', async () => {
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

describe('exact filesystem counts and configured floors', () => {
  const check = (answer, floor = '0') =>
    checkTmpSpace({
      statfs: () => answer,
      tmpdir: () => '/data/tmp',
      env: { TMPDIR: '/data/tmp', [TMP_SPACE_FLOOR_ENV]: floor },
    });

  it.each([
    ['two negatives', { bavail: -500000, bsize: -4096 }],
    ['fractional blocks', { bavail: 500000.5, bsize: 4096 }],
    ['fractional size', { bavail: 500000, bsize: 4096.5 }],
    ['numeric string', { bavail: '500000', bsize: 4096 }],
    ['null count', { bavail: null, bsize: 4096 }],
    ['boolean count', { bavail: true, bsize: 4096 }],
    ['zero block size', { bavail: 500000, bsize: 0 }],
    ['negative bigint size', { bavail: 1n, bsize: -1n }],
    ['unsafe number', { bavail: Number.MAX_SAFE_INTEGER + 1, bsize: 1 }],
    ['infinite size', { bavail: 1, bsize: Infinity }],
    ['missing count', { bsize: 4096 }],
  ])('refuses %s even with a zero floor', (_label, answer) => {
    expect(check(answer)).toMatchObject({ ok: false, reason: expect.stringContaining('could not be determined') });
  });

  it('compares exact byte products at and just below the floor', () => {
    const floor = String(Number.MAX_SAFE_INTEGER);
    expect(check({ bavail: 9007199254740991n, bsize: 1n }, floor)).toEqual({ ok: true });
    expect(check({ bavail: 9007199254740990n, bsize: 1n }, floor)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('below'),
    });
    expect(check({ bavail: 2n ** 80n, bsize: 4096n }, floor)).toEqual({ ok: true });
    expect(check({ bavail: 0n, bsize: 4096 }, '0')).toEqual({ ok: true });
  });

  it('rejects floors outside the exact safe integer range and preserves defaults and zero', () => {
    expect(resolveFloor({})).toBe(TMP_SPACE_FLOOR_BYTES);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '' })).toBe(TMP_SPACE_FLOOR_BYTES);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '0' })).toBe(0);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: String(Number.MAX_SAFE_INTEGER) })).toBe(Number.MAX_SAFE_INTEGER);
    for (const floor of ['9007199254740992', '9007199254740993', '9'.repeat(309), '-1', '1.5', '1e3']) {
      expect(() => resolveFloor({ [TMP_SPACE_FLOOR_ENV]: floor })).toThrow(/non-negative integer/);
    }
  });
});
