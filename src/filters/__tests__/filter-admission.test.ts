import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  admitFilterRun,
  admitFilterStack,
  gateFilterDialogRun,
  getFilterBudgetProfile,
  setFilterBudgetProfile,
} from '../filter-admission';
import {
  filterBudgetDigest,
  qualifyFilterBudgetProfile,
  type QualifiedFilterBudgetProfile,
} from '../filter-budget-profile';
import { planFilterPeak, type FilterMemoryPlan } from '../filter-memory-plan';
import { estimateReplayMs } from '../replay-cost';
import { FINGERPRINT, RECEIPT, profileFor, qualifiedFixture } from './filter-budget-fixtures';

const LIVE = { gpuState: 'available', maxTextureSize: 16384 } as const;

function planOf(input: Record<string, unknown>): FilterMemoryPlan {
  const plan = planFilterPeak({ hasSelection: false, stackLength: 1, ...input });
  if (!plan.ok) throw new Error(plan.detail);
  return plan;
}

/** A qualified profile with `limits` overriding the fixture's (each must still satisfy the derivation rule). */
function profileWith(limits: Record<string, number>): QualifiedFilterBudgetProfile {
  const base = profileFor([RECEIPT]);
  const profile = { ...base, limits: { ...base.limits, ...limits } };
  const result = qualifyFilterBudgetProfile({
    profile,
    expectedDigest: filterBudgetDigest(profile),
    receipts: [RECEIPT],
    observedFingerprint: FINGERPRINT,
  });
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.profile;
}

const GAUSS = { type: 'blur.gaussian', params: { radius: 2 }, width: 1000, height: 1000 };

afterEach(() => {
  setFilterBudgetProfile(null);
  vi.unstubAllGlobals();
});

describe('admitFilterRun: inactive until a qualified profile is injected', () => {
  it('admits anything the GPU can take when no profile is given', () => {
    const plan = planOf({ type: 'blur.gaussian', params: { radius: 64 }, width: 16384, height: 1525 });
    expect(admitFilterRun({ plan, profile: null, live: LIVE })).toEqual({ ok: true, gate: 'inactive', estimate: null });
  });

  it('a hand-made profile with qualified: true is not a profile', () => {
    const forged = {
      ...qualifiedFixture(),
      limits: { maxGpuBytesPerRun: 1, maxCpuBytesPerRun: 1, maxLiveSide: 1, maxRunMs: 1, maxStackMs: 1 },
    };
    expect(admitFilterRun({ plan: planOf(GAUSS), profile: forged, live: LIVE })).toMatchObject({
      ok: true,
      gate: 'inactive',
    });
    expect(setFilterBudgetProfile(forged)).toBe(false);
    expect(getFilterBudgetProfile()).toBeNull();
    const real = qualifiedFixture();
    expect(setFilterBudgetProfile(real)).toBe(true);
    expect(getFilterBudgetProfile()).toBe(real);
  });

  it('a hand-made plan is not a plan', () => {
    const forged = { ...planOf(GAUSS), gpuBytes: 0 };
    expect(admitFilterRun({ plan: forged, profile: qualifiedFixture(), live: LIVE })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
  });
});

describe('admitFilterRun: boundaries (needed = budget - 1, budget, budget + 1)', () => {
  const plan = planOf(GAUSS);
  const estimateMs = (() => {
    const e = estimateReplayMs(
      {
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'a', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 2 } }],
      },
      1_000_000,
      { gpu: 'available', model: qualifiedFixture().costModel }
    );
    if (!e.ok) throw new Error(e.detail);
    return e.ms;
  })();

  it('the fixture figures are the hand-computed ones', () => {
    // 1000 x 1000, r = 2 (halo 6, 13 taps): GPU 20N + 52, CPU 12N + 4N + 52; 4.3 + 1 MP * (4.5 + 1.9 + 0.038 * 6) ms.
    expect(plan.gpuBytes).toBe(20_000_052);
    expect(plan.cpuBytes).toBe(16_000_052);
    expect(estimateMs).toBeCloseTo(4.3 + 4.5 + 1.9 + 0.228, 12);
  });

  it.each([
    ['GPU bytes', 'maxGpuBytesPerRun', plan.gpuBytes, 'over-memory-budget'],
    ['CPU bytes', 'maxCpuBytesPerRun', plan.cpuBytes, 'over-memory-budget'],
    ['live side', 'maxLiveSide', 1000, 'over-memory-budget'],
    ['time', 'maxRunMs', estimateMs, 'over-time-budget'],
  ] as const)('%s', (_name, key, needed, reason) => {
    const run = (limit: number) => admitFilterRun({ plan, profile: profileWith({ [key]: limit }), live: LIVE });
    expect(run(needed + 1)).toMatchObject({ ok: true, gate: 'active' }); // needed = budget - 1
    expect(run(needed)).toMatchObject({ ok: true, gate: 'active' }); // needed = budget
    const refused = run(needed - 1); // needed = budget + 1
    expect(refused).toMatchObject({ ok: false, reason, needed, limit: needed - 1 });
    expect((refused as { message: string }).message).toContain('estimate');
  });

  it('an admitted run reports its estimate', () => {
    expect(admitFilterRun({ plan, profile: profileWith({}), live: LIVE })).toEqual({
      ok: true,
      gate: 'active',
      estimate: { gpuBytes: plan.gpuBytes, cpuBytes: plan.cpuBytes, ms: estimateMs },
    });
  });

  it('a sliced studio run is not timed (it yields) but its memory is', () => {
    const median = planOf({ type: 'noise.median', params: { radius: 50 }, width: 1000, height: 1000 });
    expect(admitFilterRun({ plan: median, profile: profileWith({ maxRunMs: 0.001 }), live: LIVE })).toMatchObject({
      ok: true,
    });
    expect(
      admitFilterRun({ plan: median, profile: profileWith({ maxCpuBytesPerRun: median.cpuBytes - 1 }), live: LIVE })
    ).toMatchObject({
      ok: false,
      reason: 'over-memory-budget',
    });
  });
});

describe('admitFilterRun: needs-gpu and replay', () => {
  const plan = planOf(GAUSS);

  it.each(['unknown', 'lost', 'restoring', 'blocked', 'unavailable'] as const)(
    'refuses a GPU plan when the GPU is %s, with or without a profile',
    (gpuState) => {
      for (const profile of [null, qualifiedFixture()]) {
        expect(admitFilterRun({ plan, profile, live: { gpuState, maxTextureSize: null } })).toMatchObject({
          ok: false,
          reason: 'needs-gpu',
        });
      }
    }
  );

  it('refuses a side over MAX_TEXTURE_SIZE: equal is admitted, one more is refused', () => {
    expect(admitFilterRun({ plan, profile: null, live: { gpuState: 'available', maxTextureSize: 1000 } }).ok).toBe(
      true
    );
    expect(admitFilterRun({ plan, profile: null, live: { gpuState: 'available', maxTextureSize: 999 } })).toMatchObject(
      {
        ok: false,
        reason: 'needs-gpu',
        needed: 1000,
        limit: 999,
      }
    );
  });

  it('a sliced studio filter needs no GPU', () => {
    const median = planOf({ type: 'noise.median', params: { radius: 1 }, width: 10, height: 10 });
    expect(
      admitFilterRun({ plan: median, profile: null, live: { gpuState: 'blocked', maxTextureSize: null } }).ok
    ).toBe(true);
  });

  it('never refuses replay: no GPU, over every budget, even an overflowing plan', () => {
    const tiny = profileWith({ maxGpuBytesPerRun: 1, maxCpuBytesPerRun: 1, maxLiveSide: 1, maxRunMs: 0.001 });
    const overflow = planFilterPeak({ ...GAUSS, width: 2 ** 30, height: 2 ** 30, hasSelection: false, stackLength: 1 });
    for (const p of [plan, overflow]) {
      expect(
        admitFilterRun({ plan: p, profile: tiny, live: { gpuState: 'lost', maxTextureSize: null }, purpose: 'replay' })
      ).toEqual({
        ok: true,
        gate: 'replay-exempt',
        estimate: null,
      });
    }
  });

  it('exempts replay before reading live metadata for either pure entry point', () => {
    let liveReads = 0;
    const absentLive = { purpose: 'replay' };
    const throwingLive = Object.defineProperty({ purpose: 'replay' }, 'live', {
      enumerable: true,
      get: () => {
        liveReads += 1;
        throw new Error('replay must not read live metadata');
      },
    });
    const expected = { ok: true, gate: 'replay-exempt', estimate: null };

    for (const admit of [admitFilterRun, admitFilterStack]) {
      expect(admit(absentLive)).toEqual(expected);
      expect(admit(throwingLive)).toEqual(expected);
    }
    expect(liveReads).toBe(0);
  });

  it.each(['preview', 'commit'] as const)('keeps %s dependent on readable live metadata', (purpose) => {
    for (const admit of [admitFilterRun, admitFilterStack]) {
      expect(admit({ purpose })).toMatchObject({ ok: false, reason: 'invalid-request' });
    }
  });

  it('still refuses malformed purposes at both pure entry points', () => {
    for (const admit of [admitFilterRun, admitFilterStack]) {
      expect(admit({ purpose: 'export', live: LIVE })).toMatchObject({ ok: false, reason: 'invalid-request' });
    }
    expect(admitFilterRun({ plan, profile: null, live: LIVE, purpose: null })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
  });

  it('an overflowing plan is over the memory budget, with or without a profile', () => {
    const overflow = planFilterPeak({ ...GAUSS, width: 2 ** 30, height: 2 ** 30, hasSelection: false, stackLength: 1 });
    expect(admitFilterRun({ plan: overflow, profile: null, live: LIVE })).toMatchObject({
      ok: false,
      reason: 'over-memory-budget',
    });
  });
});

describe('admitFilterRun: refuses before any allocation and never throws', () => {
  it('allocates no raster-sized array and no canvas', () => {
    const plan = planOf({ ...GAUSS, width: 4000, height: 4000 });
    const profile = profileWith({ maxGpuBytesPerRun: 1 });
    const canvas = vi.fn();
    vi.stubGlobal('OffscreenCanvas', canvas);
    const Original = Uint8ClampedArray;
    let allocated = 0;
    vi.stubGlobal(
      'Uint8ClampedArray',
      class extends Original {
        constructor(...args: unknown[]) {
          super(...(args as [number]));
          allocated += this.byteLength;
        }
      }
    );
    const result = admitFilterRun({ plan, profile, live: LIVE });
    vi.stubGlobal('Uint8ClampedArray', Original);
    expect(result).toMatchObject({ ok: false, reason: 'over-memory-budget' });
    expect(allocated).toBe(0);
    expect(canvas).not.toHaveBeenCalled();
  });

  it.each([
    ['not an object', null],
    ['no live', { plan: planOf(GAUSS), profile: null }],
    ['bad gpu state', { plan: planOf(GAUSS), profile: null, live: { gpuState: 'fine', maxTextureSize: 1 } }],
    ['bad texture size', { plan: planOf(GAUSS), profile: null, live: { gpuState: 'available', maxTextureSize: -1 } }],
    ['bad purpose', { plan: planOf(GAUSS), profile: null, live: LIVE, purpose: 'export' }],
    [
      'a getter',
      Object.defineProperty({ plan: planOf(GAUSS), profile: null }, 'live', { get: () => LIVE, enumerable: true }),
    ],
    [
      'a plan refusal',
      {
        plan: planFilterPeak({
          type: 'blur.box',
          params: { radius: 1 },
          width: 1,
          height: 1,
          hasSelection: false,
          stackLength: 1,
        }),
        profile: null,
        live: LIVE,
      },
    ],
  ])('%s is invalid-request', (_name, input) => {
    expect(() => admitFilterRun(input)).not.toThrow();
    expect(admitFilterRun(input)).toMatchObject({ ok: false, reason: 'invalid-request' });
  });
});

describe('admitFilterRun: hostile plans and requests are refused unread', () => {
  const real = () => planOf(GAUSS);

  it('a revocable proxy, a throwing trap and a revoked proxy never throw', () => {
    const { proxy, revoke } = Proxy.revocable(real(), {});
    const throwing = new Proxy(real(), {
      isExtensible: () => {
        throw new Error('trap');
      },
      get: () => {
        throw new Error('trap');
      },
      getOwnPropertyDescriptor: () => {
        throw new Error('trap');
      },
    });
    for (const plan of [proxy, throwing]) {
      expect(() => admitFilterRun({ plan, profile: null, live: LIVE })).not.toThrow();
      expect(admitFilterRun({ plan, profile: null, live: LIVE })).toMatchObject({
        ok: false,
        reason: 'invalid-request',
      });
    }
    revoke();
    expect(admitFilterRun({ plan: proxy, profile: null, live: LIVE })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(admitFilterRun(throwing)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(admitFilterStack(throwing)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(gateFilterDialogRun(throwing)).toMatchObject({ ok: false, code: 'invalid-request' });
  });

  it('a frozen object with accessors posing as a refusal is not read', () => {
    const get = vi.fn(() => 'overflow');
    const forged = Object.freeze(
      Object.defineProperties({}, { ok: { get: () => false, enumerable: true }, reason: { get, enumerable: true } })
    );
    expect(admitFilterRun({ plan: forged, profile: null, live: LIVE })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(get).not.toHaveBeenCalled();
    const forgedRefusal = Object.freeze({ ok: false, reason: 'overflow', detail: 'x' });
    expect(admitFilterRun({ plan: forgedRefusal, profile: null, live: LIVE })).toMatchObject({
      reason: 'invalid-request',
    });
  });

  it("the planner's own refusals keep their meaning", () => {
    const refused = planFilterPeak({
      type: 'blur.box',
      params: { radius: 1 },
      width: 1,
      height: 1,
      hasSelection: false,
      stackLength: 1,
    });
    expect(admitFilterRun({ plan: refused, profile: null, live: LIVE })).toMatchObject({ reason: 'invalid-request' });
  });
});

describe('admitFilterStack: the stack bound (audit A5)', () => {
  const entry = (i: number, radius = 2) => ({
    id: `g${i}`,
    type: 'blur.gaussian',
    algo: 1,
    enabled: true,
    params: { radius },
  });
  const stackOf = (n: number) => ({
    version: 2,
    edge: 'clamp',
    filters: Array.from({ length: n }, (_, i) => entry(i)),
  });
  const one = 1.9 + 0.038 * 6; // one Gaussian entry at 1 MP, without the processor's fixed and per-MP terms
  const stackMs = (n: number) => 4.3 + 4.5 + n * one;

  it("sums the entries' time against maxStackMs: budget - 1, budget, budget + 1", () => {
    const needed = stackMs(16);
    const run = (limit: number) =>
      admitFilterStack({
        stack: stackOf(16),
        width: 1000,
        height: 1000,
        hasSelection: false,
        profile: profileWith({ maxStackMs: limit }),
        live: LIVE,
      });
    expect(run(needed + 1).ok).toBe(true);
    expect(run(needed + 1e-9).ok).toBe(true);
    expect(run(needed - 1)).toMatchObject({ ok: false, reason: 'over-time-budget' });
  });

  it('the GPU peak of a stack is one run; its CPU peak the largest run with the result it reads', () => {
    const single = planOf(GAUSS);
    const run = (cpu: number) =>
      admitFilterStack({
        stack: stackOf(4),
        width: 1000,
        height: 1000,
        hasSelection: false,
        profile: profileWith({ maxGpuBytesPerRun: single.gpuBytes, maxCpuBytesPerRun: cpu }),
        live: LIVE,
      });
    // 12N processor + carried 4N + readback 4N + 52 bytes of weights.
    expect(run(20_000_052)).toMatchObject({ ok: true, gate: 'active' });
    expect(run(20_000_051)).toMatchObject({ ok: false, reason: 'over-memory-budget', needed: 20_000_052 });
  });

  it('reads the stack once: a getter that changes per read cannot split the memory and time checks', () => {
    let reads = 0;
    const stack = { version: 2, edge: 'clamp' } as Record<string, unknown>;
    Object.defineProperty(stack, 'filters', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? [entry(0)] : Array.from({ length: 16 }, (_, i) => entry(i, 64));
      },
    });
    const result = admitFilterStack({
      stack,
      width: 1000,
      height: 1000,
      hasSelection: false,
      profile: profileWith({ maxStackMs: stackMs(1) + 1e-9 }),
      live: LIVE,
    });
    expect(result).toMatchObject({ ok: true, gate: 'active' });
    expect((result as { estimate: { ms: number } }).estimate.ms).toBeCloseTo(stackMs(1), 9);
    expect(reads).toBe(1);
  });

  it('MAX_FILTER_STACK_LENGTH still bounds the stack, and replay is exempt', () => {
    expect(
      admitFilterStack({ stack: stackOf(17), width: 10, height: 10, hasSelection: false, profile: null, live: LIVE })
    ).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(
      admitFilterStack({
        stack: stackOf(16),
        width: 10,
        height: 10,
        hasSelection: false,
        profile: profileWith({ maxStackMs: 0.001 }),
        live: LIVE,
        purpose: 'replay',
      })
    ).toMatchObject({ ok: true, gate: 'replay-exempt' });
  });

  it('refuses an explicit null purpose instead of defaulting it to preview', () => {
    expect(
      admitFilterStack({
        stack: stackOf(1),
        width: 10,
        height: 10,
        hasSelection: false,
        profile: null,
        live: LIVE,
        purpose: null,
      })
    ).toMatchObject({ ok: false, reason: 'invalid-request' });
  });
});

describe('gateFilterDialogRun: the integration seam', () => {
  const request = { ...GAUSS, hasSelection: false, purpose: 'preview', gpuState: 'available', maxTextureSize: 16384 };

  it('admits with no profile, refuses needs-gpu always, and applies the injected profile', () => {
    expect(gateFilterDialogRun(request)).toEqual({ ok: true });
    expect(gateFilterDialogRun({ ...request, gpuState: 'lost' })).toMatchObject({ ok: false, code: 'needs-gpu' });
    setFilterBudgetProfile(profileWith({ maxGpuBytesPerRun: 1 }));
    expect(gateFilterDialogRun(request)).toMatchObject({ ok: false, code: 'over-memory-budget' });
  });

  it('the freeze guard is off by default: OK is admitted whatever the replay estimate', () => {
    const surface = {
      ...request,
      type: 'blur.surface',
      params: { radius: 16, threshold: 30 },
      width: 4000,
      height: 3000,
    };
    expect(gateFilterDialogRun({ ...surface, purpose: 'commit' })).toEqual({ ok: true });
    expect(gateFilterDialogRun({ ...surface, purpose: 'commit', freezeGuard: 'off' })).toEqual({ ok: true });
    expect(gateFilterDialogRun({ ...surface, purpose: 'commit', freezeGuard: 'on' })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
  });

  /*
   * The thresholds the brief states: with the reference model (processor 4.3 ms + 4.5 ms/MP) and studio-bands' cost
   * (Median and Dust & Scratches 600 + 22 r ns per pixel; Surface Blur 200 + 16 taps ns, taps(1) = 5, taps(5) = 81),
   * OK is refused above (2000 - 4.3) / (4.5 + ns) MP (ns per pixel is ms per megapixel).
   */
  it.each([
    ['noise.median', { radius: 1 }, 1995.7 / (4.5 + 622)],
    ['noise.dust-and-scratches', { radius: 1, threshold: 0 }, 1995.7 / (4.5 + 622)],
    ['blur.surface', { radius: 1, threshold: 15 }, 1995.7 / (4.5 + 280)],
    ['blur.surface', { radius: 5, threshold: 15 }, 1995.7 / (4.5 + 1496)],
  ])('with freezeGuard enforce, %s %j is refused just above its threshold', (type, params, thresholdMp) => {
    expect(thresholdMp).toBeGreaterThan(1.3);
    const at = (pixels: number) =>
      gateFilterDialogRun({
        ...request,
        type,
        params,
        width: pixels,
        height: 1,
        maxTextureSize: null,
        purpose: 'commit',
        freezeGuard: 'enforce',
      });
    const pixels = Math.floor(thresholdMp * 1_000_000);
    expect(at(pixels)).toEqual({ ok: true });
    expect(at(pixels + 2)).toMatchObject({ ok: false, code: 'over-replay-freeze-ceiling' });
  });

  it('a GPU max side that is unknown (null or absent) skips the texture check instead of refusing', () => {
    for (const maxTextureSize of [null, undefined]) {
      expect(gateFilterDialogRun({ ...request, maxTextureSize })).toEqual({ ok: true });
    }
    const { maxTextureSize: _absent, ...withoutSide } = request;
    expect(gateFilterDialogRun(withoutSide)).toEqual({ ok: true });
    expect(gateFilterDialogRun({ ...request, maxTextureSize: 999 })).toMatchObject({ ok: false, code: 'needs-gpu' });
    expect(
      admitFilterRun({ plan: planOf(GAUSS), profile: null, live: { gpuState: 'available', maxTextureSize: null } })
    ).toMatchObject({ ok: true });
  });

  it.each(['x', Number.NaN, -5, 0, 1.5])('a garbage max side %s is invalid-request at every entry point', (side) => {
    const wide = { ...request, width: 20_000, height: 1 };
    expect(gateFilterDialogRun({ ...wide, maxTextureSize: side })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    expect(gateFilterDialogRun({ ...request, maxTextureSize: side })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    expect(gateFilterDialogRun({ ...request, gpuState: 'unavailable', maxTextureSize: side })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    for (const gpuState of ['available', 'unavailable', 'lost']) {
      expect(
        admitFilterRun({ plan: planOf(GAUSS), profile: null, live: { gpuState, maxTextureSize: side } })
      ).toMatchObject({
        ok: false,
        reason: 'invalid-request',
      });
    }
  });

  it('with freezeGuard enforce, refuses a sliced step whose replay would freeze past 2 s, unless checkpointed', () => {
    const surface = {
      ...request,
      type: 'blur.surface',
      params: { radius: 16, threshold: 30 },
      width: 4000,
      height: 3000,
    };
    expect(gateFilterDialogRun({ ...surface, freezeGuard: 'enforce' })).toEqual({ ok: true });
    const refused = gateFilterDialogRun({ ...surface, purpose: 'commit', freezeGuard: 'enforce' });
    expect(refused).toMatchObject({ ok: false, code: 'over-replay-freeze-ceiling' });
    expect((refused as { message: string }).message).toContain('estimate');
    expect(gateFilterDialogRun({ ...surface, purpose: 'commit', hasCheckpoint: true, freezeGuard: 'enforce' })).toEqual(
      {
        ok: true,
      }
    );
    expect(
      gateFilterDialogRun({
        ...request,
        type: 'noise.median',
        params: { radius: 1 },
        purpose: 'commit',
        freezeGuard: 'enforce',
      })
    ).toEqual({ ok: true });
  });

  it('hostile requests are typed refusals', () => {
    expect(gateFilterDialogRun(null)).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(gateFilterDialogRun({ ...request, purpose: 'replay' })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    expect(gateFilterDialogRun({ ...request, params: { radius: Number.POSITIVE_INFINITY } })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    expect(gateFilterDialogRun({ ...request, width: 2 ** 30, height: 2 ** 30 })).toMatchObject({
      ok: false,
      code: 'over-memory-budget',
    });
  });
});
