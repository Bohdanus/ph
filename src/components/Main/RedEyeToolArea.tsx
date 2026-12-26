import { type PointerEvent } from 'react';

import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import type { Point } from '../../contexts/general-types.ts';
import {
  getProcessorRasterSize,
  processorPresentationBounds,
  stageProcessorInputForTool,
} from '../../contexts/presentation-evaluator.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { readLayerImageData } from '../../tools/colorReplacement.ts';
import { findToolProcessor } from '../../tools/toolProcessors.ts';
import {
  correctRedEyePixels,
  RED_EYE_DARKEN_ALGORITHM,
  redEyeSearchRegion,
  type RedEyeToolArgs,
} from '../../tools/redEye.ts';

type RedEyeToolAreaProps = { className?: string };

export const RED_EYE_NO_LAYER_PIXELS = 'red-eye-no-layer-pixels';
export const RED_EYE_READBACK_UNAVAILABLE = 'red-eye-readback-unavailable';
export const RED_EYE_REGION_TOO_LARGE = 'red-eye-region-too-large';

export const RedEyeToolArea = ({ className }: RedEyeToolAreaProps) => {
  const [store] = useStore();
  const { containerRef, layers, activeLayerId, totalSize, documentFrame: currentFrame } = store;
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { updateLayerByTool } = useLayers();
  const { toolArgs } = useCurrentTool();
  const args = toolArgs as RedEyeToolArgs;
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const rasterBounds = activeLayer ? processorPresentationBounds(activeLayer) : null;
  // A click is a whole press: `isPointerDownValid` claims and captures the pointer, so every way the press ends
  // must hand it back (`isPointerUpValid` on release; the hook itself drops a cancelled or lost pointer),
  // or the next click is refused until the tool area remounts.
  const { isPointerDownValid, isPointerUpValid, getLocalCoords } = usePointerPosition({
    ref: containerRef,
    imageSize: totalSize,
    onPointerLost: () => {},
  });

  const toLayerPoint = (point: Point): Point => {
    const documentPoint = canvasToDocumentPoint(point, documentFrame);
    return { x: documentPoint.x - (rasterBounds?.x ?? 0), y: documentPoint.y - (rasterBounds?.y ?? 0) };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'red-eye' || event.button !== 0 || !isPointerDownValid(event)) return;
    event.preventDefault();
    if (!activeLayerId || !activeLayer) return;

    const bitmap = activeLayer.tmpCanvas ?? activeLayer.bitmap;
    if (!bitmap) {
      console.error(RED_EYE_NO_LAYER_PIXELS, `the active layer ${activeLayer.id} has no bitmap to correct`);
      return;
    }

    const processor = findToolProcessor(args.toolName);
    if (!processor) return;

    // Staging can build a canvas of the whole presented raster, so a press that cannot reach that raster stops here.
    const point = toLayerPoint(getLocalCoords(event));
    if (rasterBounds && !redEyeSearchRegion(getProcessorRasterSize(rasterBounds), point, args.pupilSize)) return;

    let staged;
    try {
      staged = stageProcessorInputForTool(activeLayer, bitmap, processor);
    } catch (error) {
      console.error(RED_EYE_READBACK_UNAVAILABLE, `the active layer ${activeLayer.id} cannot be staged`, error);
      return;
    }

    // Deciding whether there is anything to correct needs only the pixels the search can reach.
    // The staged bitmap is always at `rasterSize`, so this partial read is a 1:1 copy of those pixels;
    // a partial draw that also resampled would not read the same bytes.
    const size = staged.rasterSize;
    const region = redEyeSearchRegion(size, point, args.pupilSize);
    if (!region) return;
    const image = readLayerImageData(staged.bitmap, size, region);
    if (!image) {
      console.error(RED_EYE_READBACK_UNAVAILABLE, `the active layer ${activeLayer.id} cannot be read`);
      return;
    }

    const correction = correctRedEyePixels(
      image,
      { x: point.x - region.x, y: point.y - region.y },
      args.pupilSize,
      args.darkenAmount,
      RED_EYE_DARKEN_ALGORITHM,
      size
    );
    if (correction.status === 'too-large') {
      console.error(RED_EYE_REGION_TOO_LARGE, `the red region at ${point.x}, ${point.y} exceeds the correction limit`);
      return;
    }
    if (correction.status === 'unchanged') return;

    updateLayerByTool({ toolArgs: { ...args, point, algorithm: RED_EYE_DARKEN_ALGORITHM } });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    isPointerUpValid(event);
  };

  return (
    <div className={`${className} cursor-crosshair`} onPointerDown={handlePointerDown} onPointerUp={handlePointerUp} />
  );
};
