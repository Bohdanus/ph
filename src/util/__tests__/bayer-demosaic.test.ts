import { describe, expect, it } from 'vitest';

import {
  CLIP_THRESHOLD,
  cfaColorAt,
  demosaicBayer,
  filterHotPixels,
  linearizeMosaic,
  type CfaPattern,
  type Mosaic,
  type RgbImage,
} from '../bayer-demosaic.ts';

const PATTERNS: readonly CfaPattern[] = ['RGGB', 'BGGR', 'GRBG', 'GBRG'];
type Scene = (x: number, y: number) => readonly [number, number, number];

/** Sample a full-colour scene through a CFA. */
function mosaicOf(scene: Scene, width: number, height: number, cfa: CfaPattern): Mosaic {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = scene(x, y);
      const color = cfaColorAt(cfa, x, y);
      data[y * width + x] = color === 'R' ? r : color === 'G' ? g : b;
    }
  }
  return { width, height, data };
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const px = (img: RgbImage, x: number, y: number) => {
  const o = (y * img.width + x) * 3;
  return [img.data[o]!, img.data[o + 1]!, img.data[o + 2]!] as const;
};

/** The largest |R - G| or |B - G| over an interior window: zero for a neutral scene reconstructed cleanly. */
function maxChroma(img: RgbImage, margin: number): number {
  let m = 0;
  for (let y = margin; y < img.height - margin; y++) {
    for (let x = margin; x < img.width - margin; x++) {
      const [r, g, b] = px(img, x, y);
      m = Math.max(m, Math.abs(r - g), Math.abs(b - g));
    }
  }
  return m;
}

/** Plain bilinear demosaic, as the negative control for the directional one. */
function bilinear(mosaic: Mosaic, cfa: CfaPattern): RgbImage {
  const { width, height, data } = mosaic;
  const out = new Float32Array(width * height * 3);
  const at = (x: number, y: number) =>
    data[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]!;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sums: Record<string, [number, number]> = { R: [0, 0], G: [0, 0], B: [0, 0] };
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const c = cfaColorAt(
            cfa,
            Math.min(width - 1, Math.max(0, x + dx)),
            Math.min(height - 1, Math.max(0, y + dy))
          );
          sums[c]![0] += at(x + dx, y + dy);
          sums[c]![1] += 1;
        }
      }
      const o = (y * width + x) * 3;
      out[o] = sums.R![0] / sums.R![1];
      out[o + 1] = sums.G![0] / sums.G![1];
      out[o + 2] = sums.B![0] / sums.B![1];
    }
  }
  return { width, height, data: out };
}

describe('cfaColorAt', () => {
  it('reads the pattern in quad order, q = 2 (y mod 2) + (x mod 2)', () => {
    expect([0, 1, 2, 3].map((q) => cfaColorAt('RGGB', q & 1, q >> 1)).join('')).toBe('RGGB');
    expect([0, 1, 2, 3].map((q) => cfaColorAt('GBRG', q & 1, q >> 1)).join('')).toBe('GBRG');
    expect(cfaColorAt('BGGR', 4, 6)).toBe('B');
    expect(cfaColorAt('GRBG', 5, 6)).toBe('R');
    expect(cfaColorAt('GRBG', 4, 7)).toBe('B');
  });
});

describe('linearizeMosaic', () => {
  it('subtracts the black level of each quad and scales to the white level', () => {
    // 2 x 2: quads 0..3 have black levels 100, 200, 300, 400; white 1000.
    const raw = [550, 600, 650, 700];
    const { mosaic } = linearizeMosaic(raw, 2, 2, { blackLevels: [100, 200, 300, 400], whiteLevel: 1000 });
    expect(mosaic.data[0]).toBeCloseTo((550 - 100) / 900, 6);
    expect(mosaic.data[1]).toBeCloseTo((600 - 200) / 800, 6);
    expect(mosaic.data[2]).toBeCloseTo((650 - 300) / 700, 6);
    expect(mosaic.data[3]).toBeCloseTo((700 - 400) / 600, 6);
  });

  it('applies the quad pattern by position, repeating every two pixels', () => {
    const raw = new Array(16).fill(500);
    const { mosaic } = linearizeMosaic(raw, 4, 4, { blackLevels: [0, 100, 200, 300], whiteLevel: 1000 });
    const expected = [500 / 1000, 400 / 900, 300 / 800, 200 / 700];
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) expect(mosaic.data[y * 4 + x]).toBeCloseTo(expected[((y & 1) << 1) | (x & 1)]!, 6);
    }
  });

  it('floors at zero below the black level and keeps values above the white level', () => {
    const { mosaic } = linearizeMosaic([50, 1200, 100, 100], 2, 2, {
      blackLevels: [100, 100, 100, 100],
      whiteLevel: 1000,
    });
    expect(mosaic.data[0]).toBe(0);
    expect(mosaic.data[1]).toBeCloseTo(1100 / 900, 6);
  });

  it('flags clipping at the 0.985 threshold exactly', () => {
    expect(CLIP_THRESHOLD).toBe(0.985);
    const raw = [984, 985, 986, 1000];
    const { clipMask } = linearizeMosaic(raw, 2, 2, { blackLevels: [0, 0, 0, 0], whiteLevel: 1000 });
    expect(Array.from(clipMask)).toEqual([0, 1, 1, 1]);
    const custom = linearizeMosaic(raw, 2, 2, { blackLevels: [0, 0, 0, 0], whiteLevel: 1000, clipThreshold: 0.9995 });
    expect(Array.from(custom.clipMask)).toEqual([0, 0, 0, 1]);
  });

  it('treats non-finite raw values as black', () => {
    const { mosaic, clipMask } = linearizeMosaic([NaN, Infinity, -Infinity, 500], 2, 2, {
      blackLevels: [0, 0, 0, 0],
      whiteLevel: 1000,
    });
    expect(Array.from(mosaic.data)).toEqual([0, 0, 0, 0.5]);
    expect(Array.from(clipMask)).toEqual([0, 0, 0, 0]);
  });

  it('rejects bad calibration and sizes with RangeError', () => {
    const ok = { blackLevels: [0, 0, 0, 0] as const, whiteLevel: 100 };
    expect(() => linearizeMosaic([1, 2, 3], 2, 2, ok)).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 0, 4, ok)).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 2, 2, { ...ok, whiteLevel: 0 })).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 2, 2, { ...ok, blackLevels: [0, 0, 0, 100] })).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 2, 2, { ...ok, blackLevels: [0, NaN, 0, 0] })).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 2, 2, { ...ok, whiteLevel: NaN })).toThrow(RangeError);
    expect(() => linearizeMosaic([1, 2, 3, 4], 2, 2, { ...ok, clipThreshold: 0 })).toThrow(RangeError);
    expect(() =>
      linearizeMosaic([1, 2, 3, 4], 2, 2, {
        ...ok,
        blackLevels: [0, 0, 0] as unknown as [number, number, number, number],
      })
    ).toThrow(RangeError);
  });
});

describe('linearizeMosaic: crop origin, CFA and black levels move together', () => {
  const SENSOR_CFA: CfaPattern = 'RGGB';
  const SENSOR_BLACK = [10, 20, 30, 40] as const; // raster order of the full sensor: q = 2 (y mod 2) + (x mod 2)
  const WHITE = 1000;

  /** Rotate the pattern and the four black levels for a buffer whose (0, 0) is sensor pixel (ox, oy). */
  function crop(ox: number, oy: number): { cfa: CfaPattern; black: [number, number, number, number] } {
    const q = (x: number, y: number) => ((y & 1) << 1) | (x & 1);
    const cfa = [0, 1, 2, 3].map((i) => SENSOR_CFA[q(ox + (i & 1), oy + (i >> 1))]!).join('') as CfaPattern;
    const black = [0, 1, 2, 3].map((i) => SENSOR_BLACK[q(ox + (i & 1), oy + (i >> 1))]!) as [
      number,
      number,
      number,
      number,
    ];
    return { cfa, black };
  }

  it('maps an odd crop of an RGGB sensor to the pattern and black table the spec fixture names', () => {
    expect(crop(0, 0)).toEqual({ cfa: 'RGGB', black: [10, 20, 30, 40] });
    expect(crop(1, 1)).toEqual({ cfa: 'BGGR', black: [40, 30, 20, 10] });
    expect(crop(1, 0)).toEqual({ cfa: 'GRBG', black: [20, 10, 40, 30] });
    expect(crop(0, 1)).toEqual({ cfa: 'GBRG', black: [30, 40, 10, 20] });
  });

  it('a black-only frame linearises to zero in every slot for every crop origin, and not with the unrotated table', () => {
    const w = 8;
    const h = 8;
    const sensor = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sensor[y * w + x] = SENSOR_BLACK[((y & 1) << 1) | (x & 1)]!;
    for (const [ox, oy] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const cw = w - 2;
      const ch = h - 2;
      const buffer = new Float32Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) buffer[y * cw + x] = sensor[(y + oy) * w + (x + ox)]!;
      const { black } = crop(ox, oy);
      const right = linearizeMosaic(buffer, cw, ch, { blackLevels: black, whiteLevel: WHITE });
      expect(Math.max(...right.mosaic.data)).toBe(0);
      if (ox !== 0 || oy !== 0) {
        // Leaving the sensor's table in place subtracts the wrong slot: some pixels go positive, the rest clamp to 0.
        const stale = linearizeMosaic(buffer, cw, ch, { blackLevels: SENSOR_BLACK, whiteLevel: WHITE });
        expect(Math.max(...stale.mosaic.data)).toBeGreaterThan(0);
      }
    }
  });

  it('linearising a crop equals cropping the linearised sensor, and the demosaic keeps colours with the rotated pattern', () => {
    const w = 12;
    const h = 10;
    const scene: Scene = (x, y) => [0.2 + 0.05 * x, 0.6 - 0.03 * y, 0.1 + 0.02 * x + 0.04 * y];
    const truth = mosaicOf(scene, w, h, SENSOR_CFA);
    const raw = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const b = SENSOR_BLACK[((y & 1) << 1) | (x & 1)]!;
        raw[y * w + x] = b + truth.data[y * w + x]! * (WHITE - b);
      }
    }
    const full = linearizeMosaic(raw, w, h, { blackLevels: SENSOR_BLACK, whiteLevel: WHITE });
    const fullRgb = demosaicBayer(full.mosaic, SENSOR_CFA);
    for (const [ox, oy] of [
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const cw = w - 3;
      const ch = h - 3;
      const buffer = new Float32Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) buffer[y * cw + x] = raw[(y + oy) * w + (x + ox)]!;
      const { cfa, black } = crop(ox, oy);
      const lin = linearizeMosaic(buffer, cw, ch, { blackLevels: black, whiteLevel: WHITE });
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          expect(lin.mosaic.data[y * cw + x]).toBeCloseTo(full.mosaic.data[(y + oy) * w + (x + ox)]!, 6);
        }
      }
      // Away from the crop border the demosaic of the crop is the demosaic of the sensor: no channel swap, no phase slip.
      const rgb = demosaicBayer(lin.mosaic, cfa);
      for (let y = 3; y < ch - 3; y++) {
        for (let x = 3; x < cw - 3; x++) {
          const got = px(rgb, x, y);
          const want = px(fullRgb, x + ox, y + oy);
          for (let c = 0; c < 3; c++) expect(got[c]!).toBeCloseTo(want[c]!, 5);
        }
      }
    }
  });

  it('handles tiny and odd buffers without leaving the output size or finiteness', () => {
    for (const [w, h] of [
      [1, 1],
      [1, 2],
      [2, 1],
      [3, 1],
      [1, 5],
    ] as const) {
      const lin = linearizeMosaic(new Array(w * h).fill(500), w, h, { blackLevels: [0, 0, 0, 0], whiteLevel: 1000 });
      const out = demosaicBayer(filterHotPixels(lin.mosaic, 'RGGB').mosaic, 'RGGB');
      expect(out.data.length).toBe(w * h * 3);
      for (const v of out.data) expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe('demosaicBayer: exactness', () => {
  it('reproduces a constant colour exactly, at every pattern, size and border', () => {
    for (const cfa of PATTERNS) {
      for (const [w, h] of [
        [2, 2],
        [3, 5],
        [8, 8],
        [13, 7],
      ] as const) {
        const out = demosaicBayer(
          mosaicOf(() => [0.2, 0.5, 0.8], w, h, cfa),
          cfa
        );
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b] = px(out, x, y);
            expect(r).toBeCloseTo(0.2, 6);
            expect(g).toBeCloseTo(0.5, 6);
            expect(b).toBeCloseTo(0.8, 6);
          }
        }
      }
    }
  });

  it('reproduces linear ramps exactly away from the border, for every pattern', () => {
    const scene: Scene = (x, y) => [
      0.1 + 0.01 * x + 0.004 * y,
      0.3 + 0.006 * x - 0.005 * y + 0.2,
      0.05 + 0.002 * x + 0.011 * y,
    ];
    for (const cfa of PATTERNS) {
      const out = demosaicBayer(mosaicOf(scene, 24, 20, cfa), cfa);
      for (let y = 3; y < 17; y++) {
        for (let x = 3; x < 21; x++) {
          const want = scene(x, y);
          const got = px(out, x, y);
          for (let c = 0; c < 3; c++) expect(got[c]!).toBeCloseTo(want[c]!, 5);
        }
      }
    }
  });

  it('keeps the CFA colour of every site exactly (red stays red at a red site)', () => {
    const random = rng(3);
    for (const cfa of PATTERNS) {
      const m = mosaicOf(() => [random(), random(), random()], 17, 11, cfa);
      const out = demosaicBayer(m, cfa);
      for (let y = 0; y < 11; y++) {
        for (let x = 0; x < 17; x++) {
          const c = cfaColorAt(cfa, x, y);
          const [r, g, b] = px(out, x, y);
          expect(c === 'R' ? r : c === 'G' ? g : b).toBe(m.data[y * 17 + x]);
        }
      }
    }
  });
});

describe('demosaicBayer: symmetry', () => {
  const scene: Scene = (x, y) => [
    0.5 + 0.4 * Math.sin(x * 0.7 + y * 0.2),
    0.5 + 0.4 * Math.cos(x * 0.3 - y * 0.9),
    0.2 + 0.3 * Math.abs(Math.sin(x * 0.13 + 1) * Math.cos(y * 0.21)),
  ];

  it('swapping red and blue in the scene and the pattern swaps the output channels', () => {
    const swapPattern: Record<CfaPattern, CfaPattern> = { RGGB: 'BGGR', BGGR: 'RGGB', GRBG: 'GBRG', GBRG: 'GRBG' };
    for (const cfa of PATTERNS) {
      const a = demosaicBayer(mosaicOf(scene, 21, 18, cfa), cfa);
      const b = demosaicBayer(
        mosaicOf(
          (x, y) => {
            const [r, g, bl] = scene(x, y);
            return [bl, g, r];
          },
          21,
          18,
          swapPattern[cfa]
        ),
        swapPattern[cfa]
      );
      for (let i = 0; i < 21 * 18; i++) {
        expect(b.data[i * 3]).toBeCloseTo(a.data[i * 3 + 2]!, 6);
        expect(b.data[i * 3 + 1]).toBeCloseTo(a.data[i * 3 + 1]!, 6);
        expect(b.data[i * 3 + 2]).toBeCloseTo(a.data[i * 3]!, 6);
      }
    }
  });

  it('transposing the image and the pattern transposes the output (horizontal and vertical are not mixed up)', () => {
    const transposed: Record<CfaPattern, CfaPattern> = { RGGB: 'RGGB', BGGR: 'BGGR', GRBG: 'GBRG', GBRG: 'GRBG' };
    for (const cfa of PATTERNS) {
      const a = demosaicBayer(mosaicOf(scene, 19, 14, cfa), cfa);
      const b = demosaicBayer(
        mosaicOf((x, y) => scene(y, x), 14, 19, transposed[cfa]),
        transposed[cfa]
      );
      for (let y = 0; y < 14; y++) {
        for (let x = 0; x < 19; x++) {
          const got = px(b, y, x);
          const want = px(a, x, y);
          for (let c = 0; c < 3; c++) expect(got[c]!).toBeCloseTo(want[c]!, 4);
        }
      }
    }
  });
});

describe('demosaicBayer: edges stay neutral (no zipper)', () => {
  const neutral =
    (f: (x: number, y: number) => number): Scene =>
    (x, y) => {
      const v = f(x, y);
      return [v, v, v];
    };
  const fixtures: Array<[string, Scene]> = [
    ['vertical step', neutral((x) => (x < 16 ? 0.2 : 0.8))],
    ['horizontal step', neutral((_x, y) => (y < 16 ? 0.2 : 0.8))],
    ['vertical stripes, 2 px', neutral((x) => ((x >> 1) & 1 ? 0.8 : 0.2))],
    ['horizontal stripes, 2 px', neutral((_x, y) => ((y >> 1) & 1 ? 0.8 : 0.2))],
  ];

  it('keeps the chroma of a neutral scene small on steps and stripes, far below bilinear', () => {
    for (const [name, scene] of fixtures) {
      for (const cfa of PATTERNS) {
        const m = mosaicOf(scene, 32, 32, cfa);
        const ours = maxChroma(demosaicBayer(m, cfa), 4);
        const control = maxChroma(bilinear(m, cfa), 4);
        // The control must actually fail here, or this test could not tell the two apart.
        expect(control, `${name} ${cfa} bilinear control`).toBeGreaterThan(0.1);
        expect(ours, `${name} ${cfa}`).toBeLessThan(0.075);
      }
    }
  });

  it('puts a vertical step in the right place: left 0.2, right 0.8, only the edge columns in between', () => {
    for (const cfa of PATTERNS) {
      const out = demosaicBayer(mosaicOf(fixtures[0]![1], 32, 32, cfa), cfa);
      for (let y = 4; y < 28; y++) {
        for (let x = 4; x < 28; x++) {
          if (Math.abs(x - 15.5) < 2) continue;
          const [, g] = px(out, x, y);
          expect(g).toBeCloseTo(x < 16 ? 0.2 : 0.8, 4);
        }
      }
    }
  });
});

describe('demosaicBayer: green estimate stays within its neighbours', () => {
  /** First non-green site among the four around (8, 8), so every pattern is exercised on a red or blue site. */
  function colourSite(cfa: CfaPattern): readonly [number, number] {
    for (const [x, y] of [
      [8, 8],
      [9, 8],
      [8, 9],
      [9, 9],
    ] as const)
      if (cfaColorAt(cfa, x, y) !== 'G') return [x, y];
    throw new Error('no non-green site');
  }

  it('does not overshoot above the brightest adjacent green at an isolated bright red or blue site', () => {
    for (const cfa of PATTERNS) {
      const [sx, sy] = colourSite(cfa);
      const m = mosaicOf((x, y) => (x === sx && y === sy ? [1, 0, 1] : [0, 0.1, 0]), 17, 17, cfa);
      const [, g] = px(demosaicBayer(m, cfa), sx, sy);
      expect(g).toBeLessThanOrEqual(0.1 + 1e-6);
      expect(g).toBeGreaterThanOrEqual(0.1 - 1e-6);
    }
  });

  it('does not undershoot below the darkest adjacent green at an isolated dark red or blue site', () => {
    for (const cfa of PATTERNS) {
      const [sx, sy] = colourSite(cfa);
      const dark = (x: number, y: number) => x === sx && y === sy;
      const m = mosaicOf((x, y) => (dark(x, y) ? [0, 0.5, 0] : [1, 0.5, 1]), 17, 17, cfa);
      const [, g] = px(demosaicBayer(m, cfa), sx, sy);
      expect(g).toBeGreaterThanOrEqual(0.5 - 1e-6);
      expect(g).toBeLessThanOrEqual(0.5 + 1e-6);
    }
  });
});

describe('filterHotPixels', () => {
  const flat = (v: number, w = 24, h = 24): Mosaic => ({ width: w, height: h, data: new Float32Array(w * h).fill(v) });

  it('clamps an isolated hot photosite of any colour, so the demosaic stays flat (a 5 x 5 star without it)', () => {
    for (const cfa of PATTERNS) {
      for (const [x, y] of [
        [10, 10],
        [11, 10],
        [10, 11],
        [11, 11],
      ] as const) {
        const m = flat(0.2);
        m.data[y * 24 + x] = 1;
        const raw = demosaicBayer(m, cfa);
        let worst = 0;
        for (const v of raw.data) worst = Math.max(worst, Math.abs(v - 0.2));
        expect(worst).toBeGreaterThan(0.1); // the star exists without the filter
        const { mosaic, corrected } = filterHotPixels(m, cfa);
        expect(corrected).toBe(1);
        expect(mosaic.data[y * 24 + x]).toBeCloseTo(0.2, 6);
        const clean = demosaicBayer(mosaic, cfa);
        for (const v of clean.data) expect(v).toBeCloseTo(0.2, 5);
      }
    }
  });

  it('corrects a hot pixel in the corner and on the edge', () => {
    for (const [x, y] of [
      [0, 0],
      [23, 23],
      [0, 11],
      [12, 23],
    ] as const) {
      const m = flat(0.2);
      m.data[y * 24 + x] = 0.9;
      const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
      expect(corrected).toBe(1);
      expect(mosaic.data[y * 24 + x]).toBeCloseTo(0.2, 6);
    }
  });

  it('corrects a hot pixel one and two rows or columns in from every border, for every pattern', () => {
    for (const cfa of PATTERNS) {
      for (const [x, y] of [
        [10, 1],
        [11, 1],
        [10, 22],
        [11, 22],
        [1, 10],
        [1, 11],
        [22, 10],
        [22, 11],
        [10, 2],
        [2, 10],
        [10, 21],
        [21, 10],
      ] as const) {
        const m = flat(0.2);
        m.data[y * 24 + x] = 1;
        const { mosaic, corrected } = filterHotPixels(m, cfa);
        expect(corrected, `${cfa} (${x}, ${y})`).toBe(1);
        expect(mosaic.data[y * 24 + x]).toBeCloseTo(0.2, 6);
      }
    }
  });

  it('corrects an impulse in narrow and short mosaics, where mirroring a missing neighbour would give the pixel itself', () => {
    for (const cfa of PATTERNS) {
      for (const [w, h, x, y] of [
        [2, 9, 0, 4],
        [2, 9, 1, 4],
        [3, 9, 0, 4],
        [3, 9, 1, 4],
        [3, 9, 2, 4],
        [9, 2, 4, 0],
        [9, 2, 4, 1],
        [9, 3, 4, 0],
        [9, 3, 4, 1],
        [9, 3, 4, 2],
        [5, 9, 2, 4],
        [9, 5, 4, 2],
      ] as const) {
        const m = flat(0.2, w, h);
        m.data[y * w + x] = 1;
        const { mosaic, corrected } = filterHotPixels(m, cfa);
        expect(corrected, `${cfa} ${w}x${h} (${x}, ${y})`).toBe(1);
        expect(mosaic.data[y * w + x]).toBeCloseTo(0.2, 6);
      }
    }
  });

  it('leaves tiny flat mosaics byte-identical, and a pixel with no same-colour neighbour in the image alone', () => {
    for (const [w, h] of [
      [2, 9],
      [3, 9],
      [9, 2],
      [9, 3],
      [1, 1],
      [2, 2],
    ] as const) {
      const m = flat(0.2, w, h);
      const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
      expect(corrected).toBe(0);
      expect(Array.from(mosaic.data)).toEqual(Array.from(m.data));
    }
    for (const [w, h] of [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ] as const) {
      for (let i = 0; i < w * h; i++) {
        const m = flat(0.2, w, h);
        m.data[i] = 1; // every site is alone in its colour: nothing to compare it with
        const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
        expect(corrected, `${w}x${h} pixel ${i}`).toBe(0);
        expect(mosaic.data[i]).toBe(1);
      }
    }
  });

  it('known limit: a 3 x 3 feature visible in one CFA colour only samples as a single hot photosite and is clamped', () => {
    // Saturated red with almost no green or blue, centred on a red site of an RGGB mosaic: only the centre site is red.
    const scene = (x: number, y: number) =>
      Math.abs(x - 10) <= 1 && Math.abs(y - 10) <= 1 ? ([1, 0.2, 0.2] as const) : ([0.2, 0.2, 0.2] as const);
    const m = mosaicOf(scene, 24, 24, 'RGGB');
    const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
    expect(corrected).toBe(1);
    expect(mosaic.data[10 * 24 + 10]).toBeCloseTo(0.2, 6);
    // The same feature with real green and blue content is a highlight and is left alone.
    const bright = (x: number, y: number) =>
      Math.abs(x - 10) <= 1 && Math.abs(y - 10) <= 1 ? ([1, 0.9, 0.9] as const) : ([0.2, 0.2, 0.2] as const);
    expect(filterHotPixels(mosaicOf(bright, 24, 24, 'RGGB'), 'RGGB').corrected).toBe(0);
  });

  it('leaves a real specular highlight alone: its neighbours are lifted too', () => {
    const m = flat(0.2);
    for (let y = 10; y <= 12; y++) for (let x = 10; x <= 12; x++) m.data[y * 24 + x] = 1;
    const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
    expect(corrected).toBe(0);
    expect(Array.from(mosaic.data)).toEqual(Array.from(m.data));
  });

  it('leaves a bright pixel whose cross-channel neighbours differ strongly (an edge, not an impulse)', () => {
    const m = flat(0.2);
    // The pixel at (10, 10) sits on a vertical edge: left neighbour dark, right neighbour bright.
    for (let y = 0; y < 24; y++) for (let x = 11; x < 24; x++) m.data[y * 24 + x] = 0.95;
    m.data[10 * 24 + 10] = 0.6;
    const { corrected } = filterHotPixels(m, 'RGGB');
    expect(corrected).toBe(0);
  });

  it('leaves a bright pixel with unequal cross-channel neighbours even when it outshines all of them (flatness test)', () => {
    const m = flat(0);
    // Same-colour neighbours at 0.2; left/right neighbours dark, up/down neighbours 0.7. The pixel (1.0) is more than
    // 1.8x its same-colour ring and more than 1.25x its brightest neighbour, so only the flatness criterion protects it.
    for (let y = 8; y <= 12; y += 2) for (let x = 8; x <= 12; x += 2) m.data[y * 24 + x] = 0.2;
    m.data[10 * 24 + 10] = 1;
    m.data[10 * 24 + 9] = 0;
    m.data[10 * 24 + 11] = 0;
    m.data[9 * 24 + 10] = 0.7;
    m.data[11 * 24 + 10] = 0.7;
    const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
    expect(corrected).toBe(0);
    expect(mosaic.data[10 * 24 + 10]).toBe(1);
    // With the flatness test relaxed the same pixel is clamped, so the test above is the criterion at work.
    expect(filterHotPixels(m, 'RGGB', { flatTolerance: 100 }).corrected).toBe(1);
  });

  it('cannot see a hot pixel inside a bright area (under 1.8x its neighbours): a documented limit', () => {
    const m = flat(0.6);
    m.data[10 * 24 + 10] = 0.95;
    expect(filterHotPixels(m, 'RGGB').corrected).toBe(0);
  });

  it('ignores noise-level excess near black (minimum absolute excess)', () => {
    const m = flat(0.001);
    m.data[10 * 24 + 10] = 0.005;
    expect(filterHotPixels(m, 'RGGB').corrected).toBe(0);
  });

  it('does not touch a dead (stuck-low) pixel: the spec defines only the upper clamp', () => {
    const m = flat(0.5);
    m.data[10 * 24 + 10] = 0;
    const { mosaic, corrected } = filterHotPixels(m, 'RGGB');
    expect(corrected).toBe(0);
    expect(mosaic.data[10 * 24 + 10]).toBe(0);
  });

  it('is idempotent, reads the input only, and tests each pixel against the original', () => {
    const m = flat(0.2);
    m.data[10 * 24 + 10] = 1;
    m.data[10 * 24 + 12] = 1; // same colour, two pixels apart: each is the other's same-colour neighbour
    const before = Array.from(m.data);
    const first = filterHotPixels(m, 'RGGB');
    expect(Array.from(m.data)).toEqual(before);
    expect(first.corrected).toBe(0); // each one's same-colour maximum is the other (1.0), so neither is an outlier
    const single = flat(0.2);
    single.data[5 * 24 + 5] = 1;
    const once = filterHotPixels(single, 'RGGB');
    expect(filterHotPixels(once.mosaic, 'RGGB').corrected).toBe(0);
  });

  it('rejects an unknown pattern and a size mismatch', () => {
    expect(() => filterHotPixels(flat(0.2), 'RGBG' as CfaPattern)).toThrow(RangeError);
    expect(() => filterHotPixels({ width: 4, height: 4, data: new Float32Array(3) }, 'RGGB')).toThrow(RangeError);
  });
});

describe('filterHotPixels and demosaicBayer against straightforward references', () => {
  /** The rule written out without shortcuts; the neighbours are defined by position and parity, not by mirroring. */
  function referenceHotPixels(
    mosaic: Mosaic,
    options: { ratio?: number; flatTolerance?: number; minExcess?: number; neighbourRatio?: number }
  ): { data: Float32Array; corrected: number } {
    const { width, height, data } = mosaic;
    const ratio = options.ratio ?? 1.8;
    const flatTolerance = options.flatTolerance ?? 0.5;
    const minExcess = options.minExcess ?? 0.02;
    const neighbourRatio = options.neighbourRatio ?? 1.25;
    const reflect = (i: number, n: number) => {
      if (n === 1) return 0;
      const period = 2 * (n - 1);
      const m = ((i % period) + period) % period;
      return m < n ? m : period - m;
    };
    const at = (x: number, y: number) => data[reflect(y, height) * width + reflect(x, width)]!;
    const out = Float32Array.from(data);
    let corrected = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = data[y * width + x]!;
        // Same-colour neighbours by definition: every other site of the image within two pixels with the same parity.
        let maxSame = -Infinity;
        let found = 0;
        for (let ny = Math.max(0, y - 2); ny <= Math.min(height - 1, y + 2); ny++) {
          for (let nx = Math.max(0, x - 2); nx <= Math.min(width - 1, x + 2); nx++) {
            if ((nx - x) % 2 !== 0 || (ny - y) % 2 !== 0 || (nx === x && ny === y)) continue;
            maxSame = Math.max(maxSame, data[ny * width + nx]!);
            found++;
          }
        }
        if (found === 0) continue;
        if (!(v > ratio * maxSame) || !(v - maxSame >= minExcess)) continue;
        const n = [
          ...(width > 1 ? [at(x - 1, y), at(x + 1, y)] : []),
          ...(height > 1 ? [at(x, y - 1), at(x, y + 1)] : []),
        ];
        const mean = n.reduce((sum, value) => sum + value, 0) / n.length;
        const spread = Math.max(...n) - Math.min(...n);
        if (spread <= flatTolerance * Math.max(mean, 1e-6) && v > neighbourRatio * Math.max(...n)) {
          out[y * width + x] = maxSame;
          corrected++;
        }
      }
    }
    return { data: out, corrected };
  }

  it('filterHotPixels equals the naive rule on random mosaics, odd sizes, non-finite samples and degenerate options', () => {
    const random = rng(77);
    const optionSets = [
      {},
      { ratio: 0 }, // 0 x -Infinity is NaN: a running-maximum shortcut must not reject early here
      { ratio: -1 },
      { ratio: NaN },
      { ratio: Infinity },
      { ratio: 1e-9 },
      { minExcess: -1 },
      { minExcess: 0, ratio: 1.01 },
      { flatTolerance: 100 },
      { neighbourRatio: 0 },
      { ratio: 3, minExcess: 0.5 },
    ];
    let corrections = 0;
    for (let trial = 0; trial < 150; trial++) {
      const w = 1 + Math.floor(random() * 30);
      const h = 1 + Math.floor(random() * 30);
      const data = Float32Array.from({ length: w * h }, () => {
        const r = random();
        if (r < 0.02) return NaN;
        if (r < 0.035) return Infinity;
        if (r < 0.05) return -Infinity;
        if (r < 0.08) return -random();
        if (r < 0.12) return 2 + random() * 6;
        return random() * 0.8;
      });
      const cfa = PATTERNS[trial % 4]!;
      for (const options of optionSets) {
        const got = filterHotPixels({ width: w, height: h, data }, cfa, options);
        const want = referenceHotPixels({ width: w, height: h, data }, options);
        expect(got.corrected, `trial ${trial} ${JSON.stringify(options)}`).toBe(want.corrected);
        for (let i = 0; i < w * h; i++) {
          expect(
            Object.is(got.mosaic.data[i], want.data[i]),
            `trial ${trial} ${JSON.stringify(options)} pixel ${i}`
          ).toBe(true);
        }
        corrections += got.corrected;
      }
    }
    expect(corrections).toBeGreaterThan(500); // the comparison must actually exercise corrections
  });

  it('a ratio of zero still sees the real neighbour maximum when an early neighbour is -Infinity (0 x -Infinity is NaN)', () => {
    const m: Mosaic = { width: 12, height: 12, data: new Float32Array(144).fill(0.2) };
    m.data[5 * 12 + 5] = 1;
    m.data[3 * 12 + 3] = -Infinity; // first same-colour neighbour read for the pixel at (5, 5)
    for (const options of [{ ratio: 0 }, { ratio: -1, minExcess: -10 }]) {
      const got = filterHotPixels(m, 'RGGB', options);
      const want = referenceHotPixels(m, options);
      expect(got.corrected, JSON.stringify(options)).toBe(want.corrected);
      expect(Array.from(got.mosaic.data)).toEqual(Array.from(want.data));
    }
    expect(referenceHotPixels(m, { ratio: 0 }).corrected).toBeGreaterThan(0);
  });

  it('demosaicBayer treats negative and non-finite samples exactly as zeros', () => {
    const random = rng(5);
    for (let trial = 0; trial < 40; trial++) {
      const w = 1 + Math.floor(random() * 25);
      const h = 1 + Math.floor(random() * 25);
      const cfa = PATTERNS[trial % 4]!;
      const dirty = Float32Array.from({ length: w * h }, () => {
        const r = random();
        if (r < 0.05) return NaN;
        if (r < 0.1) return Infinity;
        if (r < 0.15) return -Infinity;
        if (r < 0.25) return -random();
        return random();
      });
      const clean = Float32Array.from(dirty, (v) => (v > 0 && v < Infinity ? v : 0));
      const a = demosaicBayer({ width: w, height: h, data: dirty }, cfa);
      const b = demosaicBayer({ width: w, height: h, data: clean }, cfa);
      expect(Array.from(a.data)).toEqual(Array.from(b.data));
    }
  });
});

describe('demosaicBayer: robustness', () => {
  it('returns finite non-negative output for random mosaics, odd sizes and bad samples', () => {
    const random = rng(9);
    for (let trial = 0; trial < 24; trial++) {
      const w = 1 + Math.floor(random() * 20);
      const h = 1 + Math.floor(random() * 20);
      const cfa = PATTERNS[trial % 4]!;
      const data = Float32Array.from({ length: w * h }, () => {
        const r = random();
        if (r < 0.03) return NaN;
        if (r < 0.05) return Infinity;
        if (r < 0.08) return -random();
        return random() * (random() < 0.1 ? 8 : 1);
      });
      const out = demosaicBayer({ width: w, height: h, data }, cfa);
      expect(out.data.length).toBe(w * h * 3);
      for (const v of out.data) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('does not modify its input and rejects bad arguments with RangeError', () => {
    const m = mosaicOf(() => [0.2, 0.5, 0.8], 6, 6, 'RGGB');
    const copy = Array.from(m.data);
    demosaicBayer(m, 'RGGB');
    expect(Array.from(m.data)).toEqual(copy);
    expect(() => demosaicBayer({ width: 4, height: 4, data: new Float32Array(10) }, 'RGGB')).toThrow(RangeError);
    expect(() => demosaicBayer({ width: 0, height: 4, data: new Float32Array(0) }, 'RGGB')).toThrow(RangeError);
    expect(() => demosaicBayer(m, 'XXXX' as CfaPattern)).toThrow(RangeError);
  });
});

describe('Stage 0 chain: linearize -> hot pixels -> demosaic', () => {
  it('recovers a smooth scene from a 14-bit mosaic with per-quad black levels and a hot pixel', () => {
    const w = 40;
    const h = 32;
    const scene: Scene = (x, y) => [
      0.45 + 0.3 * Math.sin(x * 0.11 + y * 0.05),
      0.5 + 0.3 * Math.cos(x * 0.07 - y * 0.12),
      0.3 + 0.2 * Math.sin(x * 0.04 + y * 0.09),
    ];
    const black = [512, 520, 508, 516] as const;
    const white = 16383;
    const cfa: CfaPattern = 'GBRG';
    const truth = mosaicOf(scene, w, h, cfa);
    const raw = new Uint16Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const b = black[((y & 1) << 1) | (x & 1)]!;
        raw[y * w + x] = Math.round(b + truth.data[y * w + x]! * (white - b));
      }
    }
    raw[15 * w + 36] = 16383; // hot photosite where the red channel is dark, so it is a real outlier
    const lin = linearizeMosaic(raw, w, h, { blackLevels: black, whiteLevel: white });
    const filtered = filterHotPixels(lin.mosaic, cfa);
    expect(filtered.corrected).toBe(1);
    const worstError = (img: RgbImage, skipHotSite: boolean): number => {
      let worst = 0;
      for (let y = 3; y < h - 3; y++) {
        for (let x = 3; x < w - 3; x++) {
          const want = scene(x, y);
          const got = px(img, x, y);
          for (let c = 0; c < 3; c++) {
            // The corrected site itself holds the clamp value (its same-colour maximum), checked below.
            if (skipHotSite && x === 36 && y === 15 && c === 0) continue;
            worst = Math.max(worst, Math.abs(got[c]! - want[c]!));
          }
        }
      }
      return worst;
    };
    const out = demosaicBayer(filtered.mosaic, cfa);
    // Control: the same chain without the filter is visibly wrong around the hot photosite.
    expect(worstError(demosaicBayer(lin.mosaic, cfa), false)).toBeGreaterThan(0.1);
    // Method error is about 0.007 on this scene; the clamp (0.15 truth -> 0.165) leaks a little into neighbours.
    expect(worstError(out, true)).toBeLessThan(0.012);
    expect(Math.abs(px(out, 36, 15)[0] - scene(36, 15)[0])).toBeLessThan(0.02);
  });
});

describe('representable Bayer output', () => {
  it('refuses linearized values outside the Float32 range', () => {
    expect(() => linearizeMosaic([1], 1, 1, { blackLevels: [0, 0, 0, 0], whiteLevel: Number.MIN_VALUE })).toThrow(
      RangeError
    );
  });

  it('normalizes finite extreme black and white levels without intermediate overflow', () => {
    const blackLevels = [-Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE] as const;
    expect(linearizeMosaic([0], 1, 1, { blackLevels, whiteLevel: Number.MAX_VALUE }).mosaic.data[0]).toBe(0.5);
    expect(linearizeMosaic([Number.MAX_VALUE], 1, 1, { blackLevels, whiteLevel: 0 }).mosaic.data[0]).toBe(2);
  });

  it('refuses a demosaic whose interpolated channels overflow Float32', () => {
    const data = Float32Array.from('1011101110111011101110111', (bit) => (bit === '1' ? 3.4028234663852886e38 : 0));
    expect(() => demosaicBayer({ width: 5, height: 5, data }, 'RGGB')).toThrow(RangeError);
  });

  it('preserves ordinary values above the white level', () => {
    const result = linearizeMosaic([2], 1, 1, { blackLevels: [0, 0, 0, 0], whiteLevel: 1 });
    expect(result.mosaic.data[0]).toBe(2);
    expect(result.clipMask[0]).toBe(1);
  });
});

describe('one-dimensional CFA samples', () => {
  it('preserves observed colors and uses neutral chroma for the unobserved primary', () => {
    const scene: Scene = () => [0.2, 0.5, 0.8];
    const channel = { R: 0, G: 1, B: 2 } as const;
    for (const cfa of PATTERNS) {
      for (const [w, h] of [
        [1, 1],
        [1, 2],
        [2, 1],
        [1, 5],
        [5, 1],
        [1, 9],
        [9, 1],
      ] as const) {
        const m = mosaicOf(scene, w, h, cfa);
        const result = demosaicBayer(m, cfa);
        const observed = new Set<string>();
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) observed.add(cfaColorAt(cfa, x, y));
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const color = cfaColorAt(cfa, x, y);
            const rgb = px(result, x, y);
            expect(rgb[channel[color]], cfa + ' ' + w + 'x' + h + ' measured').toBeCloseTo(m.data[y * w + x]!, 6);
            for (const c of ['R', 'G', 'B'] as const) {
              const expected = w * h === 1 ? m.data[0]! : observed.has(c) ? scene(x, y)[channel[c]] : 0.5;
              expect(rgb[channel[c]], cfa + ' ' + w + 'x' + h + ' ' + c).toBeCloseTo(expected, 6);
            }
          }
      }
    }
  });

  it('interpolates varying observed samples along the available axis', () => {
    const channel = { R: 0, G: 1, B: 2 } as const;
    for (const cfa of PATTERNS)
      for (const [w, h] of [
        [1, 2],
        [2, 1],
        [1, 7],
        [7, 1],
      ] as const) {
        const scene: Scene = (x, y) => [0.1 + (x + y) * 0.03, 0.4 + (x + y) * 0.01, 0.7 + (x + y) * 0.02];
        const m = mosaicOf(scene, w, h, cfa);
        const result = demosaicBayer(m, cfa);
        const length = w * h;
        const colors = Array.from({ length }, (_, i) => cfaColorAt(cfa, w === 1 ? 0 : i, w === 1 ? i : 0));
        for (let i = 0; i < length; i++) {
          const adjacent = [i - 1, i + 1].filter((j) => j >= 0 && j < length);
          const average = adjacent.reduce((sum, j) => sum + m.data[j]!, 0) / adjacent.length;
          const green = colors[i] === 'G' ? m.data[i]! : average;
          const actual = px(result, w === 1 ? 0 : i, w === 1 ? i : 0);
          for (const color of ['R', 'G', 'B'] as const) {
            const expected =
              colors[i] === color
                ? m.data[i]!
                : color === 'G'
                  ? green
                  : colors[i] === 'G' && colors[adjacent[0]!] === color
                    ? average
                    : green;
            expect(actual[channel[color]], cfa + ' ' + w + 'x' + h + ' ' + i + ' ' + color).toBeCloseTo(expected, 6);
          }
        }
      }
  });

  it('detects an isolated hot sample using the available axis', () => {
    for (const cfa of PATTERNS)
      for (const [w, h] of [
        [1, 5],
        [5, 1],
      ] as const) {
        for (const index of [0, 2, 4]) {
          const m: Mosaic = { width: w, height: h, data: new Float32Array(w * h).fill(0.2) };
          m.data[index] = 1;
          const result = filterHotPixels(m, cfa);
          expect(result.corrected).toBe(1);
          expect(result.mosaic.data[index]).toBeCloseTo(0.2, 6);
        }
      }
  });
});
