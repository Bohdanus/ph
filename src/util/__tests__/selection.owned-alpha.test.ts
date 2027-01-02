/**
 * PEWORK-2093 and PEWORK-2249: without a feather, the whole and the regional selection mask return the coverage they have
 * just rasterized. A feather measures both sides of the edge in one distance plane, so it writes a second byte array.
 * `createFeatheredAlphaMask`, whose caller keeps its array, returns another and leaves that one alone. It is also the
 * oracle here: applied to a copy of the coverage, it must give the same bytes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  alphaFromSignedDistance,
  createFeatheredAlphaMask,
  createSelectionAlphaMask,
  createSelectionRegionMask,
} from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import type { Size } from '../../contexts/general-types.ts';

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const firstDifferingByte = (actual: Uint8Array, expected: Uint8Array) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

/** A packed selection of random bits, placed at (x, y). A fractional place gives partial coverage. */
const packedAt = (bits: Size, x: number, y: number, fill: number, random: () => number) => {
  const values = Uint8Array.from({ length: bits.width * bits.height }, () => (random() < fill ? 1 : 0));
  const encoded = encodeRasterSelectionMask(values, bits.width, bits.height, { x: 0, y: 0, ...bits });
  return { points: [], rasterMask: { ...encoded!, x, y } };
};

/** The distance transform as it was before PEWORK-2111, reading a seed plane of its own. */
function distanceFromSeedPlane(seeds: Uint8Array, width: number, height: number): Float32Array {
  const distance = new Float32Array(width * height);
  for (let i = 0; i < distance.length; i++) distance[i] = seeds[i] ? 0 : 1_000_000;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      let best = distance[index]!;
      if (x > 0) best = Math.min(best, distance[index - 1]! + 1);
      if (y > 0) best = Math.min(best, distance[index - width]! + 1);
      if (x > 0 && y > 0) best = Math.min(best, distance[index - width - 1]! + Math.SQRT2);
      if (x < width - 1 && y > 0) best = Math.min(best, distance[index - width + 1]! + Math.SQRT2);
      distance[index] = best;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const index = y * width + x;
      let best = distance[index]!;
      if (x < width - 1) best = Math.min(best, distance[index + 1]! + 1);
      if (y < height - 1) best = Math.min(best, distance[index + width]! + 1);
      if (x < width - 1 && y < height - 1) best = Math.min(best, distance[index + width + 1]! + Math.SQRT2);
      if (x > 0 && y < height - 1) best = Math.min(best, distance[index + width - 1]! + Math.SQRT2);
      distance[index] = best;
    }
  }
  return distance;
}

/** The feather as it was before PEWORK-2111: a full plane of seeds for each side of the edge. */
function featherWithSeedPlanes(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
  antiAlias: boolean,
  preservesCoverage: boolean
): Uint8Array {
  const useCoverage = preservesCoverage || mask.some((value) => value > 1);
  if (Math.max(0, radius) === 0) {
    return mask.map((value) => {
      if (useCoverage) return antiAlias ? value : value >= 128 ? 255 : 0;
      return value ? 255 : 0;
    });
  }
  const outside = new Uint8Array(mask.length);
  const inside = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    inside[i] = useCoverage ? (mask[i] === 255 ? 1 : 0) : mask[i]!;
    outside[i] = useCoverage ? (mask[i] === 0 ? 1 : 0) : mask[i] ? 0 : 1;
  }
  const toOutside = distanceFromSeedPlane(outside, width, height);
  const toInside = distanceFromSeedPlane(inside, width, height);
  return mask.map((value, i) => {
    const signed = useCoverage && value > 0 && value < 255 ? value / 255 - 0.5 : value ? toOutside[i]! : -toInside[i]!;
    return alphaFromSignedDistance(signed, radius, antiAlias);
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('distance planes filled straight from the coverage', () => {
  it('give the bytes the seed planes gave, whatever the coverage, its length and the radius', () => {
    const random = seeded(2111);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
    const byte = () => Math.floor(random() * 256);
    // The 0/1 fallback, a canvas mask, every byte, only partial bytes (no seed on either side), one value throughout.
    const kinds: Record<string, () => number> = {
      binary: () => pick([0, 1]),
      solid: () => pick([0, 255]),
      any: byte,
      sparse: () => (random() < 0.9 ? pick([0, 255]) : byte()),
      partial: () => 1 + Math.floor(random() * 254),
      faint: () => pick([0, 1, 254]),
      none: () => 0,
      all: () => 255,
      set: () => 1,
    };

    for (const [kind, value] of Object.entries(kinds)) {
      for (let run = 0; run < 40; run += 1) {
        const width = pick([1, 2, 9, 17, 40]);
        const height = pick([1, 3, 8, 23]);
        // Shorter and longer than the raster too: a pixel the input has no byte for is a seed of neither side.
        const length = Math.max(0, width * height + pick([0, 0, 0, -1, -width, 5]));
        const coverage = Uint8Array.from({ length }, value);
        const radius = pick([-3, 0, 0.2, 1, 2, 3.8, 7, 15, 250, 1_000_000, 2_000_000, Number.NaN]);
        for (const antiAlias of [true, false]) {
          for (const preservesCoverage of [true, false]) {
            const given = coverage.slice();

            const actual = createFeatheredAlphaMask(given, width, height, radius, antiAlias, preservesCoverage);

            const expected = featherWithSeedPlanes(coverage, width, height, radius, antiAlias, preservesCoverage);
            const name = `${kind} ${run}: ${width}x${height} length ${length} r${radius} ${antiAlias} ${preservesCoverage}`;
            expect(firstDifferingByte(actual, expected), name).toBe(-1);
            expect(firstDifferingByte(given, coverage), `${name}: the input`).toBe(-1);
          }
        }
      }
    }
  });
});

describe('selection alpha written into its own coverage', () => {
  it('equals the detached feather of that coverage, over placements, fills, radii and anti-aliasing', () => {
    const random = seeded(2093);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
    let soft = 0;

    for (let run = 0; run < 250; run += 1) {
      const size = { width: pick([1, 9, 24, 40]), height: pick([1, 7, 16, 33]) };
      const selection = packedAt(
        { width: pick([1, 5, 13]), height: pick([1, 4, 11]) },
        pick([-3, 0, 2, 2.25, 7.5, size.width - 1]),
        pick([-2, 0, 1, 1.75, 5.5]),
        pick([0.1, 0.5, 1]),
        random
      );
      const radius = pick([-3, 0, 0.2, 1, 2.25, 8, 250]);
      const antiAlias = pick([true, false]);
      // With no feather and anti-aliasing on, the mask is the coverage as rasterized.
      const coverage = createSelectionAlphaMask(selection, size);
      const given = coverage.slice();
      if (coverage.some((value) => value > 0 && value < 255)) soft += 1;

      const expected = createFeatheredAlphaMask(given, size.width, size.height, radius, antiAlias, true);

      expect(expected === given, `run ${run}: a result of its own`).toBe(false);
      expect(firstDifferingByte(given, coverage), `run ${run}: the input`).toBe(-1);
      const whole = createSelectionAlphaMask(selection, size, { featherRadius: radius, antiAlias });
      expect(firstDifferingByte(whole, expected), `run ${run}: whole`).toBe(-1);

      const region = createSelectionRegionMask({ ...selection, featherRadius: radius, antiAlias }, size);
      if (!region) continue;
      const { bounds, alpha } = region;
      for (let y = 0; y < bounds.height; y += 1) {
        const row = (bounds.y + y) * size.width + bounds.x;
        expect(
          firstDifferingByte(
            alpha.subarray(y * bounds.width, (y + 1) * bounds.width),
            whole.subarray(row, row + bounds.width)
          ),
          `run ${run}: region row ${y}`
        ).toBe(-1);
      }
    }

    expect(soft).toBeGreaterThan(40);
  });

  it.each([
    ['empty', []],
    [
      'a square',
      [
        [
          { x: 2, y: 2 },
          { x: 14, y: 2 },
          { x: 14, y: 11 },
          { x: 2, y: 11 },
        ],
      ],
    ],
    [
      'a square with a hole',
      [
        [
          { x: 1, y: 1 },
          { x: 18, y: 1 },
          { x: 18, y: 14 },
          { x: 1, y: 14 },
        ],
        [
          { x: 6.5, y: 4 },
          { x: 12, y: 4 },
          { x: 12, y: 9.5 },
          { x: 6.5, y: 9.5 },
        ],
      ],
    ],
    [
      'a thin sliver',
      [
        [
          { x: 0, y: 0 },
          { x: 19, y: 0.4 },
          { x: 19, y: 0.9 },
        ],
      ],
    ],
  ])('equals the detached feather for an outline that is %s', (_, outline) => {
    const size = { width: 20, height: 16 };
    const hard = createSelectionAlphaMask(outline, size);
    // Without a canvas the outline is rasterized to 0 and 1, and hardened to 0 and 255 on the way out.
    const coverage = hard.map((value) => (value ? 1 : 0));

    for (const radius of [1, 3]) {
      const expected = createFeatheredAlphaMask(coverage.slice(), size.width, size.height, radius, true, false);
      expect(
        firstDifferingByte(createSelectionAlphaMask(outline, size, { featherRadius: radius }), expected),
        `radius ${radius}`
      ).toBe(-1);
    }
  });

  it('gives every call a mask of its own, with the same bytes', () => {
    const size = { width: 24, height: 16 };
    const packed = packedAt({ width: 13, height: 11 }, 2.25, 1.75, 0.5, seeded(8));
    const outline = [
      [
        { x: 2, y: 2 },
        { x: 14, y: 2 },
        { x: 14, y: 11 },
      ],
    ];

    for (const selection of [packed, { points: outline }]) {
      for (const featherRadius of [0, 3]) {
        const first = createSelectionAlphaMask(selection, size, { featherRadius });
        const second = createSelectionAlphaMask(selection, size, { featherRadius });
        const snapshot = { ...selection, featherRadius, antiAlias: true };
        const region = createSelectionRegionMask(snapshot, size)!;
        const again = createSelectionRegionMask(snapshot, size)!;

        expect(new Set([first, second, region.alpha, again.alpha]).size).toBe(4);
        expect(firstDifferingByte(second, first)).toBe(-1);
        expect(firstDifferingByte(again.alpha, region.alpha)).toBe(-1);
      }
    }
  });

  it('never writes the array given to the public feather', () => {
    for (const [width, height, values] of [
      [0, 0, []],
      [2, 2, [0, 1, 1, 0]],
      [2, 2, [0, 1, 128, 255]],
    ] as const) {
      for (const radius of [0, 3]) {
        for (const antiAlias of [true, false]) {
          for (const preservesCoverage of [true, false]) {
            const given = Uint8Array.from(values);

            const result = createFeatheredAlphaMask(given, width, height, radius, antiAlias, preservesCoverage);

            expect(result === given).toBe(false);
            expect(Array.from(given)).toEqual(values);
          }
        }
      }
    }
  });

  it.each([
    ['without a feather', 0, 1, 0],
    // The coverage and the result, measured in one float plane.
    ['with one', 3, 2, 1],
  ])('makes %s no more arrays than it needs', (_, radius, rasterSized, planes) => {
    const size = { width: 64, height: 48 };
    const selection = packedAt({ width: 20, height: 20 }, 10.5, 8.25, 0.6, seeded(1));
    const lengths: number[] = [];
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Uint8Array, {
        construct(target, list, newTarget) {
          const made = Reflect.construct(target, list, newTarget) as Uint8Array;
          lengths.push(made.length);
          return made;
        },
      })
    );

    const floats: number[] = [];
    vi.stubGlobal(
      'Float32Array',
      new Proxy(Float32Array, {
        construct(target, list, newTarget) {
          const made = Reflect.construct(target, list, newTarget) as Float32Array;
          floats.push(made.length);
          return made;
        },
      })
    );

    createSelectionAlphaMask(selection, size, { featherRadius: radius });
    const whole = lengths.filter((length) => length === size.width * size.height).length;
    expect(floats.filter((length) => length === size.width * size.height)).toHaveLength(planes);
    lengths.length = 0;
    const region = createSelectionRegionMask({ ...selection, featherRadius: radius, antiAlias: true }, size)!;
    const regional = lengths.filter((length) => length === region.bounds.width * region.bounds.height).length;

    expect([whole, regional]).toEqual([rasterSized, rasterSized]);
  });
});
