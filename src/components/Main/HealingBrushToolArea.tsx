import { useRef, type PointerEvent, type RefObject } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { settleAfter, useAlignedOffset } from '../../hooks/useAlignedOffset.ts';
import { usePaintStroke } from '../../hooks/usePaintStroke.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { documentPointToLayerLocal, documentPointsToLayerLocal } from '../../util/layer-space.ts';
import type { Point } from '../../contexts/general-types.ts';
import type { HealingBrushToolArgs } from '../../tools/healingBrush.ts';

type HealingBrushToolAreaProps = {
  className?: string;
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

type HealingBrushStrokeSampling = {
  source: Point;
  samplingOffset: Point;
  aligned: boolean;
};

export const HealingBrushToolArea = ({ className }: HealingBrushToolAreaProps) => {
  const [{ containerRef, activeLayerId, layers, totalSize, documentId, documentFrame: currentFrame }] = useStore();
  const { tempUpdateLayer, updateLayerByTool, cancelLayerPreview } = useLayers();
  const { toolArgs, patchToolArgs } = useCurrentTool();
  const args = toolArgs as HealingBrushToolArgs;
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const origin = activeLayer ? processorPresentationBounds(activeLayer) : null;
  const frame = currentFrame ?? documentFrameFromSize(totalSize);
  const isEnabled = Boolean(
    activeLayerId && activeLayer && !activeLayer.isBedrock && !activeLayer.locked && args.source
  );
  // At exactly 0% a stroke can change nothing, so none is started: it would build full rasters and could add an empty
  // History entry. The source can still be picked, so the cursor and the Alt-click above stay as they are.
  const strokeEnabled = isEnabled && args.opacity !== 0;
  const previewLayerIdRef = useRef<typeof activeLayerId>(null);
  const strokeSamplingRef = useRef<HealingBrushStrokeSampling | null>(null);
  const previewDocumentIdRef = useRef(documentId);
  const { getLocalCoords } = usePointerPosition({ ref: containerRef, imageSize: totalSize });
  const alignedOffset = useAlignedOffset({
    stored: args.alignedOffset,
    source: args.source,
    scope: JSON.stringify([documentId, activeLayerId]),
    active: toolArgs.toolName === 'healing-brush',
    publish: (offset) => patchToolArgs('healing-brush', { alignedOffset: offset }),
  });

  const beginStrokeSampling = (points: Point[]): HealingBrushStrokeSampling | null => {
    const source = args.source;
    const start = points[0];
    if (!source || !start) return null;
    // Aligned keeps the source-to-cursor offset that the first stroke after an Alt/Option-click
    // fixed, wherever later strokes are pressed.
    const offset = (args.aligned ? alignedOffset.current() : null) ?? {
      x: source.x - start.x,
      y: source.y - start.y,
    };

    return { source: { ...source }, samplingOffset: { ...offset }, aligned: args.aligned };
  };

  const buildLayerArgs = (
    points: Point[],
    sampling: HealingBrushStrokeSampling | null
  ): HealingBrushToolArgs | null => {
    if (!sampling || !activeLayer) return null;
    const processorArgs = { ...args, aligned: sampling.aligned };
    delete processorArgs.alignedOffset;
    return {
      ...processorArgs,
      source: documentPointToLayerLocal(sampling.source, origin),
      samplingOffset: sampling.samplingOffset,
      points: documentPointsToLayerLocal(points, origin),
    };
  };

  const { onPointerDown, onPointerMove, onPointerUp, onPointerLeave } = usePaintStroke(
    {
      imageSize: totalSize,
      containerRef,
      enabled: strokeEnabled,
      gestureKey: JSON.stringify([documentId, activeLayerId]),
    },
    {
      onStart: (points) => {
        previewLayerIdRef.current = activeLayerId;
        previewDocumentIdRef.current = documentId;
        strokeSamplingRef.current = beginStrokeSampling(points);
      },
      onMove: (points) => {
        if (!activeLayerId) return;
        const layerArgs = buildLayerArgs(points, strokeSamplingRef.current);
        if (layerArgs) tempUpdateLayer({ id: activeLayerId, toolArgs: layerArgs });
      },
      onCommit: async (points) => {
        if (!activeLayerId) return;
        const sampling = strokeSamplingRef.current;
        const layerArgs = buildLayerArgs(points, sampling);
        strokeSamplingRef.current = null;
        // The next stroke owns its own preview, even while this write is pending.
        previewLayerIdRef.current = null;
        if (!layerArgs || !sampling) return;
        const settleOffset = sampling.aligned ? alignedOffset.hold(sampling.samplingOffset) : null;
        await settleAfter(updateLayerByTool({ id: activeLayerId, toolArgs: layerArgs }), settleOffset);
      },
      onCancel: () => {
        strokeSamplingRef.current = null;
        const layerId = previewLayerIdRef.current;
        previewLayerIdRef.current = null;
        if (layerId && previewDocumentIdRef.current === documentId) cancelLayerPreview(layerId);
      },
    }
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.altKey) {
      event.preventDefault();
      const source = canvasToDocumentPoint(getLocalCoords(event), frame);
      // A collapsed viewport measures scale 0: keep the earlier source rather than store NaN or Infinity.
      if (!Number.isFinite(source.x) || !Number.isFinite(source.y)) return;
      alignedOffset.reset();
      patchToolArgs('healing-brush', { source, alignedOffset: null });
      return;
    }
    onPointerDown(event);
  };

  return (
    <div
      className={`${className} ${isEnabled ? 'cursor-crosshair' : 'cursor-not-allowed'}`}
      onPointerDown={handlePointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      style={{ userSelect: 'none' }}
      data-testid="healing-brush-tool-area"
    />
  );
};
