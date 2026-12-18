import { describe, expect, it } from 'vitest';
import type { Point } from '../../../../../contexts/general-types.ts';
import { decodeRasterSelectionMask, isRasterSelectionPixelSelected } from '../../../../../util/selection-mask.ts';
import { isAmbiguousPair, selectFaceCandidates } from '../policy.ts';
import { polygonCoverageFloat, quantizeCoverage, rasterizeCoverage, thresholdCoverage } from '../rasterize.ts';
import type { Box, CoverageMask, FaceRefusal, ValidatedFace } from '../types.ts';
import { ellipsePoints } from './face-fixtures.ts';

/** A hand-made validated face for policy-only cases (the policy reads only these fields). */
function face(index: number, bounds: Box, confidence = 0.9, extra: Partial<ValidatedFace> = {}): ValidatedFace {
  return {
    index,
    oval: [],
    confidence,
    detectorBox: bounds,
    ovalBounds: bounds,
    rasterMinSide: Math.min(bounds.width, bounds.height),
    visibleFraction: 1,
    ...extra,
  };
}

const BIG: Box = { x: 0, y: 0, width: 50, height: 50 };
const TINY: Box = { x: 0, y: 0, width: 5, height: 5 };
const unusable = (faceIndex: number): FaceRefusal => ({ code: 'self-intersecting-oval', faceIndex, detail: '' });

describe('candidate policy: rule precedence and thresholds', () => {
  it('records the FIRST matching rule when a face breaks several: tiny, then off-image, then low-confidence', () => {
    const cases: [string, ValidatedFace, string][] = [
      ['tiny + low confidence', face(0, TINY, 0.1), 'tiny'],
      ['tiny + off-image', face(0, TINY, 0.9, { visibleFraction: 0.2 }), 'tiny'],
      ['off-image + low confidence', face(0, BIG, 0.1, { visibleFraction: 0.2 }), 'off-image'],
      ['all three', face(0, TINY, 0.1, { visibleFraction: 0.2 }), 'tiny'],
    ];
    for (const [label, candidate, reason] of cases) {
      expect(selectFaceCandidates([candidate], 100, 100), label).toMatchObject({
        kind: 'manual',
        reason,
        excluded: [{ faceIndex: 0, reason }],
      });
    }
  });

  it('treats a visible fraction just under one half as off-image and exactly one half as usable', () => {
    expect(selectFaceCandidates([face(0, BIG, 0.9, { visibleFraction: 0.4999 })], 100, 100)).toMatchObject({
      kind: 'manual',
      reason: 'off-image',
    });
    expect(selectFaceCandidates([face(0, BIG, 0.9, { visibleFraction: 0.5 })], 100, 100).kind).toBe('preview');
    expect(selectFaceCandidates([face(0, BIG, 0.9, { visibleFraction: 0.45 })], 100, 100)).toMatchObject({
      reason: 'off-image',
    });
  });

  it('breaks a tie of exclusion counts in the documented order, pair by pair', () => {
    const low = face(0, BIG, 0.1);
    const off = face(1, BIG, 0.9, { visibleFraction: 0.2 });
    const tiny = face(3, TINY, 0.9);
    const outline = [unusable(2)];
    expect(selectFaceCandidates([low, off], 100, 100)).toMatchObject({ reason: 'low-confidence' });
    expect(selectFaceCandidates([off], 100, 100, outline)).toMatchObject({ reason: 'off-image' });
    expect(selectFaceCandidates([low], 100, 100, outline)).toMatchObject({ reason: 'low-confidence' });
    expect(selectFaceCandidates([tiny], 100, 100, outline)).toMatchObject({ reason: 'unusable-outline' });
    expect(selectFaceCandidates([off, tiny], 100, 100)).toMatchObject({ reason: 'off-image' });
    expect(selectFaceCandidates([low, off, tiny], 100, 100, outline)).toMatchObject({ reason: 'low-confidence' });
  });

  it('judges ambiguity on the document-space OVAL bounds, never on the detector box', () => {
    const far = { x: 500, y: 500, width: 50, height: 50 };
    const overlappingOvals = [
      face(0, BIG, 0.9, { detectorBox: BIG }),
      face(1, { x: 5, y: 0, width: 50, height: 50 }, 0.9, { detectorBox: far }),
    ];
    expect(selectFaceCandidates(overlappingOvals, 100, 100)).toMatchObject({ kind: 'manual', reason: 'ambiguous' });
    const apartOvals = [
      face(0, BIG, 0.9, { detectorBox: BIG }),
      face(1, { x: 60, y: 0, width: 50, height: 50 }, 0.9, { detectorBox: BIG }),
    ];
    expect(selectFaceCandidates(apartOvals, 100, 100).kind).toBe('pick');
    expect(isAmbiguousPair(apartOvals[0]!, apartOvals[1]!)).toBe(false);
  });

  it('does not let an already-excluded face make a good neighbour ambiguous', () => {
    const good = face(0, BIG, 0.9);
    const lowButOverlapping = face(1, { x: 5, y: 0, width: 50, height: 50 }, 0.1);
    const tinyButOverlapping = face(2, { x: 0, y: 0, width: 5, height: 5 }, 0.9);
    expect(selectFaceCandidates([good, lowButOverlapping, tinyButOverlapping], 100, 100)).toMatchObject({
      kind: 'preview',
      face: { index: 0 },
      excluded: [
        { faceIndex: 1, reason: 'low-confidence' },
        { faceIndex: 2, reason: 'tiny' },
      ],
    });
  });

  it('offers faces that sit apart in both axes (a diagonal pair is not ambiguous), in confidence order', () => {
    const a = face(0, BIG, 0.8);
    const b = face(1, { x: 200, y: 200, width: 50, height: 50 }, 0.9);
    const outcome = selectFaceCandidates([a, b], 300, 300);
    expect(outcome.kind).toBe('pick');
    expect(outcome.kind === 'pick' && outcome.faces.map((entry) => entry.index)).toEqual([1, 0]);
  });
});

describe('candidate policy: outcomes carry closed key lists', () => {
  it('returns exactly kind plus the documented fields for preview, pick and manual (no face data beyond the faces)', () => {
    const one = face(0, BIG);
    const two = face(1, { x: 200, y: 200, width: 50, height: 50 });
    expect(Object.keys(selectFaceCandidates([one], 300, 300)).sort()).toEqual(['excluded', 'face', 'kind']);
    expect(Object.keys(selectFaceCandidates([one, two], 300, 300)).sort()).toEqual(['excluded', 'faces', 'kind']);
    expect(Object.keys(selectFaceCandidates([], 300, 300)).sort()).toEqual([
      'excluded',
      'kind',
      'manualAlternative',
      'reason',
    ]);
    const outcome = selectFaceCandidates([one, face(2, TINY)], 300, 300);
    expect(outcome.excluded.map((entry) => Object.keys(entry).sort())).toEqual([['faceIndex', 'reason']]);
  });
});

const rect = (x0: number, y0: number, x1: number, y1: number): Point[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function full8(mask: CoverageMask | null, width: number, height: number): number[] {
  const out = Array.from({ length: width * height }, () => 0);
  if (!mask) return out;
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) out[(mask.y + y) * width + mask.x + x] = mask.coverage[y * mask.width + x]!;
  }
  return out;
}

describe('oval rasterizer and threshold: edges the existing tests do not reach', () => {
  it('keeps the alpha plane aligned for a mask that does not start on row 0 (alpha varies by row)', () => {
    const polygon = rect(0.5, 1.5, 3.5, 5.5);
    const alpha = new Uint8Array(5 * 7).fill(255);
    for (let x = 0; x < 5; x += 1) alpha[3 * 5 + x] = 0; // row 3 is transparent
    const plain = full8(rasterizeCoverage(polygon, 5, 7, null), 5, 7);
    const withAlpha = full8(rasterizeCoverage(polygon, 5, 7, { width: 5, height: 7, data: alpha }), 5, 7);
    for (let i = 0; i < 35; i += 1) expect(withAlpha[i], `pixel ${i}`).toBe(alpha[i] === 0 ? 0 : plain[i]);
    expect(plain.slice(3 * 5, 4 * 5).some((value) => value > 0)).toBe(true); // the row really was covered
  });

  it('refuses an alpha plane whose sizes or byte length disagree with the document, even when only one does', () => {
    const polygon = rect(0.5, 0.5, 3.5, 3.5);
    // 2 x 8 has the same byte count as 4 x 4 but a different stride.
    expect(rasterizeCoverage(polygon, 4, 4, { width: 2, height: 8, data: new Uint8Array(16).fill(255) })).toBeNull();
    // The right sizes with too few bytes would read undefined as opaque.
    expect(rasterizeCoverage(polygon, 4, 4, { width: 4, height: 4, data: new Uint8Array(8).fill(255) })).toBeNull();
    expect(rasterizeCoverage(polygon, 4, 4, { width: 4, height: 4, data: new Uint8Array(32).fill(255) })).toBeNull();
    expect(
      rasterizeCoverage(polygon, 4, 4, { width: 4, height: 4, data: new Uint8Array(16).fill(255) })
    ).not.toBeNull();
  });

  it('quantizes to 8 bits with clamping: 0 stays 0, 1 is 255, 0.5 rounds to 128, out-of-range values clamp', () => {
    expect([-0.2, 0, 1 / 255, 0.5, 1, 1.2].map(quantizeCoverage)).toEqual([0, 0, 1, 128, 255, 255]);
  });

  it('positions a thresholded mask by the first selected row and column, not by the mask origin', () => {
    const mask: CoverageMask = {
      x: 10,
      y: 20,
      width: 3,
      height: 4,
      coverage: Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 200]),
    };
    const selection = thresholdCoverage(mask)!;
    expect(selection).toMatchObject({ x: 11, y: 22, width: 2, height: 2 });
    const raster = { width: selection.width, height: selection.height, data: selection.data };
    const packed = decodeRasterSelectionMask(raster)!;
    const bits = [0, 1].flatMap((y) => [0, 1].map((x) => isRasterSelectionPixelSelected(raster, packed, x, y)));
    expect(bits).toEqual([true, false, false, true]);
  });

  it('covers a pixel-aligned rectangle with exactly 255 and its surroundings with exactly 0', () => {
    const mask = rasterizeCoverage(rect(1, 1, 3, 3), 4, 4, null)!;
    expect([mask.x, mask.y, mask.width, mask.height]).toEqual([1, 1, 2, 2]);
    expect([...mask.coverage]).toEqual([255, 255, 255, 255]);
    const float = polygonCoverageFloat(rect(1, 1, 3, 3), 4, 4)!;
    expect([...float.coverage]).toEqual([1, 1, 1, 1]);
  });

  it('covers a document-sized mask fully when the polygon contains the whole document', () => {
    const mask = rasterizeCoverage(rect(-10, -10, 20, 20), 5, 4, null)!;
    expect([mask.x, mask.y, mask.width, mask.height]).toEqual([0, 0, 5, 4]);
    expect(new Set(mask.coverage)).toEqual(new Set([255]));
  });

  it('returns null, without throwing, for ovals outside, only touching, or without area, and for infinite points', () => {
    expect(rasterizeCoverage(rect(10, 10, 12, 12), 5, 5, null)).toBeNull(); // right/below
    expect(rasterizeCoverage(rect(-5, -5, -1, -1), 5, 5, null)).toBeNull(); // left/above
    expect(rasterizeCoverage(rect(5, 0, 7, 3), 5, 5, null)).toBeNull(); // touches the right edge only
    expect(
      rasterizeCoverage(
        [
          { x: 0, y: 0 },
          { x: 2, y: 2 },
          { x: 4, y: 4 },
        ],
        5,
        5,
        null
      )
    ).toBeNull(); // collinear
    expect(
      rasterizeCoverage(
        [
          { x: 2, y: 2 },
          { x: 2, y: 2 },
          { x: 2, y: 2 },
        ],
        5,
        5,
        null
      )
    ).toBeNull(); // a point
    const infinite = [
      { x: 0, y: 0 },
      { x: Infinity, y: 0 },
      { x: 0, y: 4 },
    ];
    expect(rasterizeCoverage(infinite, 5, 5, null)).toBeNull();
    expect(polygonCoverageFloat(infinite, 5, 5)).toBeNull();
  });

  it('conserves area: the fractional coverage of an oval inside the document sums to its polygon area', () => {
    const oval = ellipsePoints({ cx: 10.3, cy: 9.7, rx: 6.2, ry: 8.1 });
    let twice = 0;
    oval.forEach((p, i) => {
      const q = oval[(i + 1) % oval.length]!;
      twice += p.x * q.y - q.x * p.y;
    });
    const float = polygonCoverageFloat(oval, 24, 24)!;
    const sum = float.coverage.reduce((total, value) => total + value, 0);
    expect(sum).toBeCloseTo(Math.abs(twice) / 2, 9);
    expect(Math.max(...float.coverage)).toBeLessThanOrEqual(1);
  });

  it('rasterizes a self-intersecting polygon without throwing and without exceeding 255 (never reached after validation)', () => {
    const bowTie = [
      { x: 0, y: 0 },
      { x: 4, y: 4 },
      { x: 4, y: 0 },
      { x: 0, y: 4 },
    ];
    const mask = rasterizeCoverage(bowTie, 4, 4, null);
    expect(mask).not.toBeNull();
    expect(Math.max(...mask!.coverage)).toBeLessThanOrEqual(255);
  });
});
