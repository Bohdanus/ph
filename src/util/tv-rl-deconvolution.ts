/**
 * Total-variation regularised Richardson-Lucy deconvolution EXPERIMENT (PEWORK-106 / PH-25, slice 25E). Pure CPU,
 * dependency free, no callers: nothing in the app imports this. It is a candidate measured against the global
 * Wiener reference (`wiener-deconvolution.ts`); `docs/TV-RL-DECONVOLUTION.md` holds the measured comparison and
 * the accept/reject recommendation. Every convention (PSF origin, convolution versus correlation, boundary models,
 * `FloatImage`, alpha, strength 0, non-finite policy, work guard, abort) is reused from the landed modules and is
 * not redefined here.
 *
 * MODEL AND UPDATE. The observation is y = H x + n with H the convolution by a normalised PSF (`psf.ts`),
 * evaluated with `convolve2d` under the chosen boundary model; H^T is `convolve2d` in `correlation` mode with the
 * same kernel and boundary (the flipped kernel, `flipPsf`). Richardson-Lucy is the multiplicative fixed-point for the
 * Poisson likelihood; the TV-regularised form is the one-step-late update of Dey et al. (2006):
 *     x <- x / (1 - lambda * div(grad x / |grad x|_eps)) * ( H^T( m * y / (H x) ) / H^T m )
 * with m the 0/1 data mask (saturation, below) and |grad x|_eps = sqrt(gx^2 + gy^2 + eps^2). lambda = 0 is plain
 * (masked) Richardson-Lucy. Gradient is a forward difference, divergence the matching backward difference; the TV
 * term never reads the extension: `periodic` wraps, every other boundary model uses a zero-flux (Neumann) edge.
 * The data term is the exact RL step only when the boundary model's H^T is the true adjoint (`periodic`, `zero`); for
 * `reflect` and `replicate` the correlation with the same boundary is the usual approximate adjoint, so the
 * residual need not be strictly monotone there (measured, not assumed, in the tests).
 *
 * POSITIVITY. RL is multiplicative: a zero stays zero and a negative value is meaningless (likelihood of y
 * given Hx < 0). Positivity is therefore never applied blindly to the caller's numbers. The caller declares
 * `signalRange = [lo, hi]` (default [0, 1]), the nominal domain of the samples, and the working data is
 * w = v - lo (the OFFSET, = -lo, is added and removed again at the end), so declared-signed data such as [-1, 1]
 * working RGB is restored exactly in scale. Samples below `lo` are NOT silently clipped: the call throws
 * `signed-input`. Samples above `hi` are legal (HDR, overshoot); `hi` only sets the scale `span = hi - lo` for the
 * relative epsilons. The offset is a declared constant, not data derived, so it is identical for every tile of a
 * tiled run. Caveat: RL is not shift-invariant, a larger offset acts like a flatter (weaker) deconvolution of the
 * same contrast, so offset-and-restore is a compatibility path; linear, non-negative data (lo = 0) is the intended input.
 * The working data and every iterate are floored at `positivityFloor * span` (default 1e-6) so a true zero cannot
 * lock the multiplicative update; as a consequence an exact-zero input sample leaves as about that floor.
 *
 * EPSILONS (all relative to span, so the algorithm is scale free up to these four numbers):
 *  - `positivityFloor` (1e-6): floor of data and iterates, see above.
 *  - `ratioFloor` (1e-6): the divisor in y / (H x) is max(H x, ratioFloor * span), so zero model values cannot divide by zero.
 *  - `tvEpsilon` (1e-3): eps in |grad x|_eps (must be > 0, else flat areas give 0/0).
 *  - the TV denominator 1 - lambda * div is clamped from below to `TV_DENOMINATOR_FLOOR` = 0.1 (so a single step multiplies a pixel by at
 *    most 10 through the TV term) and the clamps are counted in `metrics.clampedDenominators`. The default
 *    lambda is 0.002; div of a unit-norm field is O(1), so the denominator is far from the floor there.
 * lambda is dimensionless (div of a unit vector field, 1 / pixel); it does not scale with the signal.
 *
 * SATURATION MASK. `saturationLevel` (in INPUT units, before the offset; default none) marks observed samples
 * with v >= level as clipped: their value is a lower bound, not a measurement of (H x). They are excluded
 * from the data term (m = 0). `saturationDilation: 'psf'` (default) also excludes every observed sample whose PSF
 * footprint contains a clipped sample (the mask is dilated by the nonzero PSF taps, no boundary extension), the
 * conservative choice against soft shoulders and bloom; `'none'` keeps those samples (under an exact
 * blur-then-clip model they are valid measurements). The numerator H^T(m y / H x) is normalised by H^T m, so the
 * update is the missing-data RL estimate; where H^T m < `MASK_MASS_FLOOR` (1e-3: no usable data reaches the
 * pixel) the data factor is 1 and only TV acts, so the clipped core keeps its (clipped) input level instead of
 * collapsing. Judged per channel. Not a highlight reconstruction: it will not invent detail above the clip.
 *
 * CONVERGENCE AND STABILITY. Fixed iteration count `iterations` (default 30, at most `MAX_ITERATIONS` = 500) with
 * early stop on the relative update `||x' - x|| / ||x|| < tolerance` (default 1e-5; 0 disables, stop reason
 * `converged`). Every iteration records the masked RMS data residual sqrt(sum m (y - Hx)^2 / sum m) (in working units,
 * offset invariant) and the objective  sum m (y ln(y / Hx) - y + Hx) + lambda * TV(x)  (Poisson I-divergence plus
 * smoothed TV), for iterate 0..n: `residualHistory` and `objectiveHistory` have iterations + 1 entries (so at most
 * MAX_ITERATIONS + 1). Divergence detection (stop reason `diverged`, overall status `diverged`) fires when
 *  (a) a candidate iterate is non-finite or larger than 1e4 * max(span, max working data): the candidate is discarded and the current
 *      finite iterate is returned; or
 *  (b) the residual of an accepted iterate exceeds `divergenceFactor` (default 10) * max(initial residual, 1e-3 * span):
 *      that iterate is rolled back and the previous one returned.
 * The result is therefore always finite; `non-finite-output` is a defensive impossibility. The stop and
 * divergence rules are global reductions over the whole image: they couple all pixels and must be disabled
 * (tolerance 0 and a fixed count) for tiled execution, see the halo below.
 *
 * DEPENDENCY SUPPORT (halo for tiling, derived, tested by an influence experiment). Let r be the PSF radius,
 * `tvRlPsfRadius` = the largest tap offset from the origin on any side. One iteration at pixel p reads x_k(s) for s within
 * Chebyshev distance 2r (H x at every q within r of p, each of which reads x within r of q: the data term applies
 * H then H^T), and within distance 1 (forward gradient then backward divergence). So one iteration widens
 * the support by max(2r, 1) per side, y enters through the same radius and the (fixed) mask adds nothing beyond it,
 * and K iterations need `tvRlHalo(K, r)` = K * max(2r, 1) pixels per side to reproduce the whole-image result exactly. The ticket's
 * K * (r + 1) is only a lower bound (equal for r <= 1, too small for r >= 2): `tvRlHaloLowerBound`. Tile edges also need
 * the same boundary model as the whole image at the real image border.
 *
 * STRENGTH. `strength` in [0, 1]: out = src + strength * (restored - src). 0 is an exact copy of the source with
 * status `bypass` before any budget check, transform or non-finite scan (as in Wiener); options and PSF are still validated.
 *
 * CHANNELS, ALPHA, NON-FINITE. Per-channel, same PSF, no cross-channel term. `alphaChannel` (default none) is copied
 * bit-exactly. `nonFinite: 'reject'` (default) throws `non-finite-input`; `'sanitize'` substitutes the channel's finite
 * mean for the computation and counts them. Output is not clamped; restored values can exceed `hi`.
 *
 * WORK GUARD. `maxWork` (default `DEFAULT_MAX_WORK` = 2^31) bounds multiply-adds of the direct convolutions, computed from sizes
 * alone by `tvRlWork` BEFORE any buffer is allocated; a violation throws `work-budget-exceeded`. Cost is
 * channels * (2 * iterations + 2) * width * height * kernel area; memory is about ten Float64 images and four
 * Float32 images per channel pass. Direct convolution is O(kernel area): this is a quality experiment, not a fast path.
 *
 * CANCELLATION AND DETERMINISM. `signal` is checked before start, between channels and at the top of every
 * iteration; abort throws `TvRlError('aborted')` and discards partial output. No randomness or timing: identical input
 * gives bit-identical output on one platform.
 *
 * NOT COVERED: tiled execution, GPU, product wiring (25D), blind or spatially varying PSFs, automatic lambda or
 * iteration selection, noise-model (Poisson-Gaussian) weighting, chroma-aware regularisation, performance on real devices.
 */

import type { FloatImage } from './frequency-separation.ts';
import { assertImageShape, convolve2d, type BoundaryMode } from './convolve2d.ts';
import { OperationAbortedError, throwIfAborted } from './fft2d.ts';
import { assertPsf, PsfError, psfOrigin, type Psf } from './psf.ts';

export const DEFAULT_TV_RL_ITERATIONS = 30;
export const MAX_ITERATIONS = 500;
export const DEFAULT_LAMBDA = 0.002;
export const DEFAULT_TOLERANCE = 1e-5;
export const DEFAULT_TV_EPSILON = 1e-3;
export const DEFAULT_POSITIVITY_FLOOR = 1e-6;
export const DEFAULT_RATIO_FLOOR = 1e-6;
export const DEFAULT_DIVERGENCE_FACTOR = 10;
export const DEFAULT_MAX_WORK = 2 ** 31;
export const TV_DENOMINATOR_FLOOR = 0.1;
export const MASK_MASS_FLOOR = 1e-3;
const MAGNITUDE_BOUND_FACTOR = 1e4;
const RESIDUAL_FLOOR_FRACTION = 1e-3;

export type TvRlErrorCode =
  | 'invalid-image'
  | 'invalid-psf'
  | 'invalid-option'
  | 'kernel-too-large'
  | 'work-budget-exceeded'
  | 'signed-input'
  | 'non-finite-input'
  | 'non-finite-output'
  | 'aborted';

/** Typed TV-RL failure; `code` is stable, `message` is for humans. */
export class TvRlError extends Error {
  readonly code: TvRlErrorCode;
  constructor(code: TvRlErrorCode, message: string) {
    super(message);
    this.name = 'TvRlError';
    this.code = code;
  }
}

export type TvRlStopReason = 'max-iterations' | 'converged' | 'diverged' | 'bypass';

export interface TvRlOptions {
  /** Number of RL iterations, integer in [1, MAX_ITERATIONS]. Default `DEFAULT_TV_RL_ITERATIONS`. */
  readonly iterations?: number;
  /** TV weight, finite and >= 0; 0 is plain RL. Dimensionless. Default `DEFAULT_LAMBDA`. */
  readonly lambda?: number;
  /** Early stop on relative update norm; 0 disables. Default `DEFAULT_TOLERANCE`. */
  readonly tolerance?: number;
  /** Declared nominal sample domain [lo, hi]; working data is v - lo. Default [0, 1]. */
  readonly signalRange?: readonly [number, number];
  /** Input samples >= this (input units) are clipped and excluded from the data term. Default none. */
  readonly saturationLevel?: number | null;
  /** `psf` (default) dilates the saturation mask by the PSF footprint; `none` does not. */
  readonly saturationDilation?: 'psf' | 'none';
  /** Relative to span, > 0. Default `DEFAULT_TV_EPSILON`. */
  readonly tvEpsilon?: number;
  /** Relative to span, in (0, 1). Default `DEFAULT_POSITIVITY_FLOOR`. */
  readonly positivityFloor?: number;
  /** Relative to span, > 0. Default `DEFAULT_RATIO_FLOOR`. */
  readonly ratioFloor?: number;
  /** Residual growth factor that signals divergence, > 1. Default `DEFAULT_DIVERGENCE_FACTOR`. */
  readonly divergenceFactor?: number;
  /** Blend with the source in [0, 1]; 0 is an exact identity bypass. Default 1. */
  readonly strength?: number;
  /** Boundary model of H and H^T (and the TV edge). Default `reflect`. */
  readonly boundary?: BoundaryMode;
  /** Channel index copied through untouched (for example 3 for straight RGBA). Default none. */
  readonly alphaChannel?: number | null;
  /** Default `reject`. */
  readonly nonFinite?: 'reject' | 'sanitize';
  /** Upper bound on multiply-adds, checked before allocation. Default `DEFAULT_MAX_WORK`. */
  readonly maxWork?: number;
  readonly signal?: AbortSignal;
}

export interface TvRlChannelMetrics {
  readonly channel: number;
  /** Accepted updates (the returned iterate is x_iterations). */
  readonly iterations: number;
  readonly stopReason: Exclude<TvRlStopReason, 'bypass'>;
  /** Masked RMS residual of the returned iterate, working units. */
  readonly finalResidual: number;
  /** Relative update norm of the last accepted update (0 if none). */
  readonly finalRelativeUpdate: number;
  /** Entries for iterate 0..iterations, length iterations + 1. */
  readonly residualHistory: readonly number[];
  readonly objectiveHistory: readonly number[];
  /** Input samples at or above the saturation level. */
  readonly saturatedSamples: number;
  /** Observed samples excluded from the data term after dilation. */
  readonly maskedSamples: number;
  /** TV denominators raised to the floor (all iterations). */
  readonly clampedDenominators: number;
}

export interface TvRlMetrics {
  readonly lambda: number;
  readonly iterationsRequested: number;
  readonly tolerance: number;
  readonly strength: number;
  readonly boundary: BoundaryMode;
  /** Declared offset added to the data (= -lo). */
  readonly signalOffset: number;
  /** Largest per-channel accepted iteration count (0 for a bypass). */
  readonly iterations: number;
  /** Largest per-channel final residual (0 for a bypass). */
  readonly finalResidual: number;
  /** Worst reason over channels: diverged, then max-iterations, then converged. */
  readonly stopReason: TvRlStopReason;
  readonly channelsProcessed: number;
  readonly nonFiniteSamples: number;
  readonly clampedDenominators: number;
  /** Estimated multiply-adds charged against the budget (0 for a bypass). */
  readonly work: number;
  readonly channels: readonly TvRlChannelMetrics[];
}

export interface TvRlResult {
  readonly status: 'ok' | 'diverged' | 'bypass';
  readonly image: FloatImage;
  readonly metrics: TvRlMetrics;
}

/** Largest tap offset from the PSF origin on any side: the PSF radius r used by the halo formulas. */
export const tvRlPsfRadius = (psf: Psf): number => {
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  return Math.max(ox, psf.width - 1 - ox, oy, psf.height - 1 - oy);
};

const requireHaloArgs = (iterations: number, psfRadius: number): void => {
  if (!Number.isInteger(iterations) || iterations < 0) {
    throw new TvRlError('invalid-option', `iterations must be a non-negative integer, got ${iterations}`);
  }
  if (!Number.isInteger(psfRadius) || psfRadius < 0) {
    throw new TvRlError('invalid-option', `psfRadius must be a non-negative integer, got ${psfRadius}`);
  }
};

/**
 * Pixels per side a tile needs so that K TV-RL iterations on it equal the whole-image result exactly (fixed count,
 * no global stop): K * max(2 r, 1). One iteration applies H then H^T (reach 2 r) and a gradient plus divergence
 * (reach 1); see the header derivation. 0 iterations need no halo.
 */
export const tvRlHalo = (iterations: number, psfRadius: number): number => {
  requireHaloArgs(iterations, psfRadius);
  return iterations * Math.max(2 * psfRadius, 1);
};

/**
 * The ticket's necessary-but-insufficient bound K * (r + 1). Equal to `tvRlHalo` for r <= 1 and smaller for r >= 2
 * (where H then H^T reach 2 r, not r + 1), so it must not be used to size tiles.
 */
export const tvRlHaloLowerBound = (iterations: number, psfRadius: number): number => {
  requireHaloArgs(iterations, psfRadius);
  return iterations * (psfRadius + 1);
};

/**
 * Multiply-add estimate: per processed channel (2 * iterations + 2) direct convolution passes (H x per iterate, H^T per
 * update, one H^T m). Pure arithmetic, allocates nothing.
 */
export const tvRlWork = (
  width: number,
  height: number,
  channelsProcessed: number,
  psf: Psf,
  iterations: number
): number => channelsProcessed * (2 * iterations + 2) * width * height * psf.width * psf.height;

const requireOption = (ok: boolean, message: string): void => {
  if (!ok) throw new TvRlError('invalid-option', message);
};

export const tvRlDeconvolve = (img: FloatImage, psf: Psf, opts: TvRlOptions = {}): TvRlResult => {
  try {
    return tvRlDeconvolveImpl(img, psf, opts);
  } catch (e) {
    if (e instanceof OperationAbortedError) throw new TvRlError('aborted', 'deconvolution aborted');
    throw e;
  }
};

interface ChannelSettings {
  readonly lambda: number;
  readonly iterations: number;
  readonly tolerance: number;
  readonly span: number;
  readonly positivityFloor: number;
  readonly ratioFloor: number;
  readonly tvEps: number;
  readonly divergenceFactor: number;
  readonly boundary: BoundaryMode;
  readonly dilate: boolean;
  readonly saturationLevel: number | null;
  readonly signal: AbortSignal | undefined;
}

const tvRlDeconvolveImpl = (img: FloatImage, psf: Psf, opts: TvRlOptions): TvRlResult => {
  try {
    assertImageShape(img);
  } catch (e) {
    throw new TvRlError('invalid-image', e instanceof Error ? e.message : String(e));
  }
  try {
    assertPsf(psf);
  } catch (e) {
    if (e instanceof PsfError) throw new TvRlError('invalid-psf', `${e.code}: ${e.message}`);
    throw e;
  }
  const iterations = opts.iterations ?? DEFAULT_TV_RL_ITERATIONS;
  const lambda = opts.lambda ?? DEFAULT_LAMBDA;
  const tolerance = opts.tolerance ?? DEFAULT_TOLERANCE;
  const signalRange = opts.signalRange ?? [0, 1];
  const saturationLevel = opts.saturationLevel ?? null;
  const dilation = opts.saturationDilation ?? 'psf';
  const tvEpsilon = opts.tvEpsilon ?? DEFAULT_TV_EPSILON;
  const positivityFloor = opts.positivityFloor ?? DEFAULT_POSITIVITY_FLOOR;
  const ratioFloor = opts.ratioFloor ?? DEFAULT_RATIO_FLOOR;
  const divergenceFactor = opts.divergenceFactor ?? DEFAULT_DIVERGENCE_FACTOR;
  const strength = opts.strength ?? 1;
  const boundary = opts.boundary ?? 'reflect';
  const alphaChannel = opts.alphaChannel ?? null;
  const nonFinite = opts.nonFinite ?? 'reject';
  const maxWork = opts.maxWork ?? DEFAULT_MAX_WORK;
  const { width, height, channels } = img;
  requireOption(
    Number.isInteger(iterations) && iterations >= 1 && iterations <= MAX_ITERATIONS,
    `iterations must be an integer in [1, ${MAX_ITERATIONS}], got ${iterations}`
  );
  requireOption(Number.isFinite(lambda) && lambda >= 0, `lambda must be finite and >= 0, got ${lambda}`);
  requireOption(Number.isFinite(tolerance) && tolerance >= 0, `tolerance must be finite and >= 0, got ${tolerance}`);
  requireOption(
    signalRange.length === 2 &&
      Number.isFinite(signalRange[0]) &&
      Number.isFinite(signalRange[1]) &&
      signalRange[0] < signalRange[1],
    'signalRange must be [lo, hi] with finite lo < hi'
  );
  requireOption(
    saturationLevel === null || Number.isFinite(saturationLevel),
    `saturationLevel must be null or finite, got ${saturationLevel}`
  );
  requireOption(dilation === 'psf' || dilation === 'none', `saturationDilation must be psf or none`);
  requireOption(Number.isFinite(tvEpsilon) && tvEpsilon > 0, `tvEpsilon must be finite and > 0, got ${tvEpsilon}`);
  requireOption(
    Number.isFinite(positivityFloor) && positivityFloor > 0 && positivityFloor < 1,
    `positivityFloor must be in (0, 1), got ${positivityFloor}`
  );
  requireOption(Number.isFinite(ratioFloor) && ratioFloor > 0, `ratioFloor must be finite and > 0, got ${ratioFloor}`);
  requireOption(
    Number.isFinite(divergenceFactor) && divergenceFactor > 1,
    `divergenceFactor must be finite and > 1, got ${divergenceFactor}`
  );
  requireOption(
    Number.isFinite(strength) && strength >= 0 && strength <= 1,
    `strength must be in [0, 1], got ${strength}`
  );
  requireOption(
    (['periodic', 'replicate', 'reflect', 'zero'] as const).includes(boundary),
    `unknown boundary ${String(boundary)}`
  );
  requireOption(
    alphaChannel === null || (Number.isInteger(alphaChannel) && alphaChannel >= 0 && alphaChannel < channels),
    `alphaChannel must be null or an integer in [0, ${channels}), got ${alphaChannel}`
  );
  requireOption(
    nonFinite === 'reject' || nonFinite === 'sanitize',
    `nonFinite must be reject or sanitize, got ${String(nonFinite)}`
  );
  requireOption(Number.isFinite(maxWork) && maxWork >= 1, `maxWork must be finite and >= 1, got ${maxWork}`);
  throwIfAborted(opts.signal);

  const lo = signalRange[0];
  const span = signalRange[1] - lo;
  const offset = -lo;
  const emptyMetrics = (): TvRlMetrics => ({
    lambda,
    iterationsRequested: iterations,
    tolerance,
    strength,
    boundary,
    signalOffset: offset,
    iterations: 0,
    finalResidual: 0,
    stopReason: 'bypass',
    channelsProcessed: 0,
    nonFiniteSamples: 0,
    clampedDenominators: 0,
    work: 0,
    channels: [],
  });
  if (strength === 0) {
    return {
      status: 'bypass',
      image: { width, height, channels, data: new Float32Array(img.data) },
      metrics: emptyMetrics(),
    };
  }

  if (psf.width > width || psf.height > height) {
    throw new TvRlError(
      'kernel-too-large',
      `PSF ${psf.width}x${psf.height} is larger than the ${width}x${height} image`
    );
  }
  const channelsToProcess = alphaChannel === null ? channels : channels - 1;
  const work = tvRlWork(width, height, channelsToProcess, psf, iterations);
  if (!(work <= maxWork)) {
    throw new TvRlError('work-budget-exceeded', `estimated ${work} multiply-adds exceed the budget of ${maxWork}`);
  }

  // Input scan (allocation-free): non-finite policy and the declared-range (signed data) policy.
  let nonFiniteSamples = 0;
  for (let i = 0; i < img.data.length; i++) {
    const v = img.data[i];
    if (alphaChannel !== null && i % channels === alphaChannel) continue;
    if (!Number.isFinite(v)) {
      if (nonFinite === 'reject') throw new TvRlError('non-finite-input', `sample ${i} is not finite`);
      nonFiniteSamples++;
    } else if (v < lo) {
      throw new TvRlError(
        'signed-input',
        `sample ${i} = ${v} is below the declared signalRange lower bound ${lo}; declare a lower signalRange (offset-and-restore) or fix the data`
      );
    }
  }

  const settings: ChannelSettings = {
    lambda,
    iterations,
    tolerance,
    span,
    positivityFloor: positivityFloor * span,
    ratioFloor: ratioFloor * span,
    tvEps: tvEpsilon * span,
    divergenceFactor,
    boundary,
    dilate: dilation === 'psf',
    saturationLevel,
    signal: opts.signal,
  };

  const out = new Float32Array(img.data.length);
  const channelMetrics: TvRlChannelMetrics[] = [];
  for (let c = 0; c < channels; c++) {
    throwIfAborted(opts.signal);
    if (c === alphaChannel) {
      for (let p = c; p < out.length; p += channels) out[p] = img.data[p];
      continue;
    }
    const m = runChannel(img, psf, c, offset, settings, strength, out);
    channelMetrics.push(m);
  }

  let stopReason: TvRlStopReason = 'converged';
  let maxIterations = 0;
  let maxResidual = 0;
  let clamped = 0;
  for (const m of channelMetrics) {
    maxIterations = Math.max(maxIterations, m.iterations);
    maxResidual = Math.max(maxResidual, m.finalResidual);
    clamped += m.clampedDenominators;
    if (m.stopReason === 'diverged') stopReason = 'diverged';
    else if (m.stopReason === 'max-iterations' && stopReason !== 'diverged') stopReason = 'max-iterations';
  }
  return {
    status: stopReason === 'diverged' ? 'diverged' : 'ok',
    image: { width, height, channels, data: out },
    metrics: {
      ...emptyMetrics(),
      iterations: maxIterations,
      finalResidual: maxResidual,
      stopReason,
      channelsProcessed: channelMetrics.length,
      nonFiniteSamples,
      clampedDenominators: clamped,
      work,
      channels: channelMetrics,
    },
  };
};

const toImage = (width: number, height: number, data: Float64Array): FloatImage => ({
  width,
  height,
  channels: 1,
  data: Float32Array.from(data),
});

/** Marks every observed pixel whose PSF footprint contains a saturated pixel (no boundary extension). */
const dilateMask = (saturated: Uint8Array, width: number, height: number, psf: Psf): Uint8Array => {
  const ox = psfOrigin(psf.width);
  const oy = psfOrigin(psf.height);
  const out = new Uint8Array(saturated);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!saturated[y * width + x]) continue;
      // Observed p reads x(p - d); the saturated pixel s = p - d feeds p = s + d.
      for (let j = 0; j < psf.height; j++) {
        const py = y + (j - oy);
        if (py < 0 || py >= height) continue;
        for (let i = 0; i < psf.width; i++) {
          if (psf.data[j * psf.width + i] === 0) continue;
          const px = x + (i - ox);
          if (px >= 0 && px < width) out[py * width + px] = 1;
        }
      }
    }
  }
  return out;
};

/** Forward-difference TV on `x`: fills the divergence of grad x / |grad x|_eps and returns the smoothed TV value. */
const tvDivergence = (
  x: Float64Array,
  width: number,
  height: number,
  eps: number,
  periodic: boolean,
  nux: Float64Array,
  nuy: Float64Array,
  div: Float64Array
): number => {
  const e2 = eps * eps;
  let tv = 0;
  for (let y = 0; y < height; y++) {
    const yn = y + 1 < height ? y + 1 : periodic ? 0 : -1;
    for (let xx = 0; xx < width; xx++) {
      const xn = xx + 1 < width ? xx + 1 : periodic ? 0 : -1;
      const p = y * width + xx;
      const gx = xn < 0 ? 0 : x[y * width + xn] - x[p];
      const gy = yn < 0 ? 0 : x[yn * width + xx] - x[p];
      const norm = Math.sqrt(gx * gx + gy * gy + e2);
      nux[p] = gx / norm;
      nuy[p] = gy / norm;
      tv += norm - eps;
    }
  }
  for (let y = 0; y < height; y++) {
    const yp = y > 0 ? y - 1 : periodic ? height - 1 : -1;
    for (let xx = 0; xx < width; xx++) {
      const xp = xx > 0 ? xx - 1 : periodic ? width - 1 : -1;
      const p = y * width + xx;
      div[p] = nux[p] - (xp < 0 ? 0 : nux[y * width + xp]) + nuy[p] - (yp < 0 ? 0 : nuy[yp * width + xx]);
    }
  }
  return tv;
};

interface Fit {
  readonly residual: number;
  readonly objective: number;
}

const runChannel = (
  img: FloatImage,
  psf: Psf,
  c: number,
  offset: number,
  s: ChannelSettings,
  strength: number,
  out: Float32Array
): TvRlChannelMetrics => {
  const { width, height, channels } = img;
  const n = width * height;
  const periodic = s.boundary === 'periodic';

  // Finite mean (sanitise substitute).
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

  // Working data y (floored), source in input units, saturation mask.
  const src = new Float64Array(n);
  const y = new Float64Array(n);
  const saturated = new Uint8Array(n);
  let saturatedSamples = 0;
  let maxY = 0;
  for (let p = 0; p < n; p++) {
    const raw = img.data[p * channels + c];
    const v = Number.isFinite(raw) ? raw : sourceMean;
    src[p] = v;
    y[p] = Math.max(v + offset, s.positivityFloor);
    if (y[p] > maxY) maxY = y[p];
    if (Number.isFinite(raw) && s.saturationLevel !== null && raw >= s.saturationLevel) {
      saturated[p] = 1;
      saturatedSamples++;
    }
  }
  const excluded = s.dilate && saturatedSamples > 0 ? dilateMask(saturated, width, height, psf) : saturated;
  const m = new Float64Array(n);
  let maskedSamples = 0;
  let maskTotal = 0;
  for (let p = 0; p < n; p++) {
    if (excluded[p]) maskedSamples++;
    else {
      m[p] = 1;
      maskTotal++;
    }
  }

  // Normaliser N = H^T m (equals 1 away from borders and clipping for a constant-preserving boundary).
  const normaliser = convolve2d(toImage(width, height, m), psf, { boundary: s.boundary, mode: 'correlation' }).data;

  const x = Float64Array.from(y);
  const prev = new Float64Array(n);
  const next = new Float64Array(n);
  const ratio = new Float64Array(n);
  const nux = new Float64Array(n);
  const nuy = new Float64Array(n);
  const div = new Float64Array(n);

  const fit = (xv: Float64Array, hx: Float32Array): Fit => {
    let sq = 0;
    let kl = 0;
    for (let p = 0; p < n; p++) {
      if (!m[p]) continue;
      const model = Math.max(hx[p], s.ratioFloor);
      const d = y[p] - hx[p];
      sq += d * d;
      kl += y[p] * Math.log(y[p] / model) - y[p] + model;
    }
    const tv = s.lambda > 0 ? tvDivergence(xv, width, height, s.tvEps, periodic, nux, nuy, div) : 0;
    return { residual: maskTotal > 0 ? Math.sqrt(sq / maskTotal) : 0, objective: kl + s.lambda * tv };
  };

  const bound = MAGNITUDE_BOUND_FACTOR * Math.max(s.span, maxY);
  let hx = convolve2d(toImage(width, height, x), psf, { boundary: s.boundary }).data;
  let current = fit(x, hx);
  const residualHistory = [current.residual];
  const objectiveHistory = [current.objective];
  const residualLimit = s.divergenceFactor * Math.max(current.residual, RESIDUAL_FLOOR_FRACTION * s.span);
  let accepted = 0;
  let lastUpdate = 0;
  let clamped = 0;
  let stop: Exclude<TvRlStopReason, 'bypass'> = 'max-iterations';

  for (let it = 1; it <= s.iterations; it++) {
    throwIfAborted(s.signal);
    for (let p = 0; p < n; p++) ratio[p] = m[p] ? y[p] / Math.max(hx[p], s.ratioFloor) : 0;
    const back = convolve2d(toImage(width, height, ratio), psf, { boundary: s.boundary, mode: 'correlation' }).data;
    if (s.lambda > 0) tvDivergence(x, width, height, s.tvEps, periodic, nux, nuy, div);

    let diverged = false;
    let diffSq = 0;
    let normSq = 0;
    let stepClamped = 0;
    for (let p = 0; p < n; p++) {
      const data = normaliser[p] >= MASK_MASS_FLOOR ? back[p] / normaliser[p] : 1;
      let den = 1;
      if (s.lambda > 0) {
        den = 1 - s.lambda * div[p];
        if (!(den >= TV_DENOMINATOR_FLOOR)) {
          den = TV_DENOMINATOR_FLOOR;
          stepClamped++;
        }
      }
      let v = (x[p] * data) / den;
      if (!Number.isFinite(v) || v > bound) {
        diverged = true;
        break;
      }
      if (v < s.positivityFloor) v = s.positivityFloor;
      next[p] = v;
      const d = v - x[p];
      diffSq += d * d;
      normSq += x[p] * x[p];
    }
    if (diverged) {
      stop = 'diverged';
      break;
    }
    clamped += stepClamped;
    const relUpdate = normSq > 0 ? Math.sqrt(diffSq / normSq) : 0;
    prev.set(x);
    x.set(next);
    hx = convolve2d(toImage(width, height, x), psf, { boundary: s.boundary }).data;
    current = fit(x, hx);
    if (!Number.isFinite(current.residual) || !Number.isFinite(current.objective) || current.residual > residualLimit) {
      x.set(prev);
      stop = 'diverged';
      break;
    }
    accepted = it;
    lastUpdate = relUpdate;
    residualHistory.push(current.residual);
    objectiveHistory.push(current.objective);
    if (s.tolerance > 0 && relUpdate < s.tolerance) {
      stop = 'converged';
      break;
    }
  }

  const finalResidual = residualHistory[residualHistory.length - 1];
  for (let p = 0; p < n; p++) {
    const original = src[p];
    const restored = x[p] - offset;
    const v = original + strength * (restored - original);
    if (!Number.isFinite(v)) throw new TvRlError('non-finite-output', `restored sample at channel ${c} is not finite`);
    out[p * channels + c] = v;
  }
  return {
    channel: c,
    iterations: accepted,
    stopReason: stop,
    finalResidual,
    finalRelativeUpdate: lastUpdate,
    residualHistory,
    objectiveHistory,
    saturatedSamples,
    maskedSamples,
    clampedDenominators: clamped,
  };
};
