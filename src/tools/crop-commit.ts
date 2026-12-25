import { useSyncExternalStore } from 'react';

import type { RectXYSorted } from '../contexts/general-types.ts';
import type { CropToolArgs } from './crop.ts';

/**
 * The one way a pending crop is applied, for the Apply button and for Enter. A refused Delete Cropped
 * Pixels commit reports its reason here so the Crop panel shows it for either. The reason belongs to
 * the draft that was refused: another crop box, angle, document or history position drops it.
 */

type ApplyDocumentCrop = (
  rect: RectXYSorted,
  angle?: number,
  options?: { deleteCropped?: true; onRefused?: (reason: string) => void }
) => boolean;

type Refusal = Readonly<{ draft: string; reason: string }>;

let refusal: Refusal | null = null;
const listeners = new Set<() => void>();

const publish = (next: Refusal | null) => {
  refusal = next;
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const cropDraftKey = (
  documentId: string,
  historyIndex: number,
  { rect, angle = 0, deleteCroppedPixels = false }: CropToolArgs
): string => JSON.stringify([documentId, historyIndex, rect, angle, deleteCroppedPixels]);

export const useCropRefusal = (draft: string): string | null =>
  useSyncExternalStore(subscribe, () => (refusal?.draft === draft ? refusal.reason : null));

/** Applies the draft in `args`; false when nothing was committed and the draft must be kept. */
export function commitCropDraft(apply: ApplyDocumentCrop, args: CropToolArgs, draft: string): boolean {
  const { rect, angle, deleteCroppedPixels } = args;
  if (!rect) return false;
  publish(null);
  if (!deleteCroppedPixels) return angle === undefined ? apply(rect) : apply(rect, angle);
  return apply(rect, angle ?? 0, { deleteCropped: true, onRefused: (reason) => publish({ draft, reason }) });
}
