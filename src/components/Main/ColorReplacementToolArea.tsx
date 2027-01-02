import { type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import {
  createBoundedColorReplacementPlan,
  readLayerImageData,
  samplePixelAt,
  COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
  COLOR_REPLACEMENT_MODE_DEFAULT,
  isColorReplacementMode,
  type ColorReplacementToolArgs,
} from '../../tools/colorReplacement.ts';
import type { Point } from '../../contexts/general-types.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import type { DocumentFrame } from '../../contexts/document-frame.ts';
import {
  ProcessorStagingBudgetError,
  processorPresentationBounds,
  describeProcessorStaging,
  stageProcessorInput,
  type ProcessorStaging,
} from '../../contexts/presentation-evaluator.ts';
import { canvasToDocumentPoint, documentFrameEquals, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { RasterCommandNotice } from '../ToolbarsRight/RasterCommandNotice.tsx';
import { admitToolRead, owedReadRefusal, toolWorkingSetBytes } from './tool-read-admission.ts';
import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';

type ColorReplacementToolAreaProps = {
  className?: string;
};

/**
 * Refusal reasons, named and exported so a test pins the exact string rather than "some console
 * error", on the same contract as `FillToolArea`'s two readback checks: a tool that
 * cannot read its own destination must fail LOUDLY and write NO history, because a commit that
 * silently changed nothing is a tool that looks alive and is not.
 */
export const COLOR_REPLACEMENT_NO_LAYER_PIXELS = 'color-replacement-no-layer-pixels';
export const COLOR_REPLACEMENT_READBACK_UNAVAILABLE = 'color-replacement-readback-unavailable';
export const COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE = 'color-replacement-presentation-unavailable';
/** A live Mode setting that names none of the four modes. Absent (undefined or null) is not this: it means the default. */
export const COLOR_REPLACEMENT_INVALID_MODE = 'color-replacement-invalid-mode';

/** A setting of any type as text for a message, without a way to throw (JSON.stringify refuses a bigint). */
const describeMode = (mode: unknown): string => (typeof mode === 'string' ? JSON.stringify(mode) : typeof mode);

/**
 * The inline notice for a layer over the staging cap. It is not a console error: an over-cap layer is
 * an expected refusal the user can act on, so it is shown in the tool area and never logged.
 */
const OVER_BUDGET_NOTICE: RasterCommandRefusal = Object.freeze({
  code: 'over-pixel-limit',
  message: `Color Replacement works on layers up to ${COLOR_REPLACEMENT_MAX_STAGING_PIXELS.toLocaleString()} pixels, and this layer is larger. Nothing was changed.`,
});
/** Bytes per pixel of the planner's working arrays: eligibility, the flood queue, coverage and the two blur fields. */
const PLAN_BYTES_PER_PIXEL = 17;
const SIZE_NOTICE_ID = 'color-replacement-size-notice';

/**
 * The pixels of a staged presentation, read once. A raster staged only for this read is given back here, before anything
 * else runs; `own`, the layer's bitmap, is what staging hands through when it makes none, and is left alone.
 */
const readStaged = (
  staged: ProcessorStaging,
  own: NonNullable<Layer['bitmap']>,
  retire: (raster: { width: number; height: number }) => void,
  region?: { x: number; y: number; width: number; height: number }
): ImageData | null => {
  try {
    return readLayerImageData(staged.bitmap, staged.rasterSize, region, retire);
  } finally {
    if (staged.bitmap !== own) retire(staged.bitmap as OffscreenCanvas);
  }
};

/**
 * False when the geometry alone proves a press misses the raster, so nothing is allocated for it. A layer that cannot be
 * described is left for staging to refuse and report.
 */
const mayHitRaster = (layer: Layer, bitmap: NonNullable<Layer['bitmap']>, point: Point): boolean => {
  try {
    const { rasterSize } = describeProcessorStaging(layer, bitmap, {
      maxPixelCount: COLOR_REPLACEMENT_MAX_STAGING_PIXELS,
    });
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    return x >= 0 && y >= 0 && x < rasterSize.width && y < rasterSize.height;
  } catch {
    return true;
  }
};

/**
 * The Color Replacement Tool: CLICK to choose the colour to replace, then DRAG to paint the
 * replacement over the pixels close to it.
 *
 * Two gestures in one area: a press with no sample picks a colour, and a later press starts a
 * replacement stroke. The per-gesture mode keeps a sample-triggered React rerender from turning
 * the still-active eyedropper gesture into a stroke.
 *
 * It edits the ACTIVE layer and never creates one, so it commits through `updateLayerByTool` and
 * not `createLayerFromTool` — the same distinction `EraserToolArea` draws, and for the same
 * reason: a new transparent layer holding a hole composites as nothing. `commit: 'raster'`
 * replaces the active layer's pixels with the canvas the processor returns, so the points are the
 * layer's own local coordinates and no bounding-box crop happens, exactly as in the eraser.
 *
 * The replacement colour is read off the live store at the pointer-up, never mirrored into the
 * args by a bar or a context write. `FillToolArea` is the precedent and the reason is
 * specific: the user can change the foreground while this tool stays selected, and a value
 * captured when the bar mounted would replace with the colour that was current at the time.
 */
export const ColorReplacementToolArea = ({ className }: ColorReplacementToolAreaProps) => {
  // The state object is kept whole as well as destructured, for the same reason `FillToolArea`
  // keeps it: the foreground colour is read off it inside the handler.
  const [store] = useStore();
  const { containerRef, layers, activeLayerId, totalSize, documentFrame: currentFrame } = store;
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { updateLayerByTool } = useLayers();
  const { toolArgs, patchToolArgs } = useCurrentTool();

  const args = toolArgs as ColorReplacementToolArgs;
  /**
   * The notice belongs to one document, one layer and this tool. `noticeScope` names that scope, and the
   * notice holds the scope of the layer that was refused: it shows only while that layer is the active one, a
   * change of scope drops it during render, so it never carries over to another photo or layer, and a return
   * to the same layer does not revive it.
   */
  const noticeScope = (layerId: string) => `${store.documentId}\u0000${layerId}\u0000${args.toolName}`;
  const scopeKey = noticeScope(activeLayerId ?? '');
  const [notice, setNotice] = useState<{ scope: string; refusal: RasterCommandRefusal } | null>(null);
  const [sizeNoticeScope, setSizeNoticeScope] = useState(scopeKey);
  if (sizeNoticeScope !== scopeKey) {
    setSizeNoticeScope(scopeKey);
    setNotice(null);
  }
  const pointsRef = useRef<Point[]>([]);
  const gestureModeRef = useRef<'idle' | 'sample' | 'replace'>('idle');
  const gesturePointerIdRef = useRef<number | null>(null);
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);
  const claimedGestureRef = useRef(false);
  const replaceGestureRef = useRef<{
    pointerId: number;
    layerId: string;
    layer: Layer;
    documentId: string;
    documentRevision: number;
    historyIndex: number;
    branchRevision: number;
    totalSize: { width: number; height: number };
    rasterBounds: ReturnType<typeof processorPresentationBounds>;
    documentFrame: DocumentFrame;
    toolArgs: ColorReplacementToolArgs;
  } | null>(null);

  const { isPointerDownValid, isPointerMoveValid, isPointerUpValid, getLocalCoords, isMouseDown, releasePointer } =
    usePointerPosition({ ref: containerRef, imageSize: totalSize });

  const clearGesture = useCallback(() => {
    releasePointer();
    if (claimedGestureRef.current) {
      releaseDocumentGesture('color-replacement', claimedPointerIdRef.current, claimReceiptRef.current);
      claimReceiptRef.current = null;
      claimedGestureRef.current = false;
      claimedPointerIdRef.current = null;
    }
    gesturePointerIdRef.current = null;
    replaceGestureRef.current = null;
    gestureModeRef.current = 'idle';
    pointsRef.current = [];
  }, [releasePointer]);

  const documentScopeRef = useRef({ documentId: store.documentId, documentRevision: store.documentRevision });
  useLayoutEffect(() => {
    const previous = documentScopeRef.current;
    if (previous.documentId !== store.documentId || previous.documentRevision !== store.documentRevision) {
      clearGesture();
    }
    documentScopeRef.current = { documentId: store.documentId, documentRevision: store.documentRevision };
  }, [store.documentId, store.documentRevision, clearGesture]);

  useEffect(() => clearGesture, [clearGesture]);
  useEffect(() => {
    if (args.toolName !== 'color-replacement') clearGesture();
  }, [args.toolName, clearGesture]);

  // `isMouseDown` is READ, never written: `isPointerDownValid` sets it and `isPointerUpValid`
  // clears it in `usePointerPosition`, and the React compiler lint rules reject
  // writing through a destructured hook return. `EraserToolArea` and `DrawToolArea` only read it
  // for the same reason.

  /** The active layer, or undefined — the two refusals below both need to name it. */
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  /**
   * The origin of the raster the processor is handed: `pos` for a layer that presents nothing,
   * its EVALUATED extent for one carrying a transform or a filter. Every point below is rebased
   * through it, so a stroke on a transformed layer addresses the buffer the layer is drawn from.
   */
  const rasterBounds = activeLayer ? processorPresentationBounds(activeLayer) : null;

  /**
   * The PRESENTED raster and its size, which is what the two decisions below must be made on and
   * what the processor will be handed. Reading the raw layer instead would sample and plan against
   * pixels the commit is not going to touch.
   *
   * `null` is a refusal rather than a throw, on the same contract as the two exported names above:
   * the tool cannot read its own destination, so it says so and writes no history.
   */
  const stageLayerPresentation = (layer: Layer, bitmap: NonNullable<Layer['bitmap']>): ProcessorStaging | null => {
    try {
      const staged = stageProcessorInput(layer, bitmap, { maxPixelCount: COLOR_REPLACEMENT_MAX_STAGING_PIXELS });
      if (notice !== null) setNotice(null);
      return staged;
    } catch (error) {
      if (error instanceof ProcessorStagingBudgetError) {
        // Not `scopeKey`: a drag keeps the layer it began on, which may no longer be the active one at the release.
        setNotice({ scope: noticeScope(layer.id), refusal: OVER_BUDGET_NOTICE });
        return null;
      }
      console.error(
        COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
        `the active layer ${layer.id} cannot be staged for ${args.toolName}`,
        error
      );
      return null;
    }
  };

  /**
   * The raster a read is about to stage, or nothing where staging is going to refuse it: that refusal is staging's to
   * report.
   */
  const stagedSizeOf = (layer: Layer, bitmap: NonNullable<Layer['bitmap']>) => {
    try {
      return describeProcessorStaging(layer, bitmap, { maxPixelCount: COLOR_REPLACEMENT_MAX_STAGING_PIXELS })
        .rasterSize;
    } catch {
      return { width: 0, height: 0 };
    }
  };

  /** Takes the page before anything is staged or read, or refuses visibly (PEWORK-2055). Returns what gives it back. */
  const admitRead = (layerId: string, workingSetBytes: number) => {
    const admission = admitToolRead('Color Replacement', workingSetBytes);
    if (!admission.ok) {
      setNotice({ scope: noticeScope(layerId), refusal: admission.refusal });
      return null;
    }
    if (notice !== null) setNotice(null);
    return admission;
  };

  /** The colour under `point`, read as that one pixel: the staged raster is addressed one-to-one. */
  const sampleLayerPixel = (
    layer: Layer,
    bitmap: NonNullable<Layer['bitmap']>,
    point: Point,
    retire: (raster: { width: number; height: number }) => void
  ) => {
    if (!mayHitRaster(layer, bitmap, point)) return null;
    const staged = stageLayerPresentation(layer, bitmap);
    if (!staged) return null;

    const imageData = readStaged(staged, bitmap, retire, {
      x: Math.floor(point.x),
      y: Math.floor(point.y),
      width: 1,
      height: 1,
    });
    if (!imageData) {
      console.error(COLOR_REPLACEMENT_READBACK_UNAVAILABLE, `${args.toolName} cannot read the active layer's pixels`);
      return null;
    }

    return samplePixelAt(imageData, { x: 0, y: 0 });
  };

  /** Canvas space to the presented raster's local frame, the space the processor reads. */
  const toLayerPoint = (point: Point, origin: { x: number; y: number } | null, frame: DocumentFrame): Point => {
    const documentPoint = canvasToDocumentPoint(point, frame);

    return { x: documentPoint.x - (origin?.x ?? 0), y: documentPoint.y - (origin?.y ?? 0) };
  };

  const isReplacementGestureCurrent = (
    gesture: NonNullable<typeof replaceGestureRef.current>,
    current = store.getCurrentState()
  ) => {
    const liveFrame = current.documentFrame ?? documentFrameFromSize(current.totalSize);
    return (
      current.documentId === gesture.documentId &&
      current.documentRevision === gesture.documentRevision &&
      current.historyIndex === gesture.historyIndex &&
      current.branchRevision === gesture.branchRevision &&
      current.totalSize.width === gesture.totalSize.width &&
      current.totalSize.height === gesture.totalSize.height &&
      liveFrame.x === gesture.documentFrame.x &&
      liveFrame.y === gesture.documentFrame.y &&
      liveFrame.width === gesture.documentFrame.width &&
      liveFrame.height === gesture.documentFrame.height &&
      sameLayerExceptPresentation(gesture.layer, current.layers[gesture.layerId])
    );
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'color-replacement') return;
    if (gestureModeRef.current !== 'idle' || isDocumentGestureOpen()) return;
    if (!isPointerDownValid(event)) return;
    gesturePointerIdRef.current = event.pointerId;
    pointsRef.current = [];
    if (!activeLayer || !rasterBounds) return;

    const current = store.getCurrentState();
    if (
      current.documentId !== store.documentId ||
      current.documentRevision !== store.documentRevision ||
      current.historyIndex !== store.historyIndex ||
      current.branchRevision !== store.branchRevision ||
      current.activeLayerId !== activeLayerId ||
      current.totalSize.width !== totalSize.width ||
      current.totalSize.height !== totalSize.height ||
      !documentFrameEquals(current.documentFrame ?? documentFrameFromSize(current.totalSize), documentFrame) ||
      !sameLayerExceptPresentation(activeLayer, current.layers[activeLayer.id])
    ) {
      releasePointer();
      clearGesture();
      return;
    }

    event.preventDefault();

    const layerPoint = toLayerPoint(getLocalCoords(event), rasterBounds, documentFrame);

    // Sampled already: this press opens a drag, and the points accumulate on pointer-move.
    if (args.sampleColor) {
      // A stroke is refused here, before it claims anything, rather than throwing from the release after the drag:
      // an absent mode is the default, anything else must be one of the four. Refused at any opacity, because a
      // zero-opacity stroke commits nothing and would otherwise hide the corrupt setting until the opacity rose.
      const mode = args.mode ?? COLOR_REPLACEMENT_MODE_DEFAULT;
      if (!isColorReplacementMode(mode)) {
        console.error(COLOR_REPLACEMENT_INVALID_MODE, `Color Replacement has no mode ${describeMode(mode)}`);
        // Lets go of the pointer as well; nothing was claimed yet.
        clearGesture();
        return;
      }
      // Nothing to paint (PEWORK-2261): a held drag must not keep the document from Save or Undo.
      if (Number.isFinite(args.alpha) && args.alpha <= 0) {
        clearGesture();
        return;
      }
      if (!claimDocumentGesture('color-replacement', event.pointerId, claimReceiptRef)) {
        releasePointer();
        clearGesture();
        return;
      }
      claimedPointerIdRef.current = event.pointerId;
      claimedGestureRef.current = true;
      replaceGestureRef.current = {
        pointerId: event.pointerId,
        layerId: activeLayer.id,
        layer: activeLayer,
        documentId: current.documentId,
        documentRevision: current.documentRevision,
        historyIndex: current.historyIndex,
        branchRevision: current.branchRevision,
        totalSize: { ...current.totalSize },
        rasterBounds,
        documentFrame: { ...documentFrame },
        toolArgs: { ...args },
      };
      gestureModeRef.current = 'replace';
      pointsRef.current = [layerPoint];
      return;
    }

    // Keep the gesture mode stable across the patchToolArgs update below: React rerenders the
    // area as soon as the sample is set, but that pointer gesture is still only an eyedropper.
    gestureModeRef.current = 'sample';
    const bitmap = activeLayer.tmpCanvas ?? activeLayer.bitmap;
    if (!bitmap) {
      console.error(COLOR_REPLACEMENT_NO_LAYER_PIXELS, `the active layer ${activeLayer.id} has no bitmap to sample`);
      return;
    }

    const owner = admitRead(activeLayer.id, toolWorkingSetBytes(stagedSizeOf(activeLayer, bitmap), 1));
    if (!owner) return;
    try {
      const sampled = sampleLayerPixel(activeLayer, bitmap, layerPoint, owner.retire);
      // Outside the layer, or a fully transparent pixel: no colour to remember, so the tool stays in
      // its asking state rather than arming itself with a colour the user never chose.
      if (!sampled || sampled.a === 0) return;

      // `patchToolArgs`, not `setToolArgs`: this is a tool SETTING the user picks by clicking, the
      // same channel Tolerance and Limits travel on, and `util/settings.ts`'s arm for this tool omits
      // it — so switching away and back returns the tool to asking, which is what Photoshop does.
      patchToolArgs('color-replacement', { sampleColor: sampled });
    } finally {
      owner.release();
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'color-replacement') return;
    const gesture = replaceGestureRef.current;
    if (gestureModeRef.current !== 'replace' || !gesture?.toolArgs.sampleColor) return;
    if (gesture.pointerId !== event.pointerId || gesturePointerIdRef.current !== event.pointerId) return;
    if (!isMouseDown.current || !isPointerMoveValid(event)) return;
    if (!holdsDocumentGesture(claimReceiptRef.current) || !isReplacementGestureCurrent(gesture)) {
      clearGesture();
      return;
    }

    pointsRef.current.push(toLayerPoint(getLocalCoords(event), gesture.rasterBounds, gesture.documentFrame));
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (args.toolName !== 'color-replacement') return;
    if (gestureModeRef.current !== 'idle' && gesturePointerIdRef.current !== event.pointerId) return;
    if (!isPointerUpValid(event)) return;

    const gestureMode = gestureModeRef.current;
    const gesture = replaceGestureRef.current;
    const points = pointsRef.current;
    // Asked before the cleanup below releases the claim. An eyedropper press claims nothing.
    const revoked = gestureMode === 'replace' && !holdsDocumentGesture(claimReceiptRef.current);
    clearGesture();
    if (revoked || gestureMode !== 'replace' || !gesture?.toolArgs.sampleColor || points.length === 0) return;
    const current = store.getCurrentState();
    if (!isReplacementGestureCurrent(gesture, current)) return;
    const layer = current.layers[gesture.layerId];
    if (!layer) return;
    const gestureArgs = gesture.toolArgs;

    const coords = toLayerPoint(getLocalCoords(event), gesture.rasterBounds, gesture.documentFrame);
    const lastPoint = points[points.length - 1];
    if (!lastPoint || lastPoint.x !== coords.x || lastPoint.y !== coords.y) points.push(coords);

    // A new stroke always records its mode: an absent one means "drawn before Mode existed" to replay.
    const commitArgs: ColorReplacementToolArgs = {
      ...gestureArgs,
      mode: gestureArgs.mode ?? COLOR_REPLACEMENT_MODE_DEFAULT,
      color: current.color,
      points,
    };

    // Whether the drag replaced anything is decided HERE, on the same pixels, with the same
    // predicate and the same settings the processor will use. A drag that matched nothing ends the
    // gesture with no `updateLayerByTool`, so no `TOOL_ACTION` and no history row that changed
    // nothing. The plan is pure, so the two answers cannot disagree.
    const bitmap = layer.tmpCanvas ?? layer.bitmap;
    if (!bitmap) {
      console.error(
        COLOR_REPLACEMENT_NO_LAYER_PIXELS,
        `the active layer ${gesture.layerId} has no bitmap to replace in`
      );
      return;
    }

    const hasReplacementPlan = (retire: (raster: { width: number; height: number }) => void): boolean => {
      const staged = stageLayerPresentation(layer, bitmap);
      if (!staged) return false;

      const imageData = readStaged(staged, bitmap, retire);
      if (!imageData) {
        console.error(
          COLOR_REPLACEMENT_READBACK_UNAVAILABLE,
          `${gestureArgs.toolName} cannot read the active layer's pixels`
        );
        return false;
      }

      return createBoundedColorReplacementPlan(imageData, commitArgs) !== null;
    };
    // One owner from the read to the committed edit.
    const owner = admitRead(gesture.layerId, toolWorkingSetBytes(stagedSizeOf(layer, bitmap), 4, PLAN_BYTES_PER_PIXEL));
    if (!owner) return;
    try {
      if (!hasReplacementPlan(owner.retire)) return;
      const owed = owedReadRefusal('Color Replacement');
      if (owed) setNotice({ scope: noticeScope(gesture.layerId), refusal: owed });
      else updateLayerByTool({ id: gesture.layerId, toolArgs: commitArgs });
    } finally {
      owner.release();
    }
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (gesturePointerIdRef.current !== event.pointerId) return;
    clearGesture();
  };

  // No drag preview. Photoshop repaints the replaced pixels live on the overlay, and doing that
  // honestly needs the full-layer plan recomputed on every pointer move, which is a multi-megapixel
  // tolerance scan plus flood per move. A cheaper overlay that painted the brush swath regardless
  // of tolerance would show colour over pixels the commit is about to leave alone, which is a worse
  // lie than none. The commit happens on pointer-up, like the fill tools'.
  const shownNotice = notice?.scope === scopeKey && args.toolName === 'color-replacement' ? notice.refusal : null;

  return (
    <div
      className={`${className} ${args.sampleColor ? 'cursor-crosshair' : 'cursor-cell'}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      style={{ userSelect: 'none' }}
    >
      {shownNotice ? (
        <div className="pointer-events-none absolute left-2 top-2 z-10">
          <RasterCommandNotice id={SIZE_NOTICE_ID} refusal={shownNotice} />
        </div>
      ) : null}
    </div>
  );
};
