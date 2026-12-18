/**
 * Bounded tiled Wiener inverse (PEWORK-106 / PH-25 slice 25C, PEWORK-1043). Pure CPU, no callers: nothing in
 * the app imports this. It is one explicitly versioned APPROXIMATION of the global Wiener reference
 * (`wiener-deconvolution.ts`, the oracle) that runs tile by tile with bounded memory and bounded work.
 *
 * ALGORITHM 1 (`TILED_WIENER_INVERSE_ALGORITHM`; anything that changes numerics bumps it).
 *  1. Inverse response on a bounded grid: G = nextPowerOfTwo(8R + 1). The OTF H of the PSF on G x G
 *     (`psfToOtf`, convolution) becomes W = conj(H) / (|H|^2 + K) per bin, and its inverse FFT g_G is the
 *     regularised inverse response, offset d stored at ((dy mod G), (dx mod G)).
 *  2. Truncation, no window: taps g(d) for max(|dx|, |dy|) <= R (support S x S, S = 2R + 1).
 *  3. Tail bound: tailBound = sum of |g_G(d)| outside the support (raster order over the grid).
 *  4. DC policy `oracle-grid-mean`: per channel mu = the mean of the oracle's padded reflect grid for the
 *     same `padding` (computed by per-axis visit counts, the grid is never materialised).
 *  5. Application, direct convolution, tile by tile: restored(p) = mu + sum_d g(d) (x(p - d) - mu), with x
 *     read through the GLOBAL infinite reflect extension (`resolveBoundaryIndex`). The output is
 *     src + strength * (restored - src), stored as Float32. The tap loop runs dy then dx ascending, so the
 *     output is bit-identical for every tile core size.
 * A finite PSF does NOT give a finite inverse: g decays exponentially (slowly for PSFs with spectral nulls).
 * This is a truncation with a stated bound, not an exact tiled Wiener. Because mu is a convex combination of
 * samples, |x - mu| <= range_c (channel max - min), so the truncation error against the infinite-extent
 * inverse is at most tailBound * range_c (times strength). The DC term is global on purpose: the oracle's
 * response jumps at DC by K / (1 + K) and no compact kernel can reproduce that jump.
 *
 * BOUNDARY. Only `reflect` (half-sample symmetric, period 2n, defined for any offset and n = 1). Truth at the
 * border is "Wiener of the infinite reflect extension"; the oracle with finite padding approximates it, and
 * with its default padding its own border residual is larger than this module's error (see the docs).
 *
 * DOMAIN (frozen; outside it the plan refuses with a typed `TiledWienerError`, never escalates):
 * K in [1e-3, 1e-1]; odd PSF sides up to 15 that satisfy `assertPsf`; PSF no larger than the image;
 * supportRadius R integer in [4, 32] chosen by the caller (default 16, no automatic search); tileCore integer
 * in [16, 256] (default 128); 1..4 channels, sides 1..65536; optional `alphaChannel` copied bit-exactly.
 * The plan refuses `error-bound-exceeded` when tailBound > 2^-10 (decided from PSF, K and R alone).
 *
 * TILES. tilesX = ceil(w / C), tilesY = ceil(h / C), raster order, origin top-left, stride C, last row and
 * column partial (`tiledWienerTileRect`). Each tile reads a window of its core plus an R halo through the
 * global index maps (real neighbours across seams, reflect only past the image edge) and writes its core.
 *
 * BUDGET (all checked from sizes alone, BEFORE any typed array exists; `budget-exceeded` with
 * detail.resource). With T = S^2, Cx = min(C, w), Cy = min(C, h), cp = processed channels:
 *   scratchBytes = 16 G^2 + 28 G + 8 T + 4 (w + 2R) + 4 (h + 2R) + 8 (Cx + 2R)(Cy + 2R) + 8 (w + h) + 8 channels
 *   outputBytes  = 4 w h channels;   workUnits = w h cp T (multiply-adds)
 * scratchBytes is a PEAK bound on live scratch, not a cumulative count: a cold plan build also allocates the
 * FFT column buffers once per transform (16 G bytes more in total, freed in between) and the private PSF copy
 * (at most 15 x 15 Float32, 900 B), so the total allocated over a cold execute-with-options can exceed
 * scratchBytes + outputBytes by up to 16 G + 900 bytes (9,092 B at R = 32) while the peak stays within it.
 * Defaults 2^26 / 2^30 / 2^33, hard limits 2^30 / 2^32 / 2^40. The only allocation of length >= w h in
 * execute is the output; there is no full-size temporary.
 *
 * CANCELLATION. `run.signal.aborted` is polled at entry, after the plan is resolved, before any execute
 * allocation, per processed channel before its mean, per tile, and per tile and channel before the window
 * and before each core row: 3 + cp + tiles + cp tiles + cp tilesX h polls on a completed run, 3 on a bypass.
 * An abort throws `aborted`; the partial output is never returned. A duck-typed signal counts as aborted
 * only when `signal.aborted === true` (strict; a truthy non-boolean is not an abort). Not polled INSIDE one pass: the
 * non-finite scan of all samples and each channel's mean pass (each O(w h c); tens of ms at 2048^2 x 4).
 *
 * FINITE POLICY. Non-finite input is refused (`non-finite-input`, one scan of all samples up front, before
 * the output exists); every STORED Float32 value is checked as well, filtered and copied alpha alike, so a
 * finite double that overflows Float32, or a source mutated during the call (for example by a signal getter),
 * is refused (`non-finite-output`) rather than returned. `strength` 0 is an exact bypass (copy, NaNs
 * untouched, no filter work).
 *
 * PLANS. `planTiledWienerInverse` returns a frozen object of plain numbers; the taps and a private copy of
 * the PSF live in a module WeakMap. Only an object in that registry is a plan. A copied or forged plan (an
 * unregistered object with an own `algorithm` key), or a plan used with another image shape or a PSF whose taps
 * differ, is refused (`invalid-plan`). Inputs are never written; results are frozen.
 *
 * HOSTILE INPUT. Every failure is a `TiledWienerError` (or a `RangeError` from the two geometry helpers); no
 * message ever calls a caller's toString / valueOf / Symbol.toPrimitive or echoes more than 32 characters.
 * Caller objects are read ONCE: the image's width, height, channels and data, the PSF's width, height and
 * data, and each option are snapshotted on entry. Options must be a plain object (prototype Object.prototype
 * or null); only OWN DATA properties are read (inherited keys are ignored, accessor properties and any
 * unknown own key, enumerable or not, string or symbol, are `invalid-option`). Typed arrays are brand-checked
 * through the intrinsic getters, so a Proxy or a subclass overriding `length` is not accepted as data.
 * This entry point is STRICTER than the oracle (`wienerDeconvolve`): accessor options and array-like or
 * proxied image data are refused here, where the oracle would read them.
 *
 * DETERMINISM. No randomness or timing; repeats and different core sizes are bit-identical on one platform.
 *
 * NOT COVERED: GPU port, product wiring (UI, store, history, worker), PSFs outside the domain (even sides,
 * wider than 15, nulled PSFs at small K), per-tile FFT application, performance (about 0.8 GMAC/s in Node,
 * work units are the only bound), perceptual quality on real photographs, the default-padding oracle at
 * borders.
 */

import { resolveBoundaryIndex } from './convolve2d.ts';
import { fft2d, nextPowerOfTwo, psfToOtf } from './fft2d.ts';
import type { FloatImage } from './frequency-separation.ts';
import { assertPsf, PSF_MAX_DIMENSION, PsfError, type Psf } from './psf.ts';
import { DEFAULT_NOISE_TO_SIGNAL, defaultWienerPadding, wienerPaddedSize } from './wiener-deconvolution.ts';

export const TILED_WIENER_INVERSE_ALGORITHM = 1;
export const TILED_WIENER_DC_POLICY = 'oracle-grid-mean';
export const TILED_WIENER_NOISE_TO_SIGNAL_MIN = 1e-3;
export const TILED_WIENER_NOISE_TO_SIGNAL_MAX = 1e-1;
export const TILED_WIENER_PSF_MAX_DIMENSION = 15;
export const TILED_WIENER_SUPPORT_RADIUS_MIN = 4;
export const TILED_WIENER_SUPPORT_RADIUS_MAX = 32;
export const TILED_WIENER_SUPPORT_RADIUS_DEFAULT = 16;
export const TILED_WIENER_TILE_CORE_MIN = 16;
export const TILED_WIENER_TILE_CORE_MAX = 256;
export const TILED_WIENER_TILE_CORE_DEFAULT = 128;
export const TILED_WIENER_MAX_SIDE = 65536;
export const TILED_WIENER_MAX_CHANNELS = 4;
export const TILED_WIENER_TAIL_BOUND_LIMIT = 2 ** -10;
export const TILED_WIENER_GATE_MAX = 2 ** -9;
export const TILED_WIENER_GATE_RMS = 2 ** -10;
export const TILED_WIENER_PADDING_MAX = 1 << 20;
export const TILED_WIENER_DEFAULT_MAX_SCRATCH_BYTES = 2 ** 26;
export const TILED_WIENER_DEFAULT_MAX_OUTPUT_BYTES = 2 ** 30;
export const TILED_WIENER_DEFAULT_MAX_WORK_UNITS = 2 ** 33;
export const TILED_WIENER_SCRATCH_BYTES_LIMIT = 2 ** 30;
export const TILED_WIENER_OUTPUT_BYTES_LIMIT = 2 ** 32;
export const TILED_WIENER_WORK_UNITS_LIMIT = 2 ** 40;

export type TiledWienerErrorCode =
  | 'invalid-image'
  | 'invalid-psf'
  | 'invalid-option'
  | 'invalid-plan'
  | 'unsupported-psf'
  | 'unsupported-noise-to-signal'
  | 'kernel-too-large'
  | 'budget-exceeded'
  | 'error-bound-exceeded'
  | 'non-finite-input'
  | 'non-finite-output'
  | 'aborted';

/** Typed refusal; `code` is stable, `detail` (frozen) carries numbers for budget and error-bound refusals. */
export class TiledWienerError extends Error {
  readonly code: TiledWienerErrorCode;
  readonly detail: Readonly<Record<string, number | string>> | undefined;
  constructor(code: TiledWienerErrorCode, message: string, detail?: Record<string, number | string>) {
    super(message);
    this.name = 'TiledWienerError';
    this.code = code;
    this.detail = detail ? Object.freeze({ ...detail }) : undefined;
  }
}

export interface TiledWienerImageShape {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
}

export interface TiledWienerOptions {
  /** K, default `DEFAULT_NOISE_TO_SIGNAL` (0.01); supported [1e-3, 1e-1]. */
  readonly noiseToSignal?: number;
  /** Blend in [0, 1], default 1; 0 is an exact bypass. */
  readonly strength?: number;
  /** R, integer in [4, 32], default 16. */
  readonly supportRadius?: number;
  /** Tile core side C, integer in [16, 256], default 128. */
  readonly tileCore?: number;
  /** Channel copied bit-exactly; default null. */
  readonly alphaChannel?: number | null;
  /** Oracle padding that defines the DC reference grid (mu only); default `defaultWienerPadding(psf)`. */
  readonly padding?: number;
  /** Only `reflect`. */
  readonly boundary?: 'reflect';
  readonly maxScratchBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxWorkUnits?: number;
}

export interface TiledWienerPlan {
  readonly algorithm: 1;
  readonly kind: 'filter' | 'bypass';
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly alphaChannel: number | null;
  readonly channelsProcessed: number;
  readonly psfWidth: number;
  readonly psfHeight: number;
  readonly noiseToSignal: number;
  readonly strength: number;
  readonly boundary: 'reflect';
  readonly dcPolicy: 'oracle-grid-mean';
  readonly padding: number;
  readonly meanGridWidth: number;
  readonly meanGridHeight: number;
  readonly supportRadius: number;
  readonly taps: number;
  readonly kernelGrid: number;
  readonly tileCore: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tileCount: number;
  readonly tailBound: number;
  readonly tailBoundLimit: number;
  readonly kernelSum: number;
  readonly scratchBytes: number;
  readonly outputBytes: number;
  readonly workUnits: number;
  readonly maxScratchBytes: number;
  readonly maxOutputBytes: number;
  readonly maxWorkUnits: number;
}

export interface TiledWienerMetrics {
  readonly algorithm: 1;
  readonly dcPolicy: 'oracle-grid-mean';
  readonly boundary: 'reflect';
  readonly noiseToSignal: number;
  readonly strength: number;
  readonly supportRadius: number;
  readonly taps: number;
  readonly kernelGrid: number;
  readonly tileCore: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tilesProcessed: number;
  readonly channelsProcessed: number;
  readonly tailBound: number;
  readonly kernelSum: number;
  readonly padding: number;
  readonly meanGridWidth: number;
  readonly meanGridHeight: number;
  readonly scratchBytes: number;
  readonly outputBytes: number;
  /** Planned multiply-adds. */
  readonly workUnits: number;
  /** Counted multiply-adds (sum over core rows of width * taps); equals `workUnits` on success. */
  readonly workUnitsDone: number;
}

export interface TiledWienerResult {
  readonly status: 'ok' | 'bypass';
  readonly image: FloatImage;
  readonly metrics: TiledWienerMetrics;
}

export interface TiledWienerRun {
  readonly signal?: AbortSignal;
}

interface PrivateState {
  /** Row-major S x S taps, index (dy + R) * S + (dx + R); empty for a bypass. */
  readonly taps: Float64Array | null;
  /** Private copy of the PSF taps the plan was built for. */
  readonly psfTaps: Float32Array;
}

const registry = new WeakMap<TiledWienerPlan, PrivateState>();

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'noiseToSignal',
  'strength',
  'supportRadius',
  'tileCore',
  'alphaChannel',
  'padding',
  'boundary',
  'maxScratchBytes',
  'maxOutputBytes',
  'maxWorkUnits',
]);

const fail = (code: TiledWienerErrorCode, message: string, detail?: Record<string, number | string>): never => {
  throw new TiledWienerError(code, message, detail);
};

const isIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Safe description of a caller value for messages: numbers, booleans and short strings verbatim, anything
 * else by its type. Never calls a caller's toString / valueOf / Symbol.toPrimitive; at most about 32 chars.
 */
const describe = (v: unknown): string => {
  switch (typeof v) {
    case 'number':
      return String(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'undefined':
      return 'undefined';
    case 'string':
      return v.length > 32 ? `a string of length ${v.length}` : JSON.stringify(v);
    default:
      return v === null ? 'null' : typeof v === 'object' ? 'an object' : `a ${typeof v}`;
  }
};

// Intrinsic typed-array getters, captured once: they brand-check the receiver, so a Proxy or a subclass that
// overrides `length` cannot pass as data.
const typedArrayPrototype = Object.getPrototypeOf(Float32Array.prototype) as object;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get as (
  this: unknown
) => string | undefined;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')?.get as (
  this: unknown
) => number;

/** Length of a genuine Float32Array, or -1 for anything else (Proxy, other typed array, plain array). */
const float32Length = (v: unknown): number =>
  typedArrayTag.call(v) === 'Float32Array' ? typedArrayLength.call(v) : -1;

/** Reads each named field of a caller object exactly once; a throwing getter becomes `code`. */
const readFields = <K extends string>(
  obj: unknown,
  keys: readonly K[],
  code: TiledWienerErrorCode,
  what: string
): Record<K, unknown> => {
  if (typeof obj !== 'object' || obj === null) return fail(code, `${what} must be an object, got ${describe(obj)}`);
  const out = Object.create(null) as Record<K, unknown>;
  let ok = true;
  try {
    for (const k of keys) out[k] = (obj as Record<K, unknown>)[k];
  } catch {
    ok = false;
  }
  if (!ok) fail(code, `${what} could not be read`);
  return out;
};

/** Kernel grid side for a support radius: nextPowerOfTwo(8R + 1). RangeError outside [4, 32]. */
export const tiledWienerKernelGrid = (supportRadius: number): number => {
  if (!isIntIn(supportRadius, TILED_WIENER_SUPPORT_RADIUS_MIN, TILED_WIENER_SUPPORT_RADIUS_MAX)) {
    throw new RangeError(`supportRadius must be an integer in [4, 32], got ${describe(supportRadius)}`);
  }
  return nextPowerOfTwo(8 * supportRadius + 1);
};

/**
 * Core rectangle of tile `index` (raster order, origin top-left, stride = core, last row/column partial).
 * RangeError for an unregistered plan or an index outside [0, tileCount).
 */
export const tiledWienerTileRect = (
  plan: TiledWienerPlan,
  index: number
): { x: number; y: number; width: number; height: number } => {
  if (!registry.has(plan)) throw new RangeError('plan must come from planTiledWienerInverse');
  if (!isIntIn(index, 0, plan.tileCount - 1)) {
    throw new RangeError(`tile index must be an integer in [0, ${plan.tileCount}), got ${describe(index)}`);
  }
  const C = plan.tileCore;
  const tx = index % plan.tilesX;
  const ty = Math.floor(index / plan.tilesX);
  const x = tx * C;
  const y = ty * C;
  return { x, y, width: Math.min(C, plan.width - x), height: Math.min(C, plan.height - y) };
};

const safe = (value: number, what: string): number => {
  if (!Number.isSafeInteger(value)) fail('budget-exceeded', `${what} is not a safe integer`, { resource: what });
  return value;
};

const readCap = (v: unknown, name: string, def: number, limit: number): number => {
  if (v === undefined) return def;
  if (!isIntIn(v, 1, limit)) {
    fail('invalid-option', `${name} must be a positive safe integer <= ${limit}, got ${describe(v)}`);
  }
  return v as number;
};

const SHAPE_FIELDS = ['width', 'height', 'channels'] as const;
const PSF_FIELDS = ['width', 'height', 'data'] as const;

const checkShape = (shape: unknown): TiledWienerImageShape => {
  const { width, height, channels } = readFields(shape, SHAPE_FIELDS, 'invalid-image', 'image shape');
  if (!isIntIn(width, 1, TILED_WIENER_MAX_SIDE) || !isIntIn(height, 1, TILED_WIENER_MAX_SIDE)) {
    fail(
      'invalid-image',
      `image sides must be integers in [1, ${TILED_WIENER_MAX_SIDE}], got ${describe(width)}x${describe(height)}`
    );
  }
  if (!isIntIn(channels, 1, TILED_WIENER_MAX_CHANNELS)) {
    fail(
      'invalid-image',
      `channels must be an integer in [1, ${TILED_WIENER_MAX_CHANNELS}], got ${describe(channels)}`
    );
  }
  return { width: width as number, height: height as number, channels: channels as number };
};

/**
 * Reads the PSF's fields once and checks the contract (`assertPsf`) and the domain. Returns a plain snapshot
 * holding the caller's (brand-checked, genuine) Float32Array; the plan copies the taps only after the budgets.
 */
const checkPsf = (psf: unknown): Psf => {
  const { width, height, data } = readFields(psf, PSF_FIELDS, 'invalid-psf', 'PSF');
  const n = float32Length(data);
  if (!isIntIn(width, 1, PSF_MAX_DIMENSION) || !isIntIn(height, 1, PSF_MAX_DIMENSION) || n < 0) {
    fail(
      'invalid-psf',
      `PSF needs integer sides in [1, ${PSF_MAX_DIMENSION}] and Float32Array data, got ${describe(width)}x${describe(height)}`
    );
  }
  const p: Psf = { width: width as number, height: height as number, data: data as Float32Array };
  let psfError: PsfError | null = null;
  try {
    assertPsf(p);
  } catch (e) {
    psfError = e instanceof PsfError ? e : new PsfError('invalid-parameter', 'PSF contract check failed');
  }
  if (psfError) fail('invalid-psf', `${psfError.code}: ${psfError.message}`);
  if (p.width % 2 === 0 || p.height % 2 === 0) {
    fail('unsupported-psf', `PSF ${p.width}x${p.height} has an even side; only odd PSFs are supported`);
  }
  if (p.width > TILED_WIENER_PSF_MAX_DIMENSION || p.height > TILED_WIENER_PSF_MAX_DIMENSION) {
    fail('unsupported-psf', `PSF ${p.width}x${p.height} exceeds ${TILED_WIENER_PSF_MAX_DIMENSION}`);
  }
  return p;
};

/**
 * Snapshot of an options object: plain objects only (prototype Object.prototype or null), own DATA properties
 * only (inherited keys are never read; accessor properties are refused), every own key (string or symbol,
 * enumerable or not) must be a known option. Each property is read exactly once, through its descriptor.
 * From execute, an unregistered object with an own `algorithm` key is a forged plan (`invalid-plan`).
 */
const readOptions = (options: unknown, fromExecute: boolean): Record<string, unknown> => {
  const out = Object.create(null) as Record<string, unknown>;
  if (options === undefined) return out;
  if (typeof options !== 'object' || options === null) {
    return fail('invalid-option', `options must be a plain object, got ${describe(options)}`);
  }
  let proto: unknown;
  let keys: (string | symbol)[] = [];
  let ok = true;
  try {
    proto = Reflect.getPrototypeOf(options);
    keys = Reflect.ownKeys(options);
  } catch {
    ok = false;
  }
  if (!ok) fail('invalid-option', 'options could not be read');
  if (proto !== Object.prototype && proto !== null) fail('invalid-option', 'options must be a plain object');
  if (fromExecute && keys.includes('algorithm')) fail('invalid-plan', 'not a plan produced by planTiledWienerInverse');
  for (const key of keys) {
    if (typeof key !== 'string' || !OPTION_KEYS.has(key)) {
      fail('invalid-option', `unknown option ${typeof key === 'string' ? describe(key) : 'a symbol'}`);
    }
  }
  for (const key of keys as string[]) {
    let d: PropertyDescriptor | undefined;
    try {
      d = Reflect.getOwnPropertyDescriptor(options, key);
    } catch {
      ok = false;
    }
    if (!ok || d === undefined || !('value' in d)) fail('invalid-option', `option ${key} must be an own data property`);
    out[key] = (d as PropertyDescriptor).value as unknown;
  }
  return out;
};

interface KernelBuild {
  readonly taps: Float64Array;
  readonly tailBound: number;
  readonly kernelSum: number;
}

const buildKernel = (psf: Psf, K: number, R: number, G: number): KernelBuild => {
  const { re, im } = psfToOtf(psf, G, G, 'convolution');
  for (let i = 0; i < re.length; i++) {
    const hr = re[i];
    const hi = im[i];
    const den = hr * hr + hi * hi + K;
    re[i] = hr / den;
    im[i] = -hi / den;
  }
  fft2d(re, im, G, G, { inverse: true });
  const S = 2 * R + 1;
  const taps = new Float64Array(S * S);
  let tailBound = 0;
  for (let y = 0; y < G; y++) {
    const dy = y < G / 2 ? y : y - G;
    for (let x = 0; x < G; x++) {
      const dx = x < G / 2 ? x : x - G;
      const v = re[y * G + x];
      if (Math.max(Math.abs(dx), Math.abs(dy)) > R) tailBound += Math.abs(v);
      else taps[(dy + R) * S + (dx + R)] = v;
    }
  }
  let kernelSum = 0;
  for (let i = 0; i < taps.length; i++) kernelSum += taps[i];
  return { taps, tailBound, kernelSum };
};

/**
 * Plans a run from the image SHAPE, the PSF and the options. Validation order (first refusal wins): shape,
 * PSF contract, PSF domain, unknown option keys, each option once in declaration order, bypass, kernel size,
 * budgets (scratch, output, work), kernel build, error bound. Allocates nothing before the budgets pass.
 */
export const planTiledWienerInverse = (
  imageShape: TiledWienerImageShape,
  psf: Psf,
  options?: TiledWienerOptions
): TiledWienerPlan => planInternal(imageShape, psf, options, false);

const planInternal = (imageShape: unknown, psf: unknown, options: unknown, fromExecute: boolean): TiledWienerPlan => {
  const { width: w, height: h, channels } = checkShape(imageShape);
  const p = checkPsf(psf);
  const o = readOptions(options, fromExecute);

  const kIn = o.noiseToSignal;
  const K = kIn === undefined ? DEFAULT_NOISE_TO_SIGNAL : kIn;
  if (typeof K !== 'number' || !Number.isFinite(K) || K < 0) {
    fail('invalid-option', `noiseToSignal must be a finite number >= 0, got ${describe(K)}`);
  }
  if ((K as number) < TILED_WIENER_NOISE_TO_SIGNAL_MIN || (K as number) > TILED_WIENER_NOISE_TO_SIGNAL_MAX) {
    fail('unsupported-noise-to-signal', `noiseToSignal ${describe(K)} is outside [1e-3, 1e-1]`);
  }
  const noiseToSignal = K as number;

  const sIn = o.strength;
  const strength = sIn === undefined ? 1 : sIn;
  if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1) {
    fail('invalid-option', `strength must be in [0, 1], got ${describe(strength)}`);
  }

  const rIn = o.supportRadius;
  const R = rIn === undefined ? TILED_WIENER_SUPPORT_RADIUS_DEFAULT : rIn;
  if (!isIntIn(R, TILED_WIENER_SUPPORT_RADIUS_MIN, TILED_WIENER_SUPPORT_RADIUS_MAX)) {
    fail('invalid-option', `supportRadius must be an integer in [4, 32], got ${describe(R)}`);
  }

  const cIn = o.tileCore;
  const C = cIn === undefined ? TILED_WIENER_TILE_CORE_DEFAULT : cIn;
  if (!isIntIn(C, TILED_WIENER_TILE_CORE_MIN, TILED_WIENER_TILE_CORE_MAX)) {
    fail('invalid-option', `tileCore must be an integer in [16, 256], got ${describe(C)}`);
  }

  const aIn = o.alphaChannel;
  const alphaChannel = aIn === undefined ? null : aIn;
  if (alphaChannel !== null && !isIntIn(alphaChannel, 0, channels - 1)) {
    fail(
      'invalid-option',
      `alphaChannel must be null or an integer in [0, ${channels}), got ${describe(alphaChannel)}`
    );
  }

  const pIn = o.padding;
  const padding = pIn === undefined ? defaultWienerPadding(p) : pIn;
  if (!isIntIn(padding, 0, TILED_WIENER_PADDING_MAX)) {
    fail('invalid-option', `padding must be an integer in [0, 2^20], got ${describe(padding)}`);
  }

  const bIn = o.boundary;
  if (bIn !== undefined && bIn !== 'reflect') fail('invalid-option', `boundary must be reflect, got ${describe(bIn)}`);

  const maxScratchBytes = readCap(
    o.maxScratchBytes,
    'maxScratchBytes',
    TILED_WIENER_DEFAULT_MAX_SCRATCH_BYTES,
    TILED_WIENER_SCRATCH_BYTES_LIMIT
  );
  const maxOutputBytes = readCap(
    o.maxOutputBytes,
    'maxOutputBytes',
    TILED_WIENER_DEFAULT_MAX_OUTPUT_BYTES,
    TILED_WIENER_OUTPUT_BYTES_LIMIT
  );
  const maxWorkUnits = readCap(
    o.maxWorkUnits,
    'maxWorkUnits',
    TILED_WIENER_DEFAULT_MAX_WORK_UNITS,
    TILED_WIENER_WORK_UNITS_LIMIT
  );

  const radius = R as number;
  const core = C as number;
  const alpha = alphaChannel as number | null;
  const pad = padding as number;
  const tilesX = Math.ceil(w / core);
  const tilesY = Math.ceil(h / core);
  const outputBytes = safe(4 * w * h * channels, 'output');

  const base = {
    algorithm: TILED_WIENER_INVERSE_ALGORITHM as 1,
    width: w,
    height: h,
    channels,
    alphaChannel: alpha,
    psfWidth: p.width,
    psfHeight: p.height,
    noiseToSignal,
    strength: strength as number,
    boundary: 'reflect' as const,
    dcPolicy: TILED_WIENER_DC_POLICY as 'oracle-grid-mean',
    padding: pad,
    tileCore: core,
    tilesX,
    tilesY,
    tileCount: tilesX * tilesY,
    tailBoundLimit: TILED_WIENER_TAIL_BOUND_LIMIT,
    outputBytes,
    maxScratchBytes,
    maxOutputBytes,
    maxWorkUnits,
  };

  if (strength === 0) {
    if (outputBytes > maxOutputBytes) {
      fail('budget-exceeded', `output ${outputBytes} bytes exceeds ${maxOutputBytes}`, {
        resource: 'output',
        planned: outputBytes,
        cap: maxOutputBytes,
      });
    }
    const plan: TiledWienerPlan = Object.freeze({
      ...base,
      kind: 'bypass' as const,
      channelsProcessed: 0,
      meanGridWidth: 0,
      meanGridHeight: 0,
      supportRadius: 0,
      taps: 0,
      kernelGrid: 0,
      tailBound: 0,
      kernelSum: 0,
      scratchBytes: 0,
      workUnits: 0,
    });
    registry.set(plan, { taps: null, psfTaps: new Float32Array(p.data) });
    return plan;
  }

  if (p.width > w || p.height > h) {
    fail('kernel-too-large', `PSF ${p.width}x${p.height} is larger than the ${w}x${h} image`);
  }

  const S = 2 * radius + 1;
  const T = S * S;
  const G = tiledWienerKernelGrid(radius);
  const Cx = Math.min(core, w);
  const Cy = Math.min(core, h);
  const cp = channels - (alpha === null ? 0 : 1);
  const scratchBytes = safe(
    16 * G * G +
      28 * G +
      8 * T +
      4 * (w + 2 * radius) +
      4 * (h + 2 * radius) +
      8 * (Cx + 2 * radius) * (Cy + 2 * radius) +
      8 * (w + h) +
      8 * channels,
    'scratch'
  );
  const workUnits = safe(w * h * cp * T, 'work');
  if (scratchBytes > maxScratchBytes) {
    fail('budget-exceeded', `scratch ${scratchBytes} bytes exceeds ${maxScratchBytes}`, {
      resource: 'scratch',
      planned: scratchBytes,
      cap: maxScratchBytes,
    });
  }
  if (outputBytes > maxOutputBytes) {
    fail('budget-exceeded', `output ${outputBytes} bytes exceeds ${maxOutputBytes}`, {
      resource: 'output',
      planned: outputBytes,
      cap: maxOutputBytes,
    });
  }
  if (workUnits > maxWorkUnits) {
    fail('budget-exceeded', `work ${workUnits} multiply-adds exceeds ${maxWorkUnits}`, {
      resource: 'work',
      planned: workUnits,
      cap: maxWorkUnits,
    });
  }

  const grid = wienerPaddedSize(w, h, pad);
  const psfTaps = new Float32Array(p.data);
  const kernel = buildKernel({ width: p.width, height: p.height, data: psfTaps }, noiseToSignal, radius, G);
  if (kernel.tailBound > TILED_WIENER_TAIL_BOUND_LIMIT) {
    fail(
      'error-bound-exceeded',
      `inverse tail ${kernel.tailBound} outside radius ${radius} exceeds ${TILED_WIENER_TAIL_BOUND_LIMIT}`,
      {
        tailBound: kernel.tailBound,
        limit: TILED_WIENER_TAIL_BOUND_LIMIT,
        supportRadius: radius,
        noiseToSignal,
      }
    );
  }

  const plan: TiledWienerPlan = Object.freeze({
    ...base,
    kind: 'filter' as const,
    channelsProcessed: cp,
    meanGridWidth: grid.width,
    meanGridHeight: grid.height,
    supportRadius: radius,
    taps: T,
    kernelGrid: G,
    tailBound: kernel.tailBound,
    kernelSum: kernel.kernelSum,
    scratchBytes,
    workUnits,
  });
  registry.set(plan, { taps: kernel.taps, psfTaps });
  return plan;
};

const poll = (signal: AbortSignal | undefined): void => {
  let aborted = false;
  let ok = true;
  try {
    aborted = signal?.aborted === true;
  } catch {
    ok = false;
  }
  if (!ok) fail('invalid-option', 'run.signal.aborted could not be read');
  if (aborted) fail('aborted', 'tiled Wiener inverse aborted');
};

/** Reads `run.signal` once, as an own data property; undefined or an object. */
const readSignal = (run: unknown): AbortSignal | undefined => {
  if (run === undefined) return undefined;
  if (typeof run !== 'object' || run === null)
    return fail('invalid-option', `run must be an object, got ${describe(run)}`);
  let d: PropertyDescriptor | undefined;
  let ok = true;
  try {
    d = Reflect.getOwnPropertyDescriptor(run, 'signal');
  } catch {
    ok = false;
  }
  if (!ok || (d !== undefined && !('value' in d))) fail('invalid-option', 'run.signal must be an own data property');
  const signal = d?.value as unknown;
  if (signal !== undefined && (typeof signal !== 'object' || signal === null)) {
    fail('invalid-option', `run.signal must be an AbortSignal, got ${describe(signal)}`);
  }
  return signal as AbortSignal | undefined;
};

interface ImageSnapshot {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Float32Array;
}

/** Reads width, height, channels and data ONCE; data must be a genuine Float32Array of w * h * c samples. */
const checkImage = (img: unknown): ImageSnapshot => {
  const f = readFields(img, ['width', 'height', 'channels', 'data'] as const, 'invalid-image', 'image');
  const shape = checkShape(f);
  if (float32Length(f.data) !== shape.width * shape.height * shape.channels) {
    fail('invalid-image', 'image data must be a Float32Array of width * height * channels samples');
  }
  return Object.freeze({ ...shape, data: f.data as Float32Array });
};

const resolvePlan = (
  image: ImageSnapshot,
  psf: unknown,
  planOrOptions: unknown
): { plan: TiledWienerPlan; st: PrivateState } => {
  const st =
    typeof planOrOptions === 'object' && planOrOptions !== null
      ? registry.get(planOrOptions as TiledWienerPlan)
      : undefined;
  if (st) {
    const plan = planOrOptions as TiledWienerPlan;
    if (image.width !== plan.width || image.height !== plan.height || image.channels !== plan.channels) {
      fail('invalid-plan', 'the plan was made for another image shape');
    }
    const f = readFields(psf, PSF_FIELDS, 'invalid-plan', 'PSF');
    const n = float32Length(f.data);
    if (f.width !== plan.psfWidth || f.height !== plan.psfHeight || n !== st.psfTaps.length) {
      fail('invalid-plan', 'the plan was made for another PSF');
    }
    const data = f.data as Float32Array;
    for (let i = 0; i < n; i++) {
      if (!Object.is(data[i], st.psfTaps[i])) fail('invalid-plan', 'the plan was made for another PSF');
    }
    return { plan, st };
  }
  const plan = planInternal(image, psf, planOrOptions, true);
  return { plan, st: registry.get(plan) as PrivateState };
};

/**
 * Runs the tiled inverse. The third argument is either a plan from `planTiledWienerInverse` (for this image
 * shape and these exact PSF taps) or options (planned internally after the entry poll). Throws
 * `TiledWienerError`; never returns a partial image.
 */
export const executeTiledWienerInverse = (
  img: FloatImage,
  psf: Psf,
  planOrOptions?: TiledWienerPlan | TiledWienerOptions,
  run?: TiledWienerRun
): TiledWienerResult => {
  const signal = readSignal(run);
  poll(signal);
  const image = checkImage(img);
  const { plan, st } = resolvePlan(image, psf, planOrOptions);
  poll(signal);

  const { width: w, height: h, channels } = plan;
  const src = image.data;

  const metricsOf = (tilesProcessed: number, workUnitsDone: number): TiledWienerMetrics =>
    Object.freeze({
      algorithm: plan.algorithm,
      dcPolicy: plan.dcPolicy,
      boundary: plan.boundary,
      noiseToSignal: plan.noiseToSignal,
      strength: plan.strength,
      supportRadius: plan.supportRadius,
      taps: plan.taps,
      kernelGrid: plan.kernelGrid,
      tileCore: plan.tileCore,
      tilesX: plan.tilesX,
      tilesY: plan.tilesY,
      tilesProcessed,
      channelsProcessed: plan.channelsProcessed,
      tailBound: plan.tailBound,
      kernelSum: plan.kernelSum,
      padding: plan.padding,
      meanGridWidth: plan.meanGridWidth,
      meanGridHeight: plan.meanGridHeight,
      scratchBytes: plan.scratchBytes,
      outputBytes: plan.outputBytes,
      workUnits: plan.workUnits,
      workUnitsDone,
    });

  if (plan.kind === 'bypass' || st.taps === null) {
    poll(signal);
    return Object.freeze({
      status: 'bypass' as const,
      image: Object.freeze({ width: w, height: h, channels, data: new Float32Array(src) }),
      metrics: metricsOf(0, 0),
    });
  }

  for (let i = 0; i < src.length; i++) {
    if (!Number.isFinite(src[i])) fail('non-finite-input', `sample ${i} is not finite`);
  }
  poll(signal);

  const R = plan.supportRadius;
  const S = 2 * R + 1;
  const T = plan.taps;
  const taps = st.taps;
  const alpha = plan.alphaChannel;
  const strength = plan.strength;
  const C = plan.tileCore;

  const colMap = new Int32Array(w + 2 * R);
  for (let i = 0; i < w + 2 * R; i++) colMap[i] = resolveBoundaryIndex(i - R, w, 'reflect');
  const rowMap = new Int32Array(h + 2 * R);
  for (let i = 0; i < h + 2 * R; i++) rowMap[i] = resolveBoundaryIndex(i - R, h, 'reflect');

  // DC reference: mean of the oracle's padded reflect grid, by per-axis visit counts.
  const gw = plan.meanGridWidth;
  const gh = plan.meanGridHeight;
  const offX = Math.floor((gw - w) / 2);
  const offY = Math.floor((gh - h) / 2);
  const colCount = new Float64Array(w);
  for (let X = 0; X < gw; X++) colCount[resolveBoundaryIndex(X - offX, w, 'reflect')] += 1;
  const rowCount = new Float64Array(h);
  for (let Y = 0; Y < gh; Y++) rowCount[resolveBoundaryIndex(Y - offY, h, 'reflect')] += 1;
  const mu = new Float64Array(channels);
  const win = new Float64Array((Math.min(C, w) + 2 * R) * (Math.min(C, h) + 2 * R));
  const out = new Float32Array(src.length);

  for (let c = 0; c < channels; c++) {
    if (c === alpha) continue;
    poll(signal);
    let sum = 0;
    for (let y = 0; y < h; y++) {
      let r = 0;
      for (let x = 0; x < w; x++) r += colCount[x] * src[(y * w + x) * channels + c];
      sum += rowCount[y] * r;
    }
    mu[c] = sum / (gw * gh);
  }

  let workUnitsDone = 0;
  let tilesProcessed = 0;
  for (let index = 0; index < plan.tileCount; index++) {
    poll(signal);
    const rect = tiledWienerTileRect(plan, index);
    const ww = rect.width + 2 * R;
    const wh = rect.height + 2 * R;
    for (let c = 0; c < channels; c++) {
      if (c === alpha) {
        for (let y = rect.y; y < rect.y + rect.height; y++) {
          for (let x = rect.x; x < rect.x + rect.width; x++) {
            const p = (y * w + x) * channels + c;
            out[p] = src[p];
            if (!Number.isFinite(out[p])) {
              fail('non-finite-output', `alpha sample at (${x}, ${y}) is not finite (source changed during the call)`);
            }
          }
        }
        continue;
      }
      poll(signal);
      const m = mu[c];
      for (let j = 0; j < wh; j++) {
        const rowBase = rowMap[rect.y + j] * w;
        for (let i = 0; i < ww; i++) win[j * ww + i] = src[(rowBase + colMap[rect.x + i]) * channels + c] - m;
      }
      for (let y = 0; y < rect.height; y++) {
        poll(signal);
        for (let x = 0; x < rect.width; x++) {
          let acc = 0;
          for (let dy = -R; dy <= R; dy++) {
            const winRow = (y + R - dy) * ww + (x + R);
            const tapRow = (dy + R) * S + R;
            for (let dx = -R; dx <= R; dx++) acc += taps[tapRow + dx] * win[winRow - dx];
          }
          const p = ((rect.y + y) * w + (rect.x + x)) * channels + c;
          const original = src[p];
          const restored = m + acc;
          out[p] = original + strength * (restored - original);
          if (!Number.isFinite(out[p])) {
            fail('non-finite-output', `restored sample at (${rect.x + x}, ${rect.y + y}) channel ${c} is not finite`);
          }
        }
        workUnitsDone += rect.width * T;
      }
    }
    tilesProcessed++;
  }

  return Object.freeze({
    status: 'ok' as const,
    image: Object.freeze({ width: w, height: h, channels, data: out }),
    metrics: metricsOf(tilesProcessed, workUnitsDone),
  });
};
