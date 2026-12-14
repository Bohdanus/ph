import { describe, expect, it } from 'vitest';

import { convolve2d, resolveBoundaryIndex, type BoundaryMode, type Convolve2dOptions } from '../convolve2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { normalizePsf, type Psf } from '../psf.ts';

// PEWORK-386. An unknown `mode` fell into `sign = mode === 'convolution' ? -1 : 1` and quietly became correlation, and an
// unknown `boundary` fell through resolveBoundaryIndex as undefined, which an Int32Array stores as 0, so every pixel
// beyond the edge silently read column 0 / row 0. Both are now refused before any table or output is built.

/** A 5x1 PSF whose single tap is index 0, two cells left of the origin (index 2), so the shift is 2 and has a direction. */
const shiftedTap = (): Psf => normalizePsf(5, 1, [1, 0, 0, 0, 0]);
const row = (...values: number[]): FloatImage => ({
  width: values.length,
  height: 1,
  channels: 1,
  data: Float32Array.from(values),
});
const run = (opts: Convolve2dOptions) => Array.from(convolve2d(row(10, 20, 30, 40, 50), shiftedTap(), opts).data);

describe('convolve2d: direction and boundary models, by literal values', () => {
  // Convolution reads x(p + 2) here (tap at d = -2); correlation reads x(p - 2).
  const expected: Record<BoundaryMode, { convolution: number[]; correlation: number[] }> = {
    periodic: { convolution: [30, 40, 50, 10, 20], correlation: [40, 50, 10, 20, 30] },
    replicate: { convolution: [30, 40, 50, 50, 50], correlation: [10, 10, 10, 20, 30] },
    reflect: { convolution: [30, 40, 50, 50, 40], correlation: [20, 10, 10, 20, 30] },
    zero: { convolution: [30, 40, 50, 0, 0], correlation: [0, 0, 10, 20, 30] },
  };

  for (const boundary of Object.keys(expected) as BoundaryMode[]) {
    for (const mode of ['convolution', 'correlation'] as const) {
      it(`${boundary} / ${mode}`, () => {
        expect(run({ boundary, mode })).toEqual(expected[boundary][mode]);
      });
    }
  }

  it('omitted options are periodic convolution', () => {
    expect(run({})).toEqual(expected.periodic.convolution);
    expect(Array.from(convolve2d(row(10, 20, 30, 40, 50), shiftedTap()).data)).toEqual(expected.periodic.convolution);
    expect(run({ boundary: undefined, mode: undefined })).toEqual(expected.periodic.convolution);
  });

  it('passes a passthrough channel through and does not touch the input', () => {
    const image: FloatImage = {
      width: 5,
      height: 1,
      channels: 2,
      data: Float32Array.from([10, 7, 20, 8, 30, 9, 40, 6, 50, 5]),
    };
    const before = Array.from(image.data);
    const out = convolve2d(image, shiftedTap(), { boundary: 'zero', passthroughChannels: [1] });
    expect(Array.from(out.data)).toEqual([30, 7, 40, 8, 50, 9, 0, 6, 0, 5]);
    expect(Array.from(image.data)).toEqual(before);
  });
});

describe('convolve2d: an option outside the supported set is refused, not turned into another model', () => {
  const badBoundaries: unknown[] = ['wrap', '', 'Zero', ' zero', 'constant', null, 0, 1, true, {}];
  const badModes: unknown[] = ['conv', '', 'Convolution', 'CONVOLUTION', 'correlate', null, 0, 1, true, {}];

  it.each(badBoundaries.map((value) => [String(value), value]))('boundary %s throws RangeError', (_label, value) => {
    expect(() => run({ boundary: value as BoundaryMode })).toThrow(RangeError);
    expect(() => run({ boundary: value as BoundaryMode })).toThrow(/boundary/);
  });

  it.each(badModes.map((value) => [String(value), value]))('mode %s throws RangeError', (_label, value) => {
    expect(() => run({ mode: value as 'convolution' })).toThrow(RangeError);
    expect(() => run({ mode: value as 'convolution' })).toThrow(/mode/);
  });

  it('refuses a bad option even when the image is a single pixel that never reaches an edge model', () => {
    const one = row(5);
    expect(() => convolve2d(one, normalizePsf(1, 1, [1]), { mode: 'conv' as 'convolution' })).toThrow(RangeError);
    expect(() => convolve2d(one, normalizePsf(1, 1, [1]), { boundary: 'wrap' as BoundaryMode })).toThrow(RangeError);
  });

  it.each(['', 'Zero', ' zero', 'wrap'])(
    'refuses boundary %j on a single pixel, which never reaches an edge model',
    (value) => {
      expect(() => convolve2d(row(5), normalizePsf(1, 1, [1]), { boundary: value as BoundaryMode })).toThrow(
        /boundary/
      );
    }
  );

  it('reports the option before it looks at the passthrough list', () => {
    expect(() =>
      convolve2d(row(1, 2, 3), normalizePsf(1, 1, [1]), { boundary: 'wrap' as BoundaryMode, passthroughChannels: [9] })
    ).toThrow(/boundary/);
    expect(() =>
      convolve2d(row(1, 2, 3), normalizePsf(1, 1, [1]), { mode: 'conv' as 'convolution', passthroughChannels: [9] })
    ).toThrow(/mode/);
  });
});

describe('resolveBoundaryIndex: an unknown boundary is not an undefined index', () => {
  it('throws RangeError for an index outside the image and leaves in-range indices alone', () => {
    expect(() => resolveBoundaryIndex(5, 3, 'wrap' as BoundaryMode)).toThrow(RangeError);
    expect(() => resolveBoundaryIndex(-1, 3, '' as BoundaryMode)).toThrow(RangeError);
    expect(resolveBoundaryIndex(2, 3, 'wrap' as BoundaryMode)).toBe(2);
  });

  it('the four models are unchanged', () => {
    expect([-2, -1, 3, 4].map((i) => resolveBoundaryIndex(i, 3, 'zero'))).toEqual([-1, -1, -1, -1]);
    expect([-2, -1, 3, 4].map((i) => resolveBoundaryIndex(i, 3, 'replicate'))).toEqual([0, 0, 2, 2]);
    expect([-2, -1, 3, 4].map((i) => resolveBoundaryIndex(i, 3, 'periodic'))).toEqual([1, 2, 0, 1]);
    expect([-2, -1, 3, 4].map((i) => resolveBoundaryIndex(i, 3, 'reflect'))).toEqual([1, 0, 2, 1]);
  });
});
