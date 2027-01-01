import type { useStore } from '../../contexts/StoreContext.tsx';
import { documentFrameEquals } from '../../contexts/document-frame.ts';
import { isPaintedForOtherDocument, paintedDocument } from '../../contexts/painted-document.ts';

type Store = ReturnType<typeof useStore>[0];
type RenderedPhoto = Pick<Store, 'documentId' | 'documentRevision' | 'documentFrame'>;

/**
 * PEWORK-2181: whether the photo, the replacement of it and the frame a tool area rendered are still the accepted ones. An
 * area can be handled after the Store accepted another, while its DOM is still up and the one canvas holds the old pixels.
 */
export const isAcceptedPhoto = (live: RenderedPhoto, rendered: RenderedPhoto): boolean =>
  live.documentId === rendered.documentId &&
  live.documentRevision === rendered.documentRevision &&
  documentFrameEquals(live.documentFrame, rendered.documentFrame);

/**
 * What one Eyedropper or Color Sampler event may touch, taken as the event arrives. Both answers are asked again after
 * anything that can call out (pointer capture, the viewport measurement, the pixel read), so a refusal never substitutes
 * the new photo into an old event.
 */
export function captureSamplingSource(
  store: RenderedPhoto & Pick<Store, 'canvasRef' | 'getCurrentState' | 'isStoreMounted'>
) {
  const { documentId, documentRevision, documentFrame, canvasRef, getCurrentState, isStoreMounted } = store;
  const canvas = canvasRef.current;
  const paint = canvas ? paintedDocument(canvas) : null;

  /** Enough to hit, move or delete a marker, which reads no pixels and so does not wait for a replay. */
  const isCurrent = (): boolean =>
    isStoreMounted() && isAcceptedPhoto(getCurrentState(), { documentId, documentRevision, documentFrame });

  /** Also: no replay waits to be drawn, and the same canvas still holds the same paint, which is not another photo's. */
  const mayReadPixels = (): boolean =>
    isCurrent() &&
    getCurrentState().renderSelector.source !== 'pending' &&
    canvasRef.current === canvas &&
    (canvas === null || (paintedDocument(canvas) === paint && !isPaintedForOtherDocument(canvas, documentId)));

  return { canvas, isCurrent, mayReadPixels };
}
