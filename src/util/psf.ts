/**
 * Point-spread-function (PSF) contract and parametric generators for deconvolution (PEWORK-106 / PH-25,
 * slice 25A). Pure CPU, dependency-free, no callers: nothing in the app imports this yet.
 *
 * REPRESENTATION. A `Psf` is a row-major Float32 grid `width x height` of non-negative weights that sum
 * to 1 (within `PSF_SUM_TOLERANCE`). One sample is one SOURCE PIXEL: every length (sigma, radius, motion
 * length) is in image pixels of the image the PSF will be applied to. A PSF measured at one resolution
 * must be resampled by the caller before use at another; nothing here does that.
 *
 * CENTRE / ORIGIN. The origin (the offset-zero tap) is sample (ox, oy) = (floor(width / 2), floor(height / 2)).
 * Odd sizes put it exactly in the middle. Even sizes are legal and put it one sample right/below of the
 * middle, so an even PSF is a half-pixel-biased object: the generators below always emit ODD sizes, and
 * a caller that supplies an even kernel gets the same origin rule, never an implicit re-centring.
 * The tap at column i, row j has OFFSET d = (i - ox, j - oy), x right, y down (image raster order).
 *
 * CONVOLUTION VERSUS CORRELATION. For a PSF k and image x the two applications are
 *     convolution  (forward blur model):  y(p) = sum_d k(d) * x(p - d)
 *     correlation  (adjoint of the blur): y(p) = sum_d k(d) * x(p + d)
 * Correlation with k is convolution with the flipped kernel k~(d) = k(-d) (`flipPsf`). The adjoint
 * matters for iterative solvers (Richardson-Lucy uses it); the Wiener inverse uses conj(H), the Fourier
 * image of the same flip. For an even-sized kernel the flipped support [-(w-1-ox), ox] no longer fits the
 * same size, so `flipPsf` returns an ODD kernel one sample larger (w + 1) with a zero row/column; for odd
 * sizes the size is unchanged. Flipping twice returns the original taps (possibly with that zero border).
 *
 * GENERATORS (all odd-sized, symmetric, normalised, deterministic):
 *  - `gaussianPsf(sigma)`: separable Gaussian point-sampled at integer offsets out to ceil(truncate*sigma),
 *    default truncate 4, then renormalised. Point sampling aliases for sigma below about 0.5, where
 *    the result approaches a delta; sigma is bounded below by 0.1 to keep that explicit. The generated
 *    size is capped by `PSF_MAX_DIMENSION`.
 *  - `discPsf(radius)`: uniform disc ("defocus", a pillbox, a crude lens-bokeh stand-in, NOT a measured
 *    aperture). Each pixel's weight is the fraction of a supersample x supersample grid inside the
 *    disc, so edges are anti-aliased and the footprint changes smoothly with radius. radius in [0.25, 128].
 *  - `motionPsf(length, angleDeg)`: straight uniform linear motion blur, total extent `length` pixels
 *    centred on the origin, direction (cos a, sin a) in raster axes (x right, y down), so 0 degrees blurs
 *    horizontally and 90 degrees blurs vertically (downwards on screen). Uniform sampling along the
 *    segment is splatted bilinearly, so fractional lengths and angles are anti-aliased. The result is
 *    point-symmetric (k(d) = k(-d)), hence convolution and correlation coincide. Length is capped so the
 *    generated size does not exceed `PSF_MAX_DIMENSION`.
 *
 * USER KERNELS. `validatePsf` / `assertPsf` accept a kernel only if its dimensions are integers in
 * [1, maxDimension], its data length matches, every tap is finite and >= 0, and the sum is 1 within
 * `tolerance` (default `PSF_SUM_TOLERANCE`). Negative taps are rejected (this is a PSF contract, not a
 * general filter contract); sharpening kernels are not PSFs. `requireOdd` makes an even size an error
 * instead of a documented half-pixel origin. `normalizePsf` rescales a non-negative kernel to sum 1 and
 * throws on an all-zero, negative or non-finite kernel; it never silently fixes bad taps.
 *
 * ARITHMETIC. Sums are accumulated in double precision; taps are stored as Float32, so a generated
 * PSF's sum is 1 to about 1e-7, far inside the 1e-4 default tolerance.
 *
 * NOT COVERED: measured/blind PSF estimation, spatially varying PSFs, per-channel (chromatic) PSFs,
 * Fourier-domain PSFs, resampling of a PSF between resolutions, and Photoshop-parameter matching.
 */

export interface Psf {
  readonly width: number;
  readonly height: number;
  /** Row-major, `width * height` non-negative taps summing to 1. */
  readonly data: Float32Array;
}

export const PSF_SUM_TOLERANCE = 1e-4;
export const PSF_MAX_DIMENSION = 1025;
export const DEFAULT_GAUSSIAN_PSF_TRUNCATE = 4;
export const DEFAULT_DISC_SUPERSAMPLE = 8;

export type PsfErrorCode =
  | 'invalid-size'
  | 'size-mismatch'
  | 'non-finite'
  | 'negative'
  | 'sum-mismatch'
  | 'even-size'
  | 'zero-sum'
  | 'invalid-parameter';

/** Typed PSF contract failure; `code` is stable, `message` is for humans. */
export class PsfError extends Error {
  readonly code: PsfErrorCode;
  constructor(code: PsfErrorCode, message: string) {
    super(message);
    this.name = 'PsfError';
    this.code = code;
  }
}

export interface PsfValidationOptions {
  /** Allowed |sum - 1|. Default `PSF_SUM_TOLERANCE`. */
  readonly tolerance?: number;
  /** Reject even sizes instead of accepting the half-pixel origin. Default false. */
  readonly requireOdd?: boolean;
  /** Largest allowed width or height. Default `PSF_MAX_DIMENSION`. */
  readonly maxDimension?: number;
}

export type PsfValidation =
  { readonly ok: true; readonly sum: number } | { readonly ok: false; readonly error: PsfError };

/** Origin sample of a kernel of `size` taps along one axis: floor(size / 2). */
export const psfOrigin = (size: number): number => Math.floor(size / 2);

/** Checks a candidate kernel against the contract without throwing. */
export const validatePsf = (
  psf: { readonly width: number; readonly height: number; readonly data: ArrayLike<number> },
  opts: PsfValidationOptions = {}
): PsfValidation => {
  const tolerance = opts.tolerance ?? PSF_SUM_TOLERANCE;
  const maxDimension = opts.maxDimension ?? PSF_MAX_DIMENSION;
  const fail = (code: PsfErrorCode, message: string): PsfValidation => ({
    ok: false,
    error: new PsfError(code, message),
  });
  if (!Number.isFinite(tolerance) || tolerance < 0)
    return fail('invalid-parameter', `tolerance must be >= 0, got ${tolerance}`);
  const { width, height } = psf;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return fail('invalid-size', `PSF size must be positive integers, got ${width}x${height}`);
  }
  if (width > maxDimension || height > maxDimension) {
    return fail('invalid-size', `PSF ${width}x${height} exceeds the maximum dimension ${maxDimension}`);
  }
  if (psf.data.length !== width * height) {
    return fail('size-mismatch', `PSF data length ${psf.data.length} != ${width}*${height}`);
  }
  if (opts.requireOdd && (width % 2 === 0 || height % 2 === 0)) {
    return fail('even-size', `PSF ${width}x${height} has an even side but an odd size was required`);
  }
  let sum = 0;
  for (let i = 0; i < psf.data.length; i++) {
    const v = psf.data[i];
    if (!Number.isFinite(v)) return fail('non-finite', `PSF tap ${i} is not finite`);
    if (v < 0) return fail('negative', `PSF tap ${i} is negative (${v})`);
    sum += v;
  }
  if (Math.abs(sum - 1) > tolerance) {
    return fail('sum-mismatch', `PSF sums to ${sum}, expected 1 within ${tolerance}`);
  }
  return { ok: true, sum };
};

/** Throwing form of `validatePsf`; narrows the input to `Psf`. */
export function assertPsf(
  psf: { readonly width: number; readonly height: number; readonly data: ArrayLike<number> },
  opts: PsfValidationOptions = {}
): asserts psf is Psf {
  const r = validatePsf(psf, opts);
  if (!r.ok) throw r.error;
  if (!(psf.data instanceof Float32Array)) {
    throw new PsfError('size-mismatch', 'PSF data must be a Float32Array');
  }
}

/**
 * Rescales non-negative finite taps so they sum to 1. Returns a new kernel; the input is untouched.
 * Throws on an empty/all-zero kernel, a negative or non-finite tap, or a size/length mismatch.
 */
export const normalizePsf = (width: number, height: number, taps: ArrayLike<number>): Psf => {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > PSF_MAX_DIMENSION ||
    height > PSF_MAX_DIMENSION
  ) {
    throw new PsfError(
      'invalid-size',
      `PSF dimensions must be positive integers no larger than ${PSF_MAX_DIMENSION}, got ${width}x${height}`
    );
  }
  if (taps.length !== width * height) {
    throw new PsfError('size-mismatch', `PSF data length ${taps.length} != ${width}*${height}`);
  }
  let sum = 0;
  for (let i = 0; i < taps.length; i++) {
    const v = taps[i];
    if (!Number.isFinite(v)) throw new PsfError('non-finite', `PSF tap ${i} is not finite`);
    if (v < 0) throw new PsfError('negative', `PSF tap ${i} is negative (${v})`);
    sum += v;
  }
  if (!(sum > 0) || !Number.isFinite(sum)) throw new PsfError('zero-sum', 'PSF has no positive mass to normalise');
  const data = new Float32Array(taps.length);
  for (let i = 0; i < taps.length; i++) data[i] = taps[i] / sum;
  return { width, height, data };
};

/** Sum of the taps in double precision. */
export const psfSum = (psf: Psf): number => {
  let s = 0;
  for (let i = 0; i < psf.data.length; i++) s += psf.data[i];
  return s;
};

/**
 * Flips the kernel through its origin: k~(d) = k(-d). Odd sizes keep their size; an even side grows by
 * one (a zero row/column on the low side) because the mirrored support does not fit the original size.
 */
export const flipPsf = (psf: Psf): Psf => {
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  const width = psf.width % 2 === 0 ? psf.width + 1 : psf.width;
  const height = psf.height % 2 === 0 ? psf.height + 1 : psf.height;
  const nox = psfOrigin(width);
  const noy = psfOrigin(height);
  const data = new Float32Array(width * height);
  for (let j = 0; j < psf.height; j++) {
    for (let i = 0; i < psf.width; i++) {
      // offset d = (i - ox, j - oy) -> -d in the new grid
      data[(noy - (j - oy)) * width + (nox - (i - ox))] = psf.data[j * psf.width + i];
    }
  }
  return { width, height, data };
};

/** The identity PSF: a single tap of 1. */
export const identityPsf = (): Psf => ({ width: 1, height: 1, data: new Float32Array([1]) });

/** Centroid of the kernel in offset coordinates (0, 0 for a kernel symmetric about its origin). */
export const psfCentroid = (psf: Psf): { x: number; y: number } => {
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  let cx = 0;
  let cy = 0;
  for (let j = 0; j < psf.height; j++) {
    for (let i = 0; i < psf.width; i++) {
      const v = psf.data[j * psf.width + i];
      cx += v * (i - ox);
      cy += v * (j - oy);
    }
  }
  return { x: cx, y: cy };
};

const requireRange = (name: string, v: number, lo: number, hi: number): void => {
  if (!Number.isFinite(v) || v < lo || v > hi) {
    throw new PsfError('invalid-parameter', `${name} must be a finite number in [${lo}, ${hi}], got ${v}`);
  }
};

const requireGeneratorSize = (name: string, size: number): void => {
  if (size > PSF_MAX_DIMENSION) {
    throw new PsfError(
      'invalid-parameter',
      `${name} produces a ${size}x${size} kernel; the maximum dimension is ${PSF_MAX_DIMENSION}`
    );
  }
};

export interface GaussianPsfOptions {
  /**
   * Half-width in sigmas. Default `DEFAULT_GAUSSIAN_PSF_TRUNCATE`; `truncate * sigma` must be at most
   * `(PSF_MAX_DIMENSION - 1) / 2` so the generated kernel stays within the validated dimension limit.
   */
  readonly truncate?: number;
}

/**
 * Normalised isotropic Gaussian PSF; `sigma` in pixels, size 2 * ceil(truncate * sigma) + 1, capped at
 * `PSF_MAX_DIMENSION`.
 */
export const gaussianPsf = (sigma: number, opts: GaussianPsfOptions = {}): Psf => {
  requireRange('sigma', sigma, 0.1, 64);
  const truncate = opts.truncate ?? DEFAULT_GAUSSIAN_PSF_TRUNCATE;
  requireRange('truncate', truncate, 1, 16);
  const half = Math.max(1, Math.ceil(truncate * sigma));
  const size = 2 * half + 1;
  requireGeneratorSize('Gaussian PSF', size);
  const g = new Float64Array(size);
  for (let i = 0; i < size; i++) g[i] = Math.exp(-((i - half) ** 2) / (2 * sigma * sigma));
  const taps = new Float64Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) taps[j * size + i] = g[i] * g[j];
  return normalizePsf(size, size, taps);
};

export interface DiscPsfOptions {
  /** Supersampling grid per pixel side, integer in [1, 64]. Default `DEFAULT_DISC_SUPERSAMPLE`. */
  readonly supersample?: number;
}

/** Normalised uniform-disc (defocus) PSF; `radius` in pixels, size 2 * ceil(radius) + 1, anti-aliased. */
export const discPsf = (radius: number, opts: DiscPsfOptions = {}): Psf => {
  requireRange('radius', radius, 0.25, 128);
  const ss = opts.supersample ?? DEFAULT_DISC_SUPERSAMPLE;
  if (!Number.isInteger(ss) || ss < 1 || ss > 64) {
    throw new PsfError('invalid-parameter', `supersample must be an integer in [1, 64], got ${ss}`);
  }
  const half = Math.ceil(radius);
  const size = 2 * half + 1;
  const r2 = radius * radius;
  const taps = new Float64Array(size * size);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      let inside = 0;
      for (let sy = 0; sy < ss; sy++) {
        const y = j - half - 0.5 + (sy + 0.5) / ss;
        for (let sx = 0; sx < ss; sx++) {
          const x = i - half - 0.5 + (sx + 0.5) / ss;
          if (x * x + y * y <= r2) inside++;
        }
      }
      taps[j * size + i] = inside;
    }
  }
  return normalizePsf(size, size, taps);
};

/**
 * Normalised straight linear-motion PSF. `length` is the total extent in pixels in [0, 1024] (0 gives
 * the identity), `angleDeg` the direction (cos a, sin a) in raster axes. Size 2 * ceil(length / 2) + 1,
 * capped at `PSF_MAX_DIMENSION`.
 */
export const motionPsf = (length: number, angleDeg: number): Psf => {
  requireRange('length', length, 0, PSF_MAX_DIMENSION - 1);
  requireRange('angleDeg', angleDeg, -1e6, 1e6);
  if (length === 0) return identityPsf();
  const half = Math.max(1, Math.ceil(length / 2));
  const size = 2 * half + 1;
  requireGeneratorSize('Motion PSF', size);
  const a = (angleDeg * Math.PI) / 180;
  const dx = Math.cos(a);
  const dy = Math.sin(a);
  const samples = Math.max(16, Math.ceil(length * 16));
  const taps = new Float64Array(size * size);
  for (let s = 0; s < samples; s++) {
    // Midpoint rule over [-length/2, length/2]: symmetric about the origin by construction.
    const t = -length / 2 + ((s + 0.5) * length) / samples;
    const px = t * dx + half;
    const py = t * dy + half;
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const fx = px - x0;
    const fy = py - y0;
    taps[y0 * size + x0] += (1 - fx) * (1 - fy);
    taps[y0 * size + x0 + 1] += fx * (1 - fy);
    taps[(y0 + 1) * size + x0] += (1 - fx) * fy;
    taps[(y0 + 1) * size + x0 + 1] += fx * fy;
  }
  return normalizePsf(size, size, taps);
};
