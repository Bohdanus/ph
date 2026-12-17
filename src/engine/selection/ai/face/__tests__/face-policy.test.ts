import { describe, expect, it } from 'vitest';
import { compareCandidates, isAmbiguousPair, selectFaceCandidates, tinyLimit } from '../policy.ts';
import { validateDetectorOutput, type ValidatedDetectorOutput } from '../validate.ts';
import { AMBIGUOUS_IOU, MANUAL_ALTERNATIVE, type Box, type ValidatedFace } from '../types.ts';
import { FACE_OVAL_INDICES } from '../face-oval.ts';
import { identityTransform, SCENES, syntheticFace } from './face-fixtures.ts';

function validated(raw: unknown[], size = 100): ValidatedDetectorOutput {
  const result = validateDetectorOutput(raw, identityTransform(size, size));
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return result.value;
}

const outcome = (raw: unknown[], size = 100) => {
  const { faces, unusable } = validated(raw, size);
  return selectFaceCandidates(faces, size, size, unusable);
};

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

describe('candidate policy outcomes', () => {
  it('one face previews; none, tiny, occluded and mostly-off-image faces fall back to manual selection', () => {
    expect(outcome(SCENES.single())).toMatchObject({ kind: 'preview', excluded: [] });
    expect(outcome(SCENES.partlyOff())).toMatchObject({ kind: 'preview' });
    expect(outcome(SCENES.none())).toEqual({
      kind: 'manual',
      reason: 'no-face',
      excluded: [],
      manualAlternative: MANUAL_ALTERNATIVE,
    });
    expect(outcome(SCENES.tiny())).toMatchObject({ kind: 'manual', reason: 'tiny' });
    expect(outcome(SCENES.occluded())).toMatchObject({ kind: 'manual', reason: 'low-confidence' });
    expect(outcome(SCENES.mostlyOff())).toMatchObject({ kind: 'manual', reason: 'off-image' });
    // The same tiny face on a 1000-pixel raster is 100 pixels wide and usable.
    expect(outcome(SCENES.tiny(), 1000)).toMatchObject({ kind: 'preview' });
  });

  it('separate faces go to the picker; overlapping faces are ambiguous', () => {
    const pick = outcome(SCENES.twoApart());
    expect(pick.kind).toBe('pick');
    if (pick.kind === 'pick') expect(pick.faces.map((f) => f.index)).toEqual([1, 0]); // higher confidence first
    expect(outcome(SCENES.overlapping())).toMatchObject({ kind: 'manual', reason: 'ambiguous' });
  });

  it('excludes only the faces of an ambiguous pair and still offers the others', () => {
    const third = syntheticFace({ cx: 0.85, cy: 0.2, rx: 0.1, ry: 0.12 });
    expect(outcome([...SCENES.overlapping(), third])).toMatchObject({
      kind: 'preview',
      face: { index: 2 },
      excluded: [
        { faceIndex: 0, reason: 'ambiguous' },
        { faceIndex: 1, reason: 'ambiguous' },
      ],
    });
    const fourth = syntheticFace({ cx: 0.15, cy: 0.85, rx: 0.1, ry: 0.12 });
    const pick = outcome([...SCENES.overlapping(), third, fourth]);
    expect(pick.kind === 'pick' && pick.faces.map((f) => f.index).sort()).toEqual([2, 3]);
  });

  it('excludes a face with an unusable outline and keeps the good one; only unusable faces fall back to manual', () => {
    const bowTie = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    const a = FACE_OVAL_INDICES[2]!;
    const b = FACE_OVAL_INDICES[20]!;
    [bowTie.landmarks[a], bowTie.landmarks[b]] = [bowTie.landmarks[b]!, bowTie.landmarks[a]!];
    const good = syntheticFace({ cx: 0.2, cy: 0.2, rx: 0.12, ry: 0.15 });
    expect(outcome([bowTie, good])).toMatchObject({
      kind: 'preview',
      face: { index: 1 },
      excluded: [{ faceIndex: 0, reason: 'unusable-outline' }],
    });
    expect(outcome([bowTie])).toMatchObject({ kind: 'manual', reason: 'unusable-outline' });
  });

  it('keeps a usable face when another is excluded, and records why', () => {
    const mixed = [...SCENES.single(), syntheticFace({ cx: 0.1, cy: 0.1, rx: 0.04, ry: 0.04 })];
    expect(outcome(mixed)).toMatchObject({ kind: 'preview', excluded: [{ faceIndex: 1, reason: 'tiny' }] });
  });

  it('reports the most frequent exclusion reason, ties broken ambiguous, low-confidence, off-image, unusable-outline, tiny', () => {
    const b = { x: 0, y: 0, width: 50, height: 50 };
    const tiny = face(0, { x: 0, y: 0, width: 5, height: 5 });
    const low = face(1, b, 0.1);
    const off = face(2, b, 0.9, { visibleFraction: 0.2 });
    expect(selectFaceCandidates([tiny, tiny, low], 100, 100)).toMatchObject({ reason: 'tiny' });
    expect(selectFaceCandidates([tiny, low], 100, 100)).toMatchObject({ reason: 'low-confidence' });
    expect(selectFaceCandidates([tiny, off], 100, 100)).toMatchObject({ reason: 'off-image' });
    // One ambiguous pair (two exclusions) against two low-confidence faces: the tie goes to ambiguous.
    const big = { rasterMinSide: 50 };
    const pairA = face(3, { x: 0, y: 0, width: 50, height: 50 }, 0.9, big);
    const pairB = face(4, { x: 5, y: 0, width: 50, height: 50 }, 0.9, big);
    const lowA = face(5, { x: 0, y: 60, width: 30, height: 30 }, 0.2, big);
    const lowB = face(6, { x: 60, y: 60, width: 30, height: 30 }, 0.2, big);
    expect(selectFaceCandidates([pairA, pairB, lowA, lowB], 100, 100)).toMatchObject({ reason: 'ambiguous' });
    // An unusable outline against a tiny face: unusable-outline comes first.
    const unusable = [{ code: 'self-intersecting-oval' as const, faceIndex: 7, detail: '' }];
    expect(selectFaceCandidates([tiny], 100, 100, unusable)).toMatchObject({ reason: 'unusable-outline' });
  });

  it('lists exclusions in detector order, whatever rule produced them', () => {
    const big = { rasterMinSide: 50 };
    const pairA = face(4, { x: 0, y: 0, width: 50, height: 50 }, 0.9, big);
    const pairB = face(1, { x: 5, y: 0, width: 50, height: 50 }, 0.9, big);
    const low = face(3, { x: 0, y: 60, width: 30, height: 30 }, 0.2, big);
    const tiny = face(0, { x: 60, y: 60, width: 5, height: 5 });
    const unusable = [{ code: 'degenerate-oval' as const, faceIndex: 2, detail: '' }];
    expect(selectFaceCandidates([pairA, pairB, low, tiny], 100, 100, unusable)).toEqual({
      kind: 'manual',
      reason: 'ambiguous',
      excluded: [
        { faceIndex: 0, reason: 'tiny' },
        { faceIndex: 1, reason: 'ambiguous' },
        { faceIndex: 2, reason: 'unusable-outline' },
        { faceIndex: 3, reason: 'low-confidence' },
        { faceIndex: 4, reason: 'ambiguous' },
      ],
      manualAlternative: MANUAL_ALTERNATIVE,
    });
  });

  it('applies the tiny limit inclusively at max(20 px, 4 % of the shorter raster side)', () => {
    expect(tinyLimit(100, 100)).toBe(20);
    expect(tinyLimit(1000, 2000)).toBe(40);
    const at = face(0, { x: 0, y: 0, width: 20, height: 30 });
    const under = face(0, { x: 0, y: 0, width: 19.999, height: 30 });
    expect(selectFaceCandidates([at], 100, 100).kind).toBe('preview');
    expect(selectFaceCandidates([under], 100, 100)).toMatchObject({ reason: 'tiny' });
    expect(selectFaceCandidates([face(0, at.ovalBounds, 0.5)], 100, 100).kind).toBe('preview'); // 0.5 is enough
    expect(selectFaceCandidates([face(0, at.ovalBounds, 0.4999)], 100, 100)).toMatchObject({
      reason: 'low-confidence',
    });
    expect(selectFaceCandidates([face(0, at.ovalBounds, 0.9, { visibleFraction: 0.5 })], 100, 100).kind).toBe(
      'preview'
    );
  });
});

describe('ambiguity threshold (IoU of document-space oval bounds)', () => {
  it('is ambiguous at exactly IoU 0.3 and not just below', () => {
    expect(AMBIGUOUS_IOU).toBe(0.3);
    const a = face(0, { x: 0, y: 0, width: 10, height: 10 });
    const exactly = face(1, { x: 0, y: 0, width: 3, height: 10 }); // 30 / 100
    const below = face(1, { x: 0, y: 0, width: 2.9, height: 10 }); // 29 / 100
    expect(30 / 100).toBe(0.3);
    expect(isAmbiguousPair(a, exactly)).toBe(true);
    expect(isAmbiguousPair(a, below)).toBe(false);
    // Disjoint and touching boxes never conflict.
    expect(isAmbiguousPair(a, face(1, { x: 10, y: 0, width: 10, height: 10 }))).toBe(false);
    const big = { rasterMinSide: 50 }; // the same boxes, large enough not to be tiny
    expect(
      selectFaceCandidates(
        [
          { ...a, ...big },
          { ...exactly, ...big },
        ],
        100,
        100
      )
    ).toMatchObject({
      kind: 'manual',
      reason: 'ambiguous',
    });
    expect(
      selectFaceCandidates(
        [
          { ...a, ...big },
          { ...below, ...big },
        ],
        100,
        100
      ).kind
    ).toBe('pick');
    // Two 10 x 10 boxes shifted by 6: 40 / 160 = 0.25; shifted by 5: 50 / 150 = 0.333.
    expect(isAmbiguousPair(a, face(1, { x: 6, y: 0, width: 10, height: 10 }))).toBe(false); // 0.25
    expect(isAmbiguousPair(a, face(1, { x: 5, y: 0, width: 10, height: 10 }))).toBe(true); // 50 / 150 = 0.333
  });
});

describe('picker order', () => {
  it('orders by confidence, then area, then top, then left, then detector index', () => {
    const big = { x: 50, y: 50, width: 30, height: 30 };
    const small = { x: 0, y: 0, width: 25, height: 25 };
    const faces = [
      face(0, small, 0.7),
      face(1, big, 0.7),
      face(2, { ...small, y: 60 }, 0.9),
      face(3, { ...small, x: 70, y: 40 }, 0.9),
      face(4, { ...small, x: 30, y: 40 }, 0.9),
      face(5, { ...small, x: 30, y: 40 }, 0.9),
    ];
    const sorted = [...faces].sort(compareCandidates).map((f) => f.index);
    expect(sorted).toEqual([4, 5, 3, 2, 1, 0]);
    // Deterministic regardless of input order.
    expect(
      [...faces]
        .reverse()
        .sort(compareCandidates)
        .map((f) => f.index)
    ).toEqual(sorted);
  });
});
