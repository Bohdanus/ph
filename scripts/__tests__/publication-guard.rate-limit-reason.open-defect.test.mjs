/**
 * OPEN DEFECT (independent review of PEWORK-1051): `it.fails` tripwire. Flip it to `it` when the defect is fixed.
 * The card asks to "defer with a useful bounded reason". The CI wait carries the rate-limit timing in
 * CiWaitBlocked.details.last.retryAfterMs, but createPublicationGuard().waitForCi drops it and prints only
 * "CI was not proven idle within 30 min (rate-limited)" - even when the wait deferred at once because the limit resets in 40 minutes.
 * Hermetic: an injected `wait`, no network, no lease, no filesystem.
 */
import { describe, expect, it } from 'vitest';

import { CiWaitBlocked } from '../lib/ci-push-guard.mjs';
import { createPublicationGuard, OUTCOME } from '../lib/publication-guard.mjs';

describe('the deferral reason of a rate-limited CI wait', () => {
  it.fails(
    'tells the operator when the limit lets the guard read again, and does not claim it waited the whole budget',
    async () => {
      const guard = createPublicationGuard({
        gitCommonDir: '/unused-no-lease-is-taken',
        env: {},
        read: () => async () => ({ registered: true, active: [] }),
        wait: async () => {
          throw new CiWaitBlocked('CI wait expired; publication remains blocked (no automatic bypass)', {
            waitedMs: 0,
            last: { state: 'rate-limited', retryAfterMs: 2_400_000 },
          });
        },
      });

      const result = await guard.waitForCi({ priorMirrorSha: 'a'.repeat(40) });

      expect(result.outcome).toBe(OUTCOME.DEFERRED);
      expect(result.reason).toContain('rate-limited');
      // 2 400 000 ms = 40 minutes: the reason must carry it (any of these spellings), instead of only the state name.
      expect(result.reason).toMatch(/40 min|2400 s|2400000/);
      // It deferred at once (waitedMs 0), so it must not say it was not proven idle "within 30 min" of waiting.
      expect(result.reason).not.toMatch(/within 30 min/);
    }
  );
});
