import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { useSelectionMarchingAnts } from '../../hooks/useSelectionAnts.ts';
import { useContainScale } from '../../hooks/useContainScale.ts';
import { DEFAULT_VIEW_STATE, effectiveViewZoom } from '../../contexts/view-state.ts';

type SelectionMarchingAntsProps = {
  overlayRef: RefObject<HTMLCanvasElement | null>;
  enabled: boolean;
};

/**
 * Drives the marching-ants border around committed polygon selections.
 *
 * Renders nothing: `Main` owns the canvas and this only keeps the animation in
 * step with the store, so a selection committed by any of the four polygon tools
 * animates without each of them having to know the border exists.
 */
export const SelectionMarchingAnts = ({ overlayRef, enabled }: SelectionMarchingAntsProps) => {
  const [{ selections, totalSize, containerRef, documentFrame: currentFrame, viewState }] = useStore();

  // The same number `getLocalCoords` divides the pointer by. The ants read it inside their loop, so
  // it arrives as a ref: measuring in the loop would force a synchronous layout per frame.
  const containScale = useContainScale(containerRef, totalSize);

  // `Main` magnifies this canvas by the view zoom on top of the contain fit, so the vector border divides by it
  // too (PEWORK-599). A ref, set in a layout effect, because the loop reads it every frame and a render per
  // frame is what the refs exist to avoid.
  const viewZoomRef = useRef(1);
  const viewZoom = effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE);
  useLayoutEffect(() => {
    viewZoomRef.current = viewZoom;
  }, [viewZoom]);

  useSelectionMarchingAnts({
    overlayRef,
    selections,
    documentFrame: currentFrame ?? documentFrameFromSize(totalSize),
    enabled,
    scaleRef: containScale,
    viewZoomRef,
  });

  return null;
};
