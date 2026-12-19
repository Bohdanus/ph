/**
 * PROPOSED (independent review of PEWORK-1051). Goes to scripts/__tests__/ci-push-guard.rate-limit-review.test.mjs.
 * Passes at HEAD 77b23dff8; each test names the mutant of scripts/lib/ci-push-guard.mjs it kills.
 * Hermetic: an injected fake fetch and fake clocks, no network, no filesystem, no subprocess, no wall-clock assertion.
 * Needs NO sandbox runner (nothing touches a lock, HOME or TMPDIR). Registration:
 *   - scripts/__tests__/test-write-boundaries.test.mjs, REVIEWED:
 *       'ci-push-guard.rate-limit-review.test.mjs': {
 *         scope: 'Rate-limit header and back-off arithmetic against an injected fake fetch and a fake clock; no network, filesystem or subprocess.',
 *         patterns: '',
 *       },
 *   - suite-budgets: none (it sets no testTimeout).
 */
import { describe, expect, it } from 'vitest';

import { CiRateLimited, CiWaitBlocked, httpsTransport, waitForCiIdle } from '../lib/ci-push-guard.mjs';

const NOW = 1_700_000_000_000;
const IDLE = { registered: true, active: [] };
const BUSY = { registered: true, active: [{ id: 1, status: 'in_progress' }] };

/** What the anonymous transport throws for a response with this status and these headers (null when it resolves). */
async function failureOf(status, headers = {}, now = NOW) {
  const fetchImpl = async () => ({ status, headers: new Headers(headers), json: async () => ({}) });
  try {
    await httpsTransport({ fetchImpl, now: () => now })('gh', ['api', 'repos/Bohdanus/ph/x']);
  } catch (error) {
    return error;
  }
  return null;
}

/** Runs the real wait on a fake clock: `step(n)` is what the n-th read does (throw, or return a snapshot). */
async function waitWith({ timeoutMs, step, pollMs = 180_000, quietMs = 20_000 }) {
  let time = 0;
  let calls = 0;
  const waits = [];
  const read = async () => step(calls++);
  const outcome = await waitForCiIdle({
    read,
    timeoutMs,
    pollMs,
    quietMs,
    now: () => time,
    delay: async (ms) => {
      waits.push(ms);
      time += ms;
    },
    log: () => {},
  }).then(
    () => ({ ready: true }),
    (error) => ({ error })
  );
  return { ...outcome, calls, waits, time };
}

describe('anonymous rate-limit headers (PEWORK-1051)', () => {
  it.each([404, 500, 502, 503])(
    'a %i that mentions a limit is an ordinary failure, never a rate limit [kills status >= 403]',
    async (status) => {
      for (const headers of [{ 'x-ratelimit-remaining': '0' }, { 'retry-after': '30' }]) {
        const error = await failureOf(status, headers);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(CiRateLimited);
        expect(error.message).toContain(`HTTP ${status}`);
      }
    }
  );

  it('without usable timing the delay is null, and a header already in the past is exactly 0 [kills null->0, no clamp of a past date or reset]', async () => {
    expect((await failureOf(429)).retryAfterMs).toBeNull();
    expect((await failureOf(429, { 'retry-after': 'soon' })).retryAfterMs).toBeNull();
    expect((await failureOf(429, { 'retry-after': '0' })).retryAfterMs).toBe(0);
    expect((await failureOf(429, { 'retry-after': new Date(NOW - 5000).toUTCString() })).retryAfterMs).toBe(0);
    const past = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 - 5) };
    expect((await failureOf(403, past)).retryAfterMs).toBe(0);
  });

  it('the primary reset only counts while the quota is really spent [kills dropping the remaining === 0 condition]', async () => {
    const error = await failureOf(429, {
      'retry-after': '2',
      'x-ratelimit-remaining': '50',
      'x-ratelimit-reset': String(NOW / 1000 + 3000),
    });
    expect(error.retryAfterMs).toBe(2000);
  });

  it('a Retry-After HTTP date in the asctime form is a date, not a number [kills the unanchored digits regex]', async () => {
    // Local-time asctime on both sides, so the 30 s difference holds in any time zone.
    const now = Date.parse('Sun Nov 06 1994 08:49:07');
    const error = await failureOf(429, { 'retry-after': 'Sun Nov  6 08:49:37 1994' }, now);
    expect(error.retryAfterMs).toBe(30_000);
  });
});

describe('the rate-limit back-off inside the wait (PEWORK-1051)', () => {
  it('a snapshot that succeeds restarts the doubling [kills removing rateLimitAttempts = 0]', async () => {
    const limited = () => new CiRateLimited(429, null);
    const run = await waitWith({
      timeoutMs: 3_600_000,
      step: (n) => {
        if (n === 0 || n === 2) throw limited();
        return n === 1 ? BUSY : IDLE;
      },
    });
    expect(run.ready).toBe(true);
    // limit -> 60 s; busy poll -> 180 s; limit again -> 60 s (not 120 s); two quiet snapshots 20 s apart.
    expect(run.waits).toEqual([60_000, 180_000, 60_000, 20_000]);
  });

  it('doubles up to a factor of 1024 and no further [kills the cap 10 -> 9 and a missing cap]', async () => {
    const run = await waitWith({
      timeoutMs: 100 * 3_600_000,
      step: (n) => {
        if (n < 13) throw new CiRateLimited(429, 1000);
        return IDLE;
      },
    });
    expect(run.ready).toBe(true);
    expect(run.waits).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, 512_000, 1_024_000, 1_024_000, 1_024_000,
      20_000,
    ]);
  });

  it('a back-off that exactly uses up the remaining budget defers at once, one millisecond less still waits [kills >= -> >]', async () => {
    const exact = await waitWith({
      timeoutMs: 600_000,
      step: () => {
        throw new CiRateLimited(429, 600_000);
      },
    });
    expect(exact.error).toBeInstanceOf(CiWaitBlocked);
    expect(exact.waits).toEqual([]);
    expect(exact.calls).toBe(1);

    const inside = await waitWith({
      timeoutMs: 600_000,
      step: () => {
        throw new CiRateLimited(429, 599_999);
      },
    });
    expect(inside.waits[0]).toBe(599_999);
  });

  it('the deferral decision uses the time that is left, not the whole budget [kills remaining = timeoutMs]', async () => {
    const run = await waitWith({
      timeoutMs: 200_000,
      step: () => {
        throw new CiRateLimited(429, 90_000);
      },
    });
    expect(run.error).toBeInstanceOf(CiWaitBlocked);
    // 90 s fits; the second back-off (180 s) does not fit the 110 s that are left, so it defers instead of sleeping them away.
    expect(run.waits).toEqual([90_000]);
    expect(run.time).toBe(90_000);
    expect(run.calls).toBe(2);
  });

  it('carries the timing of the last rate limit in the deferral [kills dropping retryAfterMs from the last observation]', async () => {
    const run = await waitWith({
      timeoutMs: 600_000,
      step: () => {
        throw new CiRateLimited(429, 3_600_000);
      },
    });
    expect(run.error).toBeInstanceOf(CiWaitBlocked);
    expect(run.error.details.last).toEqual({ state: 'rate-limited', retryAfterMs: 3_600_000 });
  });

  it.each([null, 0, 1000, 30_000, 59_999, 60_000, 600_000])(
    'constant rate limiting with a delay of %s ms never reads CI ready and makes a bounded number of reads in 30 minutes',
    async (delayMs) => {
      const run = await waitWith({
        timeoutMs: 30 * 60_000,
        step: () => {
          throw new CiRateLimited(429, delayMs);
        },
      });
      expect(run.ready).toBeUndefined();
      expect(run.error).toBeInstanceOf(CiWaitBlocked);
      expect(run.error.details.last.state).toBe('rate-limited');
      expect(run.time).toBeLessThanOrEqual(30 * 60_000);
      expect(run.calls).toBeLessThanOrEqual(12);
    }
  );
});
