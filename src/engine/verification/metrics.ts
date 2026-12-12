/**
 * Numeric metrics for the GPU verification harness (PEWORK-213).
 *
 * Every function here is pure and total: it reads only its arguments, holds no state and never
 * throws. A comparison that cannot be made returns NaN, and NaN is a FAILING answer everywhere the
 * harness judges it (`summary.ts` fails closed on a measurement that is not a finite number). That
 * is the rule behind each of these cases:
 *  - arrays of different lengths, or an empty comparison, say nothing about equality, so the result
 *    is NaN and never 0;
 *  - a NaN or an infinity in either input makes the result NaN, because a reference or an output
 *    that holds one is not comparable with a number;
 *  - identical inputs are a real answer: `maxAbsDelta` is 0 and `psnrDb` is `Infinity`.
 *
 * Definitions, stated so a test can write the expected value down instead of deriving it:
 *  - `maxAbsDelta`: the largest |a[i] - b[i]|.
 *  - `psnrDb`: 10 * log10(peak^2 / MSE), MSE the mean of (a[i] - b[i])^2. `peak` is the largest
 *    representable value of the signal, 1 for the harness's 0..1 float charts.
 *  - `deltaEOk`: the Euclidean distance between two colours in Oklab, UNSCALED, so black to white is
 *    about 1. A just-noticeable difference is about 0.02; the "x100" convention used by some tools
 *    is not applied. The colour inputs are LINEAR sRGB (the harness's working space for charts),
 *    converted with the repository's existing `linearRgbToOklab`.
 *  - `maxBoundaryDiscontinuity`: see its own comment.
 */
import { linearRgbToOklab } from '../../util/smudge-linear-color.ts';

type Samples = ArrayLike<number>;

const isFiniteNumber = (value: number): boolean => Number.isFinite(value);

/** The largest |a[i] - b[i]| and where it is, or NaN (index -1) when the comparison cannot be made. */
export function maxAbsDeltaAt(a: Samples, b: Samples): { value: number; index: number } {
  const n = a.length;
  if (n === 0 || n !== b.length) return { value: Number.NaN, index: -1 };
  let worst = 0;
  let at = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return { value: Number.NaN, index: i };
    const d = Math.abs(x - y);
    if (d > worst) {
      worst = d;
      at = i;
    }
  }
  return { value: worst, index: at };
}

/** The largest |a[i] - b[i]|; NaN when the arrays differ in length, are empty, or hold a non-finite value. */
export function maxAbsDelta(a: Samples, b: Samples): number {
  return maxAbsDeltaAt(a, b).value;
}

/**
 * Peak signal-to-noise ratio in dB of `test` against `reference`. `Infinity` for identical
 * signals; NaN when the comparison cannot be made or `peak` is not a positive finite number.
 */
export function psnrDb(reference: Samples, test: Samples, peak = 1): number {
  const n = reference.length;
  if (n === 0 || n !== test.length) return Number.NaN;
  if (!isFiniteNumber(peak) || peak <= 0) return Number.NaN;
  let sumSquares = 0;
  for (let i = 0; i < n; i++) {
    const x = reference[i]!;
    const y = test[i]!;
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return Number.NaN;
    const d = x - y;
    sumSquares += d * d;
  }
  if (sumSquares === 0) return Number.POSITIVE_INFINITY;
  const mse = sumSquares / n;
  return 10 * Math.log10((peak * peak) / mse);
}

/** Oklab coordinates `[L, a, b]`. */
export type OklabColor = readonly [number, number, number];

/** Linear sRGB to Oklab, through the repository's helper. Non-finite input gives NaN components. */
export function linearSrgbToOklab(r: number, g: number, b: number): OklabColor {
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b)) {
    return [Number.NaN, Number.NaN, Number.NaN];
  }
  const out = new Float64Array(3);
  linearRgbToOklab(r, g, b, out);
  return [out[0]!, out[1]!, out[2]!];
}

/** Euclidean distance between two Oklab colours (unscaled). NaN when either has a non-finite component. */
export function deltaEOk(a: OklabColor, b: OklabColor): number {
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  const sum = dl * dl + da * da + db * db;
  return isFiniteNumber(sum) ? Math.sqrt(sum) : Number.NaN;
}

/** Delta E (Oklab, unscaled) between two LINEAR sRGB colours. */
export function deltaEOkLinearRgb(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return deltaEOk(linearSrgbToOklab(a[0], a[1], a[2]), linearSrgbToOklab(b[0], b[1], b[2]));
}

/**
 * The largest delta E (Oklab) over two images of interleaved LINEAR sRGB samples with `channels`
 * samples per pixel (3, or 4 with the alpha channel ignored). NaN when the lengths differ, are not
 * a multiple of `channels`, are empty, or `channels` is not 3 or 4.
 */
export function maxDeltaEOk(reference: Samples, test: Samples, channels: 3 | 4 = 4): number {
  const n = reference.length;
  if ((channels !== 3 && channels !== 4) || n === 0 || n !== test.length || n % channels !== 0) return Number.NaN;
  let worst = 0;
  for (let i = 0; i < n; i += channels) {
    const d = deltaEOkLinearRgb(
      [reference[i]!, reference[i + 1]!, reference[i + 2]!],
      [test[i]!, test[i + 1]!, test[i + 2]!]
    );
    if (Number.isNaN(d)) return Number.NaN;
    if (d > worst) worst = d;
  }
  return worst;
}

/** Where tile boundaries are, in pixels: the boundary at `x` lies between column `x - 1` and column `x`. */
export type BoundaryLines = Readonly<{ x: readonly number[]; y: readonly number[] }>;

/** A rectangle of pixels to inspect: `x`, `y` is the first pixel, the size is in pixels. */
export type PixelRect = Readonly<{ x: number; y: number; width: number; height: number }>;

/**
 * The seam metric. For one single-channel image `tiled` and its monolithic reference `reference`
 * (both `width` x `height`, row-major), the jump of an image across a boundary at column `x` in
 * row `y` is `image[y][x] - image[y][x - 1]`; across a boundary at row `y` in column `x` it is
 * `image[y][x] - image[y - 1][x]`. The DISCONTINUITY at that place is
 *
 *     | jump(tiled) - jump(reference) |
 *
 * so the image's own gradient and any intentional edge (a selection border, a checker) cancel, and
 * only the step the tiling ADDED remains. The result is the maximum over every boundary line in
 * `lines`, restricted to `region` (the selection) so a boundary outside the work is not scored.
 *
 * NaN when the images differ in size from `width * height`, the region does not lie inside the
 * image, a boundary line is outside it (or on its first row or column, where no jump exists), or a
 * compared sample is not finite. An empty set of lines inside the region is NaN, not 0: nothing
 * was inspected.
 */
export function maxBoundaryDiscontinuity(
  tiled: Samples,
  reference: Samples,
  width: number,
  height: number,
  lines: BoundaryLines,
  region: PixelRect
): number {
  const integers = [width, height, region.x, region.y, region.width, region.height];
  if (!integers.every((v) => Number.isInteger(v)) || width < 1 || height < 1) return Number.NaN;
  if (tiled.length !== width * height || reference.length !== width * height) return Number.NaN;
  if (region.width < 1 || region.height < 1) return Number.NaN;
  if (region.x < 0 || region.y < 0 || region.x + region.width > width || region.y + region.height > height) {
    return Number.NaN;
  }
  const vertical = lines.x;
  const horizontal = lines.y;
  if (vertical.some((x) => !Number.isInteger(x) || x < 1 || x > width - 1)) return Number.NaN;
  if (horizontal.some((y) => !Number.isInteger(y) || y < 1 || y > height - 1)) return Number.NaN;

  let worst = 0;
  let inspected = 0;
  const x0 = region.x;
  const x1 = region.x + region.width;
  const y0 = region.y;
  const y1 = region.y + region.height;

  const score = (here: number, before: number): boolean => {
    const t = tiled[here]! - tiled[before]!;
    const r = reference[here]! - reference[before]!;
    const d = Math.abs(t - r);
    if (!isFiniteNumber(d)) return false;
    if (d > worst) worst = d;
    inspected += 1;
    return true;
  };

  for (const x of vertical) {
    // The boundary pair (x - 1, x) is inside the region only when both columns are.
    if (x - 1 < x0 || x >= x1) continue;
    for (let y = y0; y < y1; y++) {
      if (!score(y * width + x, y * width + x - 1)) return Number.NaN;
    }
  }
  for (const y of horizontal) {
    if (y - 1 < y0 || y >= y1) continue;
    for (let x = x0; x < x1; x++) {
      if (!score(y * width + x, (y - 1) * width + x)) return Number.NaN;
    }
  }
  return inspected === 0 ? Number.NaN : worst;
}
