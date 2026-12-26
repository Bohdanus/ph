/**
 * PEWORK-1494 (from the independent review of PEWORK-1051): the reason a CI wait deferred a publication. The wait
 * carries the rate-limit timing in CiWaitBlocked.details.last.retryAfterMs, and the reason used to drop it and print
 * "not proven idle within 30 min" even when the wait deferred at once because the limit resets in 40 minutes.
 * Hermetic: an injected `wait`, no network, no lease, no filesystem.
 */
import { describe, expect, it } from 'vitest';

import { CiWaitBlocked } from '../lib/ci-push-guard.mjs';
import { createPublicationGuard, OUTCOME } from '../lib/publication-guard.mjs';

const PRIOR = 'a'.repeat(40);

/** Runs the guard's CI wait against a wait that ends blocked with `details` (or, when `error` is given, with that). */
async function deferred(
  details,
  { env = {}, error, message = 'CI wait expired; publication remains blocked (no automatic bypass)' } = {}
) {
  const guard = createPublicationGuard({
    gitCommonDir: '/unused-no-lease-is-taken',
    env,
    read: () => async () => ({ registered: true, active: [] }),
    wait: async () => {
      throw error ?? new CiWaitBlocked(message, details);
    },
  });
  return guard.waitForCi({ priorMirrorSha: PRIOR });
}

describe('the deferral reason of a CI wait that ended without proof of idle', () => {
  it('tells the operator when the limit resets, and does not claim it waited the whole budget', async () => {
    const result = await deferred({ waitedMs: 0, last: { state: 'rate-limited', retryAfterMs: 2_400_000 } });

    expect(result).toEqual({
      outcome: OUTCOME.DEFERRED,
      reason:
        'CI was not proven idle: the GitHub API is rate-limited and the limit resets in 40 min; ' +
        'deferred after waiting 0 s, before the 30 min wait budget ended',
      waitedMs: 0,
    });
  });

  it.each([
    [0, '0 s'],
    [45_000, '45 s'],
    [59_000, '59 s'],
    [60_000, '1 min'],
    [61_000, '2 min'],
    [90_000, '2 min'],
    [2_400_000, '40 min'],
  ])(
    'spells a reset in %i ms as %s, rounding up so the operator is never told to retry early',
    async (retryAfterMs, spelled) => {
      const { reason } = await deferred({ waitedMs: 0, last: { state: 'rate-limited', retryAfterMs } });

      expect(reason).toContain(`resets in ${spelled};`);
    }
  );

  it.each([
    ['missing', undefined],
    ['NaN', Number.NaN],
    ['negative', -1],
    ['infinite', Number.POSITIVE_INFINITY],
    ['a string', '2400000'],
    ['null', null],
    ['an object', {}],
  ])(
    'says the reset is unknown, and prints nothing else about it, when the reset is %s',
    async (_label, retryAfterMs) => {
      const { reason } = await deferred({ waitedMs: 0, last: { state: 'rate-limited', retryAfterMs } });

      expect(reason).toContain('the reset time is unknown;');
      expect(reason).not.toMatch(/NaN|undefined|null|Infinity|object|2400000/);
    }
  );

  it.each([
    ['at once', 0, 'deferred after waiting 0 s, before the 30 min wait budget ended'],
    ['after some minutes', 600_000, 'deferred after waiting 10 min, before the 30 min wait budget ended'],
    ['just under the budget', 1_799_400, 'deferred after waiting 29 min, before the 30 min wait budget ended'],
    ['seconds under the minute', 59_900, 'deferred after waiting 59 s, before the 30 min wait budget ended'],
    ['on the budget', 1_800_000, 'the wait ended after 30 min'],
    ['past the budget, rounded down', 1_890_000, 'the wait ended after 31 min'],
    ['a little past the budget', 1_820_000, 'the wait ended after 30 min'],
    ['with the duration missing', undefined, 'the wait ended after an unknown time'],
    ['with the duration NaN', Number.NaN, 'the wait ended after an unknown time'],
    ['with the duration infinite', Number.POSITIVE_INFINITY, 'the wait ended after an unknown time'],
    ['with the duration negative', -5, 'the wait ended after an unknown time'],
  ])('a rate-limited wait that ended %s says so', async (_label, waitedMs, ending) => {
    const { reason, waitedMs: reported } = await deferred({
      waitedMs,
      last: { state: 'rate-limited', retryAfterMs: 2_400_000 },
    });

    expect(reason.endsWith(`; ${ending}`)).toBe(true);
    expect(reported).toBe(waitedMs);
  });

  it('measures the budget it names in the configured one', async () => {
    const { reason } = await deferred(
      { waitedMs: 5_000, last: { state: 'rate-limited', retryAfterMs: 2_400_000 } },
      { env: { PH_CI_GUARD_TIMEOUT_MS: '120000' } }
    );

    expect(reason).toContain('deferred after waiting 5 s, before the 2 min wait budget ended');
  });

  it.each(['busy', 'unregistered', 'quiet', 'unavailable', 'none'])(
    'keeps the budget wording for a wait that ended while CI was %s, with the wait duration reported apart',
    async (state) => {
      const result = await deferred({ waitedMs: 1_800_000, last: { state, active: [{ id: 1 }] } });

      expect(result).toEqual({
        outcome: OUTCOME.DEFERRED,
        reason: `CI was not proven idle within 30 min (${state})`,
        waitedMs: 1_800_000,
      });
    }
  );

  it('uses the configured budget in the budget wording', async () => {
    const { reason } = await deferred(
      { waitedMs: 120_000, last: { state: 'busy' } },
      { env: { PH_CI_GUARD_TIMEOUT_MS: '120000' } }
    );

    expect(reason).toBe('CI was not proven idle within 2 min (busy)');
  });

  it.each([
    ['no state', { waitedMs: 1, last: {} }],
    ['no last snapshot', { waitedMs: 1 }],
    ['no details', undefined],
    ['a state that is not text', { waitedMs: 1, last: { state: { token: 'secret' } } }],
    ['a state that looks like provider text', { waitedMs: 1, last: { state: 'HTTP 403 token=secret' } }],
    ['an upper-case state', { waitedMs: 1, last: { state: 'Rate-Limited', retryAfterMs: 2_400_000 } }],
    ['a lower-case state with a space and an equals sign', { waitedMs: 1, last: { state: 'busy token=secret' } }],
    ['a state of 33 letters', { waitedMs: 1, last: { state: 'a'.repeat(33) } }],
  ])('names an unknown state when the wait ends with %s, and never echoes it', async (_label, details) => {
    const { reason } = await deferred(details);

    expect(reason).toBe('CI was not proven idle within 30 min (unknown)');
  });

  it('prints neither the snapshot nor any provider text, in the details or in the thrown error', async () => {
    const { reason } = await deferred(
      {
        waitedMs: 0,
        last: { state: 'rate-limited', retryAfterMs: 2_400_000, active: [{ token: 'secret' }], error: 'ghp_secret' },
      },
      { message: 'GitHub API HTTP 403 token=secret ghp_secret' }
    );

    expect(reason).not.toMatch(/secret|ghp_|token|HTTP/);
  });

  it('prints a state word of the longest accepted length', async () => {
    const state = 'a'.repeat(32);
    const { reason } = await deferred({ waitedMs: 1, last: { state } });

    expect(reason).toBe(`CI was not proven idle within 30 min (${state})`);
  });

  it('still defers, never releases, for an error that is not a blocked wait', async () => {
    const result = await deferred(undefined, { error: new TypeError('bad input') });

    expect(result).toEqual({ outcome: OUTCOME.DEFERRED, reason: 'CI status could not be established (TypeError)' });
  });

  it.each([
    [false, { registered: true, active: [{ id: 1 }] }],
    [true, { registered: true, active: [] }],
  ])('with runsMayOverlap %s the wait sees the running runs only if they could be cancelled', async (overlap, seen) => {
    let snapshot;
    const guard = createPublicationGuard({
      gitCommonDir: '/unused-no-lease-is-taken',
      env: {},
      read: () => async () => ({ registered: true, active: [{ id: 1 }] }),
      wait: async ({ read }) => {
        snapshot = await read();
      },
    });

    await guard.waitForCi({ priorMirrorSha: PRIOR, runsMayOverlap: overlap });
    expect(snapshot).toEqual(seen);
  });

  it('keeps an unregistered prior push visible when runs may overlap', async () => {
    let snapshot;
    const guard = createPublicationGuard({
      gitCommonDir: '/unused-no-lease-is-taken',
      env: {},
      read: () => async () => ({ registered: false, active: [] }),
      wait: async ({ read }) => {
        snapshot = await read();
      },
    });

    await guard.waitForCi({ priorMirrorSha: PRIOR, runsMayOverlap: true });
    expect(snapshot.registered).toBe(false);
  });

  it('does not claim it waited for idle CI when runs may overlap', async () => {
    const guard = createPublicationGuard({
      gitCommonDir: '/unused-no-lease-is-taken',
      env: {},
      read: () => async () => ({ registered: false, active: [] }),
      wait: async () => {
        throw new CiWaitBlocked('expired', { waitedMs: 1_800_000, last: { state: 'unregistered' } });
      },
    });

    const { reason } = await guard.waitForCi({ priorMirrorSha: PRIOR, runsMayOverlap: true });
    expect(reason).toBe('The prior mirror push was not proven registered in CI within 30 min (unregistered)');
  });

  it('releases only when the wait itself returns', async () => {
    const guard = createPublicationGuard({
      gitCommonDir: '/unused-no-lease-is-taken',
      env: {},
      read: () => async () => ({ registered: true, active: [] }),
      wait: async () => undefined,
    });

    expect(await guard.waitForCi({ priorMirrorSha: PRIOR })).toEqual({ outcome: 'READY' });
  });
});
