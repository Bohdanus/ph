import { useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useGesturePreview } from '../../hooks/useGesturePreview.ts';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
  type DocumentGestureReceiptSlot,
} from '../../hooks/document-gesture.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { documentPointToLayerLocal } from '../../util/layer-space.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import { documentFrameEquals, documentFrameFromSize, type DocumentFrame } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import type { PatchToolArgs } from '../../tools/patch.ts';

type PatchToolAreaProps = {
  className?: string;
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

type DragState = {
  pointerId: number;
  layerId: string;
  layer: Layer;
  documentId: string;
  documentRevision: number;
  historyIndex: number;
  branchRevision: number;
  totalSize: Size;
  documentFrame: DocumentFrame;
  start: Point;
  selectionPos: Point & Size;
  origin: Point & Size;
  args: PatchToolArgs;
  pointerTarget: HTMLElement;
  hasPreview: boolean;
  receipt: DocumentGestureReceipt | null;
};

export const PatchToolArea = ({ className }: PatchToolAreaProps) => {
  const [
    {
      containerRef,
      getCurrentState,
      documentId,
      documentRevision,
      historyIndex,
      branchRevision,
      activeLayerId,
      activeSelectionId,
      layers,
      selections,
      totalSize,
      documentFrame,
    },
  ] = useStore();
  const { cancelLayerPreview, tempUpdateLayer, updateLayerByTool } = useLayers();
  const cancelLayerPreviewRef = useRef(cancelLayerPreview);
  useLayoutEffect(() => {
    cancelLayerPreviewRef.current = cancelLayerPreview;
  }, [cancelLayerPreview]);
  const { toolArgs } = useCurrentTool();
  const args = toolArgs as PatchToolArgs;
  const dragRef = useRef<DragState | null>(null);
  const gesturePreview = useGesturePreview();
  const { getLocalCoords } = usePointerPosition({ ref: containerRef, imageSize: totalSize });
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;
  const selection = selections.find((candidate) => candidate.id === activeSelectionId && candidate.isActive);
  const origin = activeLayer ? processorPresentationBounds(activeLayer) : null;
  const enabled = Boolean(activeLayerId && activeLayer && !activeLayer.isBedrock && selection);

  const buildArgs = (
    toolSettings: PatchToolArgs,
    donorPoint: Point,
    selectionPos: Point & Size,
    layerOrigin: Point & Size
  ): PatchToolArgs => ({
    ...toolSettings,
    sourceRect: {
      x: selectionPos.x - layerOrigin.x,
      y: selectionPos.y - layerOrigin.y,
      width: selectionPos.width,
      height: selectionPos.height,
    },
    donorPoint: documentPointToLayerLocal(donorPoint, layerOrigin),
  });

  const donorAt = (current: Point, state: DragState) => {
    return {
      x: state.selectionPos.x + current.x - state.start.x,
      y: state.selectionPos.y + current.y - state.start.y,
    };
  };

  /**
   * The patch this pointer position asks for, or null when every pixel would be its own donor. A patch onto itself is
   * not a no-op: it composites translucent pixels over their own copy (PEWORK-2237). The processor rounds each donor
   * plus its integer offset, so only a donor safely inside half a pixel, or exactly half below (Math.round takes that
   * back up), lands on the selection at every pixel.
   */
  const patchAt = (point: Point, state: DragState) => {
    if (point.x === state.start.x && point.y === state.start.y) return null;
    const patch = buildArgs(state.args, donorAt(point, state), state.selectionPos, state.origin);
    const samePixel = (donor: number, destination: number) => {
      const target = Math.round(destination);
      return Math.abs(donor - target) < 0.5 - 1e-6 || donor === target - 0.5;
    };
    return samePixel(patch.donorPoint.x, patch.sourceRect.x) && samePixel(patch.donorPoint.y, patch.sourceRect.y)
      ? null
      : patch;
  };

  const isDragContextCurrent = (state: DragState) => {
    const current = getCurrentState();
    const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    return (
      current.documentId === state.documentId &&
      current.documentRevision === state.documentRevision &&
      current.historyIndex === state.historyIndex &&
      current.branchRevision === state.branchRevision &&
      current.totalSize.width === state.totalSize.width &&
      current.totalSize.height === state.totalSize.height &&
      currentFrame.x === state.documentFrame.x &&
      currentFrame.y === state.documentFrame.y &&
      currentFrame.width === state.documentFrame.width &&
      currentFrame.height === state.documentFrame.height &&
      sameLayerExceptPresentation(state.layer, current.layers[state.layerId])
    );
  };

  const releaseCapturedPointer = (target: HTMLElement, pointerId: number) => {
    try {
      target.releasePointerCapture?.(pointerId);
    } catch {
      // The browser may already have canceled pointer capture.
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || event.button !== 0 || !activeLayerId || !activeLayer || !selection || !origin || dragRef.current)
      return;
    const claim: DocumentGestureReceiptSlot = { current: null };
    if (isDocumentGestureOpen() || !claimDocumentGesture('patch-tool', event.pointerId, claim)) return;
    let pointerCaptured = false;
    try {
      const current = getCurrentState();
      const currentFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
      if (
        current.documentId !== documentId ||
        current.documentRevision !== documentRevision ||
        current.historyIndex !== historyIndex ||
        current.branchRevision !== branchRevision ||
        current.activeLayerId !== activeLayerId ||
        current.activeSelectionId !== activeSelectionId ||
        current.selections !== selections ||
        current.totalSize.width !== totalSize.width ||
        current.totalSize.height !== totalSize.height ||
        !documentFrameEquals(currentFrame, documentFrame ?? documentFrameFromSize(totalSize)) ||
        !sameLayerExceptPresentation(activeLayer, current.layers[activeLayerId])
      ) {
        releaseDocumentGesture('patch-tool', event.pointerId, claim.current);
        return;
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      pointerCaptured = true;
      gesturePreview.forget();
      dragRef.current = {
        pointerId: event.pointerId,
        layerId: activeLayerId,
        layer: activeLayer,
        documentId: current.documentId,
        documentRevision: current.documentRevision,
        historyIndex: current.historyIndex,
        branchRevision: current.branchRevision,
        totalSize: { ...current.totalSize },
        documentFrame: { ...currentFrame },
        start: getLocalCoords(event),
        selectionPos: { ...selection.pos },
        origin: { ...origin },
        args: { ...args },
        pointerTarget: event.currentTarget,
        hasPreview: false,
        receipt: claim.current,
      };
    } catch {
      if (pointerCaptured) releaseCapturedPointer(event.currentTarget, event.pointerId);
      releaseDocumentGesture('patch-tool', event.pointerId, claim.current);
      return;
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (!holdsDocumentGesture(state.receipt) || !isDragContextCurrent(state)) {
      cancel(event);
      return;
    }
    const patch = patchAt(getLocalCoords(event), state);
    if (!patch) {
      if (state.hasPreview) cancelLayerPreview(state.layerId);
      state.hasPreview = false;
      return;
    }
    state.hasPreview = true;
    gesturePreview.write(() => tempUpdateLayer({ id: state.layerId, toolArgs: patch }));
  };

  const finish = async (event: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (!holdsDocumentGesture(state.receipt) || !isDragContextCurrent(state)) {
      cancel(event);
      return;
    }
    const patch = patchAt(getLocalCoords(event), state);
    if (!patch) {
      if (state.hasPreview) cancel(event);
      else {
        dragRef.current = null;
        releaseCapturedPointer(state.pointerTarget, state.pointerId);
        releaseDocumentGesture('patch-tool', state.pointerId, state.receipt);
      }
      return;
    }
    dragRef.current = null;
    const mayDropPreview = gesturePreview.dropper(state.receipt);
    let committed = false;
    try {
      releaseCapturedPointer(state.pointerTarget, state.pointerId);
      committed =
        (await updateLayerByTool({
          id: state.layerId,
          toolArgs: patch,
        })) !== false;
    } finally {
      try {
        if (!committed && mayDropPreview()) cancelLayerPreview(state.layerId);
      } catch (error) {
        console.error(error);
      } finally {
        releaseDocumentGesture('patch-tool', state.pointerId, state.receipt);
      }
    }
  };

  const cancel = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      releaseCapturedPointer(state.pointerTarget, state.pointerId);
      if (gesturePreview.mayDrop(state.receipt)) cancelLayerPreview(state.layerId);
    } finally {
      releaseDocumentGesture('patch-tool', state.pointerId, state.receipt);
    }
  };

  useEffect(
    () => () => {
      const state = dragRef.current;
      if (!state) return;
      dragRef.current = null;
      try {
        if (gesturePreview.mayDrop(state.receipt)) cancelLayerPreviewRef.current(state.layerId);
      } finally {
        releaseDocumentGesture('patch-tool', state.pointerId, state.receipt);
      }
    },
    [gesturePreview]
  );

  const documentScopeRef = useRef({ documentId, documentRevision });
  useLayoutEffect(() => {
    const previous = documentScopeRef.current;
    documentScopeRef.current = { documentId, documentRevision };
    if (previous.documentId === documentId && previous.documentRevision === documentRevision) return;

    const state = dragRef.current;
    if (!state || (state.documentId === documentId && state.documentRevision === documentRevision)) return;
    dragRef.current = null;
    try {
      releaseCapturedPointer(state.pointerTarget, state.pointerId);
      if (gesturePreview.mayDrop(state.receipt)) cancelLayerPreviewRef.current(state.layerId);
    } finally {
      releaseDocumentGesture('patch-tool', state.pointerId, state.receipt);
    }
  }, [documentId, documentRevision, gesturePreview]);

  return (
    <div
      className={`${className} ${enabled ? 'cursor-move' : 'cursor-not-allowed'}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      style={{ userSelect: 'none' }}
      data-testid="patch-tool-area"
    />
  );
};
