import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * The last-line try/catch of every admission entry point. The strict readers already turn every hostile input the
 * other suite builds into a typed refusal, so the catch is reached here by a fault in a dependency instead: the
 * replay estimator throws (as a future bug in it might). The entry point must still answer with a typed refusal.
 */
const fault = vi.hoisted(() => ({ armed: false }));

vi.mock('../replay-cost', async (importOriginal) => {
  const real = await importOriginal<typeof import('../replay-cost')>();
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      if (fault.armed) throw new Error('estimator fault');
      return fn(...args);
    };
  return {
    ...real,
    estimateReplayMs: guard(real.estimateReplayMs),
    replayFreezeVerdict: guard(real.replayFreezeVerdict),
  };
});

const { admitFilterRun, admitFilterStack, gateFilterDialogRun, setFilterBudgetProfile } =
  await import('../filter-admission');
const { planFilterPeak } = await import('../filter-memory-plan');
const { qualifiedFixture } = await import('./filter-budget-fixtures');

const LIVE = { gpuState: 'available', maxTextureSize: 16384 } as const;

afterEach(() => {
  fault.armed = false;
  setFilterBudgetProfile(null);
});

describe('admission entry points answer a dependency fault with a typed refusal', () => {
  it('admitFilterRun', () => {
    const profile = qualifiedFixture();
    const plan = planFilterPeak({
      type: 'blur.gaussian',
      params: { radius: 2 },
      width: 100,
      height: 100,
      hasSelection: false,
      stackLength: 1,
    });
    fault.armed = true;
    expect(admitFilterRun({ plan, profile, live: LIVE })).toMatchObject({ ok: false, reason: 'invalid-request' });
  });

  it('admitFilterStack', () => {
    const profile = qualifiedFixture();
    const stack = {
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'a', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 2 } }],
    };
    fault.armed = true;
    expect(
      admitFilterStack({ stack, width: 100, height: 100, hasSelection: false, profile, live: LIVE })
    ).toMatchObject({ ok: false, reason: 'invalid-request' });
  });

  it('gateFilterDialogRun', () => {
    fault.armed = true;
    expect(
      gateFilterDialogRun({
        type: 'noise.median',
        params: { radius: 1 },
        width: 100,
        height: 100,
        hasSelection: false,
        purpose: 'commit',
        gpuState: 'available',
        maxTextureSize: 16384,
        freezeGuard: 'enforce',
      })
    ).toMatchObject({ ok: false, code: 'invalid-request' });
  });
});
