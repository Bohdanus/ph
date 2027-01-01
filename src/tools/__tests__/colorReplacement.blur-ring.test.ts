/**
 * PEWORK-2140: the Smoothness blur holds a ring of horizontally blurred rows, not a whole horizontal pass. The strength it makes
 * is the same bit for bit.
 *
 * With Smoothness 0 the plan's strength is exactly the field the blur receives (every eligible pixel is above zero, every other is
 * zero), so a copy of the full-array blur run over it says what every Smoothness must make.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type ColorReplacementToolArgs,
  createBoundedColorReplacementPlan,
  createColorReplacementPlan,
} from '../colorReplacement.ts';

const SAMPLE = { r: 200, g: 40, b: 40, a: 255 };

/** The radius in pixels the tool uses for a Smoothness value: 50 is 12 pixels. */
const radiusOf = (smoothness: number) => Math.round((smoothness / 50) * 12);

/** The blur as it was before this change: a whole horizontal pass, then the vertical one. */
const wholeArrayBlur = (strength: Float32Array, width: number, height: number, radius: number): Float32Array => {
  if (radius <= 0) return strength;
  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
  const horizontal = new Float32Array(strength.length);
  const window = radius * 2 + 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let offset = -radius; offset <= radius; offset++) {
        sum += strength[y * width + clamp(x + offset, 0, width - 1)];
      }
      horizontal[y * width + x] = sum / window;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let offset = -radius; offset <= radius; offset++) {
        sum += horizontal[clamp(y + offset, 0, height - 1) * width + x];
      }
      strength[y * width + x] = sum / window;
    }
  }
  return strength;
};

const seeded = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
};

/** Mostly the sampled colour, broken by pixels far from it, so that edges and holes cross every row. */
const speckled = (width: number, height: number, random: () => number): ImageData => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    const matching = random() < 0.8;
    data.set(matching ? [SAMPLE.r, SAMPLE.g, SAMPLE.b, 255] : [20, 200, 90, 255], index * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
};

const args = (overrides: Partial<ColorReplacementToolArgs>): ColorReplacementToolArgs => ({
  alpha: 1,
  color: '#2060c0',
  lineWidth: 4,
  mode: 'color',
  tolerance: 30,
  limits: 'contiguous',
  sampling: 'current-layer',
  smoothness: 10,
  sampleColor: SAMPLE,
  points: [{ x: 1, y: 1 }],
  toolName: 'color-replacement',
  ...overrides,
});

const bits = (values: Float32Array) => new Uint32Array(values.buffer, values.byteOffset, values.length);

afterEach(() => vi.unstubAllGlobals());

describe('Color Replacement Smoothness over a ring of rows', () => {
  it('makes the same strength bit for bit as a whole horizontal pass, for sizes around and below the kernel', () => {
    const random = seeded(2140);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)];
    const compared = { contiguous: 0, discontinuous: 0, wrapped: 0, shorter: 0 };

    for (let run = 0; run < 700; run += 1) {
      const width = pick([1, 2, 5, 13, 26, 41]);
      const height = pick([1, 2, 4, 7, 24, 25, 26, 45, 60]);
      const smoothness = pick([2, 5, 10, 21, 29, 42, 50]);
      const radius = radiusOf(smoothness);
      const image = speckled(width, height, random);
      const points = Array.from({ length: pick([1, 2, 4]) }, () => ({
        x: random() * (width + 6) - 3,
        y: random() * (height + 6) - 3,
      }));
      const stroke = args({
        limits: pick(['contiguous', 'discontinuous'] as const),
        lineWidth: pick([1, 1.5, 3, 6.25, 40]),
        alpha: pick([1, 0.5]),
        points,
      });

      const unblurred = createColorReplacementPlan(image, { ...stroke, smoothness: 0 });
      const plan = createColorReplacementPlan(image, { ...stroke, smoothness });
      if (!unblurred || !plan) continue;
      const input = unblurred.strength;
      const expected = wholeArrayBlur(input.slice(), width, height, radius);
      for (let index = 0; index < expected.length; index++) {
        expected[index] = input[index] > 0 ? Math.min(1, expected[index]) : 0;
      }

      expect(bits(plan.strength), `run ${run}: ${width}x${height} radius ${radius}`).toEqual(bits(expected));
      compared[stroke.limits as 'contiguous' | 'discontinuous'] += 1;
      if (height > radius * 2 + 1) compared.wrapped += 1;
      else compared.shorter += 1;
    }

    // Both limits, rows reused, and a raster no taller than the kernel must all have been compared.
    expect(compared.contiguous).toBeGreaterThan(100);
    expect(compared.discontinuous).toBeGreaterThan(100);
    expect(compared.wrapped).toBeGreaterThan(100);
    expect(compared.shorter).toBeGreaterThan(100);
  });

  it.each([
    ['contiguous', 80, 25],
    ['discontinuous', 80, 25],
    // A raster shorter than the kernel holds only its own rows: a ring of 25 would be larger than the field itself.
    ['contiguous', 4, 4],
    ['discontinuous', 4, 4],
  ] as const)('for the widest %s feather over %i rows holds %i, and no other Float32 array', (limits, height, rows) => {
    const made: number[] = [];
    const Real = Float32Array;
    vi.stubGlobal(
      'Float32Array',
      class extends Real {
        constructor(length: number) {
          super(length);
          made.push(length);
        }
      }
    );
    const width = 64;
    const image = speckled(width, height, seeded(1));

    const plan = createBoundedColorReplacementPlan(
      image,
      args({ limits, smoothness: 50, lineWidth: 100, points: [{ x: 32, y: height / 2 }] })
    );

    expect(plan).not.toBeNull();
    // The coverage field, which becomes the strength, and the ring.
    expect(made).toEqual([width * height, width * rows]);
  });
});
