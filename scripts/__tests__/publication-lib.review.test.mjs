import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  BATCH_MAX_AGE_MS,
  BATCH_VERSION,
  hashDestinations,
  hashUrl,
  judgeBatch,
  listPushUrls,
  PUBLICATION_REMOTES,
  runCandidateGate,
} from '../lib/publication-batch.mjs';
import { CiWaitBlocked } from '../lib/ci-push-guard.mjs';
import { resolveFloor, TMP_SPACE_FLOOR_BYTES, TMP_SPACE_FLOOR_ENV } from '../lib/tmp-space-preflight.mjs';
import {
  classifyDelivery,
  createPublicationGuard,
  DELIVERY_WAIT,
  deliveryWaitBudget,
  exitCodeFor,
  OUTCOME,
} from '../lib/publication-guard.mjs';

/**
 * PEWORK-410 review: the decision helpers behind publish-main, tested directly. judgeBatch, runCandidateGate, listPushUrls
 * and the guard's lease and exit-code table had no direct test; publication-batch.test.mjs reaches them only through a
 * full publication with real git. Everything here is pure or uses a temporary directory; no git, no network.
 */

const SHA = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);

describe('exitCodeFor: the exit code of every outcome, written out', () => {
  it.each([
    [OUTCOME.PUBLISHED, 0],
    [OUTCOME.ALREADY_DELIVERED, 0],
    [OUTCOME.BUSY, 75],
    [OUTCOME.DEFERRED, 75],
    [OUTCOME.MIRROR_PENDING, 75],
    [OUTCOME.TMP_SPACE_LOW, 73],
    [OUTCOME.RECONCILE, 1],
    ['SOMETHING-ELSE', 1],
    [undefined, 1],
  ])('%s is exit %s', (outcome, code) => {
    expect(exitCodeFor(outcome)).toBe(code);
  });
});

describe('classifyDelivery: all four combinations of the two facts', () => {
  it.each([
    [true, true, OUTCOME.ALREADY_DELIVERED],
    [true, false, OUTCOME.MIRROR_PENDING],
    [false, true, OUTCOME.RECONCILE],
    [false, false, null],
  ])('origin %s, mirror %s is %s', (originContains, mirrorContains, expected) => {
    expect(classifyDelivery({ originContains, mirrorContains })).toBe(expected);
  });
});

describe('deliveryWaitBudget: the bounds of the wait', () => {
  it('accepts exactly 1 to the maximum whole seconds, and derives the poll cap by rounding up', () => {
    expect(deliveryWaitBudget(1)).toEqual({ waitSec: 1, budgetMs: 1000, pollMs: DELIVERY_WAIT.pollMs, maxPolls: 1 });
    expect(deliveryWaitBudget(60).maxPolls).toBe(1);
    expect(deliveryWaitBudget(61).maxPolls).toBe(2);
    expect(deliveryWaitBudget(DELIVERY_WAIT.maxSec).maxPolls).toBe(120);
    expect(deliveryWaitBudget().waitSec).toBe(DELIVERY_WAIT.defaultSec);
  });

  it.each([0, -1, 1.5, DELIVERY_WAIT.maxSec + 1, Number.NaN, '60', null])('refuses %s', (value) => {
    expect(() => deliveryWaitBudget(value)).toThrow(RangeError);
  });
});

describe('the publication lease (real lock file in a temporary directory)', () => {
  const dirs = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
  });
  const newGuard = (options = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ph-lease-review-'));
    dirs.push(dir);
    return {
      dir,
      file: path.join(dir, 'ph-publication.lock'),
      guard: createPublicationGuard({ gitCommonDir: dir, ...options }),
    };
  };

  it('a second request is BUSY while the first holds it, naming the holder pid and the first nine characters of its candidate', async () => {
    const { guard } = newGuard();
    const first = await guard.lease(SHA);
    expect(first.ok).toBe(true);
    const second = await guard.lease(OTHER);
    expect(second).toEqual({
      ok: false,
      reason: `another publication request (pid ${process.pid}, candidate ${SHA.slice(0, 9)}) holds the lease`,
    });
    await first.release();
  });

  it("releasing the lease frees it for the next request, and a release does not free another holder's lease", async () => {
    const { guard } = newGuard();
    const first = await guard.lease(SHA);
    await first.release();
    const second = await guard.lease(OTHER);
    expect(second.ok).toBe(true);
    await first.release();
    expect((await guard.lease(SHA)).ok).toBe(false);
    await second.release();
  });

  it('a lock whose holder process is gone is stale at once, however recent; a live holder is never displaced, however old', async () => {
    const dead = newGuard();
    // pid 2147483646 is above any real pid limit here: nothing is running under it
    writeFileSync(dead.file, JSON.stringify({ pid: 2147483646, at: Date.now(), token: 'x', candidate: SHA }));
    const taken = await dead.guard.lease(OTHER);
    expect(taken.ok).toBe(true);
    await taken.release();

    const live = newGuard();
    writeFileSync(live.file, JSON.stringify({ pid: process.pid, at: 0, token: 'x', candidate: SHA }));
    expect((await live.guard.lease(OTHER)).ok).toBe(false);
  });

  it('a lock that is still being written is BUSY with its own reason', async () => {
    const { guard, file } = newGuard();
    writeFileSync(file, '');
    expect(await guard.lease(SHA)).toEqual({
      ok: false,
      reason: 'the publication lease is being written by another request',
    });
  });

  it('a holder that recorded no candidate shows "?" and not the word undefined', async () => {
    const { guard, file } = newGuard();
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'x' }));
    const refused = await guard.lease(SHA);
    expect(refused.reason).toBe(`another publication request (pid ${process.pid}, candidate ?) holds the lease`);
  });

  it('waitForCi: READY only when the wait returns; a blocked wait and any other failure are DEFERRED, never READY', async () => {
    const ready = newGuard({ wait: async () => undefined, read: () => async () => ({}) });
    expect(await ready.guard.waitForCi({ priorMirrorSha: SHA })).toEqual({ outcome: 'READY' });

    const blocked = newGuard({
      wait: async () => {
        throw new CiWaitBlocked('busy', { last: { state: 'running' }, waitedMs: 1234 });
      },
      read: () => async () => ({}),
      env: { PH_CI_GUARD_TIMEOUT_MS: '120000' },
    });
    expect(await blocked.guard.waitForCi({ priorMirrorSha: SHA })).toEqual({
      outcome: OUTCOME.DEFERRED,
      reason: 'CI was not proven idle within 2 min (running)',
      waitedMs: 1234,
    });

    const broken = newGuard({
      wait: async () => {
        throw new TypeError('bad input');
      },
      read: () => async () => ({}),
    });
    expect(await broken.guard.waitForCi({ priorMirrorSha: SHA })).toEqual({
      outcome: OUTCOME.DEFERRED,
      reason: 'CI status could not be established (TypeError)',
    });
  });

  it('waitForCi hands the prior mirror sha to the reader and the configured timing to the wait', async () => {
    let seenPrior;
    let seenSettings;
    const { guard } = newGuard({
      env: { PH_CI_GUARD_TIMEOUT_MS: '777', PH_CI_GUARD_POLL_MS: '55', PH_CI_GUARD_QUIET_MS: '5' },
      read: (prior) => {
        seenPrior = prior;
        return async () => ({});
      },
      wait: async (options) => void (seenSettings = options),
    });
    await guard.waitForCi({ priorMirrorSha: OTHER });
    expect(seenPrior).toBe(OTHER);
    expect(seenSettings).toMatchObject({ timeoutMs: 777, pollMs: 55, quietMs: 5 });
  });
});

describe('judgeBatch: a proof vouches for a publication only when every fact matches', () => {
  const environment = { platform: 'linux', arch: 'x64', nodeMajor: 24 };
  const destinations = {
    origin: hashDestinations(['ssh://o.invalid/r.git']),
    mirror: hashDestinations(['ssh://m.invalid/r.git']),
  };
  const batch = {
    version: BATCH_VERSION,
    sha: SHA,
    tree: 'tree-1',
    gateHash: 'gate-1',
    environment,
    destinations,
    passedAtMs: 1_000_000,
  };
  const facts = { sha: SHA, tree: 'tree-1', destinations, gateHash: 'gate-1', environment, now: 1_000_000 + 60_000 };

  it('accepts the proof it was written for', () => {
    expect(judgeBatch(batch, facts)).toEqual({ ok: true });
  });

  it.each([
    ['nothing stored', null, {}, /no publication proof/],
    ['something that is not an object', 'x', {}, /no publication proof/],
    ['another format version', { ...batch, version: BATCH_VERSION + 1 }, {}, /another format version/],
    ['another commit', batch, { sha: OTHER }, /another commit/],
    ['another tree', batch, { tree: 'tree-2' }, /another tree/],
    ['another gate definition', batch, { gateHash: 'gate-2' }, /gate definition changed/],
    ['another environment', batch, { environment: { ...environment, nodeMajor: 25 } }, /another environment/],
    [
      'another origin destination',
      batch,
      { destinations: { ...destinations, origin: hashDestinations(['ssh://x.invalid']) } },
      /destination of origin changed/,
    ],
    [
      'another mirror destination',
      batch,
      { destinations: { ...destinations, mirror: hashDestinations(['ssh://x.invalid']) } },
      /destination of mirror changed/,
    ],
    ['no recorded destinations', { ...batch, destinations: undefined }, {}, /destination of origin changed/],
  ])('refuses a proof with %s', (_label, stored, change, reason) => {
    const verdict = judgeBatch(stored, { ...facts, ...change });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(reason);
  });

  it('is valid up to exactly its maximum age and no longer, and never when dated in the future or without a time', () => {
    expect(judgeBatch(batch, { ...facts, now: batch.passedAtMs + BATCH_MAX_AGE_MS }).ok).toBe(true);
    expect(judgeBatch(batch, { ...facts, now: batch.passedAtMs + BATCH_MAX_AGE_MS + 1 })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('older'),
    });
    expect(judgeBatch(batch, { ...facts, now: batch.passedAtMs - 1 }).ok).toBe(false);
    expect(judgeBatch(batch, { ...facts, now: batch.passedAtMs }).ok).toBe(true);
    expect(judgeBatch({ ...batch, passedAtMs: undefined }, facts).ok).toBe(false);
    expect(judgeBatch({ ...batch, passedAtMs: 'soon' }, facts).ok).toBe(false);
  });

  it('keeps the legs in order, origin first, and digests a destination so a credential is never stored', () => {
    expect([...PUBLICATION_REMOTES]).toEqual(['origin', 'mirror']);
    expect(Object.isFrozen(PUBLICATION_REMOTES)).toBe(true);
    expect(hashUrl('ssh://user:secret@o.invalid/r.git')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashUrl('ssh://user:secret@o.invalid/r.git')).not.toContain('secret');
    expect(hashDestinations(['b', 'a', 'a'])).toEqual([hashUrl('a'), hashUrl('b')].sort());
  });
});

describe('listPushUrls: every push URL of a remote, or an error', () => {
  const ask = (answer) => {
    const calls = [];
    return { calls, gitResult: (args) => (calls.push(args), answer) };
  };

  it('asks git for all push URLs of the remote and returns them trimmed and de-duplicated', () => {
    const { calls, gitResult } = ask({
      status: 0,
      stdout: '  ssh://a.invalid/r.git \r\nssh://b.invalid/r.git\n\nssh://a.invalid/r.git\n',
    });
    expect(listPushUrls('mirror', gitResult)).toEqual(['ssh://a.invalid/r.git', 'ssh://b.invalid/r.git']);
    expect(calls).toEqual([['remote', 'get-url', '--push', '--all', 'mirror']]);
  });

  it.each([
    ['git fails', { status: 128, stdout: 'ssh://a.invalid/r.git\n' }],
    ['git says nothing', { status: 0, stdout: '\n  \n' }],
  ])('refuses when %s: a remote with no push URL cannot be published to', (_label, answer) => {
    expect(() => listPushUrls('origin', ask(answer).gitResult)).toThrow('could not list the push URLs of origin');
  });
});

describe('runCandidateGate: the one gate runs on a clean checkout of the candidate, and only then counts', () => {
  const snapshot = (...states) => {
    const asked = [];
    return { asked, snapshot: (cwd) => (asked.push(cwd), states[Math.min(asked.length - 1, states.length - 1)]) };
  };
  const clean = { commitSha: SHA, treeSha: 't', clean: true };

  it('runs gate:push once in the checkout with the heavy-protection variable, and reports success after re-checking the checkout', async () => {
    const seen = snapshot(clean, clean);
    const runs = [];
    const result = await runCandidateGate({
      sha: SHA,
      cwd: '/work',
      env: { PATH: '/p' },
      snapshot: seen.snapshot,
      run: async (...args) => (runs.push(args), 0),
    });
    expect(result).toEqual({ status: 0 });
    expect(runs).toEqual([
      [
        'npm',
        ['run', '--silent', 'gate:push'],
        { cwd: '/work', env: { PATH: '/p', PH_HEAVY_REQUIRE_PROTECTION: '1' } },
      ],
    ]);
    expect(seen.asked).toEqual(['/work', '/work']);
  });

  it.each([
    ['the checkout cannot be read', null, /could not read the checkout before the gate/],
    [
      'HEAD is another commit',
      { ...clean, commitSha: OTHER },
      /before the gate HEAD is ddddddddd, not the candidate ccccccccc/,
    ],
    [
      'HEAD differs from the candidate only in its last digit',
      { ...clean, commitSha: `${SHA.slice(0, 39)}d` },
      /HEAD is ccccccccc, not the candidate ccccccccc/,
    ],
    ['the checkout is dirty', { ...clean, clean: false }, /not clean before the gate; nothing was pushed/],
  ])('refuses before running anything when %s', async (_label, state, message) => {
    const runs = [];
    await expect(
      runCandidateGate({
        sha: SHA,
        cwd: '/w',
        env: {},
        snapshot: snapshot(state).snapshot,
        run: async () => void runs.push(1),
      })
    ).rejects.toThrow(message);
    expect(runs).toEqual([]);
  });

  it('a gate that fails or defers returns its status as it is, without a second look at the checkout', async () => {
    for (const status of [1, 75]) {
      const seen = snapshot(clean);
      const result = await runCandidateGate({
        sha: SHA,
        cwd: '/w',
        env: {},
        snapshot: seen.snapshot,
        run: async () => status,
      });
      expect(result).toEqual({ status });
      expect(seen.asked).toHaveLength(1);
    }
  });

  it.each([
    ['moves HEAD', { ...clean, commitSha: OTHER }, /after the gate HEAD is/],
    ['dirties the checkout', { ...clean, clean: false }, /not clean after the gate/],
    ['makes the checkout unreadable', null, /could not read the checkout after the gate/],
  ])('a gate that passes but %s is no pass', async (_label, after, message) => {
    await expect(
      runCandidateGate({ sha: SHA, cwd: '/w', env: {}, snapshot: snapshot(clean, after).snapshot, run: async () => 0 })
    ).rejects.toThrow(message);
  });
});

describe('the temp-space floor override', () => {
  it('an unset or empty override is the default floor, a number is that many bytes, anything else is refused', () => {
    expect(resolveFloor({})).toBe(TMP_SPACE_FLOOR_BYTES);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '' })).toBe(TMP_SPACE_FLOOR_BYTES);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '0' })).toBe(0);
    expect(resolveFloor({ [TMP_SPACE_FLOOR_ENV]: '4096' })).toBe(4096);
    for (const bad of ['-1', '1.5', '12MB', ' 5', '0x10', 'abc']) {
      expect(() => resolveFloor({ [TMP_SPACE_FLOOR_ENV]: bad }), bad).toThrow(/non-negative integer/);
    }
  });
});
