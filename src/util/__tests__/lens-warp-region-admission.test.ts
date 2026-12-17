import { afterEach, describe, expect, it, vi } from 'vitest';

import { admitLensWarpRegion, warpLensCorrected, type LensGeometry, type LensWarpMethod } from '../lens-geometry.ts';

const METHODS: readonly LensWarpMethod[] = ['per-channel', 'difference-spec', 'difference-aligned'];
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function geometry(overrides: Partial<LensGeometry> = {}): LensGeometry {
  return {
    width: 4,
    height: 4,
    k1: 0.05,
    k2: 0,
    k3: 0,
    p1: 0,
    p2: 0,
    tcaRedScale: 1.01,
    tcaBlueScale: 0.99,
    ...overrides,
  };
}

function source(g: LensGeometry) {
  const data = new Float32Array(g.width * g.height * 3);
  for (let i = 0; i < data.length; i += 1) data[i] = ((i * 37) % 101) / 100;
  return { width: g.width, height: g.height, data };
}

/** Records the length argument of every Float32Array the code under test constructs. */
function spyOnFloat32Allocations(): number[] {
  const lengths: number[] = [];
  const Original = Float32Array;
  vi.stubGlobal(
    'Float32Array',
    class extends Original {
      constructor(...args: unknown[]) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        super(...(args as [any]));
        lengths.push(typeof args[0] === 'number' ? args[0] : -1);
      }
    }
  );
  return lengths;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('warpLensCorrected region admission', () => {
  it('still renders a tiny valid padded region with a negative origin and virtual outside-sensor samples', () => {
    const g = geometry();
    for (const method of METHODS) {
      const region = { x: -2, y: -1, width: 8, height: 6 };
      const result = warpLensCorrected(source(g), g, { method, region });
      expect(result.region).toEqual(region);
      expect(result.image.width).toBe(8);
      expect(result.image.height).toBe(6);
      expect(result.image.data.length).toBe(8 * 6 * 3);
      expect(result.coverage.length).toBe(8 * 6);
      // The padding ring reads outside the sensor: coverage is 0 there and 1 in the interior.
      expect(result.coverage[0]).toBe(0);
      expect(result.coverage.some((value) => value === 1)).toBe(true);
      expect(Array.from(result.image.data).every(Number.isFinite)).toBe(true);
    }
  });

  it.each([
    ['fractional width', { x: 0, y: 0, width: 1.5, height: 2 }],
    ['fractional height', { x: 0, y: 0, width: 2, height: 0.5 }],
    ['fractional origin', { x: 0.5, y: 0, width: 2, height: 2 }],
    ['NaN width', { x: 0, y: 0, width: Number.NaN, height: 2 }],
    ['Infinity height', { x: 0, y: 0, width: 2, height: Number.POSITIVE_INFINITY }],
    ['Infinity origin', { x: Number.NEGATIVE_INFINITY, y: 0, width: 2, height: 2 }],
    ['zero width with valid height', { x: 0, y: 0, width: 0, height: 2 }],
    ['valid width with negative height', { x: 0, y: 0, width: 2, height: -1 }],
    ['valid width with NaN height', { x: 0, y: 0, width: 2, height: Number.NaN }],
    ['numeric string width', { x: 0, y: 0, width: '2' as unknown as number, height: 2 }],
  ])('refuses %s before any allocation (difference-spec)', (_name, region) => {
    const g = geometry();
    const input = source(g);
    const lengths = spyOnFloat32Allocations();
    expect(() => warpLensCorrected(input, g, { method: 'difference-spec', region })).toThrow(RangeError);
    expect(lengths).toEqual([]);
  });

  it.each([
    ['unsafe origin x', { x: 2 ** 53, y: 0, width: 2, height: 2 }, /safe/i],
    ['unsafe negative origin y', { x: 0, y: -(2 ** 53), width: 2, height: 2 }, /safe/i],
    ['unsafe width', { x: 0, y: 0, width: 2 ** 53, height: 1 }, /safe/i],
    ['unsafe height', { x: 0, y: 0, width: 1, height: 1e300 }, /safe/i],
    ['end coordinate past the safe range', { x: MAX_SAFE, y: 0, width: 1, height: 1 }, /safe/i],
    ['end coordinate past the safe range on y', { x: 0, y: MAX_SAFE, width: 1, height: 1 }, /safe/i],
    ['pixel product past the safe range', { x: 0, y: 0, width: 2 ** 30, height: 2 ** 30 }, /safe|too large|exceed/i],
    ['RGB sample count past the safe range', { x: 0, y: 0, width: 2 ** 51, height: 2 }, /safe|too large|exceed/i],
  ])('refuses %s before any allocation, for every method', (_name, region, message) => {
    const g = geometry();
    const input = source(g);
    for (const method of METHODS) {
      const lengths = spyOnFloat32Allocations();
      expect(() => warpLensCorrected(input, g, { method, region })).toThrow(message);
      expect(lengths).toEqual([]);
      vi.unstubAllGlobals();
    }
  });

  it('allocates output and coverage before the difference planes, and nothing for a refused region', () => {
    const g = geometry();
    const input = source(g);
    const lengths = spyOnFloat32Allocations();
    warpLensCorrected(input, g, { method: 'difference-spec', region: { x: 0, y: 0, width: 3, height: 2 } });
    // output samples, coverage, then the two sensor-sized difference planes.
    expect(lengths).toEqual([3 * 2 * 3, 3 * 2, 16, 16]);
  });
});

describe('admitLensWarpRegion', () => {
  const sensor = { width: 4, height: 4 };

  it('reports exact pixel, sample and byte totals for a small padded region', () => {
    expect(admitLensWarpRegion({ x: -3, y: -3, width: 10, height: 7 }, sensor, 'per-channel')).toEqual({
      pixels: 70,
      samples: 210,
      bytes: 210 * 4 + 70 * 4,
    });
    // difference-spec also holds two sensor-sized planes.
    expect(admitLensWarpRegion({ x: 0, y: 0, width: 3, height: 2 }, sensor, 'difference-spec')).toEqual({
      pixels: 6,
      samples: 18,
      bytes: 18 * 4 + 6 * 4 + 2 * 16 * 4,
    });
  });

  it('admits the exact largest byte total that is a safe integer and refuses one pixel more', () => {
    for (const method of METHODS) {
      const fixed = method === 'difference-spec' ? 2 * sensor.width * sensor.height * 4 : 0;
      // bytes = 16 * pixels + fixed, so the largest admitted pixel count is floor((MAX - fixed) / 16).
      const largest = Number((BigInt(MAX_SAFE) - BigInt(fixed)) / 16n);
      const admitted = admitLensWarpRegion({ x: 0, y: 0, width: largest, height: 1 }, sensor, method);
      expect(admitted.pixels).toBe(largest);
      expect(Number.isSafeInteger(admitted.bytes)).toBe(true);
      expect(() => admitLensWarpRegion({ x: 0, y: 0, width: largest + 1, height: 1 }, sensor, method)).toThrow(
        RangeError
      );
    }
  });

  it('names non-integer fields as integer-pixel errors and non-positive sizes separately', () => {
    const fields = ['x', 'y', 'width', 'height'] as const;
    for (const field of fields) {
      for (const bad of [2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const region = { x: 0, y: 0, width: 3, height: 3, [field]: bad };
        expect(() => admitLensWarpRegion(region, sensor, 'per-channel')).toThrow(/integer pixels/);
      }
    }
    expect(() => admitLensWarpRegion({ x: 0, y: 0, width: 3, height: 0 }, sensor, 'per-channel')).toThrow(
      /at least one pixel/
    );
  });

  it('refuses a non-positive, fractional or unsafe sensor size for difference-spec only', () => {
    const region = { x: 0, y: 0, width: 3, height: 2 };
    for (const bad of [
      { width: -4, height: -4 },
      { width: 2.5, height: 4 },
      { width: 4, height: 0 },
      { width: 0, height: 4 },
      { width: Number.NaN, height: 4 },
      { width: 2 ** 53, height: 4 },
      { width: 4, height: 2.5 },
      { width: 4, height: Number.NaN },
      { width: 4, height: 2 ** 53 },
      { width: 4, height: -1 },
    ]) {
      expect(() => admitLensWarpRegion(region, bad, 'difference-spec')).toThrow(RangeError);
      expect(() => admitLensWarpRegion(region, bad, 'difference-spec')).toThrow(/sensor size/);
      expect(() => admitLensWarpRegion(region, bad, 'per-channel')).not.toThrow();
    }
  });

  it('admits legal negative origins and refuses a negative origin whose end coordinate is unsafe', () => {
    expect(() =>
      admitLensWarpRegion({ x: -MAX_SAFE, y: -MAX_SAFE, width: 2, height: 2 }, sensor, 'per-channel')
    ).not.toThrow();
    expect(() => admitLensWarpRegion({ x: -(2 ** 53), y: 0, width: 2, height: 2 }, sensor, 'per-channel')).toThrow(
      RangeError
    );
  });
});
