/**
 * PEWORK-158 (ADR 0010): the pinned postprocessing of the 320 x 320 foreground predictor and the inverse mapping
 * from the predictor map back to document space.
 *
 * Predictor output contract (the port's only accepted shape): `{ kind: 'probabilities', width: 320, height: 320,
 * data: Float32Array(320 * 320) }`, row-major in UPRIGHT orientation. U2-Net's first side output `d0` already passed
 * through a sigmoid, so it is a probability map: this module never applies a sigmoid. Steps, in this order:
 *
 *   1. Refuse anything that is not `kind: 'probabilities'` (`unsupported-output`; raw logits are refused, not
 *      squashed), any wrong size (`malformed`), any nonfinite value (`no-result` + manual-refinement hint) and any
 *      value outside [-2^-10, 1 + 2^-10] (`unsupported-output`: not a probability). Values within that slack (fp16 or
 *      WebGL backends round a sigmoid output a hair past 0 or 1) are clamped into [0, 1] first.
 *   2. Min-max normalise: `p' = (p - min) / (max - min)` (U2-Net's `normPRED`). If `max - min < 1/255` the map is
 *      constant: `no-result` + hint, never an all-selected background.
 *   3. Inverse mapping: every stored document pixel of the analysis crop goes to its upright pixel (exact inverse of the
 *      EXIF transform, geometry.ts), whose centre samples the 320 x 320 map bilinearly with the pinned half-pixel,
 *      align-corners-false convention (`sourceCoordinate(u, 320, uprightSize)`), clamped at the edges.
 *   4. Quantise: coverage = `Math.round(p' * 255)` (round half up). Fractional coverage is kept; nothing thresholds.
 *   5. Plausibility: refuse > 90 % or < 1 % fractional coverage of the analysed crop (`implausible` + hint) unless the
 *      caller opts in.
 *
 * Pixels outside the analysis crop are not covered by the result (the coverage is positioned at the crop); Select
 * Background therefore treats them as background (ADR 0010, decision D4).
 */
import {
  assessPlausibility,
  readOnce,
  typedArrayKind,
  typedArrayLengthOf,
  type PlausibilityOptions,
} from './foreground.ts';
import { sampleBilinear, sourceCoordinate, storedToUpright, uprightSize, type AnalysisRegion } from './geometry.ts';
import {
  MANUAL_REFINEMENT_HINT,
  MIN_PROBABILITY_RANGE,
  PREDICTOR_SIZE,
  accept,
  refuse,
  type ForegroundCoverage,
  type SemanticResult,
} from './types.ts';

/**
 * Rounding slack accepted around [0, 1] before clamping: one fp16 step above 1 (the next fp16 value after 1 is
 * 1 + 2^-10), so a half-precision or WebGL backend that rounds a sigmoid output past 1 is not refused.
 */
export const PROBABILITY_SLACK = 2 ** -10;

/** The only output shape the foreground predictor port may return. */
export type PredictorOutput = Readonly<{
  kind: 'probabilities';
  width: typeof PREDICTOR_SIZE;
  height: typeof PREDICTOR_SIZE;
  data: Float32Array;
}>;

/** Steps 1 and 2: validate a predictor output and return the min-max normalised map (float64, upright). */
export function normalisePredictorOutput(output: unknown): SemanticResult<Float64Array> {
  const read = readOnce(output, ['kind', 'width', 'height', 'data']);
  if (!read) return refuse('malformed', 'predictor-output');
  const { kind, width, height, data } = read;
  if (kind !== 'probabilities') return refuse('unsupported-output', kind === 'logits' ? 'logits' : 'kind');
  if (width !== PREDICTOR_SIZE || height !== PREDICTOR_SIZE) return refuse('malformed', 'predictor-dimensions');
  const area = PREDICTOR_SIZE * PREDICTOR_SIZE;
  if (typedArrayKind(data) !== 'Float32Array' || typedArrayLengthOf(data) !== area) {
    return refuse('malformed', 'predictor-data');
  }
  const map = new Float64Array(area);
  map.set(data as Float32Array);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < area; i += 1) {
    const v = map[i]!;
    if (!Number.isFinite(v)) return refuse('no-result', 'nonfinite', MANUAL_REFINEMENT_HINT);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (min < -PROBABILITY_SLACK || max > 1 + PROBABILITY_SLACK) return refuse('unsupported-output', 'not-probabilities');
  if (min < 0 || max > 1) {
    for (let i = 0; i < area; i += 1) map[i] = Math.min(1, Math.max(0, map[i]!));
    min = Math.max(0, min);
    max = Math.min(1, max);
  }
  const range = max - min;
  if (range < MIN_PROBABILITY_RANGE) return refuse('no-result', 'constant', MANUAL_REFINEMENT_HINT);
  for (let i = 0; i < area; i += 1) map[i] = (map[i]! - min) / range;
  return accept(map);
}

/**
 * Steps 3 and 4: map a normalised upright `size x size` map back onto the stored analysis crop. Not a boundary function:
 * `map` and `region` must already be validated (`normalisePredictorOutput`, `validateAnalysisRegion`).
 */
export function mapToDocument(
  map: ArrayLike<number>,
  region: AnalysisRegion,
  size: number = PREDICTOR_SIZE
): ForegroundCoverage {
  const { x, y, width: w, height: h, orientation } = region;
  const [uw, uh] = uprightSize(w, h, orientation);
  const data = new Uint8Array(w * h);
  for (let sy = 0; sy < h; sy += 1) {
    for (let sx = 0; sx < w; sx += 1) {
      const [ux, uy] = storedToUpright(sx, sy, w, h, orientation);
      const p = sampleBilinear(map, size, size, sourceCoordinate(ux, size, uw), sourceCoordinate(uy, size, uh));
      data[sy * w + sx] = Math.round(p * 255);
    }
  }
  return Object.freeze({ role: 'foreground' as const, x, y, width: w, height: h, data });
}

/** Steps 1 to 5: an accepted foreground coverage in document space, or a typed refusal. Never throws. */
export function foregroundFromPrediction(
  output: unknown,
  region: AnalysisRegion,
  options: PlausibilityOptions = {}
): SemanticResult<ForegroundCoverage> {
  const normalised = normalisePredictorOutput(output);
  if (!normalised.ok) return normalised;
  const foreground = mapToDocument(normalised.value, region);
  const plausible = assessPlausibility(foreground, options);
  return plausible.ok ? accept(foreground) : plausible;
}
