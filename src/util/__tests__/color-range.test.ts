import { describe, expect, it } from 'vitest';
import {
  ALPHA_SCALE,
  LAB_COLOUR_MAX,
  LAB_FULL_SCALE,
  LAB_METRIC,
  LEGACY_METRIC,
  MAX_SAMPLES,
  TiledLabeler,
  classify,
  colorDistance,
  coverageAt,
  labelComponents,
  labelComponentsFlood,
  maxProvisionalLabels,
  quantizeCoverage,
  rgbToLab,
  selectColorRange,
  supportOf,
  toleranceDistance,
  workspaceBytes,
  type Connectivity,
  type Metric,
  type RangeImage,
  type RgbaColor,
} from '../color-range.ts';
import { createAllMatchingMask, createContiguousMask, getToleranceDistance } from '../flood-fill.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An image whose pixel at (x, y) is `paint(x, y)`. */
function image(width: number, height: number, paint: (x: number, y: number) => RgbaColor): RangeImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const c = paint(x, y);
      data.set([c.r, c.g, c.b, c.a], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

const px = (r: number, g: number, b: number, a = 255): RgbaColor => ({ r, g, b, a });
const RED = px(255, 0, 0);
const BLUE = px(0, 0, 255);
const WHITE = px(255, 255, 255);

function randomImage(seed: number, width: number, height: number, levels = 4): RangeImage {
  const random = mulberry32(seed);
  const step = 255 / (levels - 1);
  return image(width, height, () =>
    px(
      Math.round(Math.floor(random() * levels) * step),
      Math.round(Math.floor(random() * levels) * step),
      Math.round(Math.floor(random() * levels) * step),
      random() < 0.15 ? 0 : 255
    )
  );
}

function randomSupport(seed: number, width: number, height: number, density: number): Uint8Array {
  const random = mulberry32(seed);
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i += 1) out[i] = random() < density ? 1 : 0;
  return out;
}

function asImageData(i: RangeImage): ImageData {
  return i as unknown as ImageData;
}

function colorAt(i: RangeImage, x: number, y: number): RgbaColor {
  const k = (y * i.width + x) * 4;
  return { r: i.data[k], g: i.data[k + 1], b: i.data[k + 2], a: i.data[k + 3] };
}

/** A support from rows of text: '#' is set. */
function support(rows: string[]): { support: Uint8Array; width: number; height: number } {
  const width = rows[0].length;
  const out = new Uint8Array(width * rows.length);
  rows.forEach((row, y) => [...row].forEach((ch, x) => (out[y * width + x] = ch === '#' ? 1 : 0)));
  return { support: out, width, height: rows.length };
}

describe('the legacy metric', () => {
  it('is the Wand distance, bit for bit, and the Wand tolerance, bit for bit', () => {
    const random = mulberry32(1);
    for (let n = 0; n < 200; n += 1) {
      const a = px(
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256)
      );
      const b = px(
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256)
      );
      expect(colorDistance(LEGACY_METRIC, a, b)).toBe(
        Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2 + (a.a - b.a) ** 2)
      );
    }
    for (const t of [0, 1, 17.5, 50, 100, -5, 150]) {
      expect(toleranceDistance(LEGACY_METRIC, t)).toBe(getToleranceDistance(t));
    }
    expect(toleranceDistance(LEGACY_METRIC, 100)).toBe(Math.sqrt(255 * 255 * 4));
  });

  it('counts a transparent pixel as different from an opaque black one', () => {
    expect(colorDistance(LEGACY_METRIC, px(0, 0, 0, 0), px(0, 0, 0, 255))).toBe(255);
  });
});

describe('the Lab metric', () => {
  it('converts the primaries and the neutral axis to the reference values', () => {
    const expectLab = (c: [number, number, number], l: number, a: number, b: number) => {
      expect(c[0]).toBeCloseTo(l, 3);
      expect(c[1]).toBeCloseTo(a, 3);
      expect(c[2]).toBeCloseTo(b, 3);
    };
    expectLab(rgbToLab(255, 255, 255), 100, 0, 0);
    expectLab(rgbToLab(0, 0, 0), 0, 0, 0);
    expectLab(rgbToLab(255, 0, 0), 53.2408, 80.0925, 67.2032);
    expectLab(rgbToLab(0, 255, 0), 87.7347, -86.1827, 83.1793);
    expectLab(rgbToLab(0, 0, 255), 32.297, 79.1875, -107.8602);
    expectLab(rgbToLab(128, 128, 128), 53.585, 0, 0);
  });

  it('uses the linear segment of the transfer curve near black and the power law above', () => {
    // 10 / 255 is below the 0.04045 knee: L* = 116 * f(Y) - 16 with Y = c / 12.92 and f linear below (6/29)^3.
    const [l] = rgbToLab(10, 10, 10);
    expect(l).toBeCloseTo(903.2963 * (10 / 255 / 12.92), 3);
    // 12 / 255 is above the knee.
    const [l12] = rgbToLab(12, 12, 12);
    const y = Math.pow((12 / 255 + 0.055) / 1.055, 2.4);
    expect(l12).toBeCloseTo(903.2963 * y, 3);
  });

  it('is zero between equal colours, symmetric, and 100 between black and white', () => {
    const random = mulberry32(2);
    for (let n = 0; n < 100; n += 1) {
      const a = px(
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        1 + Math.floor(random() * 255)
      );
      const b = px(
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        Math.floor(random() * 256),
        1 + Math.floor(random() * 255)
      );
      expect(colorDistance(LAB_METRIC, a, a)).toBe(0);
      expect(colorDistance(LAB_METRIC, a, b)).toBe(colorDistance(LAB_METRIC, b, a));
    }
    // The published sRGB matrix rows sum to 1.0000001 for Y, so white is 100 to five decimals, not to machine precision.
    expect(colorDistance(LAB_METRIC, px(0, 0, 0), WHITE)).toBeCloseTo(100, 4);
  });

  it('keeps every sRGB pair under LAB_COLOUR_MAX, and the constant is the rounded-up true maximum', () => {
    const corners = [0, 255].flatMap((r) => [0, 255].flatMap((g) => [0, 255].map((b) => px(r, g, b))));
    let max = 0;
    for (const a of corners) for (const b of corners) max = Math.max(max, colorDistance(LAB_METRIC, a, b));
    expect(max).toBeCloseTo(258.6827, 3);
    expect(Math.ceil(max)).toBe(LAB_COLOUR_MAX);
    expect(LAB_FULL_SCALE).toBe(Math.sqrt(LAB_COLOUR_MAX * LAB_COLOUR_MAX + ALPHA_SCALE * ALPHA_SCALE));
  });

  it('puts fully transparent against opaque at the alpha scale whatever the colours are', () => {
    expect(ALPHA_SCALE).toBe(100);
    expect(colorDistance(LAB_METRIC, px(255, 0, 0, 0), px(0, 0, 255, 255))).toBe(100);
    expect(colorDistance(LAB_METRIC, px(255, 0, 0, 0), px(0, 0, 255, 255))).toBe(ALPHA_SCALE);
    expect(colorDistance(LAB_METRIC, px(12, 34, 56, 0), px(12, 34, 56, 255))).toBe(ALPHA_SCALE);
  });

  it('makes two fully transparent pixels equal whatever their colours are', () => {
    expect(colorDistance(LAB_METRIC, px(255, 0, 0, 0), px(0, 255, 0, 0))).toBe(0);
  });

  it('weights the colour part by the smaller alpha and the alpha part by the difference', () => {
    const red = rgbToLab(255, 0, 0);
    const blue = rgbToLab(0, 0, 255);
    const full = Math.hypot(red[0] - blue[0], red[1] - blue[1], red[2] - blue[2]);
    const half = colorDistance(LAB_METRIC, px(255, 0, 0, 128), px(0, 0, 255, 255));
    const colour = (128 / 255) * full;
    const alpha = ((128 - 255) / 255) * ALPHA_SCALE;
    expect(half).toBeCloseTo(Math.hypot(colour, alpha), 9);
  });

  it('maps the slider to a share of the full scale, clamped', () => {
    expect(toleranceDistance(LAB_METRIC, 0)).toBe(0);
    expect(toleranceDistance(LAB_METRIC, 100)).toBe(LAB_FULL_SCALE);
    expect(toleranceDistance(LAB_METRIC, 50)).toBe(LAB_FULL_SCALE / 2);
    expect(toleranceDistance(LAB_METRIC, 400)).toBe(LAB_FULL_SCALE);
    expect(toleranceDistance(LAB_METRIC, -3)).toBe(0);
  });

  it('refuses an unknown metric, a channel outside 0 to 255 and a tolerance that is not a number', () => {
    expect(() => colorDistance('hsl' as Metric, RED, BLUE)).toThrow(RangeError);
    expect(() => toleranceDistance('hsl' as Metric, 10)).toThrow(RangeError);
    for (const bad of [-1, 256, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => colorDistance(LEGACY_METRIC, px(bad, 0, 0), RED)).toThrow(RangeError);
      expect(() => colorDistance(LAB_METRIC, RED, px(0, 0, 0, bad))).toThrow(RangeError);
    }
    expect(() => toleranceDistance(LEGACY_METRIC, Number.NaN)).toThrow(RangeError);
    expect(() => toleranceDistance(LAB_METRIC, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('coverageAt', () => {
  it('rejects a fuzziness outside the 0 to 1 contract instead of returning a silently wrong ramp', () => {
    for (const bad of [-0.1, 1.5, 2, Number.NaN, Infinity, -Infinity]) {
      expect(() => coverageAt(50, 100, bad)).toThrow(RangeError);
    }
    expect(coverageAt(50, 100, 0)).toBe(1);
    expect(coverageAt(50, 100, 1)).toBe(0.5);
  });

  it('rejects the values nearest to the 0 to 1 bounds from outside and accepts negative zero', () => {
    for (const bad of [-Number.MIN_VALUE, -1e-9, 1 + Number.EPSILON, 1.000001]) {
      expect(() => coverageAt(50, 100, bad)).toThrow(RangeError);
    }
    expect(coverageAt(50, 100, -0)).toBe(1); // -0 >= 0, and it behaves exactly like fuzziness 0
  });

  it('rejects a non-finite distance or threshold, not just a non-finite fuzziness', () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(() => coverageAt(bad, 100, 0.5)).toThrow(RangeError);
      expect(() => coverageAt(50, bad, 0.5)).toThrow(RangeError);
    }
  });

  it('is the legacy hard test at fuzziness 0, including the pixel exactly at the threshold', () => {
    const t = 100;
    expect(coverageAt(100 - 1e-9, t, 0)).toBe(1);
    expect(coverageAt(100, t, 0)).toBe(1);
    expect(coverageAt(100 + 1e-9, t, 0)).toBe(0);
    expect(coverageAt(0, 0, 0)).toBe(1);
    expect(coverageAt(1e-9, 0, 0)).toBe(0);
  });

  it('ramps in a straight line over the far share of the threshold', () => {
    expect(coverageAt(50, 100, 0.5)).toBe(1);
    expect(coverageAt(75, 100, 0.5)).toBe(0.5);
    expect(coverageAt(100, 100, 0.5)).toBe(0);
    expect(coverageAt(125, 100, 0.5)).toBe(0);
    expect(coverageAt(62.5, 100, 0.5)).toBe(0.75);
    expect(coverageAt(87.5, 100, 0.5)).toBe(0.25);
    expect(coverageAt(0, 100, 1)).toBe(1);
    expect(coverageAt(50, 100, 1)).toBe(0.5);
    expect(coverageAt(100, 100, 1)).toBe(0);
  });

  it('does not divide by zero at threshold 0 whatever the fuzziness', () => {
    for (const f of [0, 0.3, 1]) {
      expect(coverageAt(0, 0, f)).toBe(1);
      expect(coverageAt(0.001, 0, f)).toBe(0);
    }
  });

  it('never rises as the distance grows, and stays in [0, 1]', () => {
    const random = mulberry32(3);
    for (let n = 0; n < 300; n += 1) {
      const t = random() * 500;
      const f = random();
      let last = 1;
      for (let d = 0; d <= t * 1.2; d += t / 40 + 0.01) {
        const c = coverageAt(d, t, f);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
        expect(c).toBeLessThanOrEqual(last);
        last = c;
      }
    }
  });
});

describe('classify', () => {
  it('gives the legacy global mask at fuzziness 0, for every tolerance, on random images', () => {
    for (const seed of [11, 12, 13]) {
      const img = randomImage(seed, 23, 17);
      const sample = colorAt(img, 5, 5);
      for (const tolerance of [0, 5, 20, 45, 70, 100]) {
        const legacy = createAllMatchingMask(asImageData(img), sample, getToleranceDistance(tolerance));
        const cov = classify(img, [sample], { metric: LEGACY_METRIC, tolerance, fuzziness: 0 });
        expect(Array.from(cov)).toEqual(Array.from(legacy.mask));
      }
    }
  });

  it('treats several samples as a union, whatever their order', () => {
    const img = randomImage(21, 19, 13);
    const samples = [colorAt(img, 1, 1), colorAt(img, 9, 4), colorAt(img, 17, 12)];
    const params = { metric: LEGACY_METRIC, tolerance: 25, fuzziness: 0.4 } as const;
    const together = classify(img, samples, params);
    const parts = samples.map((s) => classify(img, [s], params));
    for (let i = 0; i < together.length; i += 1) expect(together[i]).toBe(Math.max(...parts.map((p) => p[i])));
    const shuffled = [samples[2], samples[0], samples[1]];
    expect(Array.from(classify(img, shuffled, params))).toEqual(Array.from(together));
  });

  it('treats several samples as a union for the Lab metric too, whatever their order', () => {
    const img = randomImage(22, 17, 11, 5);
    const samples = [colorAt(img, 0, 0), colorAt(img, 8, 5), colorAt(img, 16, 10)];
    const params = { metric: LAB_METRIC, tolerance: 20, fuzziness: 0.5 } as const;
    const together = classify(img, samples, params);
    const parts = samples.map((s) => classify(img, [s], params));
    for (let i = 0; i < together.length; i += 1) expect(together[i]).toBe(Math.max(...parts.map((p) => p[i])));
    expect(Array.from(classify(img, [samples[2], samples[1], samples[0]], params))).toEqual(Array.from(together));
    expect(together.some((v, i) => v > parts[0][i])).toBe(true);
  });

  it('agrees with the pairwise distance for the Lab metric, and a sample matches itself', () => {
    const img = randomImage(31, 11, 9, 5);
    const sample = colorAt(img, 3, 3);
    const tolerance = 18;
    const t = toleranceDistance(LAB_METRIC, tolerance);
    const cov = classify(img, [sample], { metric: LAB_METRIC, tolerance, fuzziness: 0 });
    for (let y = 0; y < img.height; y += 1) {
      for (let x = 0; x < img.width; x += 1) {
        const expected = colorDistance(LAB_METRIC, colorAt(img, x, y), sample) <= t ? 1 : 0;
        expect(cov[y * img.width + x]).toBe(expected);
      }
    }
    expect(cov[3 * img.width + 3]).toBe(1);
  });

  it('stores the coverage as float32 and leaves the ramp unquantised', () => {
    const img = image(3, 1, (x) => px(x * 10, 0, 0));
    const cov = classify(img, [px(0, 0, 0)], { metric: LEGACY_METRIC, tolerance: 7, fuzziness: 1 });
    const t = getToleranceDistance(7);
    expect(cov).toBeInstanceOf(Float32Array);
    expect(cov[0]).toBe(1);
    expect(cov[1]).toBe(Math.fround((t - 10) / t));
    expect(cov[2]).toBe(Math.fround((t - 20) / t));
    expect(cov[1]).not.toBe(Math.round(cov[1] * 255) / 255);
  });

  it('refuses malformed input before looking at a pixel', () => {
    const img = randomImage(41, 4, 4);
    const ok = { metric: LEGACY_METRIC, tolerance: 10, fuzziness: 0 } as const;
    expect(() => classify(img, [], ok)).toThrow(RangeError);
    expect(MAX_SAMPLES).toBe(64);
    expect(() =>
      classify(
        img,
        Array.from({ length: 65 }, () => RED),
        ok
      )
    ).toThrow(RangeError);
    expect(() =>
      classify(
        img,
        Array.from({ length: 64 }, () => RED),
        ok
      )
    ).not.toThrow();
    for (const fuzziness of [-0.1, 1.1, Number.NaN])
      expect(() => classify(img, [RED], { ...ok, fuzziness })).toThrow(RangeError);
    expect(() => classify(img, [RED], { ...ok, metric: 'hsl' as Metric })).toThrow(RangeError);
    expect(() => classify(img, [px(0, 0, 0, 300)], ok)).toThrow(RangeError);
    expect(() => classify({ data: new Uint8ClampedArray(15), width: 2, height: 2 }, [RED], ok)).toThrow(RangeError);
    expect(() => classify({ data: new Uint8ClampedArray(17), width: 2, height: 2 }, [RED], ok)).toThrow(RangeError);
    expect(() => classify({ data: new Uint8ClampedArray(16), width: 2.5, height: 2 }, [RED], ok)).toThrow(RangeError);
    expect(() => classify({ data: new Uint8ClampedArray(0), width: -1, height: 0 }, [RED], ok)).toThrow(RangeError);
  });

  it('classifies an empty image as an empty coverage', () => {
    expect(
      classify({ data: new Uint8ClampedArray(0), width: 0, height: 5 }, [RED], {
        metric: LAB_METRIC,
        tolerance: 5,
        fuzziness: 0,
      })
    ).toHaveLength(0);
  });
});

describe('quantizeCoverage and supportOf', () => {
  it('rounds half up to 8 bits and clamps', () => {
    const q = quantizeCoverage([0, 1, 0.5, 0.498, 0.502, 1 / 255, 0.004, -0.2, 1.4]);
    expect(Array.from(q)).toEqual([0, 255, 128, 127, 128, 1, 1, 0, 255]);
  });

  it('marks every pixel with coverage above 0, however faint', () => {
    expect(Array.from(supportOf([0, 1e-30, 0.5, 1, 0]))).toEqual([0, 1, 1, 1, 0]);
    const img = image(2, 1, (x) => px(x === 0 ? 0 : 1, 0, 0));
    const t = toleranceDistance(LEGACY_METRIC, 100);
    const cov = classify(img, [px(0, 0, 0)], { metric: LEGACY_METRIC, tolerance: 100, fuzziness: 1 });
    expect(cov[1]).toBe(Math.fround((t - 1) / t));
    expect(supportOf(cov)[1]).toBe(1);
  });
});

describe('component labelling', () => {
  it('joins diagonal neighbours with eight neighbours only', () => {
    const s = support(['#.', '.#']);
    expect(labelComponentsFlood(s.support, 2, 2, 4).count).toBe(2);
    expect(labelComponentsFlood(s.support, 2, 2, 8).count).toBe(1);
    expect(labelComponents(s.support, 2, 2, 4).count).toBe(2);
    expect(labelComponents(s.support, 2, 2, 8).count).toBe(1);
  });

  it('numbers components by the reading-order position of their first pixel, also when a later row joins them', () => {
    // The two arms of the U are met first as separate provisional labels and joined by the bottom row; the column
    // between the U and the pair at the bottom right is met after the second arm and must still come out second.
    const s = support(['#.#.#', '#.#.#', '###..', '.....', '...##']);
    for (const connectivity of [4, 8] as const) {
      const a = labelComponents(s.support, 5, 5, connectivity);
      expect(Array.from(a.labels)).toEqual(Array.from(labelComponentsFlood(s.support, 5, 5, connectivity).labels));
    }
    const four = labelComponents(s.support, 5, 5, 4);
    expect(Array.from(four.labels)).toEqual([
      1, 0, 1, 0, 2, 1, 0, 1, 0, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 3,
    ]);
    expect(four.count).toBe(3);
  });

  it('leaves an enclosed hole as background and the ring as one component', () => {
    const s = support(['#####', '#...#', '#.#.#', '#...#', '#####']);
    const l = labelComponents(s.support, 5, 5, 4, 2);
    expect(l.count).toBe(2);
    expect(l.labels[12]).toBe(2);
    expect(l.labels[6]).toBe(0);
  });

  it(
    'matches the flood oracle on every 4 by 4 image, for both connectivities and tiles 1 to 4',
    { timeout: 120_000 },
    () => {
      const width = 4;
      const height = 4;
      const bits = new Uint8Array(16);
      for (let n = 0; n < 1 << 16; n += 1) {
        for (let i = 0; i < 16; i += 1) bits[i] = (n >> i) & 1;
        for (const connectivity of [4, 8] as const) {
          const want = labelComponentsFlood(bits, width, height, connectivity);
          for (const tile of [1, 2, 3, 4]) {
            const got = labelComponents(bits, width, height, connectivity, tile);
            if (got.count !== want.count || got.labels.some((v, i) => v !== want.labels[i])) {
              throw new Error(`mismatch for image ${n}, ${connectivity} neighbours, tile ${tile}`);
            }
          }
        }
      }
    }
  );

  it('matches the flood oracle on every 3 by 5 image with partial tiles', { timeout: 120_000 }, () => {
    const bits = new Uint8Array(15);
    for (let n = 0; n < 1 << 15; n += 1) {
      for (let i = 0; i < 15; i += 1) bits[i] = (n >> i) & 1;
      for (const connectivity of [4, 8] as const) {
        const want = labelComponentsFlood(bits, 3, 5, connectivity);
        for (const tile of [2, 3]) {
          const got = labelComponents(bits, 3, 5, connectivity, tile);
          if (got.count !== want.count || got.labels.some((v, i) => v !== want.labels[i])) {
            throw new Error(`mismatch for image ${n}, ${connectivity} neighbours, tile ${tile}`);
          }
        }
      }
    }
  });

  it('matches the flood oracle on random larger images for many tile sizes', () => {
    for (const [seed, density] of [
      [1, 0.35],
      [2, 0.5],
      [3, 0.6],
      [4, 0.75],
    ] as const) {
      const s = randomSupport(seed, 37, 29, density);
      for (const connectivity of [4, 8] as const) {
        const want = labelComponentsFlood(s, 37, 29, connectivity);
        for (const tile of [1, 2, 5, 8, 16, 29, 37, 64]) {
          const got = labelComponents(s, 37, 29, connectivity, tile);
          expect(got.count).toBe(want.count);
          expect(Array.from(got.labels)).toEqual(Array.from(want.labels));
        }
      }
    }
  });

  it('joins across a tile corner with eight neighbours and not with four', () => {
    const s = support(['....', '.#..', '..#.', '....']);
    expect(labelComponents(s.support, 4, 4, 8, 2).count).toBe(1);
    expect(labelComponents(s.support, 4, 4, 4, 2).count).toBe(2);
  });

  it('joins a one-pixel serpentine that crosses many tiles into one component', () => {
    const rows = ['#########', '........#', '#########', '#........', '#########'];
    const s = support(rows);
    for (const connectivity of [4, 8] as const) {
      for (const tile of [1, 2, 3, 4]) expect(labelComponents(s.support, 9, 5, connectivity, tile).count).toBe(1);
    }
  });

  it('labels an empty or a full support, and an image with a zero side', () => {
    expect(labelComponents(new Uint8Array(12), 4, 3, 4, 2).count).toBe(0);
    const full = labelComponents(new Uint8Array(12).fill(1), 4, 3, 8, 2);
    expect(full.count).toBe(1);
    expect(Array.from(full.labels)).toEqual(new Array(12).fill(1));
    expect(labelComponents(new Uint8Array(0), 0, 7, 4)).toMatchObject({ count: 0, width: 0, height: 7 });
    expect(labelComponents(new Uint8Array(0), 7, 0, 8, 3).labels).toHaveLength(0);
  });

  it('refuses a support of the wrong length, bad sizes, a bad tile and a bad connectivity', () => {
    expect(() => labelComponentsFlood(new Uint8Array(5), 2, 3, 4)).toThrow(RangeError);
    expect(() => labelComponents(new Uint8Array(6), 2, 3, 4, 0)).toThrow(RangeError);
    expect(() => labelComponents(new Uint8Array(6), 2, 3, 4, 1.5)).toThrow(RangeError);
    expect(() => labelComponents(new Uint8Array(6), 2, 3, 6 as Connectivity)).toThrow(RangeError);
    expect(() => labelComponentsFlood(new Uint8Array(6), 2, 3, 6 as Connectivity)).toThrow(RangeError);
    expect(() => labelComponents(new Uint8Array(0), -1, 0, 4)).toThrow(RangeError);
    expect(() => labelComponents(new Uint8Array(0), 1.5, 0, 4)).toThrow(RangeError);
    expect(() => labelComponentsFlood(new Uint8Array(0), 1.5, 0, 4)).toThrow(RangeError);
    expect(() => labelComponentsFlood(new Uint8Array(0), 0, 1.5, 4)).toThrow(RangeError);
    expect(() => labelComponentsFlood(new Uint8Array(0), -1, 0, 4)).toThrow(RangeError);
    expect(() => labelComponentsFlood(new Uint8Array(0), 0, -1, 4)).toThrow(RangeError);
  });
});

describe('the tiled labeller as a job', () => {
  const s = randomSupport(7, 20, 10, 0.55);
  const make = (revision = 5, tile = 4) => new TiledLabeler(s, 20, 10, { tile, connectivity: 8, revision });

  it('reports its tiles and processes them in order, never past the end', () => {
    const job = make();
    expect(job.tilesX).toBe(5);
    expect(job.tilesY).toBe(3);
    expect(job.tiles).toBe(15);
    expect(job.processed).toBe(0);
    expect(job.step(0)).toBe(0);
    expect(job.step(4)).toBe(4);
    expect(job.step(4)).toBe(8);
    expect(job.step(1000)).toBe(15);
    expect(job.step(1)).toBe(15);
    expect(job.processed).toBe(15);
  });

  it('gives no labelling before every tile is done, and the right one after', () => {
    const job = make();
    job.step(14);
    expect(job.finish(5)).toBeNull();
    job.step(1);
    const done = job.finish(5);
    expect(done).not.toBeNull();
    expect(Array.from(done!.labels)).toEqual(Array.from(labelComponentsFlood(s, 20, 10, 8).labels));
    expect(done!.connectivity).toBe(8);
  });

  it('refuses a live revision other than its own and does not remember the refusal', () => {
    const job = make();
    job.step(15);
    expect(job.finish(6)).toBeNull();
    expect(job.finish(4)).toBeNull();
    expect(job.finish(5)).not.toBeNull();
  });

  it('can be finished twice with the same answer', () => {
    const job = make();
    job.step(15);
    const a = job.finish(5)!;
    const b = job.finish(5)!;
    expect(Array.from(b.labels)).toEqual(Array.from(a.labels));
    expect(b.count).toBe(a.count);
  });

  it('stops for good when cancelled, finished or not', () => {
    const job = make();
    job.step(6);
    job.cancel();
    expect(job.cancelled).toBe(true);
    expect(job.step(5)).toBe(6);
    expect(job.processed).toBe(6);
    expect(job.finish(5)).toBeNull();

    const finished = make();
    finished.step(15);
    finished.cancel();
    expect(finished.finish(5)).toBeNull();
  });

  it('refuses a tile that is not a positive integer, a bad size and a bad connectivity at construction', () => {
    const ok = { tile: 2, connectivity: 4, revision: 0 } as const;
    for (const tile of [0, -1, 1.5, Number.NaN]) {
      expect(() => new TiledLabeler(new Uint8Array(4), 2, 2, { ...ok, tile })).toThrow(RangeError);
    }
    expect(() => new TiledLabeler(new Uint8Array(3), 2, 2, ok)).toThrow(RangeError);
    expect(() => new TiledLabeler(new Uint8Array(4), 2, 2, { ...ok, connectivity: 6 as Connectivity })).toThrow(
      RangeError
    );
  });

  it('refuses a step count that is not a non-negative integer', () => {
    const job = make();
    expect(() => job.step(-1)).toThrow(RangeError);
    expect(() => job.step(1.5)).toThrow(RangeError);
    expect(() => job.step(Number.NaN)).toThrow(RangeError);
  });

  it('finishes at once when there are no tiles', () => {
    const job = new TiledLabeler(new Uint8Array(0), 0, 0, { tile: 4, connectivity: 4, revision: 1 });
    expect(job.tiles).toBe(0);
    expect(job.finish(1)).toMatchObject({ count: 0 });
  });
});

describe('the label budget', () => {
  it('is reached by a checkerboard with four neighbours and by every other pixel of every other row with eight', () => {
    const cases: Array<[number, number, number]> = [
      [4, 4, 2],
      [5, 3, 2],
      [9, 7, 4],
      [10, 10, 3],
      [7, 7, 7],
      [6, 4, 1],
    ];
    for (const [w, h, tile] of cases) {
      const checker = new Uint8Array(w * h);
      const sparse = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          // Parity inside the tile, so every tile gets the worst pattern regardless of its origin.
          const lx = x % tile;
          const ly = y % tile;
          checker[y * w + x] = (lx + ly) % 2 === 0 ? 1 : 0;
          sparse[y * w + x] = lx % 2 === 0 && ly % 2 === 0 ? 1 : 0;
        }
      }
      for (const [pattern, connectivity] of [
        [checker, 4],
        [sparse, 8],
      ] as const) {
        const job = new TiledLabeler(pattern, w, h, { tile, connectivity, revision: 0 });
        job.step(job.tiles);
        expect(job.provisionalLabels).toBe(maxProvisionalLabels(w, h, tile, connectivity));
      }
    }
  });

  it('is never exceeded on random supports', () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const w = 5 + (seed % 7);
      const h = 4 + (seed % 5);
      const tile = 1 + (seed % 4);
      const s = randomSupport(seed, w, h, 0.5);
      for (const connectivity of [4, 8] as const) {
        const job = new TiledLabeler(s, w, h, { tile, connectivity, revision: 0 });
        job.step(job.tiles);
        expect(job.provisionalLabels).toBeLessThanOrEqual(maxProvisionalLabels(w, h, tile, connectivity));
      }
    }
  });

  it('adds up to the bytes a typed implementation reserves', () => {
    // 4 by 4 in 2 by 2 tiles: four tiles of at most two labels with four neighbours, one with eight.
    expect(maxProvisionalLabels(4, 4, 2, 4)).toBe(8);
    expect(maxProvisionalLabels(4, 4, 2, 8)).toBe(4);
    expect(workspaceBytes(4, 4, 2, 4)).toBe(16 * 13 + 9 * 8);
    expect(workspaceBytes(4, 4, 2, 8)).toBe(16 * 13 + 5 * 8);
    // 5 by 3 in 2 by 2 tiles: 2 + 2 + 1 over the first two rows, 1 + 1 + 1 over the last.
    expect(maxProvisionalLabels(5, 3, 2, 4)).toBe(8);
    expect(maxProvisionalLabels(0, 0, 3, 4)).toBe(0);
    expect(() => maxProvisionalLabels(4, 4, 0, 4)).toThrow(RangeError);
    expect(() => maxProvisionalLabels(4, 4, 2, 5 as Connectivity)).toThrow(RangeError);
    expect(() => maxProvisionalLabels(-1, 4, 2, 4)).toThrow(RangeError);
  });
});

describe('selectColorRange', () => {
  /** Two red blobs split by a blue column, on white. */
  const scene = image(9, 5, (x, y) => {
    if (x === 4 && y >= 1 && y <= 3) return BLUE;
    if (y >= 1 && y <= 3 && ((x >= 1 && x <= 3) || (x >= 5 && x <= 7))) return RED;
    return WHITE;
  });
  const base = { metric: LEGACY_METRIC, tolerance: 10, fuzziness: 0 } as const;

  it('matches a flood-fill oracle for fuzzy coverage, seeds, and tile boundaries', () => {
    const pictures = [
      image(11, 7, (x, y) => px((x * 29 + y * 17) % 256, (x * 13 + y * 31) % 256, (x * 7) % 256)),
      image(5, 3, () => RED),
      image(0, 3, () => RED),
    ];
    const samples = [RED, px(40, 80, 120)];
    const originalSamples = structuredClone(samples);
    for (const img of pictures) {
      const before = Array.from(img.data);
      for (const metric of [LEGACY_METRIC, LAB_METRIC] as const) {
        for (const fuzziness of [0, 0.65] as const) {
          for (const connectivity of [4, 8] as const) {
            for (const seed of [
              { x: 0, y: 0 },
              { x: 4, y: 2 },
              { x: -1, y: 0 },
              { x: NaN, y: 0 },
            ]) {
              const options = { metric, tolerance: 35, fuzziness, connectivity, contiguous: true, seed, tile: 3 };
              const originalOptions = structuredClone(options);
              const source = classify(img, samples, options);
              const labels = labelComponentsFlood(supportOf(source), img.width, img.height, connectivity).labels;
              const x = Math.floor(seed.x);
              const y = Math.floor(seed.y);
              const inside = x >= 0 && y >= 0 && x < img.width && y < img.height;
              const wanted = inside ? labels[y * img.width + x] : 0;
              const expected = new Float32Array(source.length);
              for (let i = 0; i < expected.length; i += 1) if (labels[i] === wanted) expected[i] = source[i];
              const selected: Array<[number, number]> = [];
              for (let i = 0; i < expected.length; i += 1) {
                if (expected[i] > 0) selected.push([i % img.width, Math.floor(i / img.width)]);
              }
              const xs = selected.map(([sx]) => sx);
              const ys = selected.map(([, sy]) => sy);
              const bounds = selected.length
                ? {
                    x: Math.min(...xs),
                    y: Math.min(...ys),
                    width: Math.max(...xs) - Math.min(...xs) + 1,
                    height: Math.max(...ys) - Math.min(...ys) + 1,
                  }
                : null;
              const result = selectColorRange(img, samples, options);
              expect(result.coverage).toEqual(expected);
              expect(result.selectedPixelCount).toBe(selected.length);
              expect(result.bounds).toEqual(bounds);
              expect(options).toEqual(originalOptions);
            }
          }
        }
      }
      expect(Array.from(img.data)).toEqual(before);
    }
    expect(samples).toEqual(originalSamples);
  });

  it('returns the classified array and does not allocate a support mask or another float plane', () => {
    const FloatArray = globalThis.Float32Array;
    const ByteArray = globalThis.Uint8Array;
    const floats: Float32Array[] = [];
    let byteAllocations = 0;
    let result: ReturnType<typeof selectColorRange>;
    try {
      globalThis.Float32Array = new Proxy(FloatArray, {
        construct(target, args) {
          const value = Reflect.construct(target, args) as Float32Array;
          floats.push(value);
          return value;
        },
      });
      globalThis.Uint8Array = new Proxy(ByteArray, {
        construct(target, args) {
          byteAllocations += 1;
          return Reflect.construct(target, args);
        },
      });
      result = selectColorRange(scene, [RED], { ...base, contiguous: true, seed: { x: 2, y: 2 }, tile: 2 });
    } finally {
      globalThis.Float32Array = FloatArray;
      globalThis.Uint8Array = ByteArray;
    }
    expect(floats).toHaveLength(1);
    expect(result.coverage).toBe(floats[0]);
    expect(byteAllocations).toBe(0);
    expect(result.selectedPixelCount).toBe(9);
  });

  it('selects every match when not contiguous, and one blob when contiguous', () => {
    const all = selectColorRange(scene, [RED], { ...base, contiguous: false });
    expect(all.selectedPixelCount).toBe(18);
    expect(all.bounds).toEqual({ x: 1, y: 1, width: 7, height: 3 });
    const left = selectColorRange(scene, [RED], { ...base, contiguous: true, seed: { x: 2, y: 2 } });
    expect(left.selectedPixelCount).toBe(9);
    expect(left.bounds).toEqual({ x: 1, y: 1, width: 3, height: 3 });
    const right = selectColorRange(scene, [RED], { ...base, contiguous: true, seed: { x: 7.9, y: 3.9 } });
    expect(right.bounds).toEqual({ x: 5, y: 1, width: 3, height: 3 });
  });

  it('gives the legacy contiguous mask for a seed colour at fuzziness 0, on random images', () => {
    for (const seed of [51, 52, 53, 54]) {
      const img = randomImage(seed, 21, 15, 3);
      const at = { x: seed % 7, y: seed % 5 };
      const sample = colorAt(img, at.x, at.y);
      for (const tolerance of [0, 30, 60, 100]) {
        const legacy = createContiguousMask(asImageData(img), at.x, at.y, sample, getToleranceDistance(tolerance));
        const got = selectColorRange(img, [sample], {
          metric: LEGACY_METRIC,
          tolerance,
          fuzziness: 0,
          contiguous: true,
          seed: at,
        });
        expect(Array.from(got.coverage)).toEqual(Array.from(legacy.mask));
        expect(got.selectedPixelCount).toBe(legacy.selectedPixelCount);
      }
    }
  });

  it('gives an empty selection for a seed outside the image or on a pixel with no coverage', () => {
    for (const seed of [
      { x: -1, y: 2 },
      { x: 2, y: -0.5 },
      { x: 9, y: 2 },
      { x: 10, y: 0 },
      { x: -8, y: 2 },
      { x: 2, y: 5 },
      { x: 0, y: 0 },
    ]) {
      const got = selectColorRange(scene, [RED], { ...base, contiguous: true, seed });
      expect(got.selectedPixelCount).toBe(0);
      expect(got.bounds).toBeNull();
      expect(got.coverage.every((v) => v === 0)).toBe(true);
    }
  });

  it('needs a seed for a contiguous selection and a valid connectivity', () => {
    expect(() => selectColorRange(scene, [RED], { ...base, contiguous: true })).toThrow(RangeError);
    expect(() =>
      selectColorRange(scene, [RED], { ...base, contiguous: false, connectivity: 6 as Connectivity })
    ).toThrow(RangeError);
  });

  it('follows the connectivity: diagonal blobs are one selection with eight neighbours only', () => {
    const diag = image(4, 4, (x, y) => (x === y ? RED : WHITE));
    const params = { ...base, contiguous: true, seed: { x: 0, y: 0 } } as const;
    expect(selectColorRange(diag, [RED], params).selectedPixelCount).toBe(1);
    expect(selectColorRange(diag, [RED], { ...params, connectivity: 4 }).selectedPixelCount).toBe(1);
    expect(selectColorRange(diag, [RED], { ...params, connectivity: 8 }).selectedPixelCount).toBe(4);
  });

  it('does not depend on the tile size', () => {
    for (const seed of [61, 62, 63]) {
      const img = randomImage(seed, 26, 19, 3);
      const at = { x: 3, y: 4 };
      const sample = colorAt(img, at.x, at.y);
      for (const connectivity of [4, 8] as const) {
        const params = {
          metric: LAB_METRIC,
          tolerance: 25,
          fuzziness: 0.3,
          contiguous: true,
          seed: at,
          connectivity,
        } as const;
        const whole = selectColorRange(img, [sample], params);
        for (const tile of [1, 3, 7, 26]) {
          const tiled = selectColorRange(img, [sample], { ...params, tile });
          expect(Array.from(tiled.coverage)).toEqual(Array.from(whole.coverage));
          expect(tiled.bounds).toEqual(whole.bounds);
        }
      }
    }
  });

  it('keeps the ramp inside the component and lets a faint pixel carry the selection across a gap', () => {
    // red, a pixel a little off red, red: with a hard edge the middle is out and the right red is a separate region.
    const row = image(3, 1, (x) => (x === 1 ? px(255, 20, 0) : RED));
    const hard = selectColorRange(row, [RED], {
      metric: LEGACY_METRIC,
      tolerance: 2,
      fuzziness: 0,
      contiguous: true,
      seed: { x: 0, y: 0 },
    });
    expect(Array.from(hard.coverage)).toEqual([1, 0, 0]);
    const soft = selectColorRange(row, [RED], {
      metric: LEGACY_METRIC,
      tolerance: 8,
      fuzziness: 1,
      contiguous: true,
      seed: { x: 0, y: 0 },
    });
    const t = getToleranceDistance(8);
    expect(soft.coverage[0]).toBe(1);
    expect(soft.coverage[1]).toBe(Math.fround((t - 20) / t));
    expect(soft.coverage[2]).toBe(1);
    expect(soft.selectedPixelCount).toBe(3);
  });

  it('reports the box of a single pixel and of the whole image', () => {
    const one = image(1, 1, () => RED);
    expect(selectColorRange(one, [RED], { ...base, contiguous: false }).bounds).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    const whole = selectColorRange(scene, [WHITE, RED, BLUE], { ...base, contiguous: false });
    expect(whole.selectedPixelCount).toBe(45);
    expect(whole.bounds).toEqual({ x: 0, y: 0, width: 9, height: 5 });
  });

  it('selects nothing from an empty image', () => {
    const empty = { data: new Uint8ClampedArray(0), width: 0, height: 0 };
    const got = selectColorRange(empty, [RED], { ...base, contiguous: true, seed: { x: 0, y: 0 } });
    expect(got).toMatchObject({ selectedPixelCount: 0, bounds: null });
    expect(got.coverage).toHaveLength(0);
  });
});
