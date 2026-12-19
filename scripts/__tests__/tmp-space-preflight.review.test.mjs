/**
 * PROPOSED (independent review of PEWORK-945). Goes to scripts/__tests__/tmp-space-preflight.review.test.mjs.
 * Passes at HEAD 77b23dff8. Each test names the mutant of scripts/lib/tmp-space-preflight.mjs / scripts/publish-main.mjs it kills.
 * Hermetic: an injected statfs, an injected guard and gate, no write. The one real call is a read-only statfs of os.tmpdir()
 * in the publishMain wiring tests, whose outcome cannot depend on the host's disk (a floor of 10^30 bytes always refuses, a floor of 0 never does).
 * Needs NO sandbox runner (no lock, HOME or TMPDIR is written).
 * Registration: test-write-boundaries REVIEWED entry
 *   'tmp-space-preflight.review.test.mjs': { scope: 'Injected statfs and dependency-injected publishMain; the only real call is a read-only statfs of the OS temp directory; no filesystem write, subprocess or network.', patterns: '' }
 */
import { describe, expect, it } from 'vitest';

import { checkTmpSpace, TMP_SPACE_FLOOR_BYTES, TMP_SPACE_FLOOR_ENV } from '../lib/tmp-space-preflight.mjs';
import { OUTCOME } from '../lib/publication-guard.mjs';
import { publishMain } from '../publish-main.mjs';

const answer = (free, bsize = 1) => ({ bavail: free / bsize, bsize });

describe('the free-space floor is exact', () => {
  it('one byte under the floor refuses and exactly the floor passes, with a block size of 1 [kills free < floor - 1]', () => {
    const at = (free) => checkTmpSpace({ statfs: () => answer(free), tmpdir: () => '/var/x', env: {} });
    expect(at(TMP_SPACE_FLOOR_BYTES - 1).ok).toBe(false);
    expect(at(TMP_SPACE_FLOOR_BYTES)).toEqual({ ok: true });
  });

  it('an explicit floor is exact too: one block under refuses, the floor itself passes [kills free < floor - 1 for any floor]', () => {
    const run = (floor) =>
      checkTmpSpace({
        statfs: () => ({ bavail: 1, bsize: 4096 }),
        tmpdir: () => '/var/x',
        env: { [TMP_SPACE_FLOOR_ENV]: String(floor) },
      });
    expect(run(4097).ok).toBe(false);
    expect(run(4096)).toEqual({ ok: true });
  });
});

describe('a directory whose statfs fails does not hide a full one [kills `continue` -> `return { ok: true }`]', () => {
  const failing = (dir, answers) => (asked) => {
    if (asked === dir) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return answers[asked];
  };

  it('os.tmpdir() cannot be read but /tmp is full: refused, naming /tmp', () => {
    const statfs = failing('/var/x', { '/tmp': answer(0) });
    const result = checkTmpSpace({ statfs, tmpdir: () => '/var/x', env: {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('/tmp');
  });

  it('TMPDIR cannot be read but os.tmpdir() is full: refused, naming os.tmpdir()', () => {
    const statfs = failing('/data/b', { '/data/a': answer(0) });
    const result = checkTmpSpace({ statfs, tmpdir: () => '/data/a', env: { TMPDIR: '/data/b' } });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('/data/a');
  });
});

describe('publishMain reads the floor override from the env it was given [kills checkTmpSpace() without { env }]', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const guard = {
    lease: async () => (calls.push('lease'), { ok: false, reason: 'busy' }),
    waitForCi: async () => ({ outcome: 'READY' }),
  };
  const base = {
    git: () => '.git',
    proof: { load: () => null },
    destinations: () => {
      throw new Error('no remotes in this unit test');
    },
    guard,
    gate: () => {
      throw new Error('gate must not run');
    },
  };

  it('a floor no disk can meet refuses with exit 73 before the lease, whatever the host has free', async () => {
    calls.length = 0;
    const result = await publishMain(sha, { env: { [TMP_SPACE_FLOOR_ENV]: '9'.repeat(30) }, dependencies: base });
    expect(result.outcome).toBe(OUTCOME.TMP_SPACE_LOW);
    expect(calls).toEqual([]);
  });

  it('a floor of 0 never refuses: the publication goes on to the lease, whatever the host has free', async () => {
    calls.length = 0;
    const result = await publishMain(sha, { env: { [TMP_SPACE_FLOOR_ENV]: '0' }, dependencies: base });
    expect(result.outcome).toBe(OUTCOME.BUSY);
    expect(calls).toEqual(['lease']);
  });

  it('a malformed override is an error before the lease, not a silent default', async () => {
    calls.length = 0;
    await expect(publishMain(sha, { env: { [TMP_SPACE_FLOOR_ENV]: '1GB' }, dependencies: base })).rejects.toThrow(
      /non-negative integer/
    );
    expect(calls).toEqual([]);
  });
});
