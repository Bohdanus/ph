/**
 * Small deterministic CPU kernels shared by the harness charts (PEWORK-213).
 *
 * The kernel is BINOMIAL, not Gaussian: weight k of order n is C(n, k) / 2^n, a ratio of integers
 * that float64 holds exactly for every n the harness uses (n <= 52). That keeps the reference free
 * of `Math.exp` and `Math.pow`, whose last-bit results are an engine's choice, so the same bytes come
 * out on every JavaScript engine. A binomial kernel of order n has variance n / 4 and approaches a
 * Gaussian of that variance; order 16 (17 taps, radius 8) has variance 4, sigma 2.
 *
 * `blurSeparableClamped` is the monolithic reference: two passes (rows, then columns), each tap
 * summed in ascending order in float64, each pass's result stored as float32 (what a float32
 * intermediate texture holds), out-of-image taps clamped to the nearest edge pixel. The tiled
 * implementation in `chart-seam-torture.ts` evaluates the same expression per output pixel, which is
 * why a correct tiling is bit-identical to it.
 */

/** Weights C(order, k) / 2^order, k = 0..order. Empty for an order that is not a non-negative integer <= 52. */
export function binomialKernel(order: number): Float64Array {
  if (!Number.isInteger(order) || order < 0 || order > 52) return new Float64Array(0);
  const row = new Float64Array(order + 1);
  row[0] = 1;
  // Pascal's triangle in float64: every entry is an integer below 2^52, so the sums are exact.
  for (let n = 1; n <= order; n++) {
    for (let k = n; k >= 1; k--) row[k] = row[k]! + row[k - 1]!;
  }
  const scale = 2 ** order;
  for (let k = 0; k <= order; k++) row[k] = row[k]! / scale;
  return row;
}

/** The kernel radius: taps reach this far on each side. `(length - 1) / 2` for an odd-length kernel. */
export function kernelRadius(kernel: ArrayLike<number>): number {
  return Math.max(0, (kernel.length - 1) >> 1);
}

const clamp = (value: number, low: number, high: number): number => (value < low ? low : value > high ? high : value);

/**
 * One pass over `width` x `height` samples. `horizontal` convolves along rows, otherwise along
 * columns. Taps outside the image read the nearest edge sample. Returns float32.
 */
export function convolvePass(
  source: ArrayLike<number>,
  width: number,
  height: number,
  kernel: ArrayLike<number>,
  horizontal: boolean
): Float32Array {
  const out = new Float32Array(width * height);
  const r = kernelRadius(kernel);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let k = 0; k < kernel.length; k++) {
        const sx = horizontal ? clamp(x + k - r, 0, width - 1) : x;
        const sy = horizontal ? y : clamp(y + k - r, 0, height - 1);
        sum += kernel[k]! * source[sy * width + sx]!;
      }
      out[y * width + x] = sum;
    }
  }
  return out;
}

/** The monolithic separable blur: rows then columns, edges clamped. */
export function blurSeparableClamped(
  source: ArrayLike<number>,
  width: number,
  height: number,
  kernel: ArrayLike<number>
): Float32Array {
  return convolvePass(convolvePass(source, width, height, kernel, true), width, height, kernel, false);
}
