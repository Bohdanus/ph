/**
 * Global finite-image Wiener deconvolution reference (PEWORK-106 / PH-25, slice 25B). Pure CPU, dependency
 * free, no callers: nothing in the app imports this yet. One formulation only; it is the baseline the later
 * slices (tiled inverse, TV-regularised Richardson-Lucy, product wiring) are measured against.
 *
 * MODEL. The observation is y = k (*) x + n, k a known normalised PSF (`psf.ts`), n additive noise.
 * With H the DFT of the kernel (origin at the tap offset zero, see `fft2d.ts`), the restoration is
 *     X_hat = W * Y,       W = conj(H) / (|H|^2 + K)
 * i.e. the parametric Wiener filter with a constant noise-to-signal ratio K = noiseVariance / signalVariance
 * assuming white noise and a flat signal spectrum. That flat-spectrum assumption is crude (natural images
 * have a 1/f^2-like spectrum, so a constant K over-restores low frequencies relative to an estimated
 * spectrum Wiener) and is the documented simplification. K is the only knob; `noiseToSignal` is it
 * directly, `noiseToSignalRatio(noiseVariance, signalVariance)` is the helper for callers that have both
 * variances. K = 0 is the unregularised inverse and amplifies noise without bound where |H| is small; it
 * is allowed (frequencies with |H|^2 + K below `DENOMINATOR_FLOOR` get W = 0 so nothing divides by zero)
 * but is not a sensible default. K > 0 bounds the filter: |W| <= 1 / (2 sqrt(K)), reported as
 * `maxFilterGain`. Default K = 0.01 (units: ratio of variances, dimensionless).
 *
 * DC. The mean is removed per channel before the transform and added back after, so the zero-frequency
 * gain is exactly 1 (a normalised PSF has H(0) = 1, so the exact inverse at DC is 1) instead of the
 * 1 / (1 + K) a literal W would apply. A constant image is therefore reproduced exactly.
 *
 * STRENGTH. `strength` in [0, 1] linearly blends the Wiener result with the source:
 * out = src + strength * (restored - src). 0 is an exact identity bypass (a copy of the source, no
 * transform, status `bypass`, no budget check); 1 is the full filter. It is not a K scaling.
 *
 * BOUNDARY. The image is finite and the FFT is circular, so naive filtering wraps the right edge onto
 * the left (ghosting and ringing at borders). The reference embeds the image in a larger padded grid
 * filled by extending the image (`boundary`: `reflect` default, `replicate`, `periodic`, `zero`; definitions
 * in `convolve2d.ts`), runs the FFT filter on that grid and CROPS the original region back out. The padding
 * is `padding` pixels per side (default 2 * the PSF half-extent, at least 8), the grid is then rounded up to a
 * power-of-two width and height (so only radix-2 transforms run) with the extra margin shared as evenly as
 * possible. Extension matches what the forward blur saw only when the blur used the same boundary model;
 * `reflect`/`replicate` model a camera blur far better than `zero`/`periodic`. Cropping does not make the
 * result exactly equal to a non-periodic inverse: the Wiener kernel is not compactly supported, so a
 * small residual leaks across the border; the tests measure it against the naive no-padding case.
 *
 * KERNEL SIZE. The PSF must fit inside the image (`kernel-too-large` otherwise); a kernel as wide as the
 * picture has no defined finite-image inverse and indicates a unit mix-up (pixels versus fractions).
 *
 * CHANNELS AND ALPHA. Each channel is restored independently with the same PSF (no chromatic PSF, no
 * cross-channel regularisation). `alphaChannel` (default none) names one channel index copied through
 * untouched; for straight-alpha RGBA pass 3. Premultiplied alpha is not handled. Output is NOT clamped
 * unless `clampRange` is given; a restored highlight can exceed the input range (overshoot is real
 * ringing, reported by tests, not hidden).
 *
 * NON-FINITE INPUT. `nonFinite: 'reject'` (default) throws `non-finite-input` on the first NaN or
 * infinity; `'sanitize'` substitutes the channel's finite mean for the computation (and counts them in
 * `metrics.nonFiniteSamples`), so a bad pixel cannot poison the whole FFT. Sanitised pixels still receive a
 * restored (finite) output value. The output is verified finite; a non-finite result throws
 * `non-finite-output` rather than being returned.
 *
 * WORK GUARD. `maxPaddedPixels` (default `DEFAULT_MAX_PADDED_PIXELS` = 2^24, silently capped at the FFT's
 * 2^26-point limit) bounds the padded grid
 * (power-of-two width * height) that each channel transform works on. It is checked from the sizes alone,
 * before any buffer is allocated, and a violation throws `work-budget-exceeded`. Peak memory is about
 * 6 Float64 grids (OTF/filter re+im, channel re+im) plus the Float32 output, i.e. roughly 48 bytes per
 * padded pixel + 4 per sample.
 *
 * CANCELLATION. `signal` is checked before the OTF, between channels and before every row/column pass
 * of each transform; abort throws `DeconvolutionError` with code `aborted` (partial output is discarded).
 *
 * DETERMINISM. No randomness, no timing dependence, fixed operation order: identical inputs give
 * bit-identical output on one platform.
 *
 * NOT COVERED: total-variation Richardson-Lucy (slice 25E), tiled/overlap-save inversion and its seam
 * guarantees (25C), product wiring, history, GPU (25D), blind or spatially varying PSFs, signal-spectrum
 * estimation, highlight/saturation-aware handling, noise estimation, colour-space conversion.
 */

import type { FloatImage } from './frequency-separation.ts';
import { assertImageShape, resolveBoundaryIndex, type BoundaryMode } from './convolve2d.ts';
import { fft2d, MAX_FFT_POINTS, nextPowerOfTwo, OperationAbortedError, psfToOtf, throwIfAborted } from './fft2d.ts';
import { assertPsf, PsfError, psfOrigin, type Psf } from './psf.ts';

export const DEFAULT_NOISE_TO_SIGNAL = 0.01;
export const DEFAULT_MAX_PADDED_PIXELS = 1 << 24;
/** |H|^2 + K at or below this leaves the bin at W = 0 instead of dividing. */
export const DENOMINATOR_FLOOR = 1e-24;

export type DeconvolutionErrorCode =
  | 'invalid-image'
  | 'invalid-psf'
  | 'invalid-option'
  | 'kernel-too-large'
  | 'work-budget-exceeded'
  | 'non-finite-input'
  | 'non-finite-output'
  | 'aborted';

/** Typed deconvolution failure; `code` is stable, `message` is for humans. */
export class DeconvolutionError extends Error {
  readonly code: DeconvolutionErrorCode;
  constructor(code: DeconvolutionErrorCode, message: string) {
    super(message);
    this.name = 'DeconvolutionError';
    this.code = code;
  }
}

/** K = noiseVariance / signalVariance; both must be finite, noise >= 0, signal > 0. */
export const noiseToSignalRatio = (noiseVariance: number, signalVariance: number): number => {
  if (!Number.isFinite(noiseVariance) || noiseVariance < 0) {
    throw new DeconvolutionError('invalid-option', `noiseVariance must be finite and >= 0, got ${noiseVariance}`);
  }
  if (!Number.isFinite(signalVariance) || signalVariance <= 0) {
    throw new DeconvolutionError('invalid-option', `signalVariance must be finite and > 0, got ${signalVariance}`);
  }
  return noiseVariance / signalVariance;
};

export interface WienerOptions {
  /** K, the noise-to-signal variance ratio, finite and >= 0. Default `DEFAULT_NOISE_TO_SIGNAL`. */
  readonly noiseToSignal?: number;
  /** Blend of the restoration with the source in [0, 1]; 0 is an exact identity bypass. Default 1. */
  readonly strength?: number;
  /** Extension used for the padding. Default `reflect`. */
  readonly boundary?: BoundaryMode;
  /** Pixels added on each side before rounding up to a power of two. Default: auto, see header. */
  readonly padding?: number;
  /** Channel index copied through untouched (for example 3 for straight RGBA). Default none. */
  readonly alphaChannel?: number | null;
  /** Default `reject`. */
  readonly nonFinite?: 'reject' | 'sanitize';
  /** Optional inclusive output range applied to the final samples (alpha excluded). */
  readonly clampRange?: readonly [number, number];
  /** Upper bound on the padded grid in pixels, per channel. Default `DEFAULT_MAX_PADDED_PIXELS`. */
  readonly maxPaddedPixels?: number;
  readonly signal?: AbortSignal;
}

export interface WienerMetrics {
  readonly paddedWidth: number;
  readonly paddedHeight: number;
  /** Requested padding per side before power-of-two rounding. */
  readonly padding: number;
  /** K actually used. */
  readonly noiseToSignal: number;
  readonly strength: number;
  readonly boundary: BoundaryMode;
  /** max |W| over all frequency bins, always <= 1 / (2 sqrt(K)) for K > 0. 1 for a bypass. */
  readonly maxFilterGain: number;
  /** Channels run through the filter (0 for a bypass). */
  readonly channelsProcessed: number;
  /** Input samples replaced by the channel mean under `nonFinite: 'sanitize'`. */
  readonly nonFiniteSamples: number;
}

export interface WienerResult {
  readonly status: 'ok' | 'bypass';
  readonly image: FloatImage;
  readonly metrics: WienerMetrics;
}

/** Default padding per side: twice the PSF half-extent, at least 8. */
export const defaultWienerPadding = (psf: Psf): number => {
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  const halo = Math.max(ox, psf.width - 1 - ox, oy, psf.height - 1 - oy);
  return Math.max(8, 2 * halo);
};

const requireOption = (ok: boolean, message: string): void => {
  if (!ok) throw new DeconvolutionError('invalid-option', message);
};

/** Padded grid size for a given image size and padding (power-of-two rounding). Pure, allocates nothing. */
export const wienerPaddedSize = (
  width: number,
  height: number,
  padding: number
): { width: number; height: number } => ({
  width: nextPowerOfTwo(width + 2 * padding),
  height: nextPowerOfTwo(height + 2 * padding),
});

export const wienerDeconvolve = (img: FloatImage, psf: Psf, opts: WienerOptions = {}): WienerResult => {
  try {
    return wienerDeconvolveImpl(img, psf, opts);
  } catch (e) {
    if (e instanceof OperationAbortedError) throw new DeconvolutionError('aborted', 'deconvolution aborted');
    throw e;
  }
};

const wienerDeconvolveImpl = (img: FloatImage, psf: Psf, opts: WienerOptions): WienerResult => {
  try {
    assertImageShape(img);
  } catch (e) {
    throw new DeconvolutionError('invalid-image', e instanceof Error ? e.message : String(e));
  }
  try {
    assertPsf(psf);
  } catch (e) {
    if (e instanceof PsfError) throw new DeconvolutionError('invalid-psf', `${e.code}: ${e.message}`);
    throw e;
  }
  const K = opts.noiseToSignal ?? DEFAULT_NOISE_TO_SIGNAL;
  const strength = opts.strength ?? 1;
  const boundary = opts.boundary ?? 'reflect';
  const padding = opts.padding ?? defaultWienerPadding(psf);
  const alphaChannel = opts.alphaChannel ?? null;
  const nonFinite = opts.nonFinite ?? 'reject';
  const maxPadded = opts.maxPaddedPixels ?? DEFAULT_MAX_PADDED_PIXELS;
  const { width, height, channels } = img;
  requireOption(Number.isFinite(K) && K >= 0, `noiseToSignal must be finite and >= 0, got ${K}`);
  requireOption(
    Number.isFinite(strength) && strength >= 0 && strength <= 1,
    `strength must be in [0, 1], got ${strength}`
  );
  requireOption(
    Number.isInteger(padding) && padding >= 0 && padding <= 1 << 20,
    `padding must be an integer in [0, 2^20], got ${padding}`
  );
  requireOption(
    alphaChannel === null || (Number.isInteger(alphaChannel) && alphaChannel >= 0 && alphaChannel < channels),
    `alphaChannel must be null or an integer in [0, ${channels}), got ${alphaChannel}`
  );
  requireOption(
    nonFinite === 'reject' || nonFinite === 'sanitize',
    `nonFinite must be reject or sanitize, got ${String(nonFinite)}`
  );
  requireOption(
    Number.isInteger(maxPadded) && maxPadded >= 1,
    `maxPaddedPixels must be a positive integer, got ${maxPadded}`
  );
  const clamp = opts.clampRange;
  if (clamp)
    requireOption(
      clamp.length === 2 && Number.isFinite(clamp[0]) && Number.isFinite(clamp[1]) && clamp[0] <= clamp[1],
      'clampRange must be [min, max] with min <= max'
    );
  requireOption(
    (['periodic', 'replicate', 'reflect', 'zero'] as const).includes(boundary),
    `unknown boundary ${String(boundary)}`
  );
  throwIfAborted(opts.signal);

  const bypassMetrics: WienerMetrics = {
    paddedWidth: 0,
    paddedHeight: 0,
    padding,
    noiseToSignal: K,
    strength,
    boundary,
    maxFilterGain: 1,
    channelsProcessed: 0,
    nonFiniteSamples: 0,
  };
  if (strength === 0) {
    return {
      status: 'bypass',
      image: { width, height, channels, data: new Float32Array(img.data) },
      metrics: bypassMetrics,
    };
  }

  if (psf.width > width || psf.height > height) {
    throw new DeconvolutionError(
      'kernel-too-large',
      `PSF ${psf.width}x${psf.height} is larger than the ${width}x${height} image`
    );
  }
  // Work guard from sizes alone, before anything proportional to the padded grid exists.
  if (width + 2 * padding > 1 << 30 || height + 2 * padding > 1 << 30) {
    throw new DeconvolutionError('work-budget-exceeded', 'padded size overflows the supported range');
  }
  const grid = wienerPaddedSize(width, height, padding);
  const gridPixels = grid.width * grid.height;
  const budget = Math.min(maxPadded, MAX_FFT_POINTS);
  if (gridPixels > budget) {
    throw new DeconvolutionError(
      'work-budget-exceeded',
      `padded grid ${grid.width}x${grid.height} = ${gridPixels} pixels exceeds the budget of ${budget}`
    );
  }

  // Non-finite scan (allocation-free).
  let nonFiniteSamples = 0;
  for (let i = 0; i < img.data.length; i++) {
    if (!Number.isFinite(img.data[i])) {
      if (nonFinite === 'reject') {
        throw new DeconvolutionError('non-finite-input', `sample ${i} is not finite`);
      }
      nonFiniteSamples++;
    }
  }

  const { width: gw, height: gh } = grid;
  // Place the image so the spare margin is split evenly: left/top get the smaller half.
  const offX = Math.floor((gw - width) / 2);
  const offY = Math.floor((gh - height) / 2);

  const otf = psfToOtf(psf, gw, gh, 'convolution', opts.signal);
  // Turn the OTF into the Wiener filter in place: W = conj(H) / (|H|^2 + K).
  let maxFilterGain = 0;
  for (let i = 0; i < otf.re.length; i++) {
    const hr = otf.re[i];
    const hi = otf.im[i];
    const den = hr * hr + hi * hi + K;
    if (den <= DENOMINATOR_FLOOR) {
      otf.re[i] = 0;
      otf.im[i] = 0;
      continue;
    }
    const wr = hr / den;
    const wi = -hi / den;
    otf.re[i] = wr;
    otf.im[i] = wi;
    const mag = Math.hypot(wr, wi);
    if (mag > maxFilterGain) maxFilterGain = mag;
  }

  // Index maps from padded coordinates to source coordinates (-1 = zero extension).
  const colMap = new Int32Array(gw);
  for (let x = 0; x < gw; x++) colMap[x] = resolveBoundaryIndex(x - offX, width, boundary);
  const rowMap = new Int32Array(gh);
  for (let y = 0; y < gh; y++) rowMap[y] = resolveBoundaryIndex(y - offY, height, boundary);

  const out = new Float32Array(img.data.length);
  const re = new Float64Array(gridPixels);
  const im = new Float64Array(gridPixels);
  let channelsProcessed = 0;
  for (let c = 0; c < channels; c++) {
    throwIfAborted(opts.signal);
    if (c === alphaChannel) {
      for (let p = c; p < out.length; p += channels) out[p] = img.data[p];
      continue;
    }
    // Finite mean of the source channel (used for sanitising and as the removed DC level).
    let meanSum = 0;
    let finiteCount = 0;
    for (let p = c; p < img.data.length; p += channels) {
      const v = img.data[p];
      if (Number.isFinite(v)) {
        meanSum += v;
        finiteCount++;
      }
    }
    const sourceMean = finiteCount > 0 ? meanSum / finiteCount : 0;
    const sample = (x: number, y: number): number => {
      const v = img.data[(y * width + x) * channels + c];
      return Number.isFinite(v) ? v : sourceMean;
    };
    // Fill the padded grid by extension, accumulating its mean.
    let gridSum = 0;
    for (let y = 0; y < gh; y++) {
      const sy = rowMap[y];
      for (let x = 0; x < gw; x++) {
        const sx = colMap[x];
        const v = sx < 0 || sy < 0 ? 0 : sample(sx, sy);
        re[y * gw + x] = v;
        gridSum += v;
      }
    }
    const gridMean = gridSum / gridPixels;
    for (let i = 0; i < gridPixels; i++) {
      re[i] -= gridMean;
      im[i] = 0;
    }
    fft2d(re, im, gw, gh, { signal: opts.signal });
    for (let i = 0; i < gridPixels; i++) {
      const r = re[i] * otf.re[i] - im[i] * otf.im[i];
      const q = re[i] * otf.im[i] + im[i] * otf.re[i];
      re[i] = r;
      im[i] = q;
    }
    fft2d(re, im, gw, gh, { inverse: true, signal: opts.signal });
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * channels + c;
        const restored = re[(y + offY) * gw + (x + offX)] + gridMean;
        const original = Number.isFinite(img.data[p]) ? img.data[p] : sourceMean;
        let v = original + strength * (restored - original);
        if (clamp) v = Math.min(clamp[1], Math.max(clamp[0], v));
        // Validate the representation that the output array actually stores.
        const sample32 = Math.fround(v);
        if (!Number.isFinite(sample32))
          throw new DeconvolutionError('non-finite-output', `restored sample at channel ${c} is not finite`);
        out[p] = sample32;
      }
    }
    channelsProcessed++;
  }

  return {
    status: 'ok',
    image: { width, height, channels, data: out },
    metrics: {
      paddedWidth: gw,
      paddedHeight: gh,
      padding,
      noiseToSignal: K,
      strength,
      boundary,
      maxFilterGain,
      channelsProcessed,
      nonFiniteSamples,
    },
  };
};
