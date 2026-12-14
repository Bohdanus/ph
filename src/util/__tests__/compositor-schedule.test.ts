import { describe, expect, it } from 'vitest';
import {
  BATCH_PASS_BINDINGS,
  BLEND_IF_FLOOR,
  HALF_BELOW_ONE,
  HALF_MAX,
  HALF_SPACING_BELOW_ONE,
  LAYERS_PER_PASS,
  PASS_BOUNDARY_BYTES,
  WEBGL2_MIN_TEXTURE_UNITS,
  WEBGPU_LIMITS,
  applyFusedLut,
  batchLayers,
  blendIfWeight,
  buildFusedLut,
  classifyTile,
  compositeTile,
  cullingErrorAtThreshold,
  deltaEOk,
  dirtyTileRange,
  fullPlan,
  fuseRuns,
  fusionError,
  halfFromBits,
  haloRedundancy,
  isOccluder,
  lutBytes,
  passCost,
  passEvaluations,
  planTile,
  quantizeLutToHalf,
  sampledTextureCount,
  toHalf,
  type Adjustment,
  type BlendMode,
  type TileLayer,
} from '../compositor-schedule.ts';
import type { Rgb } from '../lut3d.ts';

const SIZE = 4;
const PIXELS = SIZE * SIZE;

const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const flat = (r: number, g: number, b: number, a: number): Float32Array => {
  const pixels = new Float32Array(PIXELS * 4);
  for (let p = 0; p < PIXELS; p++) pixels.set([r, g, b, a], p * 4);
  return pixels;
};

const layer = (
  id: string,
  pixels: Float32Array,
  options: { blend?: BlendMode; opacity?: number; knockout?: 'none' | 'deep' } = {}
): TileLayer => ({
  id,
  pixels,
  blend: options.blend ?? 'normal',
  opacity: options.opacity ?? 1,
  knockout: options.knockout ?? 'none',
});

const bits = (pixels: Float32Array): number[] => Array.from(pixels);

describe('half float', () => {
  it('has the limits of the format', () => {
    expect(halfFromBits(0x7bff)).toBe(HALF_MAX);
    expect(halfFromBits(0x3c00)).toBe(1);
    expect(halfFromBits(0x3bff)).toBe(HALF_BELOW_ONE);
    expect(HALF_BELOW_ONE).toBe(0.99951171875);
    expect(HALF_SPACING_BELOW_ONE).toBe(2 ** -11);
    expect(halfFromBits(0x0001)).toBe(2 ** -24);
    expect(halfFromBits(0x0400)).toBe(2 ** -14);
    expect(halfFromBits(0x8000)).toBe(-0);
    expect(halfFromBits(0xfc00)).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(halfFromBits(0x7e00))).toBe(true);
  });

  it('keeps every half as it is', () => {
    for (let b = 0; b < 0x7c00; b++) {
      const value = halfFromBits(b);
      expect(toHalf(value)).toBe(value);
      expect(toHalf(-value)).toBe(-value);
    }
  });

  it('rounds the neighbourhood of every midpoint the way the hardware does: ties to even', () => {
    for (let b = 0; b < 0x7bff; b++) {
      const lo = halfFromBits(b);
      const hi = halfFromBits(b + 1);
      const mid = (lo + hi) / 2;
      expect(toHalf(mid)).toBe(b % 2 === 0 ? lo : hi);
      expect(toHalf(mid - (hi - lo) / 8)).toBe(lo);
      expect(toHalf(mid + (hi - lo) / 8)).toBe(hi);
    }
  });

  it('agrees with the engine on random values over the whole range', () => {
    const random = mulberry32(7);
    for (let n = 0; n < 4000; n++) {
      const x = (random() - 0.5) * 2 ** (random() * 40 - 25);
      expect(toHalf(x)).toBe(Math.f16round(x));
    }
  });

  it('overflows to infinity from the midpoint above the largest half, and keeps subnormals', () => {
    expect(toHalf(65519.99)).toBe(HALF_MAX);
    expect(toHalf(65520)).toBe(Number.POSITIVE_INFINITY);
    expect(toHalf(-1e9)).toBe(Number.NEGATIVE_INFINITY);
    expect(toHalf(2 ** -24)).toBe(2 ** -24);
    expect(toHalf(2 ** -25)).toBe(0);
    expect(toHalf(1.5 * 2 ** -24)).toBe(2 ** -23);
    expect(toHalf(2 ** -25 + 2 ** -40)).toBe(2 ** -24);
    expect(toHalf(0)).toBe(0);
    expect(Object.is(toHalf(-0), -0)).toBe(true);
    expect(Number.isNaN(toHalf(Number.NaN))).toBe(true);
    expect(toHalf(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(toHalf(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('shows why no culling threshold below 1 is safe: the gap under 1 is the seam gate', () => {
    expect(cullingErrorAtThreshold(HALF_BELOW_ONE)).toBe(2 ** -11);
    expect(cullingErrorAtThreshold(HALF_BELOW_ONE)).toBeGreaterThan(4.8e-4);
    expect(cullingErrorAtThreshold(HALF_BELOW_ONE)).toBeLessThan(5e-4);
    expect(toHalf(0.9995)).toBe(HALF_BELOW_ONE);
    expect(toHalf(1 - 2 ** -12)).toBe(1);
    expect(toHalf(4096 * (1 - 2 ** -53))).toBe(4096);
    expect(toHalf(2 ** 15 * (1 - 2 ** -53))).toBe(32768);
    expect(toHalf(-(2 ** -14) * (1 - 2 ** -53))).toBe(-(2 ** -14));
  });
});

describe('classifying tiles and finding occluders', () => {
  it('tells empty, partial and opaque tiles apart', () => {
    expect(classifyTile(flat(0, 0, 0, 0))).toBe('empty');
    expect(classifyTile(flat(0.25, 0.25, 0.25, 1))).toBe('opaque');
    expect(classifyTile(flat(0.25, 0.25, 0.25, 0.5))).toBe('partial');
    const mostly = flat(0.25, 0.25, 0.25, 1);
    mostly[7] = HALF_BELOW_ONE;
    expect(classifyTile(mostly)).toBe('partial');
    const nearly = flat(0, 0, 0, 0);
    nearly[7] = 0.125;
    expect(classifyTile(nearly)).toBe('partial');
  });

  it('does not call a tile that adds light with no alpha empty', () => {
    expect(classifyTile(flat(0.25, 0, 0, 0))).toBe('partial');
    expect(classifyTile(flat(0, 0.25, 0, 0))).toBe('partial');
    expect(classifyTile(flat(0, 0, 0.25, 0))).toBe('partial');
    const lone = flat(0, 0, 0, 0);
    lone[PIXELS * 4 - 2] = 0.5;
    expect(classifyTile(lone)).toBe('partial');
  });

  it('an alpha that is NaN is neither empty nor opaque', () => {
    const broken = flat(0.5, 0.5, 0.5, 1);
    broken[7] = Number.NaN;
    expect(classifyTile(broken)).toBe('partial');
    expect(isOccluder(layer('a', broken))).toBe(false);
  });

  it('opaque means alpha only: colour above 1 does not matter', () => {
    expect(classifyTile(flat(8, 8, 8, 1))).toBe('opaque');
  });

  it('the opacity threshold exists to measure a threshold, and is off by default', () => {
    const almost = flat(0.5, 0.5, 0.5, HALF_BELOW_ONE);
    expect(classifyTile(almost)).toBe('partial');
    expect(classifyTile(almost, 0.9995)).toBe('opaque');
    expect(classifyTile(almost, HALF_BELOW_ONE)).toBe('opaque');
    expect(classifyTile(flat(0.5, 0.5, 0.5, 0.999), 0.9995)).toBe('partial');
  });

  it('an occluder is Normal, at full opacity, not a knockout, and exactly opaque', () => {
    const opaque = flat(0.5, 0.25, 0.125, 1);
    expect(isOccluder(layer('a', opaque))).toBe(true);
    expect(isOccluder(layer('a', opaque, { blend: 'multiply' }))).toBe(false);
    expect(isOccluder(layer('a', opaque, { opacity: 0.75 }))).toBe(false);
    expect(isOccluder(layer('a', opaque, { opacity: HALF_BELOW_ONE }))).toBe(false);
    expect(isOccluder(layer('a', opaque, { knockout: 'deep' }))).toBe(false);
    expect(isOccluder(layer('a', flat(0.5, 0.25, 0.125, HALF_BELOW_ONE)))).toBe(false);
    expect(isOccluder(layer('a', flat(0.5, 0.25, 0.125, HALF_BELOW_ONE)), 0.9995)).toBe(true);
    expect(isOccluder(layer('a', flat(0, 0, 0, 0)))).toBe(false);
  });
});

describe('the reference compositor', () => {
  it('composites premultiplied Normal over: s + (1 - sa) d', () => {
    const out = compositeTile([layer('bg', flat(0.5, 0.25, 0.125, 1)), layer('top', flat(0.25, 0, 0.125, 0.5))], SIZE);
    expect(Array.from(out.subarray(0, 4))).toEqual([0.25 + 0.25, 0.125, 0.125 + 0.0625, 1]);
  });

  it('applies fill opacity to colour and alpha', () => {
    const out = compositeTile(
      [layer('bg', flat(0.5, 0.5, 0.5, 1)), layer('top', flat(0.5, 0.5, 0.5, 1), { opacity: 0.25 })],
      SIZE
    );
    expect(Array.from(out.subarray(0, 4))).toEqual([0.125 + 0.375, 0.5, 0.5, 1]);
  });

  it('composites premultiplied Multiply: s (1 - ab) + d (1 - sa) + s d', () => {
    const out = compositeTile(
      [layer('bg', flat(0.5, 0.5, 0.5, 1)), layer('top', flat(0.25, 0.125, 0.5, 0.5), { blend: 'multiply' })],
      SIZE
    );
    expect(Array.from(out.subarray(0, 4))).toEqual([
      0.25 * 0 + 0.5 * 0.5 + 0.25 * 0.5,
      0.5 * 0.5 + 0.125 * 0.5,
      0.5 * 0.5 + 0.5 * 0.5,
      1,
    ]);
    const alone = compositeTile([layer('top', flat(0.25, 0.125, 0.5, 0.5), { blend: 'multiply' })], SIZE);
    expect(Array.from(alone.subarray(0, 4))).toEqual([0.25, 0.125, 0.5, 0.5]);
  });

  it('stores every step as a half, rounding ties to even', () => {
    const out = compositeTile(
      [layer('bg', flat(0.5, 0.5, 0.5, 1)), layer('top', flat(0.5, 0.5, 0.5, 0.0009765625), { opacity: 0.5 })],
      SIZE
    );
    expect(0.25 + 0.5 * (1 - 2 ** -11)).toBe(0.75 - 2 ** -12);
    expect(Array.from(out.subarray(0, 4))).toEqual([0.75, 0.75, 0.75, 1]);
    for (const value of out) expect(toHalf(value)).toBe(value);
  });

  it('a Deep knockout replaces what is under it by the bottom layer where its shape is, then composites', () => {
    const background = layer('bg', flat(0.5, 0.25, 0.125, 1));
    const photo = layer('photo', flat(0, 0.75, 0, 1));
    const text = flat(0, 0, 0, 0);
    text.set([0.25, 0.25, 0.25, 0.5], 0);
    text.set([0, 0, 0, 1], 4);
    const knock = layer('text', text, { knockout: 'deep', opacity: 0 });
    const out = compositeTile([background, photo, knock], SIZE);
    expect(Array.from(out.subarray(0, 4))).toEqual([0.25, 0.5, 0.0625, 1]);
    expect(Array.from(out.subarray(4, 8))).toEqual([0.5, 0.25, 0.125, 1]);
    expect(Array.from(out.subarray(8, 12))).toEqual([0, 0.75, 0, 1]);
  });

  it('a Deep knockout with fill keeps its own colour over the revealed bottom layer', () => {
    const text = flat(0.25, 0.25, 0.25, 0.5);
    const out = compositeTile(
      [
        layer('bg', flat(0.5, 0.25, 0.125, 1)),
        layer('photo', flat(0, 0.75, 0, 1)),
        layer('text', text, { knockout: 'deep', opacity: 1 }),
      ],
      SIZE
    );
    expect(Array.from(out.subarray(0, 4))).toEqual([0.25 + 0.5 * 0.25, 0.25 + 0.5 * 0.5, 0.25 + 0.5 * 0.0625, 1]);
  });

  it('the bottom layer ignores its own knockout flag, even where it is partly transparent', () => {
    const out = compositeTile([layer('bg', flat(0.25, 0.25, 0.25, 0.5), { knockout: 'deep' })], SIZE);
    expect(Array.from(out.subarray(0, 4))).toEqual([0.25, 0.25, 0.25, 0.5]);
  });

  it('reveals the bottom layer at its own fill opacity', () => {
    const out = compositeTile(
      [
        layer('bg', flat(0.5, 0.5, 0.5, 1), { opacity: 0.5 }),
        layer('photo', flat(0, 0, 0, 1)),
        layer('text', flat(0, 0, 0, 1), { knockout: 'deep', opacity: 0 }),
      ],
      SIZE
    );
    expect(Array.from(out.subarray(0, 4))).toEqual([0.25, 0.25, 0.25, 0.5]);
  });

  it('a Multiply knockout multiplies with the revealed backdrop, alpha included', () => {
    const stack = [
      layer('bg', flat(0.5, 0.5, 0.5, 1)),
      layer('top', flat(0.25, 0.25, 0.25, 1), { blend: 'multiply', knockout: 'deep', opacity: 0.5 }),
    ];
    const out = compositeTile(stack, SIZE, { steps: [1], culled: [0], root: 0 });
    expect(Array.from(out.subarray(0, 4))).toEqual([0.3125, 0.3125, 0.3125, 1]);
  });

  it('the full plan composites every layer and keeps the bottom one as the root', () => {
    const stack = [layer('a', flat(0.5, 0.5, 0.5, 1)), layer('b', flat(0.25, 0.25, 0.25, 0.5))];
    expect(fullPlan(stack)).toEqual({ steps: [0, 1], culled: [], root: 0 });
    expect(fullPlan([])).toEqual({ steps: [], culled: [], root: null });
    expect(Array.from(compositeTile([], SIZE))).toEqual(new Array<number>(PIXELS * 4).fill(0));
  });
});

describe('culling is exact', () => {
  const photo = (): Float32Array => {
    const random = mulberry32(3);
    const pixels = new Float32Array(PIXELS * 4);
    for (let p = 0; p < PIXELS; p++) {
      pixels.set(
        [Math.floor(random() * 16) / 16, Math.floor(random() * 16) / 16, Math.floor(random() * 16) / 16, 1],
        p * 4
      );
    }
    return pixels;
  };

  it('culls what is under an opaque photo in the middle of the stack, bit for bit', () => {
    const stack = [
      layer('background', flat(0.5, 0.25, 0.125, 1)),
      layer('haze', flat(0.25, 0, 0, 0.5), { blend: 'multiply' }),
      layer('photo', photo()),
      layer('glow', flat(0.125, 0.125, 0.125, 0.25)),
      layer('shade', flat(0.0625, 0.0625, 0.0625, 0.5), { blend: 'multiply', opacity: 0.5 }),
    ];
    const plan = planTile(stack);
    expect(plan.steps).toEqual([2, 3, 4]);
    expect(plan.culled).toEqual([0, 1]);
    expect(plan.root).toBeNull();
    expect(bits(compositeTile(stack, SIZE, plan))).toEqual(bits(compositeTile(stack, SIZE)));
  });

  it('culls every layer under the topmost of several occluders, and nothing above it', () => {
    const stack = [
      layer('a', flat(0.5, 0.5, 0.5, 1)),
      layer('b', photo()),
      layer('c', flat(0.25, 0.25, 0.25, 0.5)),
      layer('d', flat(0.75, 0.5, 0.25, 1)),
      layer('e', flat(0.125, 0, 0, 0.5)),
    ];
    const plan = planTile(stack);
    expect(plan.culled).toEqual([0, 1, 2]);
    expect(plan.steps).toEqual([3, 4]);
  });

  it('culls empty layers wherever they are, and keeps layers that only add light', () => {
    const stack = [
      layer('a', flat(0.5, 0.5, 0.5, 1)),
      layer('empty', flat(0, 0, 0, 0)),
      layer('glow', flat(0.25, 0, 0, 0)),
      layer('emptyMultiply', flat(0, 0, 0, 0), { blend: 'multiply' }),
      layer('emptyKnockout', flat(0, 0, 0, 0), { knockout: 'deep' }),
    ];
    const plan = planTile(stack);
    expect(plan.culled).toEqual([1, 3, 4]);
    expect(plan.steps).toEqual([0, 2]);
    expect(plan.root).toBeNull();
    expect(bits(compositeTile(stack, SIZE, plan))).toEqual(bits(compositeTile(stack, SIZE)));
    const wrong = { steps: [0], culled: [1, 2, 3, 4], root: null };
    expect(bits(compositeTile(stack, SIZE, wrong))).not.toEqual(bits(compositeTile(stack, SIZE)));
  });

  it('a stack with no occluder keeps every layer that draws', () => {
    const stack = [
      layer('a', flat(0.5, 0.5, 0.5, 1), { opacity: 0.75 }),
      layer('b', flat(0.5, 0.5, 0.5, 1), { blend: 'multiply' }),
      layer('c', flat(0.5, 0.5, 0.5, HALF_BELOW_ONE)),
    ];
    expect(planTile(stack).steps).toEqual([0, 1, 2]);
    expect(planTile(stack).culled).toEqual([]);
    expect(planTile([]).steps).toEqual([]);
    expect(planTile([]).root).toBeNull();
  });

  it('keeps the Background for a Deep knockout above an opaque photo that covers it', () => {
    const text = flat(0, 0, 0, 0);
    text.set([0, 0, 0, 1], 0);
    text.set([0, 0, 0, 1], 4);
    const stack = [
      layer('background', flat(0.5, 0.25, 0.125, 1)),
      layer('photo', flat(0, 0.75, 0, 1)),
      layer('text', text, { knockout: 'deep', opacity: 0 }),
    ];
    const plan = planTile(stack);
    expect(plan.culled).toEqual([0]);
    expect(plan.steps).toEqual([1, 2]);
    expect(plan.root).toBe(0);
    const full = compositeTile(stack, SIZE);
    expect(Array.from(full.subarray(0, 4))).toEqual([0.5, 0.25, 0.125, 1]);
    expect(Array.from(full.subarray(8, 12))).toEqual([0, 0.75, 0, 1]);
    expect(bits(compositeTile(stack, SIZE, plan))).toEqual(bits(full));
    const naive = { steps: plan.steps, culled: plan.culled, root: null };
    expect(Array.from(compositeTile(stack, SIZE, naive).subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(bits(compositeTile(stack, SIZE, naive))).not.toEqual(bits(full));
  });

  it('needs no root when the only knockout is empty or the bottom layer itself', () => {
    expect(planTile([layer('bg', flat(0.5, 0.5, 0.5, 1), { knockout: 'deep' })]).root).toBeNull();
    const stack = [layer('bg', flat(0.5, 0.5, 0.5, 1)), layer('empty', flat(0, 0, 0, 0), { knockout: 'deep' })];
    expect(planTile(stack).root).toBeNull();
  });

  it('is bit-identical to the full composite over random stacks, with knockouts and HDR', () => {
    const random = mulberry32(2026);
    const levels = [0, 0.0625, 0.25, 0.5, 0.75, HALF_BELOW_ONE, 1];
    let culledSomething = 0;
    let withRoot = 0;
    for (let trial = 0; trial < 300; trial++) {
      const count = 2 + Math.floor(random() * 8);
      const stack: TileLayer[] = [];
      for (let n = 0; n < count; n++) {
        const kind = random();
        const pixels = new Float32Array(PIXELS * 4);
        for (let p = 0; p < PIXELS; p++) {
          const alpha = kind < 0.2 ? 0 : kind < 0.5 ? 1 : levels[Math.floor(random() * levels.length)]!;
          const scale = random() < 0.1 ? 8 : 1;
          pixels.set(
            [
              toHalf((Math.floor(random() * 17) / 16) * alpha * scale),
              toHalf((Math.floor(random() * 17) / 16) * alpha * scale),
              toHalf((Math.floor(random() * 17) / 16) * alpha * scale),
              alpha,
            ],
            p * 4
          );
        }
        stack.push(
          layer(`l${n}`, pixels, {
            blend: random() < 0.3 ? 'multiply' : 'normal',
            opacity: random() < 0.6 ? 1 : [0, 0.25, 0.5, 0.75][Math.floor(random() * 4)]!,
            knockout: random() < 0.2 ? 'deep' : 'none',
          })
        );
      }
      const plan = planTile(stack);
      if (plan.culled.length > 0) culledSomething++;
      if (plan.root !== null) withRoot++;
      expect(bits(compositeTile(stack, SIZE, plan))).toEqual(bits(compositeTile(stack, SIZE)));
    }
    expect(culledSomething).toBeGreaterThan(100);
    expect(withRoot).toBeGreaterThan(30);
  });

  it('a threshold at the largest half under 1 is not exact: it loses up to 2^-11 of the backdrop', () => {
    const almost = HALF_BELOW_ONE;
    const stack = [layer('bg', flat(1, 1, 1, 1)), layer('top', flat(0.5, 0.5, 0.5, almost))];
    const exact = planTile(stack);
    expect(exact.culled).toEqual([]);
    const threshold = planTile(stack, 0.9995);
    expect(threshold.culled).toEqual([0]);
    const full = compositeTile(stack, SIZE);
    const culled = compositeTile(stack, SIZE, threshold);
    expect(full[0]! - culled[0]!).toBe(2 ** -11);
    expect(full[3]! - culled[3]!).toBe(2 ** -11);
    expect(full[0]! - culled[0]!).toBeLessThan(5e-4);
    expect(full[0]! - culled[0]!).toBeGreaterThan(0.97 * 5e-4);
    const hdr = [layer('bg', flat(8, 8, 8, 1)), layer('top', flat(0.5, 0.5, 0.5, almost))];
    const hdrError = compositeTile(hdr, SIZE)[0]! - compositeTile(hdr, SIZE, planTile(hdr, 0.9995))[0]!;
    expect(hdrError).toBe(8 * 2 ** -11);
    expect(hdrError).toBeGreaterThan(7 * 5e-4);
  });
});

describe('batches and the Blend If halo', () => {
  it('has the redundancy the ticket computes for one halo ring of a 16 x 16 workgroup', () => {
    expect(haloRedundancy(1)).toBe(324 / 256);
    expect(haloRedundancy(1)).toBeCloseTo(1.2656, 4);
    expect(haloRedundancy(0)).toBe(1);
    expect(haloRedundancy(2)).toBe(400 / 256);
    expect(haloRedundancy(1, 8)).toBe(100 / 64);
  });

  it('charges the halo to the layers under a Blend If layer, not to the layers above it', () => {
    const none = [false, false, false, false, false, false, false, false];
    expect(passEvaluations(none)).toBe(8);
    expect(passEvaluations([false, true], 8)).toBe(100 / 64 + 1);
    const top = [...none];
    top[7] = true;
    expect(passEvaluations(top)).toBe(7 * (324 / 256) + 1);
    const first = [...none];
    first[0] = true;
    expect(passEvaluations(first)).toBe(8);
    const middle = [...none];
    middle[3] = true;
    expect(passEvaluations(middle)).toBe(3 * (324 / 256) + 5);
  });

  it('halos compound when a second Blend If layer needs the output of the first', () => {
    const two = [false, false, false, true, false, false, false, true];
    expect(passEvaluations(two)).toBe(3 * (400 / 256) + 4 * (324 / 256) + 1);
    const all = new Array<boolean>(8).fill(true);
    let expected = 0;
    for (let i = 0; i < 8; i++) expected += ((16 + 2 * (7 - i)) / 16) ** 2;
    expect(passEvaluations(all)).toBe(expected);
    expect(passEvaluations(all) / 8).toBeGreaterThan(2.1);
  });

  it('splits layers into passes of eight, in order', () => {
    const flags = new Array<boolean>(20).fill(false);
    expect(batchLayers(flags, LAYERS_PER_PASS, false).map((b) => b.length)).toEqual([8, 8, 4]);
    expect(batchLayers(flags).map((b) => b.length)).toEqual([8, 8, 4]);
    expect(batchLayers(flags).flat()).toEqual(flags.map((_, i) => i));
    expect(batchLayers([], 8)).toEqual([]);
    expect(batchLayers([false], 8)).toEqual([[0]]);
    expect(batchLayers(new Array<boolean>(8).fill(false))).toEqual([[0, 1, 2, 3, 4, 5, 6, 7]]);
    expect(batchLayers(flags, 3, false)[0]).toEqual([0, 1, 2]);
  });

  it('starts a pass at every Blend If layer, unless it already is first', () => {
    const flags = new Array<boolean>(20).fill(false);
    flags[5] = true;
    flags[11] = true;
    expect(batchLayers(flags)).toEqual([[0, 1, 2, 3, 4], [5, 6, 7, 8, 9, 10], [11, 12, 13, 14, 15, 16, 17, 18], [19]]);
    const first = [true, false, false];
    expect(batchLayers(first)).toEqual([[0, 1, 2]]);
    const adjacent = [true, true, true];
    expect(batchLayers(adjacent)).toEqual([[0], [1], [2]]);
    expect(batchLayers(flags, 8, false)).toEqual([
      [0, 1, 2, 3, 4, 5, 6, 7],
      [8, 9, 10, 11, 12, 13, 14, 15],
      [16, 17, 18, 19],
    ]);
  });

  it('measures the trade: cutting before Blend If layers costs a pass, not work', () => {
    const flags = new Array<boolean>(20).fill(false);
    flags[5] = true;
    flags[11] = true;
    const full = passCost(flags, 8, false);
    expect(full.passes).toBe(3);
    expect(full.boundaryBytes).toBe(2 * PASS_BOUNDARY_BYTES);
    expect(full.evaluations).toBe(5 * (324 / 256) + 3 + (3 * (324 / 256) + 5) + 4);
    expect(full.evaluations / 20).toBeCloseTo(1.10625, 6);
    const cut = passCost(flags);
    expect(cut.passes).toBe(4);
    expect(cut.boundaryBytes).toBe(3 * PASS_BOUNDARY_BYTES);
    expect(cut.evaluations).toBe(20);
    expect(PASS_BOUNDARY_BYTES).toBe(16);
  });

  it('a Blend If layer at the top of every pass is the worst case: 23 percent more work', () => {
    const flags = new Array<boolean>(8).fill(false);
    flags[7] = true;
    const full = passCost(flags, 8, false);
    expect(full.evaluations / 8).toBeCloseTo(1.2324, 4);
    expect(full.evaluations / 8).toBeLessThan(haloRedundancy(1));
    expect(passCost(flags).evaluations).toBe(8);
  });

  it('weighs a split by how far the metric is past the threshold, over one gradient step', () => {
    expect(blendIfWeight(0.5, 0.5, 0.01)).toBe(0.5);
    expect(blendIfWeight(0.505, 0.5, 0.01)).toBeCloseTo(1, 12);
    expect(blendIfWeight(0.495, 0.5, 0.01)).toBeCloseTo(0, 12);
    expect(blendIfWeight(0.5025, 0.5, 0.01)).toBeCloseTo(0.75, 12);
    expect(blendIfWeight(0.4975, 0.5, 0.01)).toBeCloseTo(0.25, 12);
    expect(blendIfWeight(0.6, 0.5, 0.01)).toBe(1);
    expect(blendIfWeight(0.4, 0.5, 0.01)).toBe(0);
    expect(blendIfWeight(0.5 + BLEND_IF_FLOOR, 0.5, 0)).toBe(1);
    expect(blendIfWeight(0.5 + BLEND_IF_FLOOR / 4, 0.5, 0)).toBeCloseTo(0.75, 12);
    expect(BLEND_IF_FLOOR).toBe(0.65 / 4096);
  });

  describe('edge quality of the four options on a slanted gradient', () => {
    // The metric is a plane m = k (x cos a + y sin a) with a slope of k per pixel; a row of weights is summed
    // and compared with the exact area to the right of the edge, in pixels.
    const rowStats = (angle: number, width: (k: number) => number): { error: number; grey: number } => {
      const k = 1 / 256;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const threshold = 0.5;
      const W = 128;
      const offset = threshold - k * 118 * cos;
      let error = 0;
      let grey = 0;
      let rows = 0;
      for (let y = 0; y < 400; y++) {
        let sum = 0;
        let rowGrey = 0;
        for (let x = 0; x < W; x++) {
          const m = k * ((x + 0.5) * cos + (y + 0.5) * sin) + offset;
          const w = blendIfWeight(m, threshold, width(k));
          sum += w;
          rowGrey += 2 * Math.min(w, 1 - w);
        }
        const edge = 118 - (y + 0.5) * (sin / cos);
        if (edge > 8 && edge < W - 8) {
          error = Math.max(error, Math.abs(sum - (W - edge)));
          grey += rowGrey;
          rows++;
        }
      }
      return { error, grey: grey / rows };
    };
    const rowError = (angle: number, width: (k: number) => number): number => rowStats(angle, width).error;

    it('with the gradient of the metric the edge is within 0.08 px and about one pixel wide', () => {
      for (const angle of [0.2, 0.6, 0.9]) {
        const { error, grey } = rowStats(angle, (k) => k);
        expect(error).toBeLessThan(0.08);
        expect(grey).toBeGreaterThan(0.5);
        expect(grey).toBeLessThan(0.85);
      }
      expect(rowError(0.2, (k) => k)).toBeLessThan(0.012);
      expect(rowError(0.9, (k) => k)).toBeGreaterThan(0.05);
    });

    it('with no gradient (the source metric is flat, or the fixed floor) it is a hard step: up to half a pixel', () => {
      for (const angle of [0.2, 0.6, 0.9]) {
        for (const width of [() => 0, () => BLEND_IF_FLOOR]) {
          const { error, grey } = rowStats(angle, width);
          expect(error).toBeGreaterThan(0.44);
          expect(error).toBeLessThanOrEqual(0.5);
          expect(grey).toBeLessThan(0.05);
        }
      }
    });

    it('with the gradient of the wrong metric, a shallower one aliases and a steeper one blurs', () => {
      for (const angle of [0.2, 0.6, 0.9]) {
        expect(rowError(angle, (k) => k / 8)).toBeGreaterThan(0.38);
        const steep = rowStats(angle, (k) => 8 * k);
        expect(steep.error).toBeLessThan(0.02);
        expect(steep.grey).toBeGreaterThan(4);
        expect(rowStats(angle, (k) => k / 2).error).toBeGreaterThan(0.09);
      }
    });
  });
});

describe('adjustment fusion', () => {
  const luma = (c: Rgb): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const mapRgb = (c: Rgb, f: (x: number) => number): Rgb => [f(c[0]), f(c[1]), f(c[2])];
  const exposure: Adjustment = { name: 'exposure', pointwise: true, apply: (c) => mapRgb(c, (x) => x * Math.SQRT2) };
  const contrast: Adjustment = {
    name: 'contrast',
    pointwise: true,
    apply: (c) => mapRgb(c, (x) => (x <= 0 ? 0 : 0.18 * (x / 0.18) ** 1.15)),
  };
  const saturation: Adjustment = {
    name: 'saturation',
    pointwise: true,
    apply: (c) => {
      const y = luma(c);
      return mapRgb(c, (x) => y + 1.25 * (x - y));
    },
  };
  const balance: Adjustment = {
    name: 'balance',
    pointwise: true,
    apply: (c) => [c[0] * 1.08, c[1], c[2] * 0.92],
  };
  const rolloff: Adjustment = {
    name: 'rolloff',
    pointwise: true,
    apply: (c) => mapRgb(c, (x) => (x <= 4 ? x : 4 + 2 * (1 - Math.exp(-(x - 4) / 2)))),
  };
  const run = [exposure, contrast, saturation, balance, rolloff];
  const local: Adjustment = { name: 'local contrast', pointwise: false };

  const values = [0, 0.001, 0.01, 0.05, 0.18, 0.5, 1, 2, 4, 8, 16, 64];
  const grid: Rgb[] = [];
  for (const r of values) for (const g of values) for (const b of values) grid.push([r, g, b]);
  const sdrMid = grid.filter((c) => c.every((x) => x >= 0.01 && x <= 1));
  const hdrMid = grid.filter((c) => c.some((x) => x > 1) && Math.max(...c) <= 8 && Math.min(...c) >= 0.05);
  const hdrAll = grid.filter((c) => c.some((x) => x > 1));

  it('sizes the lattice as the ticket computes it', () => {
    expect(lutBytes(33)).toBe(287_496);
    expect(lutBytes(49)).toBe(941_192);
    expect(lutBytes(65)).toBe(2_197_000);
    expect(lutBytes(17)).toBe(39_304);
  });

  it('fuses only runs of two or more pointwise adjustments, and any neighbour reader breaks the run', () => {
    const runs = fuseRuns([exposure, contrast, local, saturation, balance, rolloff]);
    expect(runs.map((r) => [r.fused, r.adjustments.map((a) => a.name)])).toEqual([
      [true, ['exposure', 'contrast']],
      [false, ['local contrast']],
      [true, ['saturation', 'balance', 'rolloff']],
    ]);
    expect(fuseRuns([exposure]).map((r) => r.fused)).toEqual([false]);
    expect(fuseRuns([local, local]).map((r) => r.fused)).toEqual([false, false]);
    expect(fuseRuns([])).toEqual([]);
    expect(fuseRuns([exposure, local, contrast]).map((r) => r.fused)).toEqual([false, false, false]);
    const readsNeighbours: Adjustment = { name: 'reads neighbours', pointwise: false, apply: (c) => c };
    expect(fuseRuns([exposure, readsNeighbours, contrast]).map((r) => r.fused)).toEqual([false, false, false]);
    const unusable: Adjustment = { name: 'claims pointwise, has no function', pointwise: true };
    expect(fuseRuns([exposure, unusable, contrast]).map((r) => r.fused)).toEqual([false, false, false]);
  });

  it('bakes 33 nodes behind the shaper by default', () => {
    const byDefault = buildFusedLut(run);
    const explicit = buildFusedLut(run, 33, true);
    expect(byDefault.size).toBe(33);
    expect(Array.from(byDefault.data)).toEqual(Array.from(explicit.data));
    expect(Array.from(applyFusedLut(byDefault, [8, 8, 8]))).toEqual(
      Array.from(applyFusedLut(explicit, [8, 8, 8], true))
    );
  });

  it('reproduces a mid-gray closely', () => {
    const lut = buildFusedLut(run, 33);
    const gray: Rgb = [0.18, 0.18, 0.18];
    const direct = run.reduce<Rgb>((v, a) => a.apply!(v), gray);
    expect(deltaEOk(direct, applyFusedLut(lut, gray))).toBeLessThan(0.002);
    expect(buildFusedLut(run, 33).data.length).toBe(33 ** 3 * 3);
  });

  it('measures a [0, 1] table without a shaper: every highlight above 1 is lost', () => {
    const lut = buildFusedLut(run, 33, false);
    expect(fusionError(run, lut, hdrMid, false)).toBeGreaterThan(0.6);
    expect(fusionError(run, lut, hdrAll, false)).toBeGreaterThan(0.7);
    expect(fusionError(run, buildFusedLut(run, 65, false), hdrMid, false)).toBeGreaterThan(0.6);
    expect(fusionError(run, lut, sdrMid, false)).toBeGreaterThan(0.011);
    expect(fusionError(run, lut, sdrMid, false)).toBeLessThan(0.014);
    expect(applyFusedLut(lut, [8, 8, 8], false)).toEqual(applyFusedLut(lut, [1, 1, 1], false));
    expect(applyFusedLut(lut, [8, 8, 8], false)[0]).toBeLessThan(
      run.reduce<Rgb>((v, a) => a.apply!(v), [8, 8, 8])[0] / 2
    );
  });

  it('measures the shaper at 33 nodes: within 0.0065 in SDR, 0.1733 on HDR highlights', () => {
    const lut = buildFusedLut(run, 33);
    expect(fusionError(run, lut, sdrMid)).toBeLessThan(0.0065);
    expect(fusionError(run, lut, hdrMid)).toBeGreaterThan(0.15);
    expect(fusionError(run, lut, hdrMid)).toBeLessThan(0.19);
  });

  it('needs 65 nodes (2.2 MB) to bring HDR highlights under 0.036', () => {
    expect(fusionError(run, buildFusedLut(run, 49), hdrMid)).toBeLessThan(0.075);
    expect(fusionError(run, buildFusedLut(run, 49), hdrMid)).toBeGreaterThan(0.065);
    const lut = buildFusedLut(run, 65);
    expect(fusionError(run, lut, hdrMid)).toBeLessThan(0.036);
    expect(fusionError(run, lut, hdrMid)).toBeGreaterThan(0.03);
    expect(fusionError(run, lut, sdrMid)).toBeLessThan(0.003);
  });

  it('storing the table as RGBA16F moves the error by less than 0.001', () => {
    const lut = buildFusedLut(run, 33);
    const half = quantizeLutToHalf(lut);
    expect(half.data.length).toBe(lut.data.length);
    expect(half.data.every((v) => toHalf(v) === v)).toBe(true);
    expect(half.data).not.toEqual(lut.data);
    expect(half.size).toBe(33);
    expect(quantizeLutToHalf({ ...lut, title: 'graded' }).title).toBe('graded');
    expect(quantizeLutToHalf(lut).domainMax).toEqual(lut.domainMax);
    const a = fusionError(run, lut, hdrMid);
    const b = fusionError(run, half, hdrMid);
    expect(Math.abs(a - b)).toBeLessThan(0.001);
    expect(Math.abs(fusionError(run, lut, sdrMid) - fusionError(run, half, sdrMid))).toBeLessThan(0.001);
  });

  it('measures colour difference in OKLab, with negatives as black', () => {
    expect(deltaEOk([0.18, 0.18, 0.18], [0.18, 0.18, 0.18])).toBe(0);
    expect(deltaEOk([1, 1, 1], [0, 0, 0])).toBeCloseTo(1, 3);
    expect(deltaEOk([-0.5, -0.5, -0.5], [0, 0, 0])).toBe(0);
    expect(deltaEOk([1, 0, 0], [0, 1, 0])).toBeGreaterThan(0.3);
    expect(deltaEOk([0.5, 0.5, 0.5], [0.5, 0.5, 0.6])).toBe(deltaEOk([0.5, 0.5, 0.6], [0.5, 0.5, 0.5]));
  });
});

describe('what the 8-layer pass binds', () => {
  it("fits the sampled-texture limit with room to spare, by the ticket's list plus the previous output", () => {
    expect(sampledTextureCount(BATCH_PASS_BINDINGS)).toBe(4 + 1 + 1 + 1 + 1 + 1 + 1 + 1);
    expect(sampledTextureCount(BATCH_PASS_BINDINGS)).toBe(11);
    expect(sampledTextureCount(BATCH_PASS_BINDINGS)).toBeLessThanOrEqual(WEBGPU_LIMITS.sampledTextures);
    expect(sampledTextureCount(BATCH_PASS_BINDINGS)).toBeLessThanOrEqual(WEBGL2_MIN_TEXTURE_UNITS);
    expect(BATCH_PASS_BINDINGS.storageTextures).toBe(1);
    expect(BATCH_PASS_BINDINGS.storageTextures).toBeLessThanOrEqual(WEBGPU_LIMITS.storageTextures);
  });

  it('holds five more sampled textures: one pre-stroke table per layer of the pass does not fit', () => {
    const spare = WEBGPU_LIMITS.sampledTextures - sampledTextureCount(BATCH_PASS_BINDINGS);
    expect(spare).toBe(5);
    const perLayer = { ...BATCH_PASS_BINDINGS, preStrokeTables: LAYERS_PER_PASS };
    expect(sampledTextureCount(perLayer)).toBe(18);
    expect(sampledTextureCount(perLayer)).toBeGreaterThan(WEBGPU_LIMITS.sampledTextures);
    const six = { ...BATCH_PASS_BINDINGS, preStrokeTables: 6 };
    expect(sampledTextureCount(six)).toBe(WEBGPU_LIMITS.sampledTextures);
  });

  it('counts every sampled binding once, and storage textures not at all', () => {
    const base = sampledTextureCount(BATCH_PASS_BINDINGS);
    for (const key of Object.keys(BATCH_PASS_BINDINGS) as (keyof typeof BATCH_PASS_BINDINGS)[]) {
      const changed = { ...BATCH_PASS_BINDINGS, [key]: BATCH_PASS_BINDINGS[key] + 7 };
      expect(sampledTextureCount(changed) - base).toBe(key === 'storageTextures' ? 0 : 7);
    }
  });

  it('states the limits the ticket verified', () => {
    expect(WEBGPU_LIMITS).toEqual({ sampledTextures: 16, storageTextures: 4, arrayLayers: 256 });
    expect(Object.isFrozen(WEBGPU_LIMITS)).toBe(true);
    expect(Object.isFrozen(BATCH_PASS_BINDINGS)).toBe(true);
    expect(WEBGL2_MIN_TEXTURE_UNITS).toBe(16);
  });
});

describe('dirty tiles of a stroke', () => {
  const TILE = 64;
  const W = 1024;
  const H = 1024;

  it('invalidates the tiles the stroke touches when nothing above reads neighbours', () => {
    expect(dirtyTileRange({ x0: 100, y0: 100, x1: 140, y1: 130 }, TILE, [], W, H)).toEqual({
      tx0: 1,
      ty0: 1,
      tx1: 2,
      ty1: 2,
    });
    expect(dirtyTileRange({ x0: 100, y0: 100, x1: 140, y1: 130 }, TILE, [{ radius: 0 }], W, H)).toEqual({
      tx0: 1,
      ty0: 1,
      tx1: 2,
      ty1: 2,
    });
  });

  it('treats the stroke rectangle as half open: a stroke ending on a tile edge does not touch the next tile', () => {
    expect(dirtyTileRange({ x0: 64, y0: 64, x1: 128, y1: 128 }, TILE, [], W, H)).toEqual({
      tx0: 1,
      ty0: 1,
      tx1: 1,
      ty1: 1,
    });
    expect(dirtyTileRange({ x0: 64, y0: 64, x1: 129, y1: 129 }, TILE, [], W, H)).toEqual({
      tx0: 1,
      ty0: 1,
      tx1: 2,
      ty1: 2,
    });
    expect(dirtyTileRange({ x0: 63, y0: 63, x1: 65, y1: 65 }, TILE, [], W, H)).toEqual({
      tx0: 0,
      ty0: 0,
      tx1: 1,
      ty1: 1,
    });
  });

  it('grows by the sum of the neighbourhoods of every layer above that reads them', () => {
    const stroke = { x0: 100, y0: 200, x1: 140, y1: 230 };
    expect(dirtyTileRange(stroke, TILE, [{ radius: 30 }], W, H)).toEqual({ tx0: 1, ty0: 2, tx1: 2, ty1: 4 });
    expect(dirtyTileRange(stroke, TILE, [{ radius: 40 }], W, H)).toEqual({ tx0: 0, ty0: 2, tx1: 2, ty1: 4 });
    expect(dirtyTileRange(stroke, TILE, [{ radius: 20 }, { radius: 20 }], W, H)).toEqual(
      dirtyTileRange(stroke, TILE, [{ radius: 40 }], W, H)
    );
    expect(dirtyTileRange(stroke, TILE, [{ radius: 0 }, { radius: 40 }, { radius: 0 }], W, H)).toEqual(
      dirtyTileRange(stroke, TILE, [{ radius: 40 }], W, H)
    );
  });

  it('counts the Blend If halo of a layer above in the same way', () => {
    const stroke = { x0: 100, y0: 100, x1: 128, y1: 128 };
    expect(dirtyTileRange(stroke, TILE, [{ radius: 0, halo: 1 }], W, H)).toEqual({
      tx0: 1,
      ty0: 1,
      tx1: 2,
      ty1: 2,
    });
    expect(dirtyTileRange(stroke, TILE, [{ radius: 0, halo: 1 }], W, H)).not.toEqual(
      dirtyTileRange(stroke, TILE, [], W, H)
    );
    expect(dirtyTileRange(stroke, TILE, [{ radius: 20, halo: 20 }], W, H)).toEqual(
      dirtyTileRange(stroke, TILE, [{ radius: 40 }], W, H)
    );
  });

  it('is clamped to the document, accepts either corner order, and ignores an empty stroke', () => {
    expect(dirtyTileRange({ x0: 10, y0: 10, x1: 20, y1: 20 }, TILE, [{ radius: 500 }], W, H)).toEqual({
      tx0: 0,
      ty0: 0,
      tx1: 8,
      ty1: 8,
    });
    expect(dirtyTileRange({ x0: 1000, y0: 1000, x1: 1100, y1: 1100 }, TILE, [], W, H)).toEqual({
      tx0: 15,
      ty0: 15,
      tx1: 15,
      ty1: 15,
    });
    expect(dirtyTileRange({ x0: 140, y0: 130, x1: 100, y1: 100 }, TILE, [], W, H)).toEqual(
      dirtyTileRange({ x0: 100, y0: 100, x1: 140, y1: 130 }, TILE, [], W, H)
    );
    expect(dirtyTileRange({ x0: 50, y0: 50, x1: 50, y1: 90 }, TILE, [], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: 50, y0: 50, x1: 90, y1: 50 }, TILE, [], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: 2000, y0: 2000, x1: 2100, y1: 2100 }, TILE, [], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: -50, y0: -50, x1: -10, y1: -10 }, TILE, [], W, H)).toBeNull();
  });
});

describe('dirty tiles of an empty stroke (PEWORK-360)', () => {
  const TILE = 64;
  const W = 1024;
  const H = 1024;
  type Range = ReturnType<typeof dirtyTileRange>;
  const tilesIn = (r: Range): number => (r === null ? 0 : (r.tx1 - r.tx0 + 1) * (r.ty1 - r.ty0 + 1));

  /** The function as it was before this change, verbatim, as the reference for every stroke that has an extent. */
  const legacy = (
    stroke: { x0: number; y0: number; x1: number; y1: number },
    tileSize: number,
    above: readonly { radius: number; halo?: number }[],
    width: number,
    height: number
  ): Range => {
    const reach = above.reduce((sum, above1) => sum + above1.radius + (above1.halo ?? 0), 0);
    const x0 = Math.max(0, Math.min(stroke.x0, stroke.x1) - reach);
    const y0 = Math.max(0, Math.min(stroke.y0, stroke.y1) - reach);
    const x1 = Math.min(width, Math.max(stroke.x0, stroke.x1) + reach);
    const y1 = Math.min(height, Math.max(stroke.y0, stroke.y1) + reach);
    if (!(x1 > x0) || !(y1 > y0)) return null;
    return {
      tx0: Math.floor(x0 / tileSize),
      ty0: Math.floor(y0 / tileSize),
      tx1: Math.ceil(x1 / tileSize) - 1,
      ty1: Math.ceil(y1 / tileSize) - 1,
    };
  };

  const REACHES: { label: string; above: { radius: number; halo?: number }[] }[] = [
    { label: 'no layer above', above: [] },
    { label: 'a pointwise layer', above: [{ radius: 0 }] },
    { label: 'a halo of 1', above: [{ radius: 0, halo: 1 }] },
    { label: 'a radius of 1', above: [{ radius: 1 }] },
    { label: 'a radius of 30', above: [{ radius: 30 }] },
    { label: 'radius 10 and halo 2 on two layers', above: [{ radius: 10 }, { radius: 0, halo: 2 }] },
    { label: 'a radius of 500', above: [{ radius: 500 }] },
  ];

  it("defect: the card's probe: an empty stroke on a tile junction is null with no reach but marked four tiles with a halo of 1", () => {
    const junction = { x0: 64, y0: 64, x1: 64, y1: 64 };
    expect(dirtyTileRange(junction, TILE, [], W, H)).toBeNull();
    expect(dirtyTileRange(junction, TILE, [{ radius: 0, halo: 1 }], W, H)).toBeNull();
    expect(dirtyTileRange(junction, TILE, [{ radius: 1 }], W, H)).toBeNull();
  });

  it.each(REACHES)(
    'defect: an empty stroke invalidates nothing with $label, on a junction and inside a tile',
    ({ above }) => {
      for (const [x, y] of [
        [64, 64],
        [128, 192],
        [100, 100],
        [0, 0],
        [1024, 1024],
        [500.5, 20.25],
      ] as const) {
        expect(dirtyTileRange({ x0: x, y0: y, x1: x, y1: y }, TILE, above, W, H), `point ${x},${y}`).toBeNull();
      }
    }
  );

  it.each(REACHES)(
    'defect: a stroke empty in only one direction invalidates nothing with $label (width and height independently)',
    ({ above }) => {
      // Zero width, positive height, and the other way round; one on a junction and one inside a tile.
      for (const stroke of [
        { x0: 64, y0: 10, x1: 64, y1: 200 },
        { x0: 100, y0: 10, x1: 100, y1: 200 },
        { x0: 10, y0: 64, x1: 200, y1: 64 },
        { x0: 10, y0: 100, x1: 200, y1: 100 },
      ]) {
        expect(dirtyTileRange(stroke, TILE, above, W, H), JSON.stringify(stroke)).toBeNull();
      }
    }
  );

  it('defect: an empty stroke outside the document, within reach of it, invalidates nothing instead of the border tiles', () => {
    expect(dirtyTileRange({ x0: 1030, y0: 500, x1: 1030, y1: 500 }, TILE, [{ radius: 20 }], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: -5, y0: -5, x1: -5, y1: -5 }, TILE, [{ radius: 20 }], W, H)).toBeNull();
  });

  it('control: the positive control of the card: a one pixel stroke grows from one tile to four with a halo of 1', () => {
    const onePixel = { x0: 64, y0: 64, x1: 65, y1: 65 };
    expect(dirtyTileRange(onePixel, TILE, [], W, H)).toEqual({ tx0: 1, ty0: 1, tx1: 1, ty1: 1 });
    const grown = dirtyTileRange(onePixel, TILE, [{ radius: 0, halo: 1 }], W, H);
    expect(grown).toEqual({ tx0: 0, ty0: 0, tx1: 1, ty1: 1 });
    expect(tilesIn(grown)).toBe(4);
  });

  it('control: a stroke with an extent in both directions, in either corner order, keeps its tiles', () => {
    for (const { above } of REACHES) {
      const a = dirtyTileRange({ x0: 100, y0: 90, x1: 140, y1: 130 }, TILE, above, W, H);
      const b = dirtyTileRange({ x0: 140, y0: 130, x1: 100, y1: 90 }, TILE, above, W, H);
      const c = dirtyTileRange({ x0: 140, y0: 90, x1: 100, y1: 130 }, TILE, above, W, H);
      expect(a).not.toBeNull();
      expect(b).toEqual(a);
      expect(c).toEqual(a);
    }
  });

  it('control: a stroke that only touches the document border, or lies wholly outside it, is still clipped to nothing with no reach', () => {
    expect(dirtyTileRange({ x0: 1024, y0: 100, x1: 1100, y1: 200 }, TILE, [], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: -100, y0: 100, x1: 0, y1: 200 }, TILE, [], W, H)).toBeNull();
    // With reach it grows back into the document: a stroke WITH an extent outside it is not empty (unchanged).
    expect(dirtyTileRange({ x0: 1030, y0: 100, x1: 1040, y1: 200 }, TILE, [{ radius: 20 }], W, H)).toEqual(
      legacy({ x0: 1030, y0: 100, x1: 1040, y1: 200 }, TILE, [{ radius: 20 }], W, H)
    );
  });

  it('control: not-a-number coordinates are still nothing, and an infinite extent is still clamped to the document', () => {
    expect(dirtyTileRange({ x0: Number.NaN, y0: 0, x1: 10, y1: 10 }, TILE, [{ radius: 5 }], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: 0, y0: 0, x1: 10, y1: Number.NaN }, TILE, [{ radius: 5 }], W, H)).toBeNull();
    expect(dirtyTileRange({ x0: 0, y0: 0, x1: Infinity, y1: 10 }, TILE, [], W, H)).toEqual(
      legacy({ x0: 0, y0: 0, x1: Infinity, y1: 10 }, TILE, [], W, H)
    );
  });

  it('control: every stroke with an extent in both directions gives exactly the old range, over 6000 random strokes, reaches, tiles and documents', () => {
    let seed = 20261214;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
    let nonEmpty = 0;
    for (let i = 0; i < 6000; i++) {
      const tile = pick([16, 32, 64, 128, 256]);
      const width = pick([100, 513, 1024, 4000]);
      const height = pick([100, 700, 1024, 3000]);
      const ax =
        pick([0, 1, 63, 64, 65, 100, 513, width - 1, width, width + 40, -20]) + (next() < 0.3 ? next() * 3 : 0);
      const ay =
        pick([0, 1, 63, 64, 65, 100, 700, height - 1, height, height + 40, -20]) + (next() < 0.3 ? next() * 3 : 0);
      const w = pick([0.5, 1, 2, 31, 64, 200]);
      const h = pick([0.5, 1, 2, 31, 64, 200]);
      const stroke =
        next() < 0.5 ? { x0: ax, y0: ay, x1: ax + w, y1: ay + h } : { x0: ax + w, y0: ay + h, x1: ax, y1: ay };
      const above = pick(REACHES).above;
      expect(
        dirtyTileRange(stroke, tile, above, width, height),
        JSON.stringify({ stroke, tile, above, width, height })
      ).toEqual(legacy(stroke, tile, above, width, height));
      if (legacy(stroke, tile, above, width, height) !== null) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(2500);
  });

  it('defect: over 2000 random empty strokes, every reach, tile size and position gives null (nothing is invalidated that nothing painted)', () => {
    let seed = 99;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let i = 0; i < 2000; i++) {
      const tile = [16, 64, 256][Math.floor(next() * 3)]!;
      const x = Math.floor(next() * 1100) - 20 + (next() < 0.3 ? next() : 0);
      const y = Math.floor(next() * 1100) - 20 + (next() < 0.3 ? next() : 0);
      const above = REACHES[Math.floor(next() * REACHES.length)]!.above;
      const emptyWidth = { x0: x, y0: y, x1: x, y1: y + next() * 200 };
      const emptyHeight = { x0: x, y0: y, x1: x + next() * 200, y1: y };
      expect(dirtyTileRange(emptyWidth, tile, above, W, H), JSON.stringify(emptyWidth)).toBeNull();
      expect(dirtyTileRange(emptyHeight, tile, above, W, H), JSON.stringify(emptyHeight)).toBeNull();
    }
  });
});
