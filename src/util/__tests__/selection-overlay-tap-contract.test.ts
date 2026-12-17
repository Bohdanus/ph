import { describe, expect, it } from 'vitest';

import {
  MAX_TAPS_PER_AXIS,
  antsLineEstimate,
  lineCoverage,
  sampleScreenPixel,
  type Mask,
  type View,
} from '../selection-overlay.ts';

/**
 * PEWORK-381: the tap loop of `sampleScreenPixel` and the entry of `antsLineEstimate` admit only a finite positive
 * zoom, finite origins and screen coordinates, an integral `maxTaps` in 1..MAX_TAPS_PER_AXIS and safe-integer
 * screen extents, and say so (RangeError) before any mask read, loop or allocation.
 *
 * SAFETY: every probe here is finite-and-bounded on the unvalidated code too (it must stay runnable as a red
 * test). Never add zoom 0 with `maxTaps` Infinity, or an Infinity screen height with a zero width: the old code
 * loops forever on them.
 */

/** 6 x 4, asymmetric, with soft values, so a transposition or a mixed-up axis changes the numbers. */
const SOFT: Mask = {
  width: 6,
  height: 4,
  data: Float32Array.from([0, 0, 0, 0, 0, 0, 0, 1, 1, 0.5, 0, 0, 0, 1, 0.75, 0.25, 0, 0, 0, 0, 0, 0, 0, 0]),
};

const view = (zoom: number, originX = 0, originY = 0): View => ({ originX, originY, zoom });

/** A mask whose every read (texels and extents) is counted, to prove that rejection precedes sampling. */
const countingMask = (): { mask: Mask; reads: () => number } => {
  let reads = 0;
  const data = new Proxy(Array.from(SOFT.data), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  const mask: Mask = {
    data,
    get width() {
      reads++;
      return SOFT.width;
    },
    get height() {
      reads++;
      return SOFT.height;
    },
  };
  return { mask, reads: () => reads };
};

describe('PEWORK-381 rejected before sampling', () => {
  const badZooms: [string, number][] = [
    ['zero', 0],
    ['negative', -1],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['denormal (2 / zoom overflows)', 5e-324],
    ['tiny finite whose box coordinates overflow', 1e-320],
  ];
  const badTaps: [string, number][] = [
    ['zero', 0],
    ['negative', -2],
    ['fractional 4.5', 4.5],
    ['fractional 0.5', 0.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['square not exactly representable', MAX_TAPS_PER_AXIS + 1],
    ['2 ** 53', 2 ** 53],
  ];

  it.each(badZooms)('sampleScreenPixel rejects zoom %s without reading the mask', (_name, zoom) => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(zoom), 1, 1)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  it.each(badZooms)('antsLineEstimate rejects zoom %s without reading the mask', (_name, zoom) => {
    const { mask, reads } = countingMask();
    expect(() => antsLineEstimate(mask, view(zoom), 3, 2)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  // zoom 0.05 so the wanted tap count (40) is above every probe that old code could still honour.
  it.each(badTaps)('sampleScreenPixel rejects maxTaps %s without reading the mask', (_name, maxTaps) => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(0.05), 1, 1, maxTaps)).toThrow(/maxTaps/);
    expect(reads()).toBe(0);
  });

  it.each(badTaps)('antsLineEstimate rejects options.maxTaps %s without reading the mask', (_name, maxTaps) => {
    const { mask, reads } = countingMask();
    expect(() => antsLineEstimate(mask, view(0.05), 3, 2, { maxTaps })).toThrow(/maxTaps/);
    expect(reads()).toBe(0);
  });

  it.each([
    ['originX NaN', { originX: NaN, originY: 0, zoom: 1 }],
    ['originX Infinity', { originX: Infinity, originY: 0, zoom: 1 }],
    ['originY -Infinity', { originX: 0, originY: -Infinity, zoom: 1 }],
    ['originY NaN', { originX: 0, originY: NaN, zoom: 1 }],
  ])('rejects %s', (_name, v) => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, v, 1, 1)).toThrow(/origin/);
    expect(() => antsLineEstimate(mask, v, 3, 2)).toThrow(/origin/);
    expect(reads()).toBe(0);
  });

  it.each([
    ['sx NaN', NaN, 1],
    ['sx Infinity', Infinity, 1],
    ['sy -Infinity', 1, -Infinity],
    ['sy NaN', 1, NaN],
  ])('sampleScreenPixel rejects screen coordinate %s', (_name, sx, sy) => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(1), sx, sy)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  it('rejects a pixel whose box would add past the double range even at zoom 1', () => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(1, Number.MAX_VALUE, 0), Number.MAX_VALUE, 0)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  it('rejects a pixel whose box would add past the negative double range', () => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(1, -Number.MAX_VALUE, 0), -Number.MAX_VALUE, 0)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  it('rejects a pixel whose low box edge overflows while the high edge does not (negative sx)', () => {
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(1.2e-308), -2, 0)).toThrow(RangeError);
    expect(reads()).toBe(0);
    expect(sampleScreenPixel(SOFT, view(1.2e-308), 0, 0)).toEqual({ value: 0, gx: 0, gy: 0 });
  });

  it('antsLineEstimate checks the whole screen first: a late pixel that overflows rejects before any read', () => {
    // zoom 2.3e-308: 2 / zoom is finite, pixels 0..2 have finite taps, pixel 3 (4.5 / zoom) overflows.
    const { mask, reads } = countingMask();
    expect(() => antsLineEstimate(mask, view(2.3e-308), 4, 1)).toThrow(RangeError);
    expect(reads()).toBe(0);
    const ok = antsLineEstimate(SOFT, view(2.3e-308), 3, 1);
    expect(Array.from(ok)).toEqual([0, 0, 0]);
  });

  it('MAX_TAPS_PER_AXIS is the largest integer whose square is a safe integer', () => {
    expect(MAX_TAPS_PER_AXIS).toBe(94906265);
    expect(Number.isSafeInteger(MAX_TAPS_PER_AXIS ** 2)).toBe(true);
    expect(Number.isSafeInteger((MAX_TAPS_PER_AXIS + 1) ** 2)).toBe(false);
    // The bound is numeric safety only: the wanted tap count (40 at zoom 0.05) still decides the work.
    const low = view(0.05, -1, 0.5);
    expect(sampleScreenPixel(SOFT, low, 0, 0, 94906265)).toEqual(sampleScreenPixel(SOFT, low, 0, 0));
    expect(() => sampleScreenPixel(SOFT, low, 0, 0, 94906266)).toThrow(/maxTaps/);
  });

  it.each([
    ['NaN width', NaN, 3],
    ['NaN height', 3, NaN],
    ['fractional width', 2.5, 2],
    ['fractional height', 2, 2.5],
    ['negative width', -3, 2],
    ['negative height', 3, -2],
    ['Infinity width', Infinity, 3],
    ['unsafe width', 2 ** 53, 1],
    ['unsafe product', 2 ** 30, 2 ** 30],
  ])('antsLineEstimate rejects screen extents: %s', (_name, w, h) => {
    const { mask, reads } = countingMask();
    expect(() => antsLineEstimate(mask, view(1), w, h)).toThrow(/screen/);
    expect(reads()).toBe(0);
  });

  it('reports a Symbol input as a RangeError, not a TypeError from the message', () => {
    const sym = Symbol('bad') as unknown as number;
    const { mask, reads } = countingMask();
    expect(() => sampleScreenPixel(mask, view(sym), 0, 0)).toThrow(RangeError);
    expect(() => sampleScreenPixel(mask, view(1, sym), 0, 0)).toThrow(RangeError);
    expect(() => sampleScreenPixel(mask, view(1), 0, 0, sym)).toThrow(RangeError);
    expect(() => sampleScreenPixel(mask, view(1), sym, 0)).toThrow(RangeError);
    expect(() => antsLineEstimate(mask, view(sym), 3, 2)).toThrow(RangeError);
    expect(() => antsLineEstimate(mask, view(1), sym, 2)).toThrow(RangeError);
    expect(reads()).toBe(0);
  });

  it('reports a null-prototype or throwing-toString input as a RangeError', () => {
    const nullProto = Object.create(null) as unknown as number;
    const throwing = {
      toString() {
        throw new Error('toString');
      },
    } as unknown as number;
    const { mask, reads } = countingMask();
    for (const bad of [nullProto, throwing]) {
      expect(() => sampleScreenPixel(mask, view(bad), 0, 0)).toThrow(RangeError);
      expect(() => sampleScreenPixel(mask, view(1, bad), 0, 0)).toThrow(RangeError);
      expect(() => sampleScreenPixel(mask, view(1), 0, 0, bad)).toThrow(RangeError);
      expect(() => sampleScreenPixel(mask, view(1), bad, 0)).toThrow(RangeError);
      expect(() => antsLineEstimate(mask, view(1), bad, 2)).toThrow(RangeError);
    }
    expect(reads()).toBe(0);
  });

  it('names the failing argument in the message', () => {
    expect(() => sampleScreenPixel(SOFT, view(0), 0, 0)).toThrow(/zoom/);
    expect(() => sampleScreenPixel(SOFT, view(1), 0, 0, 0)).toThrow(/maxTaps/);
    expect(() => antsLineEstimate(SOFT, view(1), 2.5, 2)).toThrow(/extents/);
  });
});

describe('PEWORK-381 admitted inputs keep their sampling', () => {
  // Exact values computed on the code before PEWORK-381 (maxTaps absent = default 64).
  it('ordinary 4 and 64 taps at zoom 1, 4 and 16 are bit-identical to the old results', () => {
    const at = (v: View, sx: number, sy: number, maxTaps?: number) =>
      maxTaps === undefined ? sampleScreenPixel(SOFT, v, sx, sy) : sampleScreenPixel(SOFT, v, sx, sy, maxTaps);
    for (const maxTaps of [undefined, 4, 64]) {
      expect(at(view(1), 3, 2, maxTaps)).toEqual({ value: 0.28125, gx: -0.3125, gy: -0.25 });
      expect(at(view(4), 4, 4, maxTaps)).toEqual({ value: 0.390625, gx: 0.15625, gy: 0.15625 });
      expect(at(view(4), 7, 5, maxTaps)).toEqual({ value: 0.85791015625, gx: -0.0009765625, gy: 0.181640625 });
      expect(at(view(4), 12, 9, maxTaps)).toEqual({ value: 0.4658203125, gx: -0.123046875, gy: -0.07421875 });
      expect(at(view(4), 16, 8, maxTaps)).toEqual({ value: 0.12890625, gx: -0.0859375, gy: -0.0234375 });
      expect(at(view(16), 40, 30, maxTaps)).toEqual({
        value: 0.881256103515625,
        gx: -0.0250244140625,
        gy: -0.01556396484375,
      });
    }
  });

  it('legal small maxTaps (1..3) still give that many taps, not four', () => {
    expect(sampleScreenPixel(SOFT, view(1), 3, 2, 1)).toEqual({ value: 0.25, gx: -0.25, gy: -0.25 });
    expect(sampleScreenPixel(SOFT, view(1), 3, 2, 2)).toEqual({ value: 0.28125, gx: -0.3125, gy: -0.25 });
    const three = sampleScreenPixel(SOFT, view(1), 3, 2, 3);
    expect(three.value).toBeCloseTo(0.28086419753086417, 12);
    expect(three.gx).toBeCloseTo(-0.2962962962962962, 12);
    expect(three.gy).toBeCloseTo(-0.26851851851851843, 12);
    expect(sampleScreenPixel(SOFT, view(16), 40, 30, 1)).toEqual({ value: 0.8828125, gx: -0.03125, gy: -0.015625 });
    const three16 = sampleScreenPixel(SOFT, view(16), 40, 30, 3);
    expect(three16.value).toBeCloseTo(0.8814290364583335, 12);
    expect(three16.gx).toBeCloseTo(-0.022949218749999997, 12);
    expect(three16.gy).toBeCloseTo(-0.015570746527777778, 12);
  });

  it('low zoom: the cap is the tap count (4 taps miss the line that 64 find), origin and screen may be negative or fractional', () => {
    const low = view(0.05, -1, 0.5);
    const full = { value: 0.002812500000000001, gx: -0.028124999999999997, gy: 0 };
    expect(sampleScreenPixel(SOFT, low, 0, 0)).toEqual(full);
    expect(sampleScreenPixel(SOFT, low, 0, 0, 64)).toEqual(full);
    for (const maxTaps of [1, 2, 3, 4]) {
      expect(sampleScreenPixel(SOFT, low, 0, 0, maxTaps)).toEqual({ value: 0, gx: 0, gy: 0 });
    }
    expect(sampleScreenPixel(SOFT, view(8, 0.25, -0.5), 10.5, 6.25)).toEqual({ value: 0, gx: 0, gy: 0 });
  });

  it('a tiny finite zoom that keeps every coordinate finite gives finite output (no NaN)', () => {
    const s = sampleScreenPixel(SOFT, view(1e-300), 0, 0);
    expect(s).toEqual({ value: 0, gx: 0, gy: 0 });
    const far = sampleScreenPixel(SOFT, view(1e-300), 1e6, 1e6);
    expect(Number.isFinite(far.value + far.gx + far.gy)).toBe(true);
    const field = antsLineEstimate(SOFT, view(1e-300), 3, 2);
    expect(Array.from(field).every(Number.isFinite)).toBe(true);
  });

  it('antsLineEstimate at zoom 4 is unchanged: exact entries and totals from the old code', () => {
    const out = antsLineEstimate(SOFT, view(4), 28, 20);
    expect(out.length).toBe(560);
    const lit = Array.from(out).filter((v) => v > 0);
    expect(lit.length).toBe(55);
    expect(lit.reduce((t, v) => t + v, 0)).toBeCloseTo(27.857082277536392, 9);
    expect(Array.from(out.slice(89, 95))).toEqual([
      0.21376237273216248, 0.47064924240112305, 0.5, 0.5, 0.48482659459114075, 0.3560643792152405,
    ]);
    const three = antsLineEstimate(SOFT, view(4), 28, 20, { maxTaps: 3 });
    expect(Array.from(three).reduce((t, v) => t + v, 0)).toBeCloseTo(27.70288634300232, 9);
    expect(Array.from(antsLineEstimate(SOFT, view(4), 28, 20, { maxTaps: 64 }))).toEqual(Array.from(out));
  });

  it('antsLineEstimate at zoom 0.5 is unchanged', () => {
    expect(Array.from(antsLineEstimate(SOFT, view(0.5), 4, 3))).toEqual([
      0, 0.125, 0, 0, 0.005150248762220144, 0.45339182019233704, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it('an empty screen with a huge safe-integer extent returns at once, without reading the mask or walking the extent', () => {
    const { mask, reads } = countingMask();
    expect(antsLineEstimate(mask, view(4), 0, 2 ** 40).length).toBe(0);
    expect(antsLineEstimate(mask, view(4), 2 ** 40, 0).length).toBe(0);
    expect(reads()).toBe(0);
  });

  it('the default tap cap is 64: it is the binding value at zoom 0.02, equal to an explicit 64 and not to 63', () => {
    // Exact values from the unmodified code: a 40 x 40 mask of a mixed pattern, taps wanted = ceil(2 / 0.02) = 100.
    const data = new Float32Array(40 * 40);
    for (let j = 0; j < 40; j++) for (let i = 0; i < 40; i++) data[j * 40 + i] = ((i * 7 + j * 13) % 11) / 10;
    const mask: Mask = { data, width: 40, height: 40 };
    const v = view(0.02, 3, 2);
    const expected = { value: 0.025841713049620907, gx: -0.1599121076225174, gy: -0.16258239810156283 };
    expect(sampleScreenPixel(mask, v, 0, 1)).toEqual(expected);
    expect(sampleScreenPixel(mask, v, 0, 1, 64)).toEqual(expected);
    expect(sampleScreenPixel(mask, v, 0, 1, 63)).not.toEqual(expected);
  });

  it('zoom 1e-308 is refused because 2 / zoom is not finite (the box check alone would not name it)', () => {
    expect(() => sampleScreenPixel(SOFT, view(1e-308), 0, 0)).toThrow(RangeError);
    expect(() => antsLineEstimate(SOFT, view(1e-308), 2, 2)).toThrow(RangeError);
  });

  it('an empty screen is legal and empty', () => {
    expect(antsLineEstimate(SOFT, view(4), 0, 3).length).toBe(0);
    expect(antsLineEstimate(SOFT, view(4), 3, 0).length).toBe(0);
    expect(antsLineEstimate(SOFT, view(4), 0, 0).length).toBe(0);
  });
});

/** A horizontal ramp m = (x - 1/2) / (width - 1) across texel centres, constant over the rows. */
const ramp = (width: number, height: number): Mask => {
  const data = new Float32Array(width * height);
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) data[j * width + i] = i / (width - 1);
  return { data, width, height };
};

const transpose = (m: Mask): Mask => {
  const data = new Float32Array(m.width * m.height);
  for (let j = 0; j < m.height; j++)
    for (let i = 0; i < m.width; i++) data[i * m.height + j] = m.data[j * m.width + i]!;
  return { data, width: m.height, height: m.width };
};

describe('PEWORK-381 boundary oracle on a ramp', () => {
  /**
   * On a linear ramp the box mean is exact, so the estimate is the exact distance to the m = 1/2 crossing at
   * document x = width / 2, in screen pixels: d = (sx + 1/2) - (crossing - originX) * zoom, coverage = lineCoverage(d, 1).
   */
  const expectedRow = (width: number, v: View, count: number): number[] =>
    Array.from({ length: count }, (_, sx) => {
      const d = sx + 0.5 - (width / 2 - v.originX) * v.zoom;
      return lineCoverage(d, 1);
    });

  it('zoom 2 (taps 4): the row through the boundary matches the oracle', () => {
    const v = view(2, 0, 0.25);
    const out = antsLineEstimate(ramp(8, 4), v, 14, 4);
    // Row sy = 3 is centred on document y = 2, so its box lies inside the two rows of constant ramp.
    const expected = expectedRow(8, v, 14);
    for (let sx = 0; sx < 14; sx++) expect(out[3 * 14 + sx]!).toBeCloseTo(expected[sx]!, 6);
    expect(expected.filter((c) => c > 0)).toEqual([0.5, 0.5]);
  });

  it('low zoom 0.5 (taps 4 across a 4 px box): the row through the boundary matches the oracle', () => {
    const v = view(0.5, 0, 1);
    const out = antsLineEstimate(ramp(32, 8), v, 12, 3);
    const expected = expectedRow(32, v, 12);
    for (let sx = 0; sx < 12; sx++) expect(out[1 * 12 + sx]!).toBeCloseTo(expected[sx]!, 6);
    expect(expected.reduce((t, c) => t + c, 0)).toBeCloseTo(1, 12);
  });

  it('a transposed mask with swapped view and screen gives the transposed coverage', () => {
    const m = ramp(8, 4);
    const w = 16;
    const h = 5;
    const a = antsLineEstimate(m, { originX: 0.5, originY: 0.25, zoom: 2 }, w, h);
    const b = antsLineEstimate(transpose(m), { originX: 0.25, originY: 0.5, zoom: 2 }, h, w);
    let lit = 0;
    for (let sy = 0; sy < h; sy++) {
      for (let sx = 0; sx < w; sx++) {
        expect(b[sx * h + sy]!).toBeCloseTo(a[sy * w + sx]!, 5);
        if (a[sy * w + sx]! > 0) lit++;
      }
    }
    expect(lit).toBeGreaterThan(0);
  });

  it('every output is finite and within 0..1 over a zoom sweep', () => {
    for (const zoom of [0.0625, 0.25, 1, 3.5, 64]) {
      const out = antsLineEstimate(SOFT, view(zoom, -2, -2), 24, 16);
      for (const c of out) {
        expect(Number.isFinite(c)).toBe(true);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
  });
});
