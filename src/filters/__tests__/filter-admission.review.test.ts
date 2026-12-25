import { afterEach, describe, expect, it } from 'vitest';

import { admitFilterRun, admitFilterStack, gateFilterDialogRun, setFilterBudgetProfile } from '../filter-admission';
import {
  filterBudgetDigest,
  qualifyFilterBudgetProfile,
  type QualifiedFilterBudgetProfile,
} from '../filter-budget-profile';
import { planFilterPeak, type FilterMemoryPlan } from '../filter-memory-plan';
import { FINGERPRINT, RECEIPT, gaussianCase, profileFor, receipt } from './filter-budget-fixtures';

/*
 * Review of PEWORK-1028 (filter-admission.ts). Gaps in the shipped suite, each found by a surviving mutant:
 *  - the ORDER of checks (needs-gpu, texture limit, then memory, then time; inside memory: live side, GPU, CPU);
 *  - every message's number formatting (ceil for "needs", floor for "budget", comma grouping, seconds);
 *  - the selection terms reaching admission (admitFilterStack / gateFilterDialogRun with hasSelection);
 *  - the freeze guard on a GPU filter: it runs with the profile's own cost model, or the ADR reference with none.
 */

const LIVE = { gpuState: 'available', maxTextureSize: 16384 } as const;
const GAUSS = { type: 'blur.gaussian', params: { radius: 2 }, width: 1000, height: 1000 };

function planOf(input: Record<string, unknown>): FilterMemoryPlan {
  const plan = planFilterPeak({ hasSelection: false, stackLength: 1, ...input });
  if (!plan.ok) throw new Error(plan.detail);
  return plan;
}

function qualify(profile: Record<string, unknown>, receipts: unknown[]): QualifiedFilterBudgetProfile {
  const result = qualifyFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts,
    observedFingerprint: FINGERPRINT,
  });
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.profile;
}

function profileWith(limits: Record<string, number>): QualifiedFilterBudgetProfile {
  const base = profileFor([RECEIPT]);
  return qualify({ ...base, limits: { ...base.limits, ...limits } }, [RECEIPT]);
}

/**
 * A slow machine: Gaussian r = 2 passes at 1000^2 (30 ms) and at 9000^2 (2200 ms). The cost model is the ADR one with
 * a 47.872 ms/MP processor base, so one Gaussian step is 4.3 + MP x 50 ms (4054 ms at 9000^2, 2454 ms at 7000^2).
 */
const BIG_RECEIPT = receipt(
  [
    gaussianCase({ id: 'g1000', side: 1000, outcome: 'pass', processorMs: 30 }),
    gaussianCase({ id: 'g9000', side: 9000, outcome: 'pass', processorMs: 2200 }),
  ],
  'big'
);
function bigProfile(): QualifiedFilterBudgetProfile {
  const base = profileFor([BIG_RECEIPT]);
  const plan9000 = planOf({ ...GAUSS, width: 9000, height: 9000 });
  return qualify(
    {
      ...base,
      costModel: { ...base.costModel, processorBaseMsPerMp: 47.872 },
      limits: {
        maxGpuBytesPerRun: Math.floor(0.7 * plan9000.gpuBytes),
        maxCpuBytesPerRun: Math.floor(0.7 * plan9000.cpuBytes),
        maxLiveSide: 9000,
        maxRunMs: 3_000_000,
        maxStackMs: 3_000_000,
      },
    },
    [BIG_RECEIPT]
  );
}

afterEach(() => {
  setFilterBudgetProfile(null);
});

describe('order of checks: needs-gpu, texture limit, memory (side, GPU, CPU), time', () => {
  const plan = planOf(GAUSS);

  it('a GPU that is not available is needs-gpu even when every budget is also exceeded', () => {
    const tiny = profileWith({ maxGpuBytesPerRun: 1, maxCpuBytesPerRun: 1, maxLiveSide: 1, maxRunMs: 0.001 });
    expect(admitFilterRun({ plan, profile: tiny, live: { gpuState: 'lost', maxTextureSize: null } })).toMatchObject({
      ok: false,
      reason: 'needs-gpu',
    });
  });

  it('a side over MAX_TEXTURE_SIZE is needs-gpu even when the memory budget is also exceeded', () => {
    const tiny = profileWith({ maxGpuBytesPerRun: 1, maxLiveSide: 1 });
    expect(admitFilterRun({ plan, profile: tiny, live: { gpuState: 'available', maxTextureSize: 999 } })).toMatchObject(
      {
        ok: false,
        reason: 'needs-gpu',
        needed: 1000,
        limit: 999,
      }
    );
  });

  it('memory is refused before time; the live side is named before GPU bytes, GPU bytes before CPU bytes', () => {
    const live = (limits: Record<string, number>) => admitFilterRun({ plan, profile: profileWith(limits), live: LIVE });
    expect(live({ maxGpuBytesPerRun: plan.gpuBytes - 1, maxRunMs: 0.001 })).toMatchObject({
      reason: 'over-memory-budget',
    });
    expect(
      live({ maxLiveSide: 999, maxGpuBytesPerRun: plan.gpuBytes - 1, maxCpuBytesPerRun: plan.cpuBytes - 1 })
    ).toMatchObject({
      reason: 'over-memory-budget',
      needed: 1000,
      limit: 999,
    });
    expect(live({ maxGpuBytesPerRun: plan.gpuBytes - 1, maxCpuBytesPerRun: plan.cpuBytes - 1 })).toMatchObject({
      reason: 'over-memory-budget',
      needed: plan.gpuBytes,
      limit: plan.gpuBytes - 1,
    });
  });

  it('replay is exempt before anything else is looked at, even for a request that is otherwise refused', () => {
    const tiny = profileWith({ maxGpuBytesPerRun: 1, maxLiveSide: 1, maxRunMs: 0.001 });
    expect(
      admitFilterRun({ plan, profile: tiny, live: { gpuState: 'unavailable', maxTextureSize: 1 }, purpose: 'replay' })
    ).toMatchObject({ ok: true, gate: 'replay-exempt' });
  });
});

describe('the messages: number formatting a person reads', () => {
  const plan = planOf(GAUSS); // 20,000,052 GPU bytes (19.07 MiB), 16,000,052 CPU bytes (15.26 MiB)

  it('GPU memory: the need rounds up, the budget rounds down', () => {
    const refused = admitFilterRun({
      plan,
      profile: profileWith({ maxGpuBytesPerRun: plan.gpuBytes - 1 }),
      live: LIVE,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'over-memory-budget' });
    expect((refused as { message: string }).message).toBe(
      "Gaussian Blur on this 1000 x 1000 layer needs an estimated 20 MiB of GPU memory; this device's measured budget is 19 MiB. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged."
    );
  });

  it('CPU memory: the need rounds up, the budget rounds down', () => {
    const refused = admitFilterRun({
      plan,
      profile: profileWith({ maxCpuBytesPerRun: plan.cpuBytes - 1 }),
      live: LIVE,
    });
    expect((refused as { message: string }).message).toBe(
      "Gaussian Blur on this 1000 x 1000 layer needs an estimated 16 MiB of memory; this device's measured budget is 15 MiB. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged."
    );
  });

  it('live side', () => {
    const refused = admitFilterRun({ plan, profile: profileWith({ maxLiveSide: 999 }), live: LIVE });
    expect((refused as { message: string }).message).toBe(
      'Gaussian Blur on this 1000 x 1000 layer is past what this device was measured to handle (999 pixels on a side). This is an estimate from measurements on this hardware. Try a smaller layer. Your image is unchanged.'
    );
  });

  it('texture limit groups thousands with commas and never uses a locale', () => {
    const wide = planOf({ ...GAUSS, width: 20_000, height: 1 });
    const refused = admitFilterRun({ plan: wide, profile: null, live: LIVE });
    expect((refused as { message: string }).message).toBe(
      'Gaussian Blur cannot run on this 20000 x 1 layer: this GPU takes at most 16,384 pixels on a side. Your image is unchanged.'
    );
    const lost = admitFilterRun({ plan, profile: null, live: { gpuState: 'restoring', maxTextureSize: null } });
    expect((lost as { message: string }).message).toBe(
      'Gaussian Blur needs the GPU, which is restoring right now. Your image is unchanged.'
    );
    const none = admitFilterRun({ plan, profile: null, live: { gpuState: 'unavailable', maxTextureSize: null } });
    expect((none as { message: string }).message).toBe(
      'Gaussian Blur needs the GPU, which is not available in this browser. Your image is unchanged.'
    );
  });

  it('MiB figures of a thousand or more are grouped: "2,686 MiB" and "1,081 MiB"', () => {
    const fringe = planOf({
      type: 'other.fringe-reduction',
      params: { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 },
      width: 8000,
      height: 8000,
    });
    expect(fringe.gpuBytes).toBe(44 * 64_000_000 + 65_536); // 2,816,065,536 bytes = 2685.5 MiB
    const refused = admitFilterRun({ plan: fringe, profile: bigProfile(), live: LIVE });
    expect((refused as { message: string }).message).toBe(
      "Reduce Color Fringing on this 8000 x 8000 layer needs an estimated 2,686 MiB of GPU memory; this device's measured budget is 1,081 MiB. This is an estimate and the real need can be higher. Try a smaller layer. Your image is unchanged."
    );
  });

  it('time: a whole stack is estimated in seconds rounded up and its budget rounded down', () => {
    // 16 Unsharp Mask r = 2 at 4 MP: 4.3 + 4 x 4.5 + 16 x 4 x (5.9 + 0.038 x 6) = 414.492 ms against 350 ms.
    const stack = {
      version: 2,
      edge: 'clamp',
      filters: Array.from({ length: 16 }, (_, i) => ({
        id: `u${i}`,
        type: 'sharpen.unsharp-mask',
        algo: 1,
        enabled: true,
        params: { amount: 100, radius: 2, threshold: 0 },
      })),
    };
    const refused = admitFilterStack({
      stack,
      width: 2000,
      height: 2000,
      hasSelection: false,
      profile: profileWith({ maxStackMs: 350 }),
      live: LIVE,
    });
    expect(refused).toMatchObject({ ok: false, reason: 'over-time-budget', limit: 350 });
    expect((refused as { needed: number }).needed).toBeCloseTo(414.492, 6);
    expect((refused as { message: string }).message).toBe(
      'This filter stack on this 2000 x 2000 layer would take an estimated 0.5 s, longer than the 0.3 s this device allows for one step. This is an estimate. Try a smaller radius or layer. Your image is unchanged.'
    );
  });
});

describe('a TALL layer is judged by its larger side, and a sliced run reports no time', () => {
  it('a 1 x 20000 raster is over MAX_TEXTURE_SIZE 16384 (the height, not the width)', () => {
    const tall = planOf({ ...GAUSS, width: 1, height: 20_000 });
    expect(admitFilterRun({ plan: tall, profile: null, live: LIVE })).toMatchObject({
      ok: false,
      reason: 'needs-gpu',
      needed: 20_000,
      limit: 16_384,
    });
    expect(
      admitFilterRun({ plan: tall, profile: null, live: { gpuState: 'available', maxTextureSize: 20_000 } }).ok
    ).toBe(true);
  });

  it('a 100 x 1000 raster is over a live side of 999 (the height, not the width)', () => {
    const tall = planOf({ ...GAUSS, width: 100, height: 1000 });
    expect(admitFilterRun({ plan: tall, profile: profileWith({ maxLiveSide: 999 }), live: LIVE })).toMatchObject({
      ok: false,
      reason: 'over-memory-budget',
      needed: 1000,
      limit: 999,
    });
    expect(admitFilterRun({ plan: tall, profile: profileWith({ maxLiveSide: 1000 }), live: LIVE }).ok).toBe(true);
  });

  it('a sliced studio run is admitted with its memory but an estimate of ms: null', () => {
    const median = planOf({ type: 'noise.median', params: { radius: 3 }, width: 100, height: 100 });
    expect(admitFilterRun({ plan: median, profile: profileWith({}), live: LIVE })).toEqual({
      ok: true,
      gate: 'active',
      estimate: { gpuBytes: 0, cpuBytes: median.cpuBytes, ms: null },
    });
  });

  it('a planner refusal says what the planner said', () => {
    const box = planFilterPeak({
      type: 'blur.box',
      params: { radius: 1 },
      width: 1,
      height: 1,
      hasSelection: false,
      stackLength: 1,
    });
    expect(admitFilterRun({ plan: box, profile: null, live: LIVE })).toEqual({
      ok: false,
      reason: 'invalid-request',
      message: 'This filter cannot be run as asked: Box Blur has no GPU or sliced form to run live.',
    });
    const overflow = planFilterPeak({ ...GAUSS, width: 2 ** 30, height: 2 ** 30, hasSelection: false, stackLength: 1 });
    expect((admitFilterRun({ plan: overflow, profile: null, live: LIVE }) as { message: string }).message).toBe(
      "This layer is too large to filter: its estimated memory cannot be represented (a 1073741824 x 1073741824 raster's bytes are not a safe integer)."
    );
  });
});

describe('the selection reaches admission', () => {
  const selected = planOf({ ...GAUSS, hasSelection: true });
  // processor 12N + mask N, then the largest of building the mask (11N), the run (4N + 52) and the end (4N result + 4N
  // coverage output).
  const needed = 12_000_000 + 1_000_000 + 11_000_000;

  it('admitFilterStack counts the mask and the coverage output', () => {
    expect(selected.cpuBytes).toBe(needed);
    const stack = {
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'g', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 2 } }],
    };
    const run = (maxCpuBytesPerRun: number, hasSelection: boolean) =>
      admitFilterStack({
        stack,
        width: 1000,
        height: 1000,
        hasSelection,
        profile: profileWith({ maxCpuBytesPerRun }),
        live: LIVE,
      });
    expect(run(needed, true)).toMatchObject({ ok: true, gate: 'active', estimate: { cpuBytes: needed } });
    expect(run(needed - 1, true)).toMatchObject({ ok: false, reason: 'over-memory-budget', needed, limit: needed - 1 });
    expect(run(needed - 1, false)).toMatchObject({ ok: true }); // without a selection the same limit is plenty
  });

  it('gateFilterDialogRun counts it too', () => {
    setFilterBudgetProfile(profileWith({ maxCpuBytesPerRun: needed - 1 }));
    const request = { ...GAUSS, purpose: 'preview', gpuState: 'available', maxTextureSize: 16384 };
    expect(gateFilterDialogRun({ ...request, hasSelection: true })).toMatchObject({
      ok: false,
      code: 'over-memory-budget',
    });
    expect(gateFilterDialogRun({ ...request, hasSelection: false })).toEqual({ ok: true });
  });
});

describe('the freeze guard on a GPU filter (freezeGuard: enforce)', () => {
  const request = { ...GAUSS, hasSelection: false, purpose: 'commit', gpuState: 'available', maxTextureSize: 16384 };

  it('with no profile a GPU step is timed with the ADR reference model, not refused as needs-gpu', () => {
    expect(gateFilterDialogRun({ ...request, freezeGuard: 'enforce' })).toEqual({ ok: true });
  });

  it("with a profile the guard uses the PROFILE's cost model: 2454 ms refused, the ADR model's 329 ms would not be", () => {
    const wide = { ...request, width: 7000, height: 7000, freezeGuard: 'enforce' };
    expect(gateFilterDialogRun({ ...wide, freezeGuard: 'off' })).toEqual({ ok: true }); // no profile, guard off
    setFilterBudgetProfile(bigProfile());
    expect(gateFilterDialogRun({ ...wide, freezeGuard: 'off' })).toEqual({ ok: true }); // admitted by the budgets
    const refused = gateFilterDialogRun(wide);
    expect(refused).toMatchObject({ ok: false, code: 'over-replay-freeze-ceiling' });
    expect((refused as { message: string }).message).toContain('2.5 s');
    expect(gateFilterDialogRun({ ...wide, hasCheckpoint: true })).toEqual({ ok: true });
    expect(gateFilterDialogRun({ ...wide, purpose: 'preview' })).toEqual({ ok: true }); // the guard is for OK only
  });
});
