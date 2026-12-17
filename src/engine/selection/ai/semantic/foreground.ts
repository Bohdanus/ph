/**
 * PEWORK-158 (ADR 0010): validation of ONE foreground (subject) coverage before Select Background derives from it.
 *
 * Accepted input: `{ x, y, width, height, data }` where `data` is a `Uint8Array` (0..255) or a `Float32Array`
 * (0..1, finite) of exactly `width * height` values. The value is read once (every property exactly once, the
 * typed array copied once through its internal slots, so getters, proxies and later caller mutation cannot change
 * what was validated) and the function never throws: every problem is a typed refusal.
 *
 * Float32 values become 8-bit coverage by `Math.round(v * 255)` (round half up; 0.5/255 steps are the only
 * rounding). Nothing is thresholded. The plausibility gate (`assessPlausibility`) is separate so that a caller that
 * opted in can still validate.
 */
import { MAX_RASTER_SELECTION_PIXELS, isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import {
  MANUAL_REFINEMENT_HINT,
  PLAUSIBLE_MAX_PERCENT,
  PLAUSIBLE_MIN_PERCENT,
  accept,
  refuse,
  type Coverage,
  type ForegroundCoverage,
  type SemanticResult,
} from './types.ts';

/** Largest accepted coordinate magnitude of a positioned coverage (keeps every sum a safe integer). */
export const MAX_COVERAGE_COORDINATE = 1 << 24;

// The %TypedArray% length getter reads the internal slot, so an own `length` property or a proxy cannot lie.
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'length')!.get as (this: unknown) => number;
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)!.get as (
  this: unknown
) => string | undefined;

/** The kind of a genuine typed array (internal slot), or null. Never throws. */
export function typedArrayKind(value: unknown): string | null {
  if (!ArrayBuffer.isView(value)) return null;
  try {
    return typedArrayTag.call(value) ?? null;
  } catch {
    return null;
  }
}

/** Length of a genuine typed array through its internal slot, or -1. Never throws. */
export function typedArrayLengthOf(value: unknown): number {
  try {
    return typedArrayLength.call(value);
  } catch {
    return -1;
  }
}

/** Read the listed own or inherited properties exactly once each; null if any read throws or the value is no object. */
export function readOnce<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  const out = Object.create(null) as Record<K, unknown>;
  try {
    for (const key of keys) out[key] = (value as Record<K, unknown>)[key];
  } catch {
    return null;
  }
  return out;
}

const isCoordinate = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && Math.abs(v) <= MAX_COVERAGE_COORDINATE;
const isDimension = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** Validate and copy a foreground coverage. Never throws. */
export function validateForegroundCoverage(input: unknown): SemanticResult<ForegroundCoverage> {
  const read = readOnce(input, ['x', 'y', 'width', 'height', 'data']);
  if (!read) return refuse('malformed', 'not-an-object');
  const { x, y, width, height, data } = read;
  if (!isCoordinate(x) || !isCoordinate(y)) return refuse('malformed', 'position');
  if (!isDimension(width) || !isDimension(height)) return refuse('malformed', 'dimensions');
  if (!isRasterSelectionSizeWithinBudget(width, height)) return refuse('too-large', 'pixels');
  const kind = typedArrayKind(data);
  if (kind !== 'Uint8Array' && kind !== 'Float32Array') return refuse('malformed', 'data-type');
  const length = typedArrayLengthOf(data);
  if (length !== width * height) return refuse('malformed', 'data-length');

  const out = new Uint8Array(length);
  if (kind === 'Uint8Array') {
    out.set(data as Uint8Array);
  } else {
    const copy = new Float32Array(data as Float32Array);
    if (copy.length !== length) return refuse('malformed', 'data-length');
    for (let i = 0; i < length; i += 1) {
      const v = copy[i]!;
      if (!Number.isFinite(v)) return refuse('no-result', 'nonfinite', MANUAL_REFINEMENT_HINT);
      if (v < 0 || v > 1) return refuse('out-of-range', 'float-outside-0-1');
      out[i] = Math.round(v * 255);
    }
  }
  return accept(Object.freeze({ role: 'foreground' as const, x, y, width, height, data: out }));
}

/** Sum of 8-bit coverage (exact: at most 255 * 2^24 < 2^53). */
export function coverageSum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) sum += data[i]!;
  return sum;
}

export type PlausibilityOptions = Readonly<{ allowImplausible?: boolean }>;

/**
 * The plausibility gate over the analysed frame (`frameArea` pixels, normally the coverage's own area): refuse a
 * foreground whose fractional coverage is strictly above 90 % or strictly below 1 %, unless the caller opts in.
 * Exactly 1 % and exactly 90 % pass. The comparison is in integers and therefore exact.
 */
export function assessPlausibility(
  coverage: Coverage,
  options: PlausibilityOptions = {},
  frameArea?: number
): SemanticResult<Coverage> {
  // Never throws: the coverage and the options are each read once through `readOnce`.
  const opts = readOnce(options, ['allowImplausible']);
  if (!opts) return refuse('malformed', 'options');
  const read = readOnce(coverage, ['width', 'height', 'data']);
  if (!read) return refuse('malformed', 'coverage');
  const { width, height, data } = read;
  if (!isDimension(width) || !isDimension(height) || typedArrayKind(data) !== 'Uint8Array') {
    return refuse('malformed', 'coverage');
  }
  if (typedArrayLengthOf(data) !== width * height) return refuse('malformed', 'coverage');
  if (opts.allowImplausible === true) return accept(coverage);
  const area = frameArea ?? width * height;
  if (!isDimension(area)) return refuse('malformed', 'frame-area');
  const sum = coverageSum(data as Uint8Array) * 100;
  const full = 255 * area;
  if (sum > PLAUSIBLE_MAX_PERCENT * full) return refuse('implausible', 'above-max', MANUAL_REFINEMENT_HINT);
  if (sum < PLAUSIBLE_MIN_PERCENT * full) return refuse('implausible', 'below-min', MANUAL_REFINEMENT_HINT);
  return accept(coverage);
}

export { MAX_RASTER_SELECTION_PIXELS };
