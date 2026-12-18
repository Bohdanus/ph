/**
 * PEWORK-158 (ADR 0010): frozen selection-evaluation metrics on hand-computed masks, and the held-out harness over
 * SYNTHETIC fixtures. Nothing here says anything about real-photo quality.
 */
import { describe, expect, it } from 'vitest';
import { evaluateSelection, type PredictFn } from '../evaluation/harness.ts';
import {
  boundaryFScore,
  boundaryPixels,
  coverageFraction,
  meanAbsoluteAlphaError,
  regionIoU,
} from '../evaluation/metrics.ts';
import { EVALUATION_CATEGORIES, syntheticFixtures } from '../evaluation/synthetic-fixtures.ts';
import { EVALUATION_THRESHOLDS } from '../evaluation/thresholds.ts';
import { validateForegroundCoverage } from '../foreground.ts';
import { refuse } from '../types.ts';

/** Build a w x h mask from a predicate on (x, y): 255 inside, 0 outside. */
const mask = (w: number, h: number, inside: (x: number, y: number) => boolean) => {
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) m[y * w + x] = inside(x, y) ? 255 : 0;
  return m;
};
const block = (x0: number, y0: number, x1: number, y1: number) => (x: number, y: number) =>
  x >= x0 && x <= x1 && y >= y0 && y <= y1;

describe('frozen thresholds', () => {
  it('pins every number (an edit must be a reviewed ADR 0010 change)', () => {
    expect(EVALUATION_THRESHOLDS).toEqual({
      binaryThreshold: 128,
      boundaryBandPx: 2,
      minMeanIoU: 0.9,
      minMeanBoundaryF: 0.75,
      maxMeanAbsoluteAlphaError: 0.05,
      maxFailureRate: 0.05,
    });
    expect(Object.isFrozen(EVALUATION_THRESHOLDS)).toBe(true);
  });
});

describe('region IoU (hand-computed)', () => {
  it('two 4 x 2 columns overlapping in one column: 4 / 12 = 1/3', () => {
    const truth = mask(4, 4, (x) => x <= 1);
    const pred = mask(4, 4, (x) => x === 1 || x === 2);
    expect(regionIoU(pred, truth, 128)).toBe(1 / 3);
  });

  it('binarises at >= threshold: 127 is out, 128 is in', () => {
    expect(regionIoU(new Uint8Array([128, 127]), new Uint8Array([255, 0]), 128)).toBe(1);
    expect(regionIoU(new Uint8Array([127, 127]), new Uint8Array([255, 0]), 128)).toBe(0);
  });

  it('two empty masks agree perfectly (IoU 1); one empty against non-empty is 0', () => {
    expect(regionIoU(new Uint8Array(4), new Uint8Array(4), 128)).toBe(1);
    expect(regionIoU(new Uint8Array(4), new Uint8Array([0, 0, 0, 200]), 128)).toBe(0);
  });
});

describe('boundary F-score within a band (hand-computed)', () => {
  it('boundary pixels: a 4 x 4 block in 6 x 6 has the 12-pixel ring, the image border is not a boundary', () => {
    const ring = boundaryPixels(
      mask(6, 6, block(1, 1, 4, 4)).map((v) => (v ? 1 : 0)),
      6,
      6
    );
    expect(ring).toHaveLength(12);
    expect(ring).not.toContain(2 * 6 + 2);
    expect(boundaryPixels(new Uint8Array(9).fill(1), 3, 3)).toEqual([]);
  });

  it('2 x 2 block shifted by one column: F = 0.5 at band 0, 1 at band 1', () => {
    const truth = mask(6, 6, block(2, 2, 3, 3));
    const pred = mask(6, 6, block(3, 2, 4, 3));
    expect(boundaryFScore(pred, truth, 6, 6, 128, 0)).toBe(0.5);
    expect(boundaryFScore(pred, truth, 6, 6, 128, 1)).toBe(1);
  });

  it('3 x 3 inside a 4 x 4 at band 0: P = 5/8, R = 5/12, F = 0.5', () => {
    const truth = mask(6, 6, block(1, 1, 4, 4));
    const pred = mask(6, 6, block(1, 1, 3, 3));
    expect(boundaryFScore(pred, truth, 6, 6, 128, 0)).toBeCloseTo(0.5, 12);
  });

  it('both boundaries empty -> 1; exactly one empty -> 0', () => {
    const full = new Uint8Array(36).fill(255);
    expect(boundaryFScore(full, full, 6, 6, 128, 2)).toBe(1);
    expect(boundaryFScore(full, mask(6, 6, block(1, 1, 2, 2)), 6, 6, 128, 2)).toBe(0);
  });
});

describe('mean absolute alpha error and coverage fraction (hand-computed)', () => {
  it('(0 + 255 + 10 + 0) / (255 * 4) = 265 / 1020', () => {
    expect(meanAbsoluteAlphaError(new Uint8Array([0, 255, 100, 50]), new Uint8Array([0, 0, 110, 50]))).toBe(265 / 1020);
  });

  it('coverage fraction uses fractional coverage: (255 + 51) / (255 * 2) = 0.6', () => {
    expect(coverageFraction(new Uint8Array([255, 51]))).toBeCloseTo(0.6, 12);
  });
});

describe('synthetic fixtures (clearly synthetic, frozen split)', () => {
  const fixtures = syntheticFixtures();

  it('are all marked synthetic, deterministic, with soft annotated edges', () => {
    expect(fixtures.every((f) => f.synthetic === true && f.id.startsWith('synthetic-'))).toBe(true);
    const again = syntheticFixtures();
    fixtures.forEach((f, i) =>
      expect(Buffer.from(f.truthForeground).equals(Buffer.from(again[i]!.truthForeground))).toBe(true)
    );
    for (const f of fixtures) expect(f.truthForeground.some((v) => v > 0 && v < 255)).toBe(true);
  });

  it('cover every category with 2 tuning + 2 held-out fixtures; the splits are disjoint', () => {
    for (const category of EVALUATION_CATEGORIES) {
      const inCategory = fixtures.filter((f) => f.category === category);
      expect(inCategory.filter((f) => f.split === 'tuning')).toHaveLength(2);
      expect(inCategory.filter((f) => f.split === 'held-out')).toHaveLength(2);
    }
    const tuning = new Set(fixtures.filter((f) => f.split === 'tuning').map((f) => f.id));
    expect(fixtures.filter((f) => f.split === 'held-out').some((f) => tuning.has(f.id))).toBe(false);
  });

  it('no held-out truth or image buffer equals any tuning buffer (content, not just ids)', () => {
    const key = (b: Uint8Array) => Buffer.from(b).toString('base64');
    const tuningTruth = new Set(fixtures.filter((f) => f.split === 'tuning').map((f) => key(f.truthForeground)));
    const tuningRgba = new Set(fixtures.filter((f) => f.split === 'tuning').map((f) => key(f.rgba)));
    for (const f of fixtures.filter((x) => x.split === 'held-out')) {
      expect(tuningTruth.has(key(f.truthForeground))).toBe(false);
      expect(tuningRgba.has(key(f.rgba))).toBe(false);
    }
    // And every fixture is distinct from every other one.
    expect(new Set(fixtures.map((f) => key(f.truthForeground))).size).toBe(fixtures.length);
  });

  it('every truth mask is itself plausible (between 1 % and 90 % of the frame)', () => {
    for (const f of fixtures) {
      const c = coverageFraction(f.truthForeground);
      expect(c).toBeGreaterThanOrEqual(0.01);
      expect(c).toBeLessThanOrEqual(0.9);
    }
  });
});

describe('held-out harness', () => {
  const fixtures = syntheticFixtures();
  const asForeground = (data: Uint8Array, w: number, h: number) =>
    validateForegroundCoverage({ x: 0, y: 0, width: w, height: h, data });
  const truthPredictor: PredictFn = (f) => asForeground(f.truthForeground, f.width, f.height);

  it('an oracle predictor scores IoU 1, F 1, error 0, failure 0 on every held-out category, and still claims nothing', () => {
    const report = evaluateSelection(fixtures, truthPredictor);
    expect(report.synthetic).toBe(true);
    expect(report.claim).toBe('none');
    expect(report.split).toBe('held-out');
    expect(report.cases).toHaveLength(10);
    expect(report.cases.every((c) => fixtures.find((f) => f.id === c.id)!.split === 'held-out')).toBe(true);
    expect(report.overall).toEqual({
      count: 10,
      meanIoU: 1,
      meanBoundaryF: 1,
      meanAlphaError: 0,
      failureRate: 0,
      pass: true,
    });
    expect(Object.keys(report.categories)).toEqual([...EVALUATION_CATEGORIES]);
    expect(report.pass).toBe(true);
  });

  it('a refused or implausible prediction is a failure scored at the worst value of every metric', () => {
    const report = evaluateSelection(fixtures, (f) =>
      f.category === 'low-contrast'
        ? refuse('no-result', 'constant', 'manual-refinement')
        : f.category === 'group'
          ? asForeground(new Uint8Array(f.width * f.height).fill(255), f.width, f.height)
          : truthPredictor(f)
    );
    expect(report.categories['low-contrast']).toEqual({
      count: 2,
      meanIoU: 0,
      meanBoundaryF: 0,
      meanAlphaError: 1,
      failureRate: 1,
      pass: false,
    });
    expect(report.categories.group!.failureRate).toBe(1);
    expect(report.cases.find((c) => c.category === 'group')!.failure).toBe('implausible:above-max');
    expect(report.categories.portrait!.pass).toBe(true);
    expect(report.overall.failureRate).toBe(0.4);
    expect(report.pass).toBe(false);
  });

  it('a prediction that is not document-sized at the origin is a failure (the plausibility frame must match)', () => {
    const report = evaluateSelection(fixtures, (f) =>
      validateForegroundCoverage({
        x: 1,
        y: 0,
        width: f.width - 1,
        height: f.height,
        data: new Uint8Array((f.width - 1) * f.height).fill(128),
      })
    );
    expect(report.cases.every((c) => c.failed && c.failure === 'size-mismatch:prediction')).toBe(true);
  });

  it('per-case metrics equal the metric functions applied to the inverted masks (a shifted predictor)', () => {
    const shift: PredictFn = (f) => {
      const out = new Uint8Array(f.width * f.height);
      for (let y = 0; y < f.height; y += 1)
        for (let x = 3; x < f.width; x += 1) out[y * f.width + x] = f.truthForeground[y * f.width + x - 3]!;
      return asForeground(out, f.width, f.height);
    };
    const report = evaluateSelection(fixtures, shift, 'tuning');
    expect(report.split).toBe('tuning');
    for (const c of report.cases) {
      const f = fixtures.find((x) => x.id === c.id)!;
      const p = shift(f);
      if (!p.ok) throw new Error('shift');
      const pb = p.value.data.map((v) => 255 - v);
      const tb = f.truthForeground.map((v) => 255 - v);
      expect(c.iou).toBe(regionIoU(pb, tb, 128));
      expect(c.boundaryF).toBe(boundaryFScore(pb, tb, f.width, f.height, 128, 2));
      expect(c.alphaError).toBe(meanAbsoluteAlphaError(pb, tb));
      expect(c.iou).toBeLessThan(1);
    }
  });
});
