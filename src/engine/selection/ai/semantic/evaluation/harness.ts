/**
 * PEWORK-158 (ADR 0010): the held-out selection-evaluation harness. Pure: fixtures and a prediction function in, a
 * frozen report out. No model, no file, no network.
 *
 * Per case: the prediction (an accepted, document-sized foreground coverage at the origin, or a refusal) goes through the same Select Background
 * inversion the feature uses; the background is compared with the annotated background (255 - truth foreground).
 * A case FAILS when the prediction is refused or its foreground covers > 90 % or < 1 % of the frame (the ticket's
 * failure-rate definition, `assessPlausibility`). A failed case scores the worst value of every metric (IoU 0,
 * boundary F 0, alpha error 1), so a predictor cannot improve its means by failing hard cases.
 *
 * Every report says `claim: 'none'`: over synthetic fixtures nothing follows about real-photo quality.
 */
import { selectBackground } from '../background.ts';
import { assessPlausibility } from '../foreground.ts';
import type { ForegroundCoverage, SemanticResult } from '../types.ts';
import { boundaryFScore, meanAbsoluteAlphaError, regionIoU } from './metrics.ts';
import {
  EVALUATION_CATEGORIES,
  type EvaluationCategory,
  type FixtureSplit,
  type SyntheticFixture,
} from './synthetic-fixtures.ts';
import { EVALUATION_THRESHOLDS, type EvaluationThresholds } from './thresholds.ts';

export type CaseResult = Readonly<{
  id: string;
  category: EvaluationCategory;
  failed: boolean;
  failure: string | null;
  iou: number;
  boundaryF: number;
  alphaError: number;
}>;

export type AggregateResult = Readonly<{
  count: number;
  meanIoU: number;
  meanBoundaryF: number;
  meanAlphaError: number;
  failureRate: number;
  pass: boolean;
}>;

export type EvaluationReport = Readonly<{
  synthetic: true;
  claim: 'none';
  split: FixtureSplit;
  thresholds: EvaluationThresholds;
  cases: readonly CaseResult[];
  categories: Readonly<Partial<Record<EvaluationCategory, AggregateResult>>>;
  overall: AggregateResult;
  pass: boolean;
}>;

export type PredictFn = (fixture: SyntheticFixture) => SemanticResult<ForegroundCoverage>;

function evaluateCase(fixture: SyntheticFixture, predict: PredictFn, t: EvaluationThresholds): CaseResult {
  const worst = (failure: string): CaseResult =>
    Object.freeze({
      id: fixture.id,
      category: fixture.category,
      failed: true,
      failure,
      iou: 0,
      boundaryF: 0,
      alphaError: 1,
    });
  const doc = { width: fixture.width, height: fixture.height };
  const prediction = predict(fixture);
  if (!prediction.ok) return worst(`${prediction.refusal.code}:${prediction.refusal.detail}`);
  // Predictions must be document-sized at the origin, so the plausibility sum and the frame are the same pixels.
  const { x, y, width, height } = prediction.value;
  if (x !== 0 || y !== 0 || width !== fixture.width || height !== fixture.height)
    return worst('size-mismatch:prediction');
  const plausible = assessPlausibility(prediction.value, {}, fixture.width * fixture.height);
  if (!plausible.ok) return worst(`${plausible.refusal.code}:${plausible.refusal.detail}`);
  const background = selectBackground(prediction.value, doc);
  if (!background.ok) return worst(`${background.refusal.code}:${background.refusal.detail}`);
  const truth = selectBackground(
    { x: 0, y: 0, width: fixture.width, height: fixture.height, data: fixture.truthForeground },
    doc
  );
  if (!truth.ok) return worst('truth-invalid');
  const p = background.value.data;
  const q = truth.value.data;
  return Object.freeze({
    id: fixture.id,
    category: fixture.category,
    failed: false,
    failure: null,
    iou: regionIoU(p, q, t.binaryThreshold),
    boundaryF: boundaryFScore(p, q, fixture.width, fixture.height, t.binaryThreshold, t.boundaryBandPx),
    alphaError: meanAbsoluteAlphaError(p, q),
  });
}

function aggregate(cases: readonly CaseResult[], t: EvaluationThresholds): AggregateResult {
  const n = cases.length;
  const mean = (pick: (c: CaseResult) => number) => (n === 0 ? 0 : cases.reduce((s, c) => s + pick(c), 0) / n);
  const meanIoU = mean((c) => c.iou);
  const meanBoundaryF = mean((c) => c.boundaryF);
  const meanAlphaError = mean((c) => c.alphaError);
  const failureRate = n === 0 ? 0 : cases.filter((c) => c.failed).length / n;
  const pass =
    n > 0 &&
    meanIoU >= t.minMeanIoU &&
    meanBoundaryF >= t.minMeanBoundaryF &&
    meanAlphaError <= t.maxMeanAbsoluteAlphaError &&
    failureRate <= t.maxFailureRate;
  return Object.freeze({ count: n, meanIoU, meanBoundaryF, meanAlphaError, failureRate, pass });
}

/** Evaluate `predict` on one split (held-out by default). The report passes only if every category passes. */
export function evaluateSelection(
  fixtures: readonly SyntheticFixture[],
  predict: PredictFn,
  split: FixtureSplit = 'held-out',
  thresholds: EvaluationThresholds = EVALUATION_THRESHOLDS
): EvaluationReport {
  const cases = fixtures.filter((f) => f.split === split).map((f) => evaluateCase(f, predict, thresholds));
  const categories: Partial<Record<EvaluationCategory, AggregateResult>> = {};
  for (const category of EVALUATION_CATEGORIES) {
    const inCategory = cases.filter((c) => c.category === category);
    if (inCategory.length > 0) categories[category] = aggregate(inCategory, thresholds);
  }
  const overall = aggregate(cases, thresholds);
  const pass = overall.pass && Object.values(categories).every((c) => c.pass);
  return Object.freeze({
    synthetic: true as const,
    claim: 'none' as const,
    split,
    thresholds,
    cases: Object.freeze(cases),
    categories: Object.freeze(categories),
    overall,
    pass,
  });
}
