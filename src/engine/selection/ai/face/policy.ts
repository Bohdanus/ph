/**
 * PEWORK-1026: what to do with validated faces (ADR 0009, "Candidate policy").
 *
 *   1. Each face whose outline validation found unusable (out-of-range values, degenerate or self-intersecting oval)
 *      is excluded as `unusable-outline`; its outline is never repaired.
 *   2. Exclude each remaining face that is `tiny` (shorter oval-bounds side < max(MIN_FACE_RASTER_PX,
 *      MIN_FACE_FRACTION x the raster's shorter side), in detector pixels), `off-image` (visible fraction <
 *      MIN_VISIBLE_FRACTION) or `low-confidence` (confidence < MIN_CONFIDENCE; the V1 stand-in for occlusion). The
 *      first rule that matches, in that order, is the recorded reason.
 *   3. Among the faces still usable, every face that belongs to a pair whose document-space oval BOUNDS overlap with
 *      IoU >= AMBIGUOUS_IOU is excluded as `ambiguous` (overlapping ovals cannot be told apart reliably); the other
 *      faces are still offered.
 *   4. One usable face: `preview`. Several: `pick`, ordered by confidence (desc), oval-bounds area (desc), top (asc),
 *      left (asc), then detector index (asc): a total, deterministic order.
 *   5. No usable face: `manual`, reason `no-face` when the detector reported none, else the most frequent exclusion
 *      reason (ties broken in the order ambiguous, low-confidence, off-image, unusable-outline, tiny).
 *
 * A `manual` outcome never changes the user's selection; it carries MANUAL_ALTERNATIVE.
 */
import { boxIoU } from './geometry.ts';
import {
  AMBIGUOUS_IOU,
  MANUAL_ALTERNATIVE,
  MIN_CONFIDENCE,
  MIN_FACE_FRACTION,
  MIN_FACE_RASTER_PX,
  MIN_VISIBLE_FRACTION,
  type FaceRefusal,
  type ManualAlternative,
  type ValidatedFace,
} from './types.ts';

export type ExclusionReason = 'unusable-outline' | 'tiny' | 'off-image' | 'low-confidence' | 'ambiguous';
export type ManualReason = 'no-face' | ExclusionReason;

export type Exclusion = Readonly<{ faceIndex: number; reason: ExclusionReason }>;

export type FaceSelectionOutcome =
  | Readonly<{ kind: 'preview'; face: ValidatedFace; excluded: readonly Exclusion[] }>
  | Readonly<{ kind: 'pick'; faces: readonly ValidatedFace[]; excluded: readonly Exclusion[] }>
  | Readonly<{
      kind: 'manual';
      reason: ManualReason;
      excluded: readonly Exclusion[];
      manualAlternative: ManualAlternative;
    }>;

/** The tiny limit for a raster of this size, in detector pixels. */
export const tinyLimit = (rasterWidth: number, rasterHeight: number): number =>
  Math.max(MIN_FACE_RASTER_PX, MIN_FACE_FRACTION * Math.min(rasterWidth, rasterHeight));

export function exclusionOf(face: ValidatedFace, rasterWidth: number, rasterHeight: number): ExclusionReason | null {
  if (face.rasterMinSide < tinyLimit(rasterWidth, rasterHeight)) return 'tiny';
  if (face.visibleFraction < MIN_VISIBLE_FRACTION) return 'off-image';
  if (face.confidence < MIN_CONFIDENCE) return 'low-confidence';
  return null;
}

/** Whether two faces overlap too much to be offered as separate candidates. */
export const isAmbiguousPair = (a: ValidatedFace, b: ValidatedFace): boolean =>
  boxIoU(a.ovalBounds, b.ovalBounds) >= AMBIGUOUS_IOU;

/** The deterministic picker order. */
export function compareCandidates(a: ValidatedFace, b: ValidatedFace): number {
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  const areaA = a.ovalBounds.width * a.ovalBounds.height;
  const areaB = b.ovalBounds.width * b.ovalBounds.height;
  if (areaA !== areaB) return areaB - areaA;
  if (a.ovalBounds.y !== b.ovalBounds.y) return a.ovalBounds.y - b.ovalBounds.y;
  if (a.ovalBounds.x !== b.ovalBounds.x) return a.ovalBounds.x - b.ovalBounds.x;
  return a.index - b.index;
}

const REASON_TIE_ORDER: readonly ExclusionReason[] = [
  'ambiguous',
  'low-confidence',
  'off-image',
  'unusable-outline',
  'tiny',
];

function manual(reason: ManualReason, excluded: readonly Exclusion[]): FaceSelectionOutcome {
  return Object.freeze({ kind: 'manual', reason, excluded, manualAlternative: MANUAL_ALTERNATIVE });
}

export function selectFaceCandidates(
  faces: readonly ValidatedFace[],
  rasterWidth: number,
  rasterHeight: number,
  unusable: readonly FaceRefusal[] = []
): FaceSelectionOutcome {
  const excluded: Exclusion[] = [];
  for (const entry of unusable) {
    if (entry.faceIndex !== null) {
      excluded.push(Object.freeze({ faceIndex: entry.faceIndex, reason: 'unusable-outline' }));
    }
  }
  const candidates: ValidatedFace[] = [];
  for (const face of faces) {
    const reason = exclusionOf(face, rasterWidth, rasterHeight);
    if (reason) excluded.push(Object.freeze({ faceIndex: face.index, reason }));
    else candidates.push(face);
  }

  const ambiguous = new Set<ValidatedFace>();
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      if (isAmbiguousPair(candidates[i]!, candidates[j]!)) {
        ambiguous.add(candidates[i]!);
        ambiguous.add(candidates[j]!);
      }
    }
  }
  const usable = candidates.filter((face) => !ambiguous.has(face));
  for (const face of ambiguous) excluded.push(Object.freeze({ faceIndex: face.index, reason: 'ambiguous' }));
  excluded.sort((a, b) => a.faceIndex - b.faceIndex);
  const frozenExcluded = Object.freeze(excluded);

  if (usable.length === 0) {
    if (excluded.length === 0) return manual('no-face', frozenExcluded);
    let best: ExclusionReason = REASON_TIE_ORDER[0]!;
    let bestCount = -1;
    for (const reason of REASON_TIE_ORDER) {
      const count = excluded.filter((entry) => entry.reason === reason).length;
      if (count > bestCount) {
        best = reason;
        bestCount = count;
      }
    }
    return manual(best, frozenExcluded);
  }
  if (usable.length === 1) return Object.freeze({ kind: 'preview', face: usable[0]!, excluded: frozenExcluded });
  return Object.freeze({
    kind: 'pick',
    faces: Object.freeze([...usable].sort(compareCandidates)),
    excluded: frozenExcluded,
  });
}
