/**
 * PEWORK-158 (ADR 0010): shared types and pinned constants of the Select Background proof of concept.
 *
 * Select Background is derived from ONE accepted foreground (subject) coverage: background = 255 - foreground inside
 * the document rectangle. There is no background model, no pixel or layer mutation, no Sky, no hair solving.
 * Everything here is pure data; nothing in this directory fetches, loads or runs a model.
 */

/** Edge length of the square foreground predictor input and output (U2-Netp candidate, ADR 0010). */
export const PREDICTOR_SIZE = 320;
/** ImageNet per-channel mean, applied after max-pixel normalisation (R, G, B). */
export const IMAGENET_MEAN: readonly [number, number, number] = Object.freeze([0.485, 0.456, 0.406]) as readonly [
  number,
  number,
  number,
];
/** ImageNet per-channel standard deviation (R, G, B). */
export const IMAGENET_STD: readonly [number, number, number] = Object.freeze([0.229, 0.224, 0.225]) as readonly [
  number,
  number,
  number,
];
/**
 * Smallest accepted dynamic range (max - min) of a predictor probability map. Below one 8-bit step the min-max
 * normalisation would only amplify noise, so the map is a `no-result` (constant output).
 */
export const MIN_PROBABILITY_RANGE = 1 / 255;
/**
 * The ticket's failure-rate definition, used as the plausibility gate: a foreground covering more than 90 % or less
 * than 1 % of the analysed frame is `implausible` unless the caller opts in. Expressed as integer percentages so the
 * comparison is exact (`sum * 100` against `percent * 255 * area`).
 */
export const PLAUSIBLE_MIN_PERCENT = 1;
export const PLAUSIBLE_MAX_PERCENT = 90;
/** Default threshold of the explicit, lossy coverage -> binary selection step (coverage >= threshold is selected). */
export const DEFAULT_BINARY_THRESHOLD = 128;

/** Hint shown with every refusal that leaves the user without a mask: never silently pick a bigger model. */
export const MANUAL_REFINEMENT_HINT = 'manual-refinement' as const;

/** A straight (not premultiplied) RGBA raster, row-major, 4 bytes per pixel. */
export type RgbaRaster = Readonly<{ width: number; height: number; data: Uint8Array | Uint8ClampedArray }>;

/**
 * 8-bit coverage positioned in document space. `data[i]` in 0..255 is the fractional coverage of pixel
 * (x + i % width, y + floor(i / width)). Fractional coverage is preserved; nothing here thresholds it.
 */
export type Coverage = Readonly<{ x: number; y: number; width: number; height: number; data: Uint8Array }>;
/** An accepted foreground (subject) coverage. */
export type ForegroundCoverage = Coverage & Readonly<{ role: 'foreground' }>;
/** A background coverage, always exactly the document rectangle (x = y = 0). */
export type BackgroundCoverage = Coverage & Readonly<{ role: 'background' }>;

/** The document rectangle. The origin is always (0, 0); only the size is variable. */
export type DocumentRect = Readonly<{ width: number; height: number }>;

/** Typed refusal codes. Nothing in this directory throws on hostile input; it refuses. */
export type SemanticRefusalCode =
  /** The value does not have the documented shape (wrong type, length, key, dimension). */
  | 'malformed'
  /** The raster or mask is over MAX_RASTER_SELECTION_PIXELS or a dimension cap. */
  | 'too-large'
  /** A coverage value is outside its documented range (Float32 outside [0, 1]). */
  | 'out-of-range'
  /** The predictor output is not `probabilities` (for example raw logits). */
  | 'unsupported-output'
  /** Nonfinite, constant or failed prediction: show manual refinement, never an all-selected background. */
  | 'no-result'
  /** The foreground covers > 90 % or < 1 % of the analysed frame and the caller did not opt in. */
  | 'implausible'
  /** The foreground and document sizes or positions cannot be combined. */
  | 'size-mismatch'
  /** The explicit binary step selected nothing. */
  | 'empty-selection';

export type SemanticRefusal = Readonly<{
  code: SemanticRefusalCode;
  /** One stable, machine-readable detail (for example `nonfinite`, `constant`, `above-max`). */
  detail: string;
  /** Present when the user is left without a mask: the UI shows manual refinement, never a bigger model. */
  hint?: typeof MANUAL_REFINEMENT_HINT;
}>;

export type SemanticResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusal: SemanticRefusal }>;

export const refuse = (
  code: SemanticRefusalCode,
  detail: string,
  hint?: typeof MANUAL_REFINEMENT_HINT
): Readonly<{ ok: false; refusal: SemanticRefusal }> =>
  Object.freeze({
    ok: false as const,
    refusal: Object.freeze(hint ? { code, detail, hint } : { code, detail }),
  });

export const accept = <T>(value: T): Readonly<{ ok: true; value: T }> => Object.freeze({ ok: true as const, value });

/**
 * Candidate model identity: INERT DATA, candidate, not admitted. Nothing reads a URL from it, nothing fetches it, and
 * the sizes are the weights only (not totals with runtime files). Admission (license, training-data review, device
 * checks) is open in ADR 0010; the consent gate (PEWORK-1025) owns any download.
 */
export const U2NETP_CANDIDATE = Object.freeze({
  status: 'candidate-not-admitted' as const,
  family: 'u2netp',
  weightBytes: 4_574_861,
  sha256: '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8',
  purpose: 'Finds the main subject so the editor can select everything around it.',
  inputSize: PREDICTOR_SIZE,
});
