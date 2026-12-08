import { describe, expect, it } from 'vitest';

import {
  CubeLutParseError,
  acesCctDecode,
  acesCctEncode,
  buildLut3D,
  mixLutStrength,
  parseCubeLut,
  sampleLut3DTetrahedral,
  sampleLut3DTetrahedralExtrapolated,
  sampleLut3DTrilinear,
  type Rgb,
} from '../lut3d.ts';

/** Deterministic pseudo-random sequence so failures reproduce. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function identityFn(r: number, g: number, b: number): Rgb {
  return [r, g, b];
}

/** Neutral stays neutral, but chroma and a warm/cool tint vary non-separably with colour. */
function filmLikeFn(r: number, g: number, b: number): Rgb {
  const warmTint = (r - b) ** 2;
  return [
    r + 0.06 * warmTint + 0.1 * Math.sin(2.4 * g) * (r - g),
    g + 0.05 * Math.cos(3 * r) * (g - b),
    b - 0.06 * warmTint + 0.08 * Math.sin(2 * r) * (b - g),
  ];
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return Math.max(...Array.from({ length: 3 }, (_, i) => Math.abs(a[i]! - b[i]!)));
}

function cubeText(size: number, fn: typeof identityFn, header = ''): string {
  const rows: string[] = [header, `LUT_3D_SIZE ${size}`];
  const last = size - 1;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) rows.push(fn(r / last, g / last, b / last).join(' '));
    }
  }
  return rows.join('\n');
}

describe('parseCubeLut', () => {
  it('reads size, title, domain and red-fastest data order', () => {
    const lut = parseCubeLut(
      cubeText(3, identityFn, '# comment\nTITLE "My Look"\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 1 1').replace(/\n/g, '\r\n')
    );
    expect(lut.size).toBe(3);
    expect(lut.title).toBe('My Look');
    expect(lut.data.length).toBe(81);
    // Second node along the data is red=0.5, green=0, blue=0.
    expect(Array.from(lut.data.slice(3, 6))).toEqual([0.5, 0, 0]);
    // The node after one full red row is red=0, green=0.5, blue=0.
    expect(Array.from(lut.data.slice(9, 12))).toEqual([0, 0.5, 0]);
  });

  it('honours a custom domain', () => {
    const lut = parseCubeLut(`DOMAIN_MIN -1 -1 -1\nDOMAIN_MAX 3 3 3\n${cubeText(2, (r, g, b) => [r, g, b])}`);
    expect(sampleLut3DTetrahedral(lut, [1, 1, 1])[0]).toBeCloseTo(0.5, 6);
  });

  it.each([
    ['1D LUT', 'LUT_1D_SIZE 4\n0 0 0\n1 1 1'],
    ['missing size', '0 0 0\n1 1 1'],
    ['size too small', 'LUT_3D_SIZE 1\n0 0 0'],
    ['size too large', 'LUT_3D_SIZE 4096\n0 0 0'],
    ['short data', 'LUT_3D_SIZE 2\n0 0 0\n1 1 1'],
    ['bad number', 'LUT_3D_SIZE 2\n0 0 x'],
    ['bad domain', `DOMAIN_MIN 1 1 1\nDOMAIN_MAX 0 0 0\n${cubeText(2, identityFn)}`],
    ['extra rows', `${cubeText(2, identityFn)}\n0 0 0`],
    ['data before size', '0 0 0\nLUT_3D_SIZE 2'],
    ['duplicate size', `LUT_3D_SIZE 3\n${cubeText(2, identityFn)}`],
    ['size after data', `${cubeText(3, identityFn).split('\n').slice(0, 10).join('\n')}\nLUT_3D_SIZE 2`],
    ['domain after data', `${cubeText(2, identityFn)}\nDOMAIN_MIN 0 0 0`],
    ['short input range', `LUT_3D_INPUT_RANGE 0\n${cubeText(2, identityFn)}`],
    ['title after data', `${cubeText(2, identityFn)}\nTITLE "late"`],
    ['duplicate domain', `DOMAIN_MIN 0 0 0\nDOMAIN_MIN 0 0 0\n${cubeText(2, identityFn)}`],
    ['mixed range and domain', `DOMAIN_MAX 2 2 2\nLUT_3D_INPUT_RANGE 0 1\n${cubeText(2, identityFn)}`],
  ])('rejects %s', (_name, text) => {
    expect(() => parseCubeLut(text)).toThrow(CubeLutParseError);
  });

  it("reads Resolve's LUT_3D_INPUT_RANGE as the domain on every channel", () => {
    const lut = parseCubeLut(`LUT_3D_INPUT_RANGE -1 3\n${cubeText(2, identityFn)}`);
    expect(lut.domainMin).toEqual([-1, -1, -1]);
    expect(lut.domainMax).toEqual([3, 3, 3]);
    expect(sampleLut3DTetrahedral(lut, [1, 1, 1])[0]).toBeCloseTo(0.5, 6);
  });

  it('clamps infinite input to its own edge and NaN to the domain minimum', () => {
    const lut = buildLut3D(5, identityFn);
    expect(sampleLut3DTetrahedral(lut, [Infinity, 0.5, 0.5])).toEqual([1, 0.5, 0.5]);
    expect(sampleLut3DTetrahedral(lut, [-Infinity, 0.5, 0.5])).toEqual([0, 0.5, 0.5]);
    expect(sampleLut3DTetrahedral(lut, [Number.NaN, 0.5, 0.5])).toEqual([0, 0.5, 0.5]);
  });

  it('extrapolates monotonically to infinity and never produces NaN from finite input', () => {
    const identity = buildLut3D(5, identityFn);
    expect(sampleLut3DTetrahedralExtrapolated(identity, [Infinity, 0.5, 0.5])[0]).toBe(Infinity);
    expect(sampleLut3DTetrahedralExtrapolated(identity, [1e300, 0.5, 0.5])[0]).toBeCloseTo(1e300, -295);
    // A flat top edge stays flat out to infinity instead of 0 * Infinity = NaN.
    const flat = buildLut3D(5, (r, g, b) => [Math.min(r, 0.75), g, b]);
    expect(sampleLut3DTetrahedralExtrapolated(flat, [Infinity, 0.5, 0.5])[0]).toBe(0.75);
    // A narrow domain makes Number.MAX_VALUE overflow to Infinity when normalised.
    const narrow = parseCubeLut(
      `DOMAIN_MIN 0 0 0\nDOMAIN_MAX 0.5 0.5 0.5\n${cubeText(3, (r, g, b) => [Math.min(r, 0.5), g, b])}`
    );
    const out = sampleLut3DTetrahedralExtrapolated(narrow, [Number.MAX_VALUE, 0.25, 0.25]);
    expect(out.every((value) => !Number.isNaN(value))).toBe(true);
  });
});

describe('finite Float32 lattice storage', () => {
  it.each([1e40, -1e40])('rejects parsed overflow %s in every channel with the source line', (value) => {
    for (const channel of [0, 1, 2]) {
      const triple: [number, number, number] = [0, 0, 0];
      triple[channel] = value;
      const rows = Array<string>(8).fill('0 0 0');
      rows[6] = triple.join(' ');
      const parse = () => parseCubeLut(`# comment\nLUT_3D_SIZE 2\n${rows.join('\n')}`);
      expect(parse).toThrow(CubeLutParseError);
      expect(parse).toThrow('cube file line 9');
    }
  });

  it.each([1e40, -1e40, Number.NaN, Infinity, -Infinity])(
    'rejects builder output %s in every channel even at the last node',
    (value) => {
      for (const channel of [0, 1, 2]) {
        const build = () =>
          buildLut3D(2, (r, g, b) => {
            const triple: [number, number, number] = [r, g, b];
            if (r === 1 && g === 1 && b === 1) triple[channel] = value;
            return triple;
          });
        expect(build).toThrow(RangeError);
        expect(build).toThrow('node (1, 1, 1)');
      }
    }
  );

  it.each([
    ['signed HDR', [-0.25, 8, 2], [-0.25, 8, 2]],
    [
      'finite Float32 extrema and subnormal',
      [3.4028234663852886e38, -3.4028234663852886e38, 2 ** -149],
      [3.4028234663852886e38, -3.4028234663852886e38, 2 ** -149],
    ],
    [
      'values just outside the extrema that round to finite Float32',
      [3.4028234663852886e38 + 2 ** 102, -3.4028234663852886e38 - 2 ** 102, 1 / 3],
      [3.4028234663852886e38, -3.4028234663852886e38, 0.3333333432674408],
    ],
    ['signed underflow', [1e-50, -1e-50, 0], [0, -0, 0]],
  ] as const)('preserves %s in both constructors', (_name, input, expected) => {
    for (const lut of [parseCubeLut(cubeText(2, () => input)), buildLut3D(2, () => input)]) {
      for (let offset = 0; offset < lut.data.length; offset += 3) {
        expect(Array.from(lut.data.slice(offset, offset + 3))).toEqual(expected);
      }
    }
  });

  it('keeps domain coordinates in JavaScript number precision', () => {
    const lut = parseCubeLut(cubeText(2, identityFn, 'DOMAIN_MIN -1e40 -1e40 -1e40\nDOMAIN_MAX 1e40 1e40 1e40'));
    expect(lut.domainMin).toEqual([-1e40, -1e40, -1e40]);
    expect(lut.domainMax).toEqual([1e40, 1e40, 1e40]);
    expect(sampleLut3DTetrahedral(lut, [0, 0, 0])).toEqual([0.5, 0.5, 0.5]);
  });
});

describe('tetrahedral interpolation', () => {
  const identity = buildLut3D(17, identityFn);
  const film = buildLut3D(33, filmLikeFn);

  it('reproduces an identity LUT at random points', () => {
    const random = makeRandom(1);
    for (let i = 0; i < 500; i++) {
      const rgb: Rgb = [random(), random(), random()];
      expect(maxAbsDiff(sampleLut3DTetrahedral(identity, rgb), rgb)).toBeLessThan(1e-6);
    }
  });

  it('returns lattice nodes exactly, including the top corner', () => {
    expect(Array.from(sampleLut3DTetrahedral(film, [1, 1, 1]))).toEqual(
      Array.from(film.data.slice(film.data.length - 3))
    );
    expect(Array.from(sampleLut3DTetrahedral(film, [0, 0, 0]))).toEqual(Array.from(film.data.slice(0, 3)));
  });

  it('is a partition of unity: a constant LUT stays constant', () => {
    const constant = buildLut3D(5, () => [0.3, 0.6, 0.9]);
    const random = makeRandom(2);
    for (let i = 0; i < 200; i++) {
      const out = sampleLut3DTetrahedral(constant, [random(), random(), random()]);
      expect(maxAbsDiff(out, [0.3, 0.6, 0.9])).toBeLessThan(1e-6);
    }
  });

  it('is continuous across all six tetrahedron boundaries', () => {
    const tiny = 1e-6;
    const random = makeRandom(3);
    for (let i = 0; i < 300; i++) {
      const base = 0.1 + 0.8 * random();
      const other = 0.1 + 0.8 * random();
      const ties: Rgb[] = [
        [base, base, other],
        [base, other, base],
        [other, base, base],
        [base, other, other],
      ];
      for (const point of ties) {
        const shifted: Rgb = [point[0] + tiny, point[1] - tiny, point[2] + tiny / 2];
        expect(maxAbsDiff(sampleLut3DTetrahedral(film, point), sampleLut3DTetrahedral(film, shifted))).toBeLessThan(
          1e-4
        );
      }
    }
  });

  it('clamps input outside the domain', () => {
    expect(maxAbsDiff(sampleLut3DTetrahedral(film, [5, -3, 2]), sampleLut3DTetrahedral(film, [1, 0, 1]))).toBe(0);
    expect(Array.from(sampleLut3DTetrahedral(film, [Number.NaN, 0, 0]))).toEqual(
      Array.from(sampleLut3DTetrahedral(film, [0, 0, 0]))
    );
  });

  it('keeps a neutral ramp exactly neutral, where trilinear tints it', () => {
    let tetrahedralSpread = 0;
    let trilinearSpread = 0;
    for (let i = 0; i <= 1000; i++) {
      const v = i / 1000;
      const t = sampleLut3DTetrahedral(film, [v, v, v]);
      const l = sampleLut3DTrilinear(film, [v, v, v]);
      tetrahedralSpread = Math.max(tetrahedralSpread, Math.max(...t) - Math.min(...t));
      trilinearSpread = Math.max(trilinearSpread, Math.max(...l) - Math.min(...l));
    }
    expect(tetrahedralSpread).toBeLessThan(1e-5);
    expect(trilinearSpread).toBeGreaterThan(1e-4);
    expect(trilinearSpread).toBeGreaterThan(tetrahedralSpread * 10);
  });

  it('is closer to the analytic function than trilinear on a smooth film-like look', () => {
    const random = makeRandom(4);
    const tetrahedralErrors: number[] = [];
    const trilinearErrors: number[] = [];
    for (let i = 0; i < 4000; i++) {
      const rgb: Rgb = [random(), random(), random()];
      const truth = filmLikeFn(...rgb);
      tetrahedralErrors.push(maxAbsDiff(sampleLut3DTetrahedral(film, rgb), truth));
      trilinearErrors.push(maxAbsDiff(sampleLut3DTrilinear(film, rgb), truth));
    }
    const tetrahedral99 = percentile(tetrahedralErrors, 0.99);
    const trilinear99 = percentile(trilinearErrors, 0.99);
    // Measured on this fixture; the spec's 2.2x figure is for its own 257^3 reference LUT.
    expect(tetrahedral99).toBeLessThan(trilinear99);
  });

  it('matches trilinear exactly on a function that is linear in each cell', () => {
    const affine = buildLut3D(9, (r, g, b) => [0.9 * r + 0.1 * g, 0.2 * g + 0.05, 0.5 * b + 0.5 * r]);
    const random = makeRandom(5);
    for (let i = 0; i < 300; i++) {
      const rgb: Rgb = [random(), random(), random()];
      expect(maxAbsDiff(sampleLut3DTetrahedral(affine, rgb), sampleLut3DTrilinear(affine, rgb))).toBeLessThan(1e-6);
    }
  });
});

describe('super-white extrapolation', () => {
  const affineFn = (r: number, g: number, b: number): Rgb => [
    0.8 * r + 0.1 * g + 0.02,
    0.05 * r + 0.9 * g,
    0.1 * g + 0.7 * b + 0.1,
  ];
  const lut = buildLut3D(17, affineFn);

  it('equals the clamped lookup inside the domain', () => {
    const random = makeRandom(6);
    for (let i = 0; i < 200; i++) {
      const rgb: Rgb = [random(), random(), random()];
      expect(maxAbsDiff(sampleLut3DTetrahedralExtrapolated(lut, rgb), sampleLut3DTetrahedral(lut, rgb))).toBe(0);
    }
  });

  it('continues an affine look linearly above and below the domain', () => {
    for (const rgb of [
      [2, 0.5, 0.5],
      [0.2, 4, 1],
      [3, 3, 3],
      [-0.5, 0.2, 0.9],
      [1.5, -1, 6],
    ] as Rgb[]) {
      const out = sampleLut3DTetrahedralExtrapolated(lut, rgb);
      expect(maxAbsDiff(out, affineFn(...rgb))).toBeLessThan(1e-4);
    }
  });

  it('control: the plain lookup flattens super-white', () => {
    const clamped = sampleLut3DTetrahedral(lut, [3, 3, 3]);
    expect(Math.abs(clamped[0]! - affineFn(3, 3, 3)[0])).toBeGreaterThan(1);
  });
});

describe('mixLutStrength', () => {
  it('blends and clamps strength', () => {
    expect(mixLutStrength([0, 0, 0], [1, 0.5, 0.25], 0.5)).toEqual([0.5, 0.25, 0.125]);
    expect(mixLutStrength([0.2, 0.2, 0.2], [1, 1, 1], 5)).toEqual([1, 1, 1]);
    expect(mixLutStrength([0.2, 0.2, 0.2], [1, 1, 1], -1)).toEqual([0.2, 0.2, 0.2]);
    expect(mixLutStrength([0.2, 0.2, 0.2], [1, 1, 1], Number.NaN)).toEqual([0.2, 0.2, 0.2]);
  });
});

describe('ACEScct shaper', () => {
  it('pins the S-2016-001 reference points', () => {
    expect(acesCctEncode(0)).toBeCloseTo(0.0729055341958355, 14);
    expect(acesCctEncode(1)).toBeCloseTo(0.554794520547945, 14);
    expect(acesCctEncode(0.0078125)).toBeCloseTo(0.155251141552511, 14);
  });

  it('maps scene mid grey 0.18 to the published 0.4135884', () => {
    expect(acesCctEncode(0.18)).toBeCloseTo(0.4135884, 6);
  });

  it('is continuous at the toe break and round-trips', () => {
    const below = acesCctEncode(0.0078125 - 1e-12);
    const above = acesCctEncode(0.0078125 + 1e-12);
    expect(Math.abs(above - below)).toBeLessThan(1e-9);
    for (const value of [0, 0.001, 0.0078125, 0.18, 1, 16, 222]) {
      expect(acesCctDecode(acesCctEncode(value))).toBeCloseTo(value, 9);
    }
  });

  it('is strictly increasing', () => {
    let previous = -Infinity;
    for (let i = 0; i < 400; i++) {
      const encoded = acesCctEncode(i / 40);
      expect(encoded).toBeGreaterThan(previous);
      previous = encoded;
    }
  });
});
