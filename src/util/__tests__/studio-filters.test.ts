import { describe, expect, it, vi } from 'vitest';

import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  STUDIO_FILTER_MAX_TILE_SIZE,
  SURFACE_BLUR_MAX_RADIUS,
  dustAndScratches,
  medianFilter,
  medianFilterReference,
  studioFilterApron,
  studioFilterWorkingSetBytes,
  surfaceBlur,
  type StudioAlphaMode,
  type StudioImage8,
} from '../studio-filters.ts';

type Pixel = readonly [number, number, number, number];

const ALPHA_MODES: StudioAlphaMode[] = ['ignore-transparent', 'independent', 'preserve'];

/** Deterministic PRNG (mulberry32) so every test image is reproducible. */
const makeRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const makeImage = (width: number, height: number, pixel: (x: number, y: number) => readonly number[]): StudioImage8 => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      data.set([p[0], p[1], p[2], p[3] ?? 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
};

/** Random RGBA; `transparentShare` of pixels get alpha 0, a further share get partial alpha. */
const randomImage = (seed: number, width: number, height: number, withAlpha: boolean): StudioImage8 => {
  const rand = makeRandom(seed);
  return makeImage(width, height, () => {
    const r = Math.floor(rand() * 256);
    const g = Math.floor(rand() * 256);
    const b = Math.floor(rand() * 256);
    if (!withAlpha) return [r, g, b, 255];
    const roll = rand();
    const a = roll < 0.25 ? 0 : roll < 0.5 ? Math.floor(rand() * 256) : 255;
    return [r, g, b, a];
  });
};

const randomMask = (seed: number, count: number): Uint8Array => {
  const rand = makeRandom(seed);
  const mask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const roll = rand();
    mask[i] = roll < 0.3 ? 0 : roll < 0.6 ? 255 : Math.floor(rand() * 256);
  }
  return mask;
};

const at = (image: StudioImage8, x: number, y: number): Pixel => {
  const o = (y * image.width + x) * 4;
  return [image.data[o], image.data[o + 1], image.data[o + 2], image.data[o + 3]];
};

const bytes = (image: StudioImage8): number[] => Array.from(image.data);

/** Independent brute-force median oracle, written without sharing code with the module. */
const oracleMedian = (image: StudioImage8, radius: number, mode: StudioAlphaMode): number[] => {
  const { width, height, data } = image;
  const out: number[] = [];
  const clamp = (v: number, hi: number): number => Math.min(hi, Math.max(0, v));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const channels: number[][] = [[], [], [], []];
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const q = (clamp(y + dy, height - 1) * width + clamp(x + dx, width - 1)) * 4;
          channels[3].push(data[q + 3]);
          if (mode === 'independent' || data[q + 3] > 0) {
            for (let c = 0; c < 3; c++) channels[c].push(data[q + c]);
          }
        }
      }
      const own = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const sorted = [...channels[c]].sort((a, b) => a - b);
        out.push(sorted.length === 0 ? data[own + c] : sorted[Math.floor((sorted.length - 1) / 2)]);
      }
      const alphas = [...channels[3]].sort((a, b) => a - b);
      out.push(mode === 'preserve' ? data[own + 3] : alphas[Math.floor((alphas.length - 1) / 2)]);
    }
  }
  return out;
};

/** Independent surface-blur oracle (normalised weights, Math.hypot), compared with a 1-level tolerance. */
const oracleSurface = (image: StudioImage8, radius: number, threshold: number, mode: StudioAlphaMode): number[] => {
  const { width, height, data } = image;
  const out: number[] = [];
  const clamp = (v: number, hi: number): number => Math.min(hi, Math.max(0, v));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = (y * width + x) * 4;
      const terms: Array<{ w: number; q: number }> = [];
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          if (Math.hypot(dx, dy) > radius + 1e-9) continue;
          const q = (clamp(y + dy, height - 1) * width + clamp(x + dx, width - 1)) * 4;
          const eitherClear = data[c + 3] === 0 || data[q + 3] === 0;
          const d = eitherClear
            ? Math.abs(data[c + 3] - data[q + 3])
            : Math.max(
                Math.abs(data[c] - data[q]),
                Math.abs(data[c + 1] - data[q + 1]),
                Math.abs(data[c + 2] - data[q + 2]),
                Math.abs(data[c + 3] - data[q + 3])
              );
          const range = Math.max(0, 1 - d / threshold);
          const w = (1 - Math.hypot(dx, dy) / (radius + 1)) * range;
          if (w > 0) terms.push({ w, q });
        }
      }
      const total = terms.reduce((sum, t) => sum + t.w, 0);
      const colourWeight = (t: { w: number; q: number }): number =>
        mode === 'independent' ? t.w : t.w * data[t.q + 3];
      const colourTotal = terms.reduce((sum, t) => sum + colourWeight(t), 0);
      for (let ch = 0; ch < 3; ch++) {
        out.push(
          colourTotal > 0
            ? Math.round(terms.reduce((sum, t) => sum + colourWeight(t) * data[t.q + ch], 0) / colourTotal)
            : data[c + ch]
        );
      }
      out.push(
        mode === 'preserve' ? data[c + 3] : Math.round(terms.reduce((sum, t) => sum + t.w * data[t.q + 3], 0) / total)
      );
    }
  }
  return out;
};

const maxAbsDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  return worst;
};

/** Mask blend written out longhand for the property tests. */
const blendByMask = (src: StudioImage8, filtered: StudioImage8, mask: Uint8Array): number[] =>
  bytes(src).map((s, i) => {
    const m = mask[Math.floor(i / 4)];
    return Math.floor((s * (255 - m) + filtered.data[i] * m + 127) / 255);
  });

const SIZES: Array<[number, number]> = [
  [1, 1],
  [1, 7],
  [7, 1],
  [3, 2],
  [9, 8],
  [13, 11],
];

describe('shared contract', () => {
  it('returns a new image of integers and never mutates the input', () => {
    const image = randomImage(1, 9, 7, true);
    const before = bytes(image);
    for (const out of [
      medianFilter(image, { radius: 2 }),
      surfaceBlur(image, { radius: 2, threshold: 80 }),
      dustAndScratches(image, { radius: 2, threshold: 10 }),
    ]) {
      expect(out.data).not.toBe(image.data);
      expect(out.data).toBeInstanceOf(Uint8ClampedArray);
      expect([out.width, out.height]).toEqual([9, 7]);
      expect(Array.from(out.data).every(Number.isInteger)).toBe(true);
    }
    expect(bytes(image)).toEqual(before);
  });

  it('is deterministic: identical input and options give identical bytes', () => {
    const image = randomImage(2, 12, 10, true);
    const mask = randomMask(3, 120);
    const run = (): number[][] => [
      bytes(medianFilter(image, { radius: 3, mask })),
      bytes(surfaceBlur(image, { radius: 3, threshold: 90, mask })),
      bytes(dustAndScratches(image, { radius: 3, threshold: 30, mask })),
    ];
    expect(run()).toEqual(run());
  });

  it('accepts ImageData-like input with a plain Uint8Array and handles empty images', () => {
    const image = randomImage(4, 5, 5, false);
    const asUint8: StudioImage8 = { width: 5, height: 5, data: new Uint8Array(image.data) };
    expect(bytes(medianFilter(asUint8, { radius: 1 }))).toEqual(bytes(medianFilter(image, { radius: 1 })));
    const empty = { width: 0, height: 0, data: new Uint8ClampedArray(0) };
    expect(medianFilter(empty, { radius: 3 }).data.length).toBe(0);
    expect(surfaceBlur(empty, { radius: 3, threshold: 50, tileSize: 4 }).data.length).toBe(0);
    expect(dustAndScratches(empty, { radius: 3, threshold: 50 }).data.length).toBe(0);
  });

  it('rejects invalid arguments instead of guessing', () => {
    const image = randomImage(5, 4, 4, false);
    expect(() => medianFilter(image, { radius: -1 })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: 1.5 })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: Number.NaN })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: MEDIAN_MAX_RADIUS + 1 })).toThrow(RangeError);
    expect(() => surfaceBlur(image, { radius: SURFACE_BLUR_MAX_RADIUS + 1, threshold: 10 })).toThrow(RangeError);
    expect(() => dustAndScratches(image, { radius: DUST_AND_SCRATCHES_MAX_RADIUS + 1, threshold: 10 })).toThrow(
      RangeError
    );
    expect(() => surfaceBlur(image, { radius: 1, threshold: -1 })).toThrow(RangeError);
    expect(() => surfaceBlur(image, { radius: 1, threshold: 256 })).toThrow(RangeError);
    expect(() => dustAndScratches(image, { radius: 1, threshold: Number.NaN })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: 1, mask: new Uint8Array(15) })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: 1, tileSize: 0 })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: 1, tileSize: 2.5 })).toThrow(RangeError);
    expect(() => medianFilter(image, { radius: 1, alphaMode: 'nope' as StudioAlphaMode })).toThrow(RangeError);
    expect(() => medianFilter({ width: 4, height: 4, data: new Uint8ClampedArray(63) }, { radius: 1 })).toThrow(
      RangeError
    );
    expect(() => medianFilter({ width: 2.5, height: 2, data: new Uint8ClampedArray(20) }, { radius: 1 })).toThrow(
      RangeError
    );
    // The documented maxima themselves are accepted.
    expect(() =>
      medianFilter(
        makeImage(1, 1, () => [1, 2, 3, 4]),
        { radius: MEDIAN_MAX_RADIUS }
      )
    ).not.toThrow();
  });
});

describe('tileSize bounds and the work a mask lets the filters skip', () => {
  const tiny = randomImage(92, 6, 5, false);
  const runs: [string, (tileSize: number) => StudioImage8][] = [
    ['medianFilter', (tileSize) => medianFilter(tiny, { radius: 1, tileSize })],
    ['surfaceBlur', (tileSize) => surfaceBlur(tiny, { radius: 1, threshold: 40, tileSize })],
    ['dustAndScratches', (tileSize) => dustAndScratches(tiny, { radius: 1, threshold: 10, tileSize })],
  ];

  it.each(runs)('%s accepts tileSize up to STUDIO_FILTER_MAX_TILE_SIZE and rejects anything above it', (_name, run) => {
    expect(() => run(STUDIO_FILTER_MAX_TILE_SIZE)).not.toThrow();
    expect(() => run(STUDIO_FILTER_MAX_TILE_SIZE + 1)).toThrow(RangeError);
    expect(() => run(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => run(Number.NaN)).toThrow(RangeError);
    expect(() => run(1)).not.toThrow();
  });

  /** Wraps a pixel buffer so every element read is recorded as the pixel it belongs to (byte offset / 4). */
  const recordReads = (data: Uint8ClampedArray) => {
    const reads = new Set<number>();
    const watched = new Proxy(data, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads.add(Math.floor(Number(key) / 4));
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { data: watched as unknown as Uint8ClampedArray, reads };
  };

  it('computes only the bounding box of the non-zero mask, plus the window it reads, with and without tiling', () => {
    // Mask pixels at (5,3) and (6,4): the box is x 5..6, y 3..4, and a radius-1 window reaches x 4..7, y 2..5.
    // Pixels with m = 0 are never computed, so no read may fall outside that 4 x 4 block of the 12 x 12 image.
    const width = 12;
    const height = 12;
    const image = randomImage(93, width, height, false);
    const mask = new Uint8Array(width * height);
    mask[3 * width + 5] = 255;
    mask[4 * width + 6] = 255;
    const allowed = new Set<number>();
    for (let y = 2; y <= 5; y++) for (let x = 4; x <= 7; x++) allowed.add(y * width + x);
    for (const tileSize of [undefined, 3]) {
      const watched = recordReads(new Uint8ClampedArray(image.data));
      medianFilter({ width, height, data: watched.data }, { radius: 1, mask, tileSize });
      const outside = [...watched.reads].filter((pixel) => !allowed.has(pixel));
      expect(outside, `tileSize ${tileSize}`).toEqual([]);
      // Not vacuous: the corners of the allowed block really were read.
      expect(watched.reads.has(2 * width + 4), `tileSize ${tileSize}`).toBe(true);
      expect(watched.reads.has(5 * width + 7), `tileSize ${tileSize}`).toBe(true);
    }
  });

  it('with tiling, a tile that holds no mask pixel is not computed or written back', () => {
    // 24 x 24 in 3 x 3 cells of 8; mask pixels at (1,1) and (22,22), so the box spans every cell but only the
    // first and the last hold a selected pixel. Each computed cell writes its interior back one row at a time
    // with `set`: rows 1..7 for the first cell and rows 16..22 for the last, 14 calls. A skipped-tile check
    // that were missing would visit all nine cells (66 calls) and change no output byte.
    const width = 24;
    const height = 24;
    const image = randomImage(94, width, height, false);
    const mask = new Uint8Array(width * height);
    mask[1 * width + 1] = 255;
    mask[22 * width + 22] = 255;
    const monolithic = medianFilter(image, { radius: 1, mask });
    const typedArrayPrototype = Object.getPrototypeOf(Uint8ClampedArray.prototype) as { set: unknown };
    const setSpy = vi.spyOn(typedArrayPrototype as { set: (...args: unknown[]) => void }, 'set');
    try {
      const tiled = medianFilter(image, { radius: 1, mask, tileSize: 8 });
      const writtenRows = setSpy.mock.contexts.filter(
        (target) => target instanceof Uint8ClampedArray && target.length === width * height * 4
      ).length;
      expect(writtenRows).toBe(14);
      expect(bytes(tiled)).toEqual(bytes(monolithic));
    } finally {
      setSpy.mockRestore();
    }
  });
});

describe('medianFilter', () => {
  it('radius 0 is a bit-exact identity in every alpha mode', () => {
    const image = randomImage(10, 8, 6, true);
    for (const alphaMode of ALPHA_MODES) {
      expect(bytes(medianFilter(image, { radius: 0, alphaMode }))).toEqual(bytes(image));
    }
  });

  it('leaves a flat image untouched at any radius', () => {
    const image = makeImage(9, 7, () => [12, 200, 77, 255]);
    for (const radius of [1, 2, 5, 12]) {
      expect(bytes(medianFilter(image, { radius }))).toEqual(bytes(image));
    }
  });

  it('matches a hand-computed corner and centre of a 3x3 ramp (clamp-to-edge)', () => {
    const image = makeImage(3, 3, (x, y) => {
      const v = y * 3 + x + 1; // 1..9
      return [v, v * 10, 255 - v, 255];
    });
    const out = medianFilter(image, { radius: 1 });
    // Centre sees all of 1..9 -> 5. Corner (0,0) sees [1,1,2,1,1,2,4,4,5] -> sorted median is 2.
    expect(at(out, 1, 1)).toEqual([5, 50, 250, 255]);
    expect(at(out, 0, 0)).toEqual([2, 20, 253, 255]);
  });

  it('removes isolated single-pixel impulses exactly (radius 1)', () => {
    const impulses = new Set(['2,2', '7,3', '4,8', '9,9']);
    const image = makeImage(12, 12, (x, y) => (impulses.has(`${x},${y}`) ? [255, 0, 255, 255] : [100, 100, 100, 255]));
    const out = medianFilter(image, { radius: 1 });
    expect(bytes(out)).toEqual(bytes(makeImage(12, 12, () => [100, 100, 100, 255])));
  });

  it('removes a blob smaller than half the window but keeps a straight step edge sharp', () => {
    const edge = makeImage(16, 8, (x) => (x < 8 ? [20, 20, 20, 255] : [220, 220, 220, 255]));
    expect(bytes(medianFilter(edge, { radius: 3 }))).toEqual(bytes(edge));
  });

  it('equals the brute-force oracle exactly on random images, sizes smaller than the window, and all alpha modes', () => {
    for (const [width, height] of SIZES) {
      for (const radius of [1, 2, 4]) {
        for (const alphaMode of ALPHA_MODES) {
          const image = randomImage(width * 31 + height * 7 + radius, width, height, true);
          const fast = medianFilter(image, { radius, alphaMode });
          expect(bytes(fast), `${width}x${height} r${radius} ${alphaMode}`).toEqual(
            oracleMedian(image, radius, alphaMode)
          );
          expect(bytes(fast)).toEqual(bytes(medianFilterReference(image, { radius, alphaMode })));
        }
      }
    }
  });

  it('equals the oracle on structured inputs (gradient, checkerboard, stripes, saturated extremes)', () => {
    const structured: StudioImage8[] = [
      makeImage(15, 15, (x, y) => [x * 17, y * 17, (x + y) * 8, 255]),
      makeImage(15, 15, (x, y) => ((x + y) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255])),
      makeImage(15, 15, (x) => (x % 3 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255])),
      makeImage(15, 15, (x, y) => (x === 7 || y === 7 ? [255, 0, 0, 255] : [0, 255, 255, 0])),
    ];
    for (const image of structured) {
      for (const radius of [1, 3, 6]) {
        for (const alphaMode of ALPHA_MODES) {
          expect(bytes(medianFilter(image, { radius, alphaMode }))).toEqual(oracleMedian(image, radius, alphaMode));
        }
      }
    }
  });

  it('handles a large radius on a tiny image (window many times the image)', () => {
    const image = randomImage(77, 3, 2, true);
    expect(bytes(medianFilter(image, { radius: 20 }))).toEqual(oracleMedian(image, 20, 'ignore-transparent'));
  });

  it('alpha: ignore-transparent keeps invisible black from bleeding into colour, independent does not', () => {
    const image = makeImage(7, 7, (x, y) => (x === 3 && y === 3 ? [200, 180, 160, 255] : [0, 0, 0, 0]));
    const ignoring = medianFilter(image, { radius: 1, alphaMode: 'ignore-transparent' });
    const independent = medianFilter(image, { radius: 1, alphaMode: 'independent' });
    const preserving = medianFilter(image, { radius: 1, alphaMode: 'preserve' });
    // Every window touching the dot sees exactly one coloured pixel, so colour is the dot's colour.
    expect(at(ignoring, 3, 3)).toEqual([200, 180, 160, 0]);
    expect(at(ignoring, 2, 2)).toEqual([200, 180, 160, 0]);
    // A window with no coloured pixel keeps its own RGB.
    expect(at(ignoring, 0, 0)).toEqual([0, 0, 0, 0]);
    // 'independent' treats the 8 black samples as real colour.
    expect(at(independent, 3, 3)).toEqual([0, 0, 0, 0]);
    // 'preserve' keeps the dot opaque and its alpha channel is exactly the input's.
    expect(at(preserving, 3, 3)).toEqual([200, 180, 160, 255]);
    for (let i = 3; i < image.data.length; i += 4) expect(preserving.data[i]).toBe(image.data[i]);
  });

  it('alpha: garbage RGB under fully transparent pixels cannot change any opaque result', () => {
    const rand = makeRandom(99);
    const clean = makeImage(10, 10, (x) => (x < 5 ? [10, 20, 30, 255] : [0, 0, 0, 0]));
    const garbage = makeImage(10, 10, (x) =>
      x < 5 ? [10, 20, 30, 255] : [Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256), 0]
    );
    const a = medianFilter(clean, { radius: 2 });
    const b = medianFilter(garbage, { radius: 2 });
    for (let y = 0; y < 10; y++)
      for (let x = 0; x < 5; x++) expect(at(b, x, y).slice(0, 3)).toEqual(at(a, x, y).slice(0, 3));
    // And the opaque colour stays exactly the original everywhere that is still visible.
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        const px = at(b, x, y);
        if (px[3] > 0) expect(px.slice(0, 3)).toEqual([10, 20, 30]);
      }
    }
  });

  it('alpha: the alpha plane is median filtered', () => {
    const image = makeImage(9, 9, (x, y) => (x === 4 && y === 4 ? [50, 50, 50, 0] : [50, 50, 50, 255]));
    expect(at(medianFilter(image, { radius: 1 }), 4, 4)).toEqual([50, 50, 50, 255]);
  });

  it('mask clipping: m=0 is bit exact, m=255 is the full result, partial m is the documented blend', () => {
    const image = randomImage(21, 11, 9, true);
    const full = medianFilter(image, { radius: 2 });
    const mask = randomMask(22, 99);
    const masked = medianFilter(image, { radius: 2, mask });
    expect(bytes(masked)).toEqual(blendByMask(image, full, mask));
    for (let p = 0; p < 99; p++) {
      if (mask[p] === 0) expect(bytes(masked).slice(p * 4, p * 4 + 4)).toEqual(bytes(image).slice(p * 4, p * 4 + 4));
      if (mask[p] === 255) expect(bytes(masked).slice(p * 4, p * 4 + 4)).toEqual(bytes(full).slice(p * 4, p * 4 + 4));
    }
    expect(bytes(masked)).toEqual(bytes(medianFilterReference(image, { radius: 2, mask })));
  });

  it('mask clipping: an empty mask returns the input unchanged and a rectangular mask only touches its rectangle', () => {
    const image = randomImage(23, 10, 10, false);
    expect(bytes(medianFilter(image, { radius: 3, mask: new Uint8Array(100) }))).toEqual(bytes(image));
    const mask = new Uint8Array(100);
    for (let y = 3; y < 6; y++) for (let x = 2; x < 7; x++) mask[y * 10 + x] = 255;
    const out = medianFilter(image, { radius: 3, mask });
    const full = medianFilter(image, { radius: 3 });
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        expect(at(out, x, y)).toEqual(mask[y * 10 + x] ? at(full, x, y) : at(image, x, y));
      }
    }
  });

  it('tiled output is byte-identical to monolithic at every seam (apron = radius)', () => {
    expect(studioFilterApron(5)).toBe(5);
    const image = randomImage(30, 23, 17, true);
    const mask = randomMask(31, 23 * 17);
    for (const radius of [1, 2, 3]) {
      for (const alphaMode of ALPHA_MODES) {
        const mono = bytes(medianFilter(image, { radius, alphaMode }));
        const monoMasked = bytes(medianFilter(image, { radius, alphaMode, mask }));
        for (const tileSize of [1, 2, 5, 7, 16, 64]) {
          expect(bytes(medianFilter(image, { radius, alphaMode, tileSize })), `r${radius} t${tileSize}`).toEqual(mono);
          expect(bytes(medianFilter(image, { radius, alphaMode, tileSize, mask }))).toEqual(monoMasked);
        }
      }
    }
  });
});

describe('surfaceBlur', () => {
  it('radius 0 and threshold 0 are bit-exact identities', () => {
    const image = randomImage(40, 8, 8, true);
    for (const alphaMode of ALPHA_MODES) {
      expect(bytes(surfaceBlur(image, { radius: 0, threshold: 100, alphaMode }))).toEqual(bytes(image));
      expect(bytes(surfaceBlur(image, { radius: 4, threshold: 0, alphaMode }))).toEqual(bytes(image));
    }
  });

  it('leaves flat images untouched and keeps the result within the input range', () => {
    const flat = makeImage(9, 9, () => [30, 60, 90, 255]);
    expect(bytes(surfaceBlur(flat, { radius: 5, threshold: 255 }))).toEqual(bytes(flat));
    const noisy = randomImage(41, 12, 12, false);
    const out = surfaceBlur(noisy, { radius: 3, threshold: 255 });
    const lo = Math.min(...bytes(noisy));
    const hi = Math.max(...bytes(noisy));
    expect(Math.min(...bytes(out))).toBeGreaterThanOrEqual(lo);
    expect(Math.max(...bytes(out))).toBeLessThanOrEqual(hi);
  });

  it('agrees with an independent bilateral oracle to within one level (all alpha modes, opaque and translucent)', () => {
    const cases: Array<[number, number, number, number, boolean]> = [
      [50, 9, 8, 1, false],
      [51, 9, 8, 3, false],
      [52, 7, 7, 2, true],
      [53, 1, 6, 2, true],
      [54, 10, 9, 4, true],
    ];
    for (const [seed, width, height, radius, withAlpha] of cases) {
      const image = randomImage(seed, width, height, withAlpha);
      for (const threshold of [30, 128, 255]) {
        for (const alphaMode of ALPHA_MODES) {
          const out = surfaceBlur(image, { radius, threshold, alphaMode });
          const diff = maxAbsDiff(out.data, oracleSurface(image, radius, threshold, alphaMode));
          expect(diff, `${width}x${height} r${radius} T${threshold} ${alphaMode}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("documented: 'independent' mixes hidden RGB of transparent neighbours, other modes do not", () => {
    const image: StudioImage8 = {
      width: 3,
      height: 1,
      data: new Uint8ClampedArray([0, 0, 255, 0, 255, 0, 0, 1, 0, 0, 255, 0]),
    };
    const ind = surfaceBlur(image, { radius: 1, threshold: 255, alphaMode: 'independent' });
    expect(Array.from(ind.data.slice(4, 8))).toEqual([170, 0, 85, 1]);
    const ign = surfaceBlur(image, { radius: 1, threshold: 255, alphaMode: 'ignore-transparent' });
    expect(Array.from(ign.data.slice(4, 7))).toEqual([255, 0, 0]);
  });

  it('threshold semantics: a neighbour at tonal distance >= threshold has exactly zero influence', () => {
    const image = makeImage(8, 4, (x) => (x < 4 ? [0, 0, 0, 255] : [100, 100, 100, 255]));
    expect(bytes(surfaceBlur(image, { radius: 3, threshold: 100 }))).toEqual(bytes(image));
    expect(bytes(surfaceBlur(image, { radius: 3, threshold: 50 }))).toEqual(bytes(image));
    const above = surfaceBlur(image, { radius: 3, threshold: 101 });
    expect(at(above, 3, 1)[0]).toBeGreaterThan(0);
    expect(at(above, 4, 1)[0]).toBeLessThan(100);
  });

  it('preserves a noisy step edge within the noise amplitude while cutting noise by at least 40%', () => {
    const NOISE = 6;
    const HEIGHT = 40;
    const WIDTH = 40;
    const clean = (x: number): number => (x < 20 ? 40 : 200);
    const rand = makeRandom(60);
    const noisy = makeImage(WIDTH, HEIGHT, (x) => {
      const n = (): number => clean(x) + Math.floor(rand() * (2 * NOISE + 1)) - NOISE;
      return [n(), n(), n(), 255];
    });
    const stdOf = (image: StudioImage8): number => {
      let sum = 0;
      let count = 0;
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          for (let c = 0; c < 3; c++) {
            const e = image.data[(y * WIDTH + x) * 4 + c] - clean(x);
            sum += e * e;
            count++;
          }
        }
      }
      return Math.sqrt(sum / count);
    };
    const smoothed = surfaceBlur(noisy, { radius: 5, threshold: 60 });
    let worst = 0;
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        for (let c = 0; c < 3; c++)
          worst = Math.max(worst, Math.abs(smoothed.data[(y * WIDTH + x) * 4 + c] - clean(x)));
      }
    }
    expect(worst).toBeLessThanOrEqual(NOISE);
    expect(stdOf(smoothed)).toBeLessThanOrEqual(0.6 * stdOf(noisy));
    // The pixels on both sides of the edge did not move toward each other.
    expect(at(smoothed, 19, 20)[0]).toBeLessThanOrEqual(40 + NOISE);
    expect(at(smoothed, 20, 20)[0]).toBeGreaterThanOrEqual(200 - NOISE);
    // Control: with the threshold wide open the same radius smears the edge far beyond the noise.
    const smeared = surfaceBlur(noisy, { radius: 5, threshold: 255 });
    expect(Math.abs(at(smeared, 19, 20)[0] - clean(19))).toBeGreaterThan(3 * NOISE);
  });

  it('the no-mixing guarantee holds up to threshold H - 2A and not beyond (the documented bound)', () => {
    // Noiseless step 40 | 140 (H = 100), noise at its extremes: left 46 (+6), right 134 (-6), so A = 6 and the
    // closest cross-edge pair is H - 2A = 88 apart. A < threshold < H is NOT enough: 95 already mixes.
    const row = (threshold: number): number[] => {
      const image = makeImage(8, 1, (x) => (x < 4 ? [46, 46, 46, 255] : [134, 134, 134, 255]));
      const out = surfaceBlur(image, { radius: 3, threshold });
      return Array.from({ length: 8 }, (_, x) => out.data[x * 4]);
    };
    expect(row(88)).toEqual([46, 46, 46, 46, 134, 134, 134, 134]);
    expect(row(89)[3]).toBeGreaterThan(46); // one tone above the allowed 40 + 6: mixing has begun
    expect(row(95)[3]).toBeGreaterThan(46 + 3);
    expect(row(95)[4]).toBeLessThan(134 - 3);
  });

  it('alpha: preserve keeps the alpha plane exactly', () => {
    const image = randomImage(70, 10, 10, true);
    const out = surfaceBlur(image, { radius: 3, threshold: 200, alphaMode: 'preserve' });
    for (let i = 3; i < image.data.length; i += 4) expect(out.data[i]).toBe(image.data[i]);
  });

  it('alpha: RGB stored under fully transparent pixels never influences a visible pixel', () => {
    const rand = makeRandom(71);
    const base = randomImage(72, 10, 10, true);
    const scrambled = new Uint8ClampedArray(base.data);
    for (let i = 0; i < scrambled.length; i += 4) {
      if (scrambled[i + 3] === 0) {
        scrambled[i] = Math.floor(rand() * 256);
        scrambled[i + 1] = Math.floor(rand() * 256);
        scrambled[i + 2] = Math.floor(rand() * 256);
      }
    }
    const a = surfaceBlur(base, { radius: 3, threshold: 255 });
    const b = surfaceBlur({ ...base, data: scrambled }, { radius: 3, threshold: 255 });
    for (let p = 0; p < 100; p++) {
      if (base.data[p * 4 + 3] === 0) continue;
      expect(bytes(b).slice(p * 4, p * 4 + 4)).toEqual(bytes(a).slice(p * 4, p * 4 + 4));
    }
  });

  it('mask clipping and tiling reproduce the monolithic, unmasked-blend result exactly', () => {
    const image = randomImage(80, 19, 14, true);
    const mask = randomMask(81, 19 * 14);
    for (const radius of [1, 3]) {
      const full = surfaceBlur(image, { radius, threshold: 120 });
      const masked = surfaceBlur(image, { radius, threshold: 120, mask });
      expect(bytes(masked)).toEqual(blendByMask(image, full, mask));
      for (const tileSize of [1, 4, 6, 50]) {
        expect(bytes(surfaceBlur(image, { radius, threshold: 120, tileSize }))).toEqual(bytes(full));
        expect(bytes(surfaceBlur(image, { radius, threshold: 120, tileSize, mask }))).toEqual(bytes(masked));
      }
    }
  });
});

describe('dustAndScratches', () => {
  it('radius 0 is a bit-exact identity', () => {
    const image = randomImage(90, 8, 8, true);
    expect(bytes(dustAndScratches(image, { radius: 0, threshold: 0 }))).toEqual(bytes(image));
  });

  it('threshold 0 replaces every pixel, i.e. it is exactly the median', () => {
    const image = randomImage(91, 12, 9, true);
    for (const alphaMode of ALPHA_MODES) {
      expect(bytes(dustAndScratches(image, { radius: 2, threshold: 0, alphaMode }))).toEqual(
        bytes(medianFilter(image, { radius: 2, alphaMode }))
      );
    }
  });

  it('threshold 255 only touches pixels that sit a full 255 levels from their median', () => {
    const image = makeImage(9, 9, (x, y) => (x === 4 && y === 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    expect(bytes(dustAndScratches(image, { radius: 1, threshold: 255 }))).toEqual(
      bytes(makeImage(9, 9, () => [0, 0, 0, 255]))
    );
    const mild = makeImage(9, 9, (x, y) => (x === 4 && y === 4 ? [254, 254, 254, 255] : [0, 0, 0, 255]));
    expect(bytes(dustAndScratches(mild, { radius: 1, threshold: 255 }))).toEqual(bytes(mild));
  });

  it('threshold boundary: distance exactly equal to the threshold is replaced, one below is kept', () => {
    const image = makeImage(5, 5, (x, y) => (x === 2 && y === 2 ? [100 + 17, 100, 100, 255] : [100, 100, 100, 255]));
    expect(at(dustAndScratches(image, { radius: 1, threshold: 17 }), 2, 2)).toEqual([100, 100, 100, 255]);
    expect(at(dustAndScratches(image, { radius: 1, threshold: 18 }), 2, 2)).toEqual([117, 100, 100, 255]);
  });

  it('removes sparse dust and leaves the sub-threshold grain bit-exact (blend back)', () => {
    const rand = makeRandom(92);
    const dust = new Set(['5,5', '15,5', '5,15', '15,15', '10,10']);
    const image = makeImage(21, 21, (x, y) => {
      const v = 100 + Math.floor(rand() * 7) - 3; // grain 97..103
      return dust.has(`${x},${y}`) ? [255, 255, 255, 255] : [v, v, v, 255];
    });
    const out = dustAndScratches(image, { radius: 2, threshold: 20 });
    for (let y = 0; y < 21; y++) {
      for (let x = 0; x < 21; x++) {
        if (dust.has(`${x},${y}`)) {
          const v = at(out, x, y)[0];
          expect(v).toBeGreaterThanOrEqual(97);
          expect(v).toBeLessThanOrEqual(103);
        } else {
          expect(at(out, x, y)).toEqual(at(image, x, y));
        }
      }
    }
    // Grain below the threshold is preserved, so the repaired image is not flat, and a second pass is a no-op.
    expect(new Set(bytes(out).filter((_, i) => i % 4 === 0)).size).toBeGreaterThan(3);
    expect(bytes(dustAndScratches(out, { radius: 2, threshold: 20 }))).toEqual(bytes(out));
  });

  it('removes a thin scratch narrower than the window but keeps wide structure', () => {
    const scratch = makeImage(20, 20, (x) => (x === 10 ? [255, 255, 255, 255] : [60, 60, 60, 255]));
    expect(bytes(dustAndScratches(scratch, { radius: 2, threshold: 40 }))).toEqual(
      bytes(makeImage(20, 20, () => [60, 60, 60, 255]))
    );
    const wide = makeImage(20, 20, (x) => (x >= 8 && x <= 13 ? [255, 255, 255, 255] : [60, 60, 60, 255]));
    expect(bytes(dustAndScratches(wide, { radius: 2, threshold: 40 }))).toEqual(bytes(wide));
  });

  it('equals median + threshold rule computed from the brute-force reference (all alpha modes)', () => {
    for (const [seed, width, height, radius] of [
      [93, 9, 8, 1],
      [94, 13, 11, 3],
      [95, 3, 2, 5],
    ] as const) {
      const image = randomImage(seed, width, height, true);
      for (const threshold of [0, 1, 40, 200, 255]) {
        for (const alphaMode of ALPHA_MODES) {
          const median = medianFilterReference(image, { radius, alphaMode });
          const expected = bytes(image);
          for (let p = 0; p < width * height; p++) {
            const o = p * 4;
            const eitherClear = image.data[o + 3] === 0 || median.data[o + 3] === 0;
            const d = eitherClear
              ? Math.abs(image.data[o + 3] - median.data[o + 3])
              : Math.max(
                  Math.abs(image.data[o] - median.data[o]),
                  Math.abs(image.data[o + 1] - median.data[o + 1]),
                  Math.abs(image.data[o + 2] - median.data[o + 2]),
                  Math.abs(image.data[o + 3] - median.data[o + 3])
                );
            if (d >= threshold) for (let c = 0; c < 4; c++) expected[o + c] = median.data[o + c];
          }
          expect(
            bytes(dustAndScratches(image, { radius, threshold, alphaMode })),
            `${seed} T${threshold} ${alphaMode}`
          ).toEqual(expected);
        }
      }
    }
  });

  it('mask clipping and tiling reproduce the monolithic, unmasked-blend result exactly', () => {
    const image = randomImage(96, 19, 14, true);
    const mask = randomMask(97, 19 * 14);
    for (const radius of [1, 3]) {
      const full = dustAndScratches(image, { radius, threshold: 25 });
      const masked = dustAndScratches(image, { radius, threshold: 25, mask });
      expect(bytes(masked)).toEqual(blendByMask(image, full, mask));
      for (const tileSize of [1, 4, 6, 50]) {
        expect(bytes(dustAndScratches(image, { radius, threshold: 25, tileSize }))).toEqual(bytes(full));
        expect(bytes(dustAndScratches(image, { radius, threshold: 25, tileSize, mask }))).toEqual(bytes(masked));
      }
    }
  });
});

describe('studioFilterWorkingSetBytes', () => {
  it('scratch memory does not grow with image size, tiled or not', () => {
    for (const kind of ['median', 'surface-blur', 'dust-and-scratches'] as const) {
      const small = studioFilterWorkingSetBytes(kind, { width: 64, height: 64, radius: 8 });
      const huge = studioFilterWorkingSetBytes(kind, { width: 8192, height: 8192, radius: 8 });
      expect(huge.scratchBytes).toBe(small.scratchBytes);
      expect(huge.totalBytes).toBe(2 * 4 * 8192 * 8192 + huge.scratchBytes);
      const tiledSmall = studioFilterWorkingSetBytes(kind, { width: 2048, height: 2048, radius: 8, tileSize: 256 });
      const tiledHuge = studioFilterWorkingSetBytes(kind, { width: 8192, height: 8192, radius: 8, tileSize: 256 });
      expect(tiledHuge.scratchBytes).toBe(tiledSmall.scratchBytes);
    }
  });

  it('states the documented figures', () => {
    const median = studioFilterWorkingSetBytes('median', { width: 100, height: 50, radius: 3 });
    expect(median).toEqual({
      inputBytes: 20000,
      outputBytes: 20000,
      scratchBytes: 4096 + 7 * 4,
      totalBytes: 40000 + 4096 + 28,
    });
    const tiled = studioFilterWorkingSetBytes('median', { width: 100, height: 50, radius: 3, tileSize: 16 });
    expect(tiled.scratchBytes).toBe(4096 + 28 + 2 * 4 * (16 + 6) * (16 + 6));
    const surface = studioFilterWorkingSetBytes('surface-blur', {
      width: 10,
      height: 10,
      radius: SURFACE_BLUR_MAX_RADIUS,
    });
    expect(surface.scratchBytes).toBe(129 * 129 * 16 + 2048);
    expect(surface.scratchBytes).toBeLessThan(300 * 1024);
  });
});
