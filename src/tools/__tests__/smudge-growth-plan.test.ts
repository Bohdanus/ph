/**
 * PEWORK-303: literal-fixture tests for the pure Smudge v2 growth planner, plus an independent BigInt oracle over seeded
 * small cases. The oracle restates the allocation model from smudgeV2.ts in a different shape (BigInt, half-open
 * rectangles, explicit lifetimes) so a shared mistake in arithmetic cannot hide.
 */
import { describe, expect, it } from 'vitest';

import { applySmudgePickupToRegion, planSmudgePickup, type SmudgePickupToolArgs } from '../smudgePickup.ts';

import { planSmudgeGrowth, type GrowthPlanInput, type GrowthPlanResult } from '../smudge-growth-plan.ts';

const base = (over: Partial<GrowthPlanInput> = {}): GrowthPlanInput => ({
  layer: { width: 32, height: 32 },
  region: { x: -10, y: -10, width: 50, height: 50 },
  sampleAllLayers: false,
  fingerPainting: false,
  diameter: 1,
  ...over,
});

const planned = (result: GrowthPlanResult) => {
  if (result.kind !== 'planned' && result.kind !== 'no-growth') throw new Error(`expected a plan, got ${result.kind}`);
  return result;
};
const phaseTotals = (result: GrowthPlanResult) => {
  if (!('phases' in result)) throw new Error(`no phases on ${result.kind}`);
  return Object.fromEntries(result.phases.map((p) => [p.name, p.totalBytes]));
};

describe('planSmudgeGrowth: literal geometry and bytes', () => {
  it('a contained dab is no-growth, NOT zero-cost: the work canvas, read-back, engine scratch and a late identity copy are charged', () => {
    // layer 100x100 = 40,000 B; region 50x50 = 2,500 px = 10,000 B; union == layer.
    const result = planned(
      planSmudgeGrowth(base({ layer: { width: 100, height: 100 }, region: { x: 10, y: 10, width: 50, height: 50 } }))
    );
    expect(result.kind).toBe('no-growth');
    expect(result.union).toEqual({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 });
    expect(result.workBytes).toBe(40_000);
    expect(result.regionBytes).toBe(10_000);
    expect(result.outputCanvas).toBe('proven-reused');
    // engine = 2,500 px * 33 (two Float32 rasters + touched mask) = 82,500, + brush buffers for diameter 1: 2 * 5^2 * 16 = 800 + 160 = 960
    expect(phaseTotals(result)).toEqual({
      'work-canvas': 80_000, // source 40,000 + work 40,000
      'region-readback': 90_000,
      'pickup-engine': 173_460,
      output: 173_460, // reused: nothing more
      'identity-late': 213_460, // dirty=false: a layer-size copy while all of the above is live
    });
    expect(result.peakPhase).toBe('identity-late');
    expect(result.peakBytes).toBe(213_460);
    expect(result.additionalPeakBytes).toBe(173_460);
  });

  it('growth on the top-left charges a second, union-size output canvas next to the work canvas (not just the larger one)', () => {
    // layer 32x32 = 4,096 B. region (-10,-10) 50x50 -> union [-10,40)^2 = 50x50 = 10,000 B.
    const result = planned(planSmudgeGrowth(base()));
    expect(result.kind).toBe('planned');
    expect(result.union).toEqual({ left: -10, top: -10, right: 40, bottom: 40, width: 50, height: 50 });
    expect(result.workBytes).toBe(10_000);
    expect(result.outputCanvas).toBe('bounded');
    expect(phaseTotals(result)).toEqual({
      'work-canvas': 14_096,
      'region-readback': 24_096,
      'pickup-engine': 107_556, // + 83,460
      output: 117_556, // + a second 10,000
      'identity-late': 111_652, // + 4,096
    });
    expect(result.peakPhase).toBe('output');
    expect(result.additionalPeakBytes).toBe(113_460);
    // The second canvas is a separate charge on top of everything the engine holds.
    expect(phaseTotals(result).output - phaseTotals(result)['pickup-engine']).toBe(10_000);
  });

  it('negative offsets: a region left of and above the layer pulls the union origin negative; one pixel of overlap is not outside', () => {
    // region x=-49..0 (width 50) touches the layer at column 0 only -> overlap of one pixel, full path.
    const touching = planSmudgeGrowth(
      base({ layer: { width: 20, height: 20 }, region: { x: -49, y: -49, width: 50, height: 50 } })
    );
    expect(planned(touching).union).toEqual({ left: -49, top: -49, right: 20, bottom: 20, width: 69, height: 69 });
    // region x=-50..-1 (width 50): wholly outside, half-open -> identity guard applies.
    const outside = planSmudgeGrowth(
      base({ layer: { width: 20, height: 20 }, region: { x: -50, y: -50, width: 50, height: 50 } })
    );
    expect(outside).toMatchObject({ kind: 'identity', reason: 'region-outside-layer' });
  });

  it('the identity guard is half-open on EACH side separately: adjacent is outside, one pixel of overlap on that side is not', () => {
    // Layer 20x20. The other axis always overlaps the layer, so only the named side decides.
    const layer = { width: 20, height: 20 };
    const cases: Array<
      [
        string,
        { x: number; y: number; width: number; height: number },
        { x: number; y: number; width: number; height: number },
      ]
    > = [
      ['left', { x: -10, y: 5, width: 10, height: 5 }, { x: -10, y: 5, width: 11, height: 5 }],
      ['right', { x: 20, y: 5, width: 10, height: 5 }, { x: 19, y: 5, width: 10, height: 5 }],
      ['top', { x: 5, y: -10, width: 5, height: 10 }, { x: 5, y: -10, width: 5, height: 11 }],
      ['bottom', { x: 5, y: 20, width: 5, height: 10 }, { x: 5, y: 19, width: 5, height: 10 }],
    ];
    for (const [side, adjacent, overlapping] of cases) {
      expect(planSmudgeGrowth(base({ layer, region: adjacent })).kind, `${side} adjacent`).toBe('identity');
      expect(planSmudgeGrowth(base({ layer, region: overlapping })).kind, `${side} overlap`).not.toBe('identity');
    }
  });

  it('far Finger Painting and far Sample All Layers keep the full path: the identity guard only covers no-flags', () => {
    const far = { x: 5900, y: 3900, width: 90, height: 90 };
    const finger = planned(
      planSmudgeGrowth(base({ layer: { width: 32, height: 32 }, region: far, fingerPainting: true }))
    );
    expect(finger.kind).toBe('planned');
    expect(finger.union).toEqual({ left: 0, top: 0, right: 5990, bottom: 3990, width: 5990, height: 3990 });
    expect(finger.workBytes).toBe(5990 * 3990 * 4); // 95,601,... the S-I1b cost
    const sampled = planned(
      planSmudgeGrowth(base({ layer: { width: 32, height: 32 }, region: far, sampleAllLayers: true }))
    );
    expect(sampled.kind).toBe('planned');
    expect(planSmudgeGrowth(base({ layer: { width: 32, height: 32 }, region: far }))).toMatchObject({
      kind: 'identity',
    });
  });

  it('identical union geometry costs more with Sample All Layers: the composite canvas and its read-back (2R)', () => {
    const off = planned(planSmudgeGrowth(base()));
    const on = planned(planSmudgeGrowth(base({ sampleAllLayers: true })));
    expect(on.union).toEqual(off.union);
    expect(phaseTotals(on)).toEqual({
      'work-canvas': 14_096,
      'region-readback': 24_096,
      'composite-sample': 44_096, // + 2 * 10,000 (canvas and getImageData data)
      'pickup-engine': 127_556, // + 83,460: the same engine bytes (the composite raster takes the snapshot's slot)
      output: 137_556,
      'identity-late': 131_652,
    });
    expect(on.additionalPeakBytes - off.additionalPeakBytes).toBe(20_000);
  });

  it('region over the engine pixel limit is unsupported (legacy fallback), and exactly at the limit is planned', () => {
    const over = planSmudgeGrowth(
      base({
        layer: { width: 10, height: 10 },
        region: { x: 0, y: 0, width: 6000, height: 4001 },
        fingerPainting: true,
      })
    );
    expect(over).toEqual({
      kind: 'unsupported',
      code: 'legacy-fallback-oversized-region',
      regionPixels: 24_006_000,
      limit: 24_000_000,
    });
    const at = planSmudgeGrowth(
      base({
        layer: { width: 10, height: 10 },
        region: { x: 0, y: 0, width: 6000, height: 4000 },
        fingerPainting: true,
      })
    );
    expect(at.kind).toBe('planned');
  });

  it('an oversized region that is also wholly outside the layer is still the legacy renderer, not an identity (smudgeV2 checks the size first)', () => {
    const far = { layer: { width: 10, height: 10 }, region: { x: 100, y: 100, width: 6000, height: 4001 } };
    for (const flags of [
      { sampleAllLayers: false, fingerPainting: false },
      { sampleAllLayers: true, fingerPainting: false },
      { sampleAllLayers: false, fingerPainting: true },
    ]) {
      expect(planSmudgeGrowth(base({ ...far, ...flags })), JSON.stringify(flags)).toMatchObject({
        kind: 'unsupported',
        code: 'legacy-fallback-oversized-region',
        regionPixels: 24_006_000,
      });
    }
    // The same far region exactly at the limit, with no flags, is the identity: the size check is what decided above.
    const atLimit = planSmudgeGrowth(base({ ...far, region: { x: 100, y: 100, width: 6000, height: 4000 } }));
    expect(atLimit).toMatchObject({ kind: 'identity', reason: 'region-outside-layer' });
  });

  it('no region (the stroke is the identity) charges only a layer-size copy', () => {
    const result = planSmudgeGrowth(base({ region: null }));
    expect(result).toMatchObject({
      kind: 'identity',
      reason: 'no-region',
      layerBytes: 4_096,
      peakBytes: 8_192,
      additionalPeakBytes: 4_096,
    });
  });
});

describe('planSmudgeGrowth: caller budget (additional peak, retained source excluded)', () => {
  it('exact budget is accepted and one byte under is over-budget with the whole plan attached', () => {
    const need = planned(planSmudgeGrowth(base())).additionalPeakBytes; // 113,460
    expect(need).toBe(113_460);
    expect(planSmudgeGrowth(base({ budgetBytes: need })).kind).toBe('planned');
    const under = planSmudgeGrowth(base({ budgetBytes: need - 1 }));
    expect(under).toMatchObject({ kind: 'over-budget', budgetBytes: 113_459, needed: 113_460, shortBytes: 1 });
    expect(under.kind === 'over-budget' && under.plan.kind).toBe('planned');
  });

  it('a budget applies to identity plans too, and an invalid budget is rejected, never defaulted', () => {
    expect(planSmudgeGrowth(base({ region: null, budgetBytes: 4_095 })).kind).toBe('over-budget');
    expect(planSmudgeGrowth(base({ region: null, budgetBytes: 4_096 })).kind).toBe('identity');
    for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '5' as unknown as number]) {
      expect(planSmudgeGrowth(base({ budgetBytes: bad }))).toMatchObject({ kind: 'invalid', code: 'invalid-budget' });
    }
  });
});

describe('planSmudgeGrowth: proven final bounds (sameAsWork vs cropped output)', () => {
  // base(): layer 32x32, region (-10,-10) 50x50, union [-10,40)^2.

  it('final bounds equal to the union reuse the work canvas: no second canvas', () => {
    const result = planned(planSmudgeGrowth(base({ finalBounds: { left: -10, top: -10, right: 39, bottom: 39 } })));
    expect(result.outputCanvas).toBe('proven-reused');
    expect(phaseTotals(result).output).toBe(107_556);
    expect(result.peakPhase).toBe('identity-late');
    expect(result.peakBytes).toBe(111_652);
    expect(result.additionalPeakBytes).toBe(107_556);
  });

  it('final bounds smaller than the union build a cropped second canvas of exactly that size', () => {
    // final [-3,32) x [-3,32) = 35x35 = 4,900 B.
    const result = planned(planSmudgeGrowth(base({ finalBounds: { left: -3, top: -3, right: 31, bottom: 31 } })));
    expect(result.outputCanvas).toBe('proven-separate');
    expect(phaseTotals(result).output).toBe(107_556 + 4_900);
    expect(result.peakBytes).toBe(112_456);
    expect(result.additionalPeakBytes).toBe(108_360);
  });

  it('equal width but a shorter final height is still a cropped second canvas (reuse needs BOTH dimensions)', () => {
    // final [-10,40) x [-3,32) = 50 wide, 35 tall = 7,000 B.
    const result = planned(planSmudgeGrowth(base({ finalBounds: { left: -10, top: -3, right: 39, bottom: 31 } })));
    expect(result.outputCanvas).toBe('proven-separate');
    expect(phaseTotals(result).output).toBe(107_556 + 7_000);
    const tall = planned(planSmudgeGrowth(base({ finalBounds: { left: -3, top: -10, right: 31, bottom: 39 } })));
    expect(tall.outputCanvas).toBe('proven-separate');
  });

  it('the same stroke diverges at the byte: reused vs cropped vs unproven bound', () => {
    const reused = planned(
      planSmudgeGrowth(base({ finalBounds: { left: -10, top: -10, right: 39, bottom: 39 } }))
    ).additionalPeakBytes;
    const cropped = planned(
      planSmudgeGrowth(base({ finalBounds: { left: -3, top: -3, right: 31, bottom: 31 } }))
    ).additionalPeakBytes;
    const unproven = planned(planSmudgeGrowth(base())).additionalPeakBytes;
    expect([reused, cropped, unproven]).toEqual([107_556, 108_360, 113_460]);
    expect(
      planSmudgeGrowth(base({ finalBounds: { left: -3, top: -3, right: 31, bottom: 31 }, budgetBytes: 108_360 })).kind
    ).toBe('planned');
    expect(
      planSmudgeGrowth(base({ finalBounds: { left: -3, top: -3, right: 31, bottom: 31 }, budgetBytes: 108_359 })).kind
    ).toBe('over-budget');
  });

  it('final bounds that do not contain the layer or escape the union are invalid, not clamped', () => {
    for (const fb of [
      { left: 1, top: -10, right: 39, bottom: 39 }, // does not contain column 0
      { left: -10, top: -10, right: 30, bottom: 39 }, // does not reach the layer's right edge (31)
      { left: -11, top: -10, right: 39, bottom: 39 }, // escapes the union on the left
      { left: -10, top: -10, right: 40, bottom: 39 }, // escapes on the right
      { left: -10.5, top: -10, right: 39, bottom: 39 },
      // the same four on the vertical side, which the horizontal rows above do not exercise
      { left: -10, top: 5, right: 39, bottom: 39 }, // does not contain row 0
      { left: -10, top: -10, right: 39, bottom: 10 }, // does not reach the layer's bottom edge (31)
      { left: -10, top: -11, right: 39, bottom: 39 }, // escapes the union at the top
      { left: -10, top: -10, right: 39, bottom: 40 }, // escapes at the bottom
    ]) {
      expect(planSmudgeGrowth(base({ finalBounds: fb })), JSON.stringify(fb)).toMatchObject({
        kind: 'invalid',
        code: 'invalid-final-bounds',
      });
    }
  });

  it('every side of finalBounds must be a safe integer even when the fraction would sit inside the allowed range', () => {
    // Each value is inside the union and contains the layer once rounded, so only the integer check can refuse it.
    for (const fb of [
      { left: -9.5, top: -10, right: 39, bottom: 39 },
      { left: -10, top: -9.5, right: 39, bottom: 39 },
      { left: -10, top: -10, right: 38.5, bottom: 39 },
      { left: -10, top: -10, right: 39, bottom: 38.5 },
      { left: Number.NaN, top: -10, right: 39, bottom: 39 },
      { left: -10, top: -10, right: Infinity, bottom: 39 },
      { left: '-10', top: -10, right: 39, bottom: 39 },
    ]) {
      expect(planSmudgeGrowth(base({ finalBounds: fb as never })), JSON.stringify(fb)).toMatchObject({
        kind: 'invalid',
        code: 'invalid-final-bounds',
      });
    }
  });

  it('a finalBounds that is not an object is invalid-final-bounds, and a null one is not read as unreadable input', () => {
    for (const fb of [null, 5, 'x', true]) {
      expect(planSmudgeGrowth(base({ finalBounds: fb as never })), String(fb)).toMatchObject({
        kind: 'invalid',
        code: 'invalid-final-bounds',
      });
    }
  });

  it('on no-growth the only valid finalBounds is the layer itself; anything else is invalid, not ignored', () => {
    const noGrowth = base({ layer: { width: 100, height: 100 }, region: { x: 10, y: 10, width: 50, height: 50 } });
    const ok = planSmudgeGrowth({ ...noGrowth, finalBounds: { left: 0, top: 0, right: 99, bottom: 99 } });
    expect(planned(ok).outputCanvas).toBe('proven-reused');
    for (const fb of [
      { left: -5, top: 0, right: 99, bottom: 99 },
      { left: 0, top: 0, right: 50, bottom: 99 },
      { left: 0.5, top: 0, right: 99, bottom: 99 },
    ]) {
      expect(planSmudgeGrowth({ ...noGrowth, finalBounds: fb })).toMatchObject({
        kind: 'invalid',
        code: 'invalid-final-bounds',
      });
    }
  });
});

describe('planSmudgeGrowth: brush buffers cost the brush, not the region', () => {
  const tiny = { layer: { width: 8, height: 8 }, region: { x: 0, y: 0, width: 8, height: 8 } };

  it('a 1500 px brush on an 8x8 region charges the two (ceil(d)+4)^2 Float32 dab buffers: about 72 MB', () => {
    // side 1504; 1504^2 = 2,262,016 px; * 32 bytes (two buffers of 4 floats) = 72,384,512; + 160 small arrays.
    // engine = 33 * 64 + 72,384,672 = 72,386,784; total = 256 (source) + 256 (work) + 256 (read-back) + engine.
    const result = planned(planSmudgeGrowth(base({ ...tiny, diameter: 1500 })));
    expect(phaseTotals(result)['pickup-engine']).toBe(72_387_552);
  });

  it('diameter is clamped like the engine: above 1500 is 1500, below 1 is 1, a fractional diameter rounds up', () => {
    const engine = (diameter: number) => phaseTotals(planSmudgeGrowth(base({ ...tiny, diameter })))['pickup-engine'];
    expect(engine(99_999)).toBe(engine(1500));
    expect(engine(0.25)).toBe(engine(1));
    expect(engine(10.2)).toBe(engine(11));
    expect(engine(11)).toBeGreaterThan(engine(10));
  });

  it.each([0, -3, Number.NaN, Infinity, '12' as unknown as number, undefined as unknown as number])(
    'diameter %s is invalid, never defaulted',
    (diameter) => {
      expect(planSmudgeGrowth(base({ diameter }))).toMatchObject({ kind: 'invalid', code: 'invalid-diameter' });
    }
  );
});

describe('planSmudgeGrowth: refusals and overflow', () => {
  it.each([
    ['not an object', null, 'not-an-object'],
    ['layer width 0', base({ layer: { width: 0, height: 5 } }), 'invalid-layer'],
    ['layer fractional', base({ layer: { width: 5.5, height: 5 } }), 'invalid-layer'],
    ['layer NaN', base({ layer: { width: Number.NaN, height: 5 } }), 'invalid-layer'],
    ['region width 0', base({ region: { x: 0, y: 0, width: 0, height: 5 } }), 'invalid-region'],
    ['region width negative', base({ region: { x: 0, y: 0, width: -5, height: 5 } }), 'invalid-region'],
    ['region height 0', base({ region: { x: 0, y: 0, width: 5, height: 0 } }), 'invalid-region'],
    ['region height negative', base({ region: { x: 0, y: 0, width: 5, height: -5 } }), 'invalid-region'],
    ['region height fractional', base({ region: { x: 0, y: 0, width: 5, height: 2.5 } }), 'invalid-region'],
    ['region not an object', base({ region: 5 as never }), 'invalid-region'],
    ['region fractional x', base({ region: { x: 0.5, y: 0, width: 5, height: 5 } }), 'invalid-region'],
    ['region Infinity y', base({ region: { x: 0, y: Infinity, width: 5, height: 5 } }), 'invalid-region'],
    ['flags not boolean', base({ sampleAllLayers: 1 as unknown as boolean }), 'invalid-flags'],
  ])('%s -> invalid %s', (_name, input, code) => {
    expect(planSmudgeGrowth(input as GrowthPlanInput)).toMatchObject({ kind: 'invalid', code });
  });

  it('signed endpoint arithmetic that overflows is a typed overflow even though width and height are separately safe', () => {
    // x = MAX_SAFE and width 1: x + width is not a safe integer; width and height themselves are tiny.
    const high = planSmudgeGrowth(
      base({ region: { x: Number.MAX_SAFE_INTEGER, y: 0, width: 1, height: 1 }, fingerPainting: true })
    );
    expect(high).toMatchObject({ kind: 'invalid', code: 'overflow' });
    // Far negative origin: union width = right - left overflows (needs a flag to bypass the identity guard).
    const low = planSmudgeGrowth(
      base({ region: { x: -Number.MAX_SAFE_INTEGER, y: 0, width: 1, height: 1 }, fingerPainting: true })
    );
    expect(low).toMatchObject({ kind: 'invalid', code: 'overflow' });
  });

  it('bytes that overflow with a safe pixel product are overflow; a layer at 2^26 x 2^26 is overflow', () => {
    const huge = planSmudgeGrowth(base({ layer: { width: 2 ** 26, height: 2 ** 26 }, region: null }));
    expect(huge).toMatchObject({ kind: 'invalid', code: 'overflow' });
  });

  it('an input whose properties throw is an invalid result, not an exception', () => {
    const hostile = {
      get layer(): never {
        throw new Error('boom');
      },
    };
    expect(planSmudgeGrowth(hostile as unknown as GrowthPlanInput)).toMatchObject({
      kind: 'invalid',
      code: 'unreadable-input',
    });
    for (const odd of [undefined, 5, 'x', [], () => 1]) {
      expect(planSmudgeGrowth(odd as unknown as GrowthPlanInput).kind).toBe('invalid');
    }
  });

  it('never throws and never mutates its input', () => {
    const input = base({ finalBounds: { left: -3, top: -3, right: 31, bottom: 31 }, budgetBytes: 1_000_000 });
    const frozen = JSON.stringify(input);
    Object.freeze(input.layer);
    Object.freeze(input.region);
    expect(() => planSmudgeGrowth(input)).not.toThrow();
    expect(JSON.stringify(input)).toBe(frozen);
  });
});

/** Independent oracle: BigInt, restated from the allocation list in smudgeV2.ts. */
function oracle(input: GrowthPlanInput): { kind: string; peak?: bigint; additional?: bigint } {
  const W = BigInt(input.layer.width);
  const H = BigInt(input.layer.height);
  const S = W * H * 4n;
  if (input.region === null) return { kind: 'identity', peak: 2n * S, additional: S };
  const rx = BigInt(input.region.x);
  const ry = BigInt(input.region.y);
  const rw = BigInt(input.region.width);
  const rh = BigInt(input.region.height);
  const px = rw * rh;
  if (px > 24_000_000n) return { kind: 'unsupported' };
  const outside = rx + rw <= 0n || rx >= W || ry + rh <= 0n || ry >= H;
  if (!input.sampleAllLayers && !input.fingerPainting && outside)
    return { kind: 'identity', peak: 2n * S, additional: S };
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const max = (a: bigint, b: bigint) => (a > b ? a : b);
  const uw = max(W, rx + rw) - min(0n, rx);
  const uh = max(H, ry + rh) - min(0n, ry);
  const work = uw * uh * 4n;
  const noGrowth = uw === W && uh === H && rx >= 0n && ry >= 0n;
  const region = px * 4n;
  const composite = input.sampleAllLayers ? 2n * region : 0n;
  // smudgeDabs: raster + (snapshot or composite raster) + touched mask + previous/next buffers + small arrays.
  const d = BigInt(Math.ceil(Math.min(1500, Math.max(1, input.diameter))));
  const engine = px * 33n + 2n * (d + 4n) * (d + 4n) * 16n + 160n;
  const out = noGrowth ? 0n : work;
  const live = S + work + region + composite + engine;
  const peak = max(live + out, live + S);
  return { kind: noGrowth ? 'no-growth' : 'planned', peak, additional: peak - S };
}

describe('planSmudgeGrowth vs an independent BigInt oracle (seeded)', () => {
  it('agrees on kind, peak and additional peak over 600 small seeded strokes', () => {
    let seed = 0x303;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const counts = { identity: 0, planned: 0, 'no-growth': 0 } as Record<string, number>;
    for (let i = 0; i < 600; i++) {
      const layer = { width: 1 + rnd(40), height: 1 + rnd(40) };
      // Every third stroke is wholly inside the layer, so the no-growth branch is exercised, not just hoped for.
      const contained = i % 3 === 0;
      const region = contained
        ? (() => {
            const x = rnd(layer.width);
            const y = rnd(layer.height);
            return { x, y, width: 1 + rnd(layer.width - x), height: 1 + rnd(layer.height - y) };
          })()
        : { x: rnd(120) - 60, y: rnd(120) - 60, width: 1 + rnd(70), height: 1 + rnd(70) };
      const input: GrowthPlanInput = {
        layer,
        region: i % 17 === 0 ? null : region,
        sampleAllLayers: rnd(2) === 1,
        fingerPainting: rnd(2) === 1,
        diameter: 1 + rnd(40) + (rnd(2) === 1 ? 0.5 : 0),
      };
      const got = planSmudgeGrowth(input);
      const want = oracle(input);
      expect(got.kind, JSON.stringify(input)).toBe(want.kind);
      if ('peakBytes' in got) {
        expect(BigInt(got.peakBytes), JSON.stringify(input)).toBe(want.peak);
        expect(BigInt(got.additionalPeakBytes), JSON.stringify(input)).toBe(want.additional);
      }
      counts[got.kind] = (counts[got.kind] ?? 0) + 1;
    }
    // The seed must exercise every branch or the agreement proves little.
    expect(counts.identity).toBeGreaterThan(20);
    expect(counts.planned).toBeGreaterThan(50);
    expect(counts['no-growth']).toBeGreaterThan(20);
  });
});

/**
 * The planner's engine number against what the REAL engine allocates. Float32Array/Float64Array/Uint8Array are replaced
 * by counting subclasses for the duration of one `applySmudgePickupToRegion` call (`slice()` builds through the species
 * constructor, so snapshots are counted too). This is the check that does not share the planner's reading of the source:
 * the BigInt oracle above only restates the model, this measures it.
 */
describe('planSmudgeGrowth engine bytes vs the real engine allocations', () => {
  const measureTypedArrayBytes = (run: () => void): number => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const originals = { Float32Array, Float64Array, Uint8Array };
    let bytes = 0;
    const counting = <T extends typeof Float32Array | typeof Float64Array | typeof Uint8Array>(Base: T): T => {
      class Counting extends (Base as typeof Float32Array) {
        constructor(...args: unknown[]) {
          super(...(args as [number]));
          bytes += this.byteLength;
        }
      }
      return Counting as unknown as T;
    };
    try {
      globals.Float32Array = counting(Float32Array);
      globals.Float64Array = counting(Float64Array);
      globals.Uint8Array = counting(Uint8Array);
      run();
    } finally {
      Object.assign(globals, originals);
    }
    return bytes;
  };

  const strokeArgs = (size: number): SmudgePickupToolArgs => ({
    toolName: 'smudge',
    size,
    hardness: 60,
    strength: 90,
    flow: 100,
    points: [
      { x: 28, y: 30 },
      { x: 70, y: 38 },
    ],
  });

  it.each([
    ['snapshot pickup (no Sample All Layers)', false, 12],
    ['composite pickup (Sample All Layers)', true, 12],
    ['a large brush on a small region', false, 90],
  ])('%s: the plan is exact for the engine allocations', (_name, sampleAll, size) => {
    const canvas = { width: 100, height: 80 };
    const args = strokeArgs(size);
    const plan = planSmudgePickup(args, canvas)!;
    expect(plan).not.toBeNull();
    const regionPixels = plan.region.width * plan.region.height;
    const pixels = new Uint8ClampedArray(regionPixels * 4);
    for (let i = 0; i < regionPixels; i++) pixels.set(i % 7 < 3 ? [200, 20, 30, 255] : [10, 90, 200, 255], i * 4);
    const pickup = sampleAll ? new Uint8ClampedArray(pixels) : undefined;
    let dirty: unknown = null;
    const measured = measureTypedArrayBytes(() => {
      dirty = applySmudgePickupToRegion(pixels, plan, args, pickup);
    });
    expect(dirty).not.toBeNull();

    const result = planSmudgeGrowth(
      base({
        layer: { width: plan.region.width, height: plan.region.height },
        region: { x: 0, y: 0, width: plan.region.width, height: plan.region.height },
        sampleAllLayers: sampleAll,
        diameter: plan.diameter,
      })
    );
    const totals = phaseTotals(result);
    const engine = totals['pickup-engine'] - totals['region-readback'] - (sampleAll ? 2 * regionPixels * 4 : 0);
    expect(measured).toBe(engine);
  });
});
