import { type PointerEvent, useState } from 'react';

import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import type { Point } from '../../contexts/general-types.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import {
  getProcessorRasterSize,
  processorPresentationBounds,
  stageProcessorInputForTool,
} from '../../contexts/presentation-evaluator.ts';
import { canvasToDocumentPoint, documentFrameEquals, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import { readLayerImageData } from '../../tools/colorReplacement.ts';
import { findToolProcessor } from '../../tools/toolProcessors.ts';
import {
  correctRedEyePixels,
  RED_EYE_DARKEN_ALGORITHM,
  redEyeSearchRegion,
  type RedEyeToolArgs,
} from '../../tools/redEye.ts';
import { RasterCommandNotice } from '../ToolbarsRight/RasterCommandNotice.tsx';
import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';
import { admitToolRead, owedReadRefusal, toolWorkingSetBytes } from './tool-read-admission.ts';

type RedEyeToolAreaProps = { className?: string };

export const RED_EYE_NO_LAYER_PIXELS = 'red-eye-no-layer-pixels';
export const RED_EYE_READBACK_UNAVAILABLE = 'red-eye-readback-unavailable';
export const RED_EYE_REGION_TOO_LARGE = 'red-eye-region-too-large';

const BUSY_NOTICE_ID = 'red-eye-busy-notice';
/** Bytes per pixel of the search region: its pixels, the canvas they are read through and the flood's own lists. */
const REGION_BYTES_PER_PIXEL = 24;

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

  // The refusal belongs to one document, layer and tool: a change of any drops it.
  const noticeScope = `${store.documentId}\u0000${store.documentRevision}\u0000${activeLayerId ?? ''}\u0000${args.toolName}`;
  const [refusal, setRefusal] = useState<RasterCommandRefusal | null>(null);
  const [seenScope, setSeenScope] = useState(noticeScope);
  if (seenScope !== noticeScope) {
    setSeenScope(noticeScope);
    setRefusal(null);
  }

  /**
   * Whether the layer this render shows is still the accepted one and may be written. The writer refuses a stale render or
   * a locked layer only after the press has staged and read the raster, so the press asks first (PEWORK-2409).
   */
  const isTargetCurrent = (): boolean => {
    const current = store.getCurrentState();
    const live = activeLayerId ? current.layers[activeLayerId] : undefined;
    return (
      current.documentId === store.documentId &&
      current.documentRevision === store.documentRevision &&
      current.historyIndex === store.historyIndex &&
      current.branchRevision === store.branchRevision &&
      current.activeLayerId === activeLayerId &&
      current.totalSize.width === totalSize.width &&
      current.totalSize.height === totalSize.height &&
      documentFrameEquals(current.documentFrame ?? documentFrameFromSize(current.totalSize), documentFrame) &&
      live !== undefined &&
      !live.locked &&
      sameLayerExceptPresentation(activeLayer, live)
    );
  };

  const toLayerPoint = (point: Point): Point => {
    const documentPoint = canvasToDocumentPoint(point, documentFrame);
    return { x: documentPoint.x - (rasterBounds?.x ?? 0), y: documentPoint.y - (rasterBounds?.y ?? 0) };
  };

  /** Whether the press finds red to correct. Reads only what the search can reach, and gives back whatever it made. */
  const findsRedEye = (
    layer: Layer,
    bitmap: NonNullable<Layer['bitmap']>,
    processor: NonNullable<ReturnType<typeof findToolProcessor>>,
    point: Point,
    retire: (raster: { width: number; height: number }) => void
  ): boolean => {
    let staged;
    try {
      staged = stageProcessorInputForTool(layer, bitmap, processor);
    } catch (error) {
      console.error(RED_EYE_READBACK_UNAVAILABLE, `the active layer ${layer.id} cannot be staged`, error);
      return false;
    }

    // Deciding whether there is anything to correct needs only the pixels the search can reach.
    // The staged bitmap is always at `rasterSize`, so this partial read is a 1:1 copy of those pixels;
    // a partial draw that also resampled would not read the same bytes.
    const size = staged.rasterSize;
    let region;
    let image;
    try {
      region = redEyeSearchRegion(size, point, args.pupilSize);
      if (!region) return false;
      image = readLayerImageData(staged.bitmap, size, region, retire);
    } finally {
      // A raster staged for this read has served once the pixels are out; the layer's own is left alone.
      if (staged.bitmap !== bitmap) retire(staged.bitmap as OffscreenCanvas);
    }
    if (!image) {
      console.error(RED_EYE_READBACK_UNAVAILABLE, `the active layer ${layer.id} cannot be read`);
      return false;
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
      return false;
    }
    return correction.status !== 'unchanged';
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'red-eye' || event.button !== 0 || !isPointerDownValid(event)) return;
    event.preventDefault();
    if (!activeLayerId || !activeLayer || !isTargetCurrent()) return;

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

    // The page is taken before anything is staged or read, and held through the committed correction. The working set is
    // the staged raster, the processor's own and its output, and the search region.
    const size = rasterBounds ? getProcessorRasterSize(rasterBounds) : { width: 0, height: 0 };
    const region = redEyeSearchRegion(size, point, args.pupilSize);
    const admission = admitToolRead(
      'Red Eye',
      toolWorkingSetBytes(size, 3) + (region ? toolWorkingSetBytes(region, 0, REGION_BYTES_PER_PIXEL) : 0)
    );
    setRefusal(admission.ok ? null : admission.refusal);
    if (!admission.ok) return;
    try {
      // Admission can reclaim memory, which may replace what is accepted.
      if (!isTargetCurrent() || !findsRedEye(activeLayer, bitmap, processor, point, admission.retire)) return;
      const owed = owedReadRefusal('Red Eye');
      if (owed) setRefusal(owed);
      else updateLayerByTool({ toolArgs: { ...args, point, algorithm: RED_EYE_DARKEN_ALGORITHM } });
    } finally {
      admission.release();
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    isPointerUpValid(event);
  };

  return (
    <div className={`${className} cursor-crosshair`} onPointerDown={handlePointerDown} onPointerUp={handlePointerUp}>
      {refusal ? (
        <div className="pointer-events-none absolute left-2 top-2 z-10">
          <RasterCommandNotice id={BUSY_NOTICE_ID} refusal={refusal} />
        </div>
      ) : null}
    </div>
  );
};
