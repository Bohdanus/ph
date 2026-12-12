/**
 * Chart: the Siemens star (PEWORK-213, pass 2).
 *
 * A star of alternating bright and dark spokes whose spatial period shrinks toward the centre, the
 * classic target for seeing at what radius an imaging chain stops resolving detail. The harness
 * measures one thing: the RADIUS AT WHICH THE SPOKE CONTRAST FALLS UNDER HALF. A blur moves that
 * radius outward, a sharpening moves it inward. It is a generator, not a file.
 *
 * Geometry.
 *  - 256 x 256 pixels. The star's centre is the corner shared by pixels (127, 127), (128, 127),
 *    (127, 128) and (128, 128), at (128, 128) in pixel-corner coordinates. The star is drawn out to
 *    the border, so its radius is 128 px along the axes (the corners lie beyond it).
 *  - `SIEMENS_CYCLES` = 48 bright spokes alternate with 48 dark ones: 96 sectors of 3.75 degrees. A
 *    sample is bright where Im((x + iy)^48) > 0, that is where sin(48 * angle) > 0. That test needs
 *    only `+`, `-` and `*` on doubles (the power is built by squaring), so no `Math.sin`, `Math.cos`
 *    or `Math.atan2`, whose last bits differ between engines, touches the chart. The spatial period
 *    at radius r is 2 * pi * r / 48 pixels: 13.1 px at r = 100, 2.6 px at r = 20.
 *  - Dark 0.125, bright 0.875 (contrast 7:1, both exactly representable). Each pixel holds the AREA
 *    COVERAGE of the bright sectors, estimated with a 4 x 4 grid of samples inside the pixel:
 *    value = 0.125 + 0.75 * k / 16, k the number of grid samples that are bright. The grid is
 *    offset (x offsets 2, 6, 10 and 14 sixteenths of a pixel, y offsets 1, 5, 9 and 13) so that no
 *    sample lies on a spoke boundary: the boundaries of a 96-sector star have a rational slope only
 *    on the axes and the diagonals, and a sample with x offset different from its y offset never
 *    lies on either. The test never meets a tie.
 *
 * Measurement: MODULATION VERSUS RADIUS.
 *  - Ring r (an integer radius) holds the pixels whose centre distance d satisfies
 *    (r - 0.5)^2 <= d^2 < (r + 0.5)^2 (all quantities are multiples of 1/4, so the test is exact).
 *  - The ring's modulation is the amplitude of the 48th angular harmonic of its pixel values,
 *    A = (2 / n) * |sum (v - mean) * exp(i * 48 * angle)|, divided by the amplitude of the same
 *    harmonic of an ideal hard-edged star of the chart's own contrast, 2 * (bright - dark) / pi. The
 *    result M(r) is 1 for a spoke pattern the chain resolves fully and falls toward 0 as detail
 *    is lost. exp(i * 48 * angle) is built as the 48th power of the pixel's unit vector, again by
 *    squaring, so the analysis needs no trigonometry either (only `Math.sqrt`).
 *  - The CUTOFF RADIUS is found by scanning the rings from `SIEMENS_RING_MAX` = 112 inward (16 px
 *    clear of the border, so the clamped edge of a blur never touches a ring) and taking the first
 *    ring where M drops under `SIEMENS_CUTOFF_FRACTION` = 0.5, refined by linear interpolation
 *    between that ring and the one outside it. It is NaN when M is already under the fraction at the
 *    outermost ring or never drops under it by `SIEMENS_RING_MIN`: a cutoff that was not located is
 *    not a measurement.
 *
 * Expected values, computed by an independent Python implementation (exact integer Gaussian
 * arithmetic for the chart, `atan2` and `cmath` for the harmonic) and pinned in
 * `chart-siemens-star.test.ts`. The binomial blur of order n has sigma = sqrt(n) / 2; the isotropic
 * Gaussian estimate of the cutoff radius, N * sigma / sqrt(2 ln 2) (the radius where a Gaussian
 * transfer function exp(-2 pi^2 sigma^2 f^2) reaches 0.5 at the local frequency f = N / (2 pi r)),
 * is 40.8, 57.7 and 81.5 px for orders 4, 8 and 16, and the measured cutoffs are 3 to 8 percent
 * farther out. The estimate is a cross-check of scale, not the pinned value: it leaves out the
 * chart's own 4 x 4 coverage filter and the anisotropy of a separable blur.
 */
import { binomialKernel, blurSeparableClamped } from './kernels.ts';

export const SIEMENS_SIZE = 256;
export const SIEMENS_CYCLES = 48;
/** The star's centre in pixel-corner coordinates, on both axes. */
export const SIEMENS_CENTRE = 128;
export const SIEMENS_LOW = 0.125;
export const SIEMENS_HIGH = 0.875;
export const SIEMENS_SUPERSAMPLE = 4;
export const SIEMENS_RING_MAX = 112;
export const SIEMENS_RING_MIN = 6;
export const SIEMENS_CUTOFF_FRACTION = 0.5;

/** Sample offsets inside a pixel, in sixteenths of a pixel. x and y differ so no sample is on a diagonal. */
const X_OFFSETS: readonly number[] = [2, 6, 10, 14];
const Y_OFFSETS: readonly number[] = [1, 5, 9, 13];

/** (re + i * im)^n for a positive integer n by repeated squaring: `+`, `-` and `*` only. */
function complexPower(re: number, im: number, n: number): [number, number] {
  let resultRe = 1;
  let resultIm = 0;
  let baseRe = re;
  let baseIm = im;
  let exponent = n;
  while (exponent > 0) {
    if (exponent % 2 === 1) {
      const nextRe = resultRe * baseRe - resultIm * baseIm;
      resultIm = resultRe * baseIm + resultIm * baseRe;
      resultRe = nextRe;
    }
    const squaredRe = baseRe * baseRe - baseIm * baseIm;
    baseIm = 2 * baseRe * baseIm;
    baseRe = squaredRe;
    exponent = Math.floor(exponent / 2);
  }
  return [resultRe, resultIm];
}

/** The chart: `SIEMENS_SIZE ^ 2` float32 values, row-major. */
export function siemensStarImage(): Float32Array {
  const n = SIEMENS_SIZE;
  const out = new Float32Array(n * n);
  for (let py = 0; py < n; py++) {
    for (let px = 0; px < n; px++) {
      let bright = 0;
      for (const fy of Y_OFFSETS) {
        // Sample position relative to the centre, in pixels: a multiple of 1/16, exact in a double.
        const y = (16 * (py - SIEMENS_CENTRE) + fy) / 16;
        for (const fx of X_OFFSETS) {
          const x = (16 * (px - SIEMENS_CENTRE) + fx) / 16;
          if (complexPower(x, y, SIEMENS_CYCLES)[1] > 0) bright += 1;
        }
      }
      out[py * n + px] =
        SIEMENS_LOW + (SIEMENS_HIGH - SIEMENS_LOW) * (bright / (SIEMENS_SUPERSAMPLE * SIEMENS_SUPERSAMPLE));
    }
  }
  return out;
}

/** The star blurred with the binomial kernel of `order` (sigma = sqrt(order) / 2), edges clamped. */
export function blurredSiemensStar(order: number): Float32Array {
  return blurSeparableClamped(siemensStarImage(), SIEMENS_SIZE, SIEMENS_SIZE, binomialKernel(order));
}

/**
 * M(r): the normalised amplitude of the 48th angular harmonic on ring `radius` of `image` (a
 * `SIEMENS_SIZE` square). NaN for an image of the wrong size, a value that is not finite, a radius
 * that is not an integer from 1 to 126, or a ring with fewer than 8 pixels.
 */
export function ringModulation(image: ArrayLike<number>, radius: number): number {
  const n = SIEMENS_SIZE;
  if (image.length !== n * n || !Number.isInteger(radius) || radius < 1 || radius > 126) return Number.NaN;
  const lower = (radius - 0.5) * (radius - 0.5);
  const upper = (radius + 0.5) * (radius + 0.5);
  const xs: number[] = [];
  const ys: number[] = [];
  const values: number[] = [];
  let sum = 0;
  for (let py = 0; py < n; py++) {
    const y = py + 0.5 - SIEMENS_CENTRE;
    for (let px = 0; px < n; px++) {
      const x = px + 0.5 - SIEMENS_CENTRE;
      const d2 = x * x + y * y;
      if (d2 < lower || d2 >= upper) continue;
      const v = image[py * n + px]!;
      if (!Number.isFinite(v)) return Number.NaN;
      xs.push(x);
      ys.push(y);
      values.push(v);
      sum += v;
    }
  }
  if (values.length < 8) return Number.NaN;
  const mean = sum / values.length;
  let sine = 0;
  let cosine = 0;
  for (let i = 0; i < values.length; i++) {
    const d = Math.sqrt(xs[i]! * xs[i]! + ys[i]! * ys[i]!);
    const [re, im] = complexPower(xs[i]! / d, ys[i]! / d, SIEMENS_CYCLES);
    sine += (values[i]! - mean) * im;
    cosine += (values[i]! - mean) * re;
  }
  const amplitude = (2 / values.length) * Math.sqrt(sine * sine + cosine * cosine);
  return amplitude / ((2 / Math.PI) * (SIEMENS_HIGH - SIEMENS_LOW));
}

/**
 * The radius, in pixels, at which the modulation of `image` first falls under `fraction`, scanning
 * from ring `SIEMENS_RING_MAX` inward (see the file comment). NaN when it is not located.
 */
export function siemensCutoffRadius(image: ArrayLike<number>, fraction: number = SIEMENS_CUTOFF_FRACTION): number {
  if (!(fraction > 0) || !(fraction < 1)) return Number.NaN;
  let outer = ringModulation(image, SIEMENS_RING_MAX);
  if (!(outer >= fraction)) return Number.NaN; // NaN, or already under the fraction at the outermost ring
  for (let r = SIEMENS_RING_MAX - 1; r >= SIEMENS_RING_MIN; r--) {
    const m = ringModulation(image, r);
    if (Number.isNaN(m)) return Number.NaN;
    if (m < fraction) return r + (fraction - m) / (outer - m);
    outer = m;
  }
  return Number.NaN;
}

/** The isotropic Gaussian estimate of the cutoff radius for a blur of standard deviation `sigma` px, at fraction 0.5. */
export function gaussianCutoffEstimate(sigma: number): number {
  return (SIEMENS_CYCLES * sigma) / Math.sqrt(2 * Math.LN2);
}
