/**
 * 2-D complex FFT (radix-2 plus Bluestein for any other length) and FFT-based circular convolution
 * (PEWORK-106 / PH-25, slice 25B). Pure CPU Float64 reference, dependency-free, no callers.
 *
 * TRANSFORM AND NORMALISATION (the contract; there is exactly one place the 1/N lives).
 *     forward:  X[u, v] = sum_{x, y} x[x, y] * exp(-2 pi i (u x / W + v y / H))     (NO scaling)
 *     inverse:  x[x, y] = (1 / (W * H)) * sum_{u, v} X[u, v] * exp(+2 pi i (u x / W + v y / H))
 * so `inverse(forward(a)) == a`, DC bin X[0, 0] is the plain sum of the samples, and a circular
 * convolution is `inverse(forward(a) * forward(h))` with no extra factor. The 1/(W*H) is applied once,
 * at the end of the 2-D inverse (`fft2d` with `inverse: true`); the 1-D plans are unnormalised in both
 * directions. Data are separate `re` / `im` Float64Arrays, row-major `width * height`, transformed IN PLACE.
 *
 * LENGTHS. Powers of two use an iterative radix-2 Cooley-Tukey with a precomputed twiddle table. Every
 * other length N >= 1 uses Bluestein's chirp-z algorithm: a length-N DFT is rewritten as a convolution
 * evaluated with power-of-two FFTs of size M >= 2N - 1, the chirp angle pi * (n^2 mod 2N) / N being
 * reduced exactly before the trigonometric call so accuracy does not degrade with N. Bluestein is
 * several times slower than radix-2; callers that control the size (the Wiener reference) pad to a
 * power of two. Plans are cached per length (deterministic, small, cleared when the cache is full).
 * Accuracy: round-trip and radix-2-versus-Bluestein agreement are about 1e-12 relative on unit-range data.
 *
 * LIMITS. `width * height` must not exceed `MAX_FFT_POINTS` (2^26); the check runs before any buffer
 * proportional to the image is allocated by this module (the Bluestein scratch is per-line, M <= 4N).
 *
 * CIRCULAR CONVOLUTION OF AN IMAGE. `circularConvolve2d` computes, per channel, exactly the direct
 * `convolve2d(..., { boundary: 'periodic' })` of `convolve2d.ts`: convolution y(p) = sum_d k(d) x(p - d),
 * or correlation y(p) = sum_d k(d) x(p + d), indices modulo the image size. The kernel is placed so its
 * origin (floor(size / 2), see `psf.ts`) lands on frequency-domain sample (0, 0): tap offset d goes to
 * ((d_x mod W), (d_y mod H)). For correlation the tap goes to (-d mod size) instead, which is conj(H)
 * for a real kernel. A KERNEL LARGER THAN THE IMAGE IS SUPPORTED: taps whose placement collides are
 * summed (folded), which is precisely what the periodic direct sum does. That is a faithful circular
 * result and rarely the intent, so callers that mean a finite-image blur must pad first (the Wiener
 * reference rejects such kernels outright). As in `convolve2d`, alpha is not special: `passthroughChannels`
 * copies listed channels verbatim.
 *
 * CANCELLATION. `fft2d` and `circularConvolve2d` accept an `AbortSignal`, checked before every row and
 * every column pass (so latency is one line transform) and between channels; an aborted call throws
 * `OperationAbortedError` and leaves the in-place buffers in an unspecified, partially transformed state.
 *
 * NOT COVERED: real-input (half-spectrum) transforms, 3-D, SIMD/GPU, in-place tiled transforms.
 */

import type { FloatImage } from './frequency-separation.ts';
import { assertImageShape, passthroughFlags } from './convolve2d.ts';
import { assertPsf, psfOrigin, type Psf } from './psf.ts';

export const MAX_FFT_POINTS = 1 << 26;

/** Thrown when an `AbortSignal` passed to an FFT routine fires. */
export class OperationAbortedError extends Error {
  constructor(message = 'operation aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw new OperationAbortedError();
};

export const isPowerOfTwo = (n: number): boolean => Number.isInteger(n) && n >= 1 && (n & (n - 1)) === 0;

/** Smallest power of two >= n (n >= 1, <= 2^30). */
export const nextPowerOfTwo = (n: number): number => {
  if (!Number.isInteger(n) || n < 1 || n > 1 << 30) throw new RangeError(`n must be an integer in [1, 2^30], got ${n}`);
  let p = 1;
  while (p < n) p <<= 1;
  return p;
};

interface Radix2Plan {
  readonly n: number;
  readonly cos: Float64Array;
  readonly sin: Float64Array;
  readonly rev: Uint32Array;
}

const makeRadix2Plan = (n: number): Radix2Plan => {
  const half = Math.max(1, n >> 1);
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let k = 0; k < half; k++) {
    const a = (2 * Math.PI * k) / n;
    cos[k] = Math.cos(a);
    sin[k] = Math.sin(a);
  }
  const rev = new Uint32Array(n);
  let bits = 0;
  while (1 << bits < n) bits++;
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    rev[i] = r;
  }
  return { n, cos, sin, rev };
};

/** Unnormalised forward radix-2 DFT (kernel exp(-2 pi i k n / N)), in place. */
const radix2Forward = (plan: Radix2Plan, re: Float64Array, im: Float64Array): void => {
  const { n, cos, sin, rev } = plan;
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const halfSize = size >> 1;
    const tableStep = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < halfSize; k++) {
        const wr = cos[k * tableStep];
        const wi = -sin[k * tableStep];
        const a = start + k;
        const b = a + halfSize;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
};

interface BluesteinPlan {
  readonly n: number;
  readonly m: number;
  readonly chirpRe: Float64Array;
  readonly chirpIm: Float64Array;
  /** FFT of the conjugate chirp sequence, length m. */
  readonly bRe: Float64Array;
  readonly bIm: Float64Array;
  readonly inner: Radix2Plan;
  readonly scratchRe: Float64Array;
  readonly scratchIm: Float64Array;
}

const makeBluesteinPlan = (n: number): BluesteinPlan => {
  const m = nextPowerOfTwo(2 * n - 1);
  const chirpRe = new Float64Array(n);
  const chirpIm = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    // c_k = exp(-i pi k^2 / N); k^2 mod 2N is exact in doubles for N < 2^26.
    const a = (Math.PI * ((k * k) % (2 * n))) / n;
    chirpRe[k] = Math.cos(a);
    chirpIm[k] = -Math.sin(a);
  }
  const inner = makeRadix2Plan(m);
  const bRe = new Float64Array(m);
  const bIm = new Float64Array(m);
  // b[k] = conj(c_k), mirrored: b[m - k] = b[k].
  bRe[0] = chirpRe[0];
  bIm[0] = -chirpIm[0];
  for (let k = 1; k < n; k++) {
    bRe[k] = bRe[m - k] = chirpRe[k];
    bIm[k] = bIm[m - k] = -chirpIm[k];
  }
  radix2Forward(inner, bRe, bIm);
  return { n, m, chirpRe, chirpIm, bRe, bIm, inner, scratchRe: new Float64Array(m), scratchIm: new Float64Array(m) };
};

/** Unnormalised forward DFT of any length via the chirp-z transform, in place. */
const bluesteinForward = (plan: BluesteinPlan, re: Float64Array, im: Float64Array): void => {
  const { n, m, chirpRe, chirpIm, bRe, bIm, inner, scratchRe: aRe, scratchIm: aIm } = plan;
  aRe.fill(0);
  aIm.fill(0);
  for (let k = 0; k < n; k++) {
    aRe[k] = re[k] * chirpRe[k] - im[k] * chirpIm[k];
    aIm[k] = re[k] * chirpIm[k] + im[k] * chirpRe[k];
  }
  radix2Forward(inner, aRe, aIm);
  for (let k = 0; k < m; k++) {
    const r = aRe[k] * bRe[k] - aIm[k] * bIm[k];
    const i = aRe[k] * bIm[k] + aIm[k] * bRe[k];
    aRe[k] = r;
    aIm[k] = i;
  }
  // Inverse of the length-m transform via conjugation: conj(F(conj(x))) / m.
  for (let k = 0; k < m; k++) aIm[k] = -aIm[k];
  radix2Forward(inner, aRe, aIm);
  const inv = 1 / m;
  for (let k = 0; k < n; k++) {
    const cr = aRe[k] * inv;
    const ci = -aIm[k] * inv;
    re[k] = cr * chirpRe[k] - ci * chirpIm[k];
    im[k] = cr * chirpIm[k] + ci * chirpRe[k];
  }
};

/** A reusable 1-D transform of fixed length. Both directions are UNNORMALISED. */
export interface Fft1dPlan {
  readonly length: number;
  /** True when the radix-2 path is used (otherwise Bluestein). */
  readonly radix2: boolean;
  transform(re: Float64Array, im: Float64Array, inverse: boolean): void;
}

const planCache = new Map<number, Fft1dPlan>();
const PLAN_CACHE_LIMIT = 32;

/** The buffers behind each plan's arrays, which its closure keeps out of reach. */
const planBuffers = new WeakMap<Fft1dPlan, readonly ArrayBufferLike[]>();

const radix2Buffers = (plan: Radix2Plan): ArrayBufferLike[] => [plan.cos.buffer, plan.sin.buffer, plan.rev.buffer];

const bluesteinBuffers = (plan: BluesteinPlan): ArrayBufferLike[] => [
  plan.chirpRe.buffer,
  plan.chirpIm.buffer,
  plan.bRe.buffer,
  plan.bIm.buffer,
  plan.scratchRe.buffer,
  plan.scratchIm.buffer,
  ...radix2Buffers(plan.inner),
];

/** For a memory census: a cached plan keeps arrays inside its closure, where nothing can count them. */
export const hasCachedFft1dPlans = (): boolean => planCache.size > 0;

/**
 * The buffers of the plans the cache holds now, each once, for a memory census to count by identity. Read them only.
 *
 * NOT ALL FFT PLAN MEMORY. `getFft1dPlan` hands plans out, and a caller that keeps one keeps its buffers after the cache
 * has dropped it; those are not listed here. A buffer leaving this list is therefore no proof that its memory is free.
 */
export const cachedFft1dPlanBuffers = (): readonly ArrayBufferLike[] =>
  Object.freeze([...new Set([...planCache.values()].flatMap((plan) => planBuffers.get(plan) ?? []))]);

export const getFft1dPlan = (length: number): Fft1dPlan => {
  if (!Number.isInteger(length) || length < 1 || length > MAX_FFT_POINTS) {
    throw new RangeError(`FFT length must be an integer in [1, ${MAX_FFT_POINTS}], got ${length}`);
  }
  const cached = planCache.get(length);
  if (cached) return cached;
  let plan: Fft1dPlan;
  let buffers: ArrayBufferLike[];
  if (isPowerOfTwo(length)) {
    const p = makeRadix2Plan(length);
    buffers = radix2Buffers(p);
    plan = {
      length,
      radix2: true,
      transform: (re, im, inverse) => {
        if (inverse) for (let i = 0; i < length; i++) im[i] = -im[i];
        radix2Forward(p, re, im);
        if (inverse) for (let i = 0; i < length; i++) im[i] = -im[i];
      },
    };
  } else {
    const p = makeBluesteinPlan(length);
    buffers = bluesteinBuffers(p);
    plan = {
      length,
      radix2: false,
      transform: (re, im, inverse) => {
        if (inverse) for (let i = 0; i < length; i++) im[i] = -im[i];
        bluesteinForward(p, re, im);
        if (inverse) for (let i = 0; i < length; i++) im[i] = -im[i];
      },
    };
  }
  if (planCache.size >= PLAN_CACHE_LIMIT) planCache.clear();
  planBuffers.set(plan, buffers);
  planCache.set(length, plan);
  return plan;
};

/** 1-D unnormalised transform, convenience wrapper (the 1/N of an inverse is the caller's job). */
export const fft1d = (re: Float64Array, im: Float64Array, inverse = false): void => {
  if (re.length !== im.length) throw new RangeError('re and im must have the same length');
  getFft1dPlan(re.length).transform(re, im, inverse);
};

export interface Fft2dOptions {
  /** Inverse transform, including the single 1/(width * height) scaling. Default false. */
  readonly inverse?: boolean;
  readonly signal?: AbortSignal;
}

export const assertFftSize = (width: number, height: number): void => {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`FFT size must be positive integers, got ${width}x${height}`);
  }
  if (width * height > MAX_FFT_POINTS) {
    throw new RangeError(`FFT of ${width}x${height} exceeds the ${MAX_FFT_POINTS}-point limit`);
  }
};

/** In-place 2-D complex FFT, row-major `width * height`. See the header for the normalisation contract. */
export const fft2d = (
  re: Float64Array,
  im: Float64Array,
  width: number,
  height: number,
  opts: Fft2dOptions = {}
): void => {
  assertFftSize(width, height);
  if (re.length !== width * height || im.length !== width * height) {
    throw new RangeError(`re/im length must be ${width}*${height}`);
  }
  const inverse = opts.inverse ?? false;
  const rowPlan = getFft1dPlan(width);
  for (let y = 0; y < height; y++) {
    throwIfAborted(opts.signal);
    rowPlan.transform(re.subarray(y * width, (y + 1) * width), im.subarray(y * width, (y + 1) * width), inverse);
  }
  const colPlan = getFft1dPlan(height);
  const colRe = new Float64Array(height);
  const colIm = new Float64Array(height);
  for (let x = 0; x < width; x++) {
    throwIfAborted(opts.signal);
    for (let y = 0; y < height; y++) {
      colRe[y] = re[y * width + x];
      colIm[y] = im[y * width + x];
    }
    colPlan.transform(colRe, colIm, inverse);
    for (let y = 0; y < height; y++) {
      re[y * width + x] = colRe[y];
      im[y * width + x] = colIm[y];
    }
  }
  if (inverse) {
    const s = 1 / (width * height);
    for (let i = 0; i < re.length; i++) {
      re[i] *= s;
      im[i] *= s;
    }
  }
};

/**
 * Places a PSF on a `width x height` circular grid with its origin at (0, 0): tap offset d goes to
 * (d_x mod W, d_y mod H) for convolution and to (-d_x mod W, -d_y mod H) for correlation. Colliding taps
 * (kernel larger than the grid) are summed. Returns the spatial-domain kernel as a new Float64Array.
 */
export const embedPsfCircular = (
  psf: Psf,
  width: number,
  height: number,
  mode: 'convolution' | 'correlation' = 'convolution'
): Float64Array => {
  assertPsf(psf);
  assertFftSize(width, height);
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  const sign = mode === 'convolution' ? 1 : -1;
  const out = new Float64Array(width * height);
  const wrap = (v: number, n: number): number => {
    const m = v % n;
    return m < 0 ? m + n : m;
  };
  for (let j = 0; j < psf.height; j++) {
    const y = wrap(sign * (j - oy), height);
    for (let i = 0; i < psf.width; i++) {
      const x = wrap(sign * (i - ox), width);
      out[y * width + x] += psf.data[j * psf.width + i];
    }
  }
  return out;
};

/** Optical transfer function: the forward FFT of `embedPsfCircular` (separate re/im arrays). */
export const psfToOtf = (
  psf: Psf,
  width: number,
  height: number,
  mode: 'convolution' | 'correlation' = 'convolution',
  signal?: AbortSignal
): { re: Float64Array; im: Float64Array } => {
  const re = embedPsfCircular(psf, width, height, mode);
  const im = new Float64Array(re.length);
  fft2d(re, im, width, height, { signal });
  return { re, im };
};

export interface CircularConvolveOptions {
  /** Default `convolution`. */
  readonly mode?: 'convolution' | 'correlation';
  /** Channel indices copied unchanged instead of convolved (for example the alpha channel). */
  readonly passthroughChannels?: readonly number[];
  readonly signal?: AbortSignal;
}

/** Circular (periodic) convolution or correlation of an interleaved Float32 image through the FFT. */
export const circularConvolve2d = (img: FloatImage, psf: Psf, opts: CircularConvolveOptions = {}): FloatImage => {
  assertImageShape(img);
  assertPsf(psf);
  const { width, height, channels } = img;
  assertFftSize(width, height);
  const flags = passthroughFlags(channels, opts.passthroughChannels);
  const mode = opts.mode ?? 'convolution';
  const otf = psfToOtf(psf, width, height, mode, opts.signal);
  const n = width * height;
  const out = new Float32Array(img.data.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let c = 0; c < channels; c++) {
    throwIfAborted(opts.signal);
    if (flags[c]) {
      for (let p = c; p < out.length; p += channels) out[p] = img.data[p];
      continue;
    }
    for (let i = 0; i < n; i++) {
      re[i] = img.data[i * channels + c];
      im[i] = 0;
    }
    fft2d(re, im, width, height, { signal: opts.signal });
    for (let i = 0; i < n; i++) {
      const r = re[i] * otf.re[i] - im[i] * otf.im[i];
      const q = re[i] * otf.im[i] + im[i] * otf.re[i];
      re[i] = r;
      im[i] = q;
    }
    fft2d(re, im, width, height, { inverse: true, signal: opts.signal });
    for (let i = 0; i < n; i++) out[i * channels + c] = re[i];
  }
  return { width, height, channels, data: out };
};
