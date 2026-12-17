/**
 * PEWORK-158 (ADR 0010): FROZEN selection-evaluation thresholds. Changing any value is a reviewed decision recorded in
 * ADR 0010 (the test `semantic-evaluation.test.ts` pins every number, so an edit is visible in review).
 *
 * These gate a held-out run of the harness. Over the SYNTHETIC fixtures in this directory a pass proves only that the
 * plumbing and the metrics work; no quality claim about any real model follows from it.
 */
export const EVALUATION_THRESHOLDS = Object.freeze({
  /** Coverage >= this is "selected" for region IoU and boundary F (the same threshold Apply uses). */
  binaryThreshold: 128,
  /** Boundary F tolerance: a boundary pixel matches if one of the other mask's boundary pixels is within this
   * Chebyshev distance (pixels, document space). */
  boundaryBandPx: 2,
  /** Minimum mean region IoU of the background selection, per category and overall. */
  minMeanIoU: 0.9,
  /** Minimum mean boundary F-score within `boundaryBandPx`, per category and overall. */
  minMeanBoundaryF: 0.75,
  /** Maximum mean absolute alpha error (coverage / 255), per category and overall. */
  maxMeanAbsoluteAlphaError: 0.05,
  /** Maximum failure rate: refused (no-result), or foreground > 90 % or < 1 % of the frame. */
  maxFailureRate: 0.05,
});

export type EvaluationThresholds = typeof EVALUATION_THRESHOLDS;
