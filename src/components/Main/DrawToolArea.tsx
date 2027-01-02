import { type DragEvent, type PointerEvent, type RefObject, useCallback, useEffect, useRef } from 'react';
import {
  capturePaintSelectionSnapshot,
  createSelectionMaskCanvas,
  paintSelectionOverlapsRaster,
  rebasePaintSelectionSnapshot,
  type DrawToolArgs,
  type PaintSelectionSnapshot,
  setupDrawCtx,
} from '../../tools/draw.ts';
import { usePointerPosition, type PointerLossOutcome } from '../../hooks/usePointerPosition.ts';
import {
  claimDocumentGesture,
  holdsDocumentGesture,
  releaseDocumentGesture,
  type DocumentGestureReceipt,
} from '../../hooks/document-gesture.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { drawLine, pointsBoundingPosOutward } from '../../util/draw.ts';
import type { Point } from '../../contexts/general-types.ts';
import type { FullArgs } from '../../contexts/tool-types.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { clearCanvasBackingStore } from '../../util/canvas.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';
import { getActiveSelection } from '../../util/selection.ts';
import { isTileOutsideSupport, paintSelectionSupport, type SelectionSupport } from './selection-tile-support.ts';

/**
 * What the footer says when a finished stroke is refused (a stale document, another document gesture, an
 * unpublished render). The stroke is dropped, so the user must be told it was not added (PEWORK-617).
 */
const STROKE_REFUSED: RasterCommandRefusal = Object.freeze({
  code: 'commit-refused',
  message: 'The stroke could not be added. Nothing was changed.',
});

const SELECTION_MASK_TILE_SIZE = 256;
const PREVIEW_ALPHA_READBACK_TILE_SIZE = 256;
/** Small enough that an antialiased clip's coverage of the next device pixel rounds to nothing. */
const TILE_CLIP_SLACK = 1 / 1024;

function retireSelectionMaskTiles(cache: Map<string, OffscreenCanvas>) {
  if (cache.size === 0) return;
  const tiles = new Set(cache.values());
  cache.clear();
  for (const tile of tiles) releaseCanvas(tile);
}

/**
 * One run of device pixels of a mask tile along one axis. A `null` texel means the scaled tile covers each
 * pixel whole; otherwise the run is one pixel on a tile edge, which takes that texel at full coverage.
 */
type TileSpan = Readonly<{ start: number; length: number; texel: number | null }>;

/**
 * Split one axis of a tile into whole device pixels. A pixel belongs to the tile that holds its center, so
 * neighboring tiles never share one: two antialiased clips of a shared pixel leave part of the stroke behind
 * even where the selection is empty (PEWORK-2064).
 *
 * `backingEnd` is the canvas width or height, given for a tile that reaches the document edge. The canvas was
 * sized with the ratio as a double and the transform reports it in single precision, so the tile's own edge can
 * round to one pixel short of the canvas.
 */
function tileDeviceSpans(
  origin: number,
  size: number,
  scale: number,
  offset: number,
  backingEnd: number | null
): TileSpan[] {
  const low = origin * scale + offset;
  const high = (origin + size) * scale + offset;
  const start = Math.round(low);
  const end = backingEnd === null ? Math.round(high) : Math.min(backingEnd, Math.round(high) + 1);
  const wholeStart = Math.min(Math.max(Math.ceil(low), start), end);
  const wholeEnd = Math.max(Math.min(Math.floor(high), end), wholeStart);
  const edgePixel = (pixel: number): TileSpan => {
    const texel = Math.floor((pixel + 0.5 - offset) / scale) - origin;
    return { start: pixel, length: 1, texel: Math.min(Math.max(texel, 0), size - 1) };
  };

  const spans: TileSpan[] = [];
  for (let pixel = start; pixel < wholeStart; pixel += 1) spans.push(edgePixel(pixel));
  if (wholeEnd > wholeStart) spans.push({ start: wholeStart, length: wholeEnd - wholeStart, texel: null });
  for (let pixel = wholeEnd; pixel < end; pixel += 1) spans.push(edgePixel(pixel));
  return spans;
}

function reportPreviewCleanupFailure(error: unknown) {
  try {
    console.error('Unable to clean up the Draw preview', error);
  } catch {
    // Cleanup diagnostics cannot change the drawing or commit outcome.
  }
}

function clearFinishedPreview(ctx: CanvasRenderingContext2D) {
  try {
    clearCanvasBackingStore(ctx);
  } catch (error) {
    reportPreviewCleanupFailure(error);
  }
}

function paintInSavedContext(ctx: CanvasRenderingContext2D, paint: () => void) {
  ctx.save();
  try {
    paint();
  } catch (error) {
    try {
      ctx.restore();
    } catch (restoreError) {
      reportPreviewCleanupFailure(restoreError);
    }
    throw error;
  }
  ctx.restore();
}

/**
 * The logical range of the tiles that own a backing pixel which `from`..`to` touches. Below a scale of 1 a
 * pixel reaching into the range can belong to the tile next to it, so the logical bounds alone miss it.
 */
function tileRange(from: number, to: number, scale: number, offset: number, limit: number) {
  const firstTouched = (Math.floor(from * scale + offset) - offset) / scale;
  return {
    first: Math.floor(firstTouched / SELECTION_MASK_TILE_SIZE) * SELECTION_MASK_TILE_SIZE,
    end: Math.min(limit, (Math.ceil(to * scale + offset) - offset) / scale),
  };
}

/** Keep the preview pixels of one device run of a tile only as far as the tile's mask covers them. */
function clipPreviewRun(
  ctx: CanvasRenderingContext2D,
  tile: OffscreenCanvas,
  origin: Point,
  column: TileSpan,
  row: TileSpan,
  scale: DOMMatrix,
  slack: number
) {
  paintInSavedContext(ctx, () => {
    // Porter-Duff destination-in is unbounded: without this clip each draw would clear destination
    // pixels outside its own rectangle and erase prior tiles. It is set in whole device pixels.
    // Where the tile's own edges fall between pixels, the slack keeps the clip antialiased as before:
    // a hard clip makes Chrome pick other mask texels where a pixel center lands between two of them.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(column.start - slack, row.start - slack, column.length + slack * 2, row.length + slack * 2);
    ctx.clip();
    const wholeX = column.texel === null;
    const wholeY = row.texel === null;
    // A whole run keeps the preview's own scale on its axis; an edge pixel is addressed directly.
    ctx.setTransform(wholeX ? scale.a : 1, 0, 0, wholeY ? scale.d : 1, wholeX ? scale.e : 0, wholeY ? scale.f : 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.globalAlpha = 1;
    if (wholeX && wholeY) {
      ctx.drawImage(tile, origin.x, origin.y);
      return;
    }
    const sourceWidth = wholeX ? tile.width : 1;
    const sourceHeight = wholeY ? tile.height : 1;
    ctx.drawImage(
      tile,
      column.texel ?? 0,
      row.texel ?? 0,
      sourceWidth,
      sourceHeight,
      wholeX ? origin.x : column.start,
      wholeY ? origin.y : row.start,
      sourceWidth,
      sourceHeight
    );
  });
}

/**
 * Read the already-clipped live preview to decide whether this stroke can create visible paint.
 * The conservative raster-bounds check alone can find a selection elsewhere inside a diagonal
 * stroke's rectangular bounds, even when the actual path misses it and commit would be transparent.
 */
function hasVisibleSelectionPreview(ctx: CanvasRenderingContext2D, points: Point[], lineWidth: number): boolean | null {
  if (points.length === 0) return false;

  const bounds = pointsBoundingPosOutward({ points, lineWidth });
  const matrix = ctx.getTransform();
  const corners = [
    { x: bounds.x, y: bounds.y },
    { x: bounds.x + bounds.width, y: bounds.y },
    { x: bounds.x, y: bounds.y + bounds.height },
    { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
  ].map(({ x, y }) => ({
    x: matrix.a * x + matrix.c * y + matrix.e,
    y: matrix.b * x + matrix.d * y + matrix.f,
  }));
  if (corners.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) return null;

  const left = Math.max(0, Math.floor(Math.min(...corners.map(({ x }) => x))));
  const top = Math.max(0, Math.floor(Math.min(...corners.map(({ y }) => y))));
  const right = Math.min(ctx.canvas.width, Math.ceil(Math.max(...corners.map(({ x }) => x))));
  const bottom = Math.min(ctx.canvas.height, Math.ceil(Math.max(...corners.map(({ y }) => y))));
  if (left >= right || top >= bottom) return false;

  // Tool previews are rendered locally, so this readback cannot be tainted by user-supplied image
  // data. If a browser loses the context or refuses readback, preserve the stroke instead of
  // discarding a potentially visible edit.
  try {
    for (let y = top; y < bottom; y += PREVIEW_ALPHA_READBACK_TILE_SIZE) {
      const height = Math.min(PREVIEW_ALPHA_READBACK_TILE_SIZE, bottom - y);
      for (let x = left; x < right; x += PREVIEW_ALPHA_READBACK_TILE_SIZE) {
        const width = Math.min(PREVIEW_ALPHA_READBACK_TILE_SIZE, right - x);
        const pixels = ctx.getImageData(x, y, width, height).data;
        for (let alphaIndex = 3; alphaIndex < pixels.length; alphaIndex += 4) {
          if (pixels[alphaIndex] > 0) return true;
        }
      }
    }
    return false;
  } catch {
    return null;
  }
}

type DrawHandlerProps = {
  className?: string;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

export const DrawToolArea = ({ className, overlayCtxRef }: DrawHandlerProps) => {
  const [
    {
      containerRef,
      totalSize,
      documentFrame: currentFrame,
      selections,
      activeSelectionId,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
      activeLayerId,
    },
  ] = useStore();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { createLayerFromTool } = useLayers();
  const { toolArgs } = useCurrentTool();

  const args = toolArgs as DrawToolArgs;
  const isPaintTool = toolArgs.toolName === 'brush' || toolArgs.toolName === 'pencil';
  const pointsRef = useRef<Point[]>([]);
  const pointTimesRef = useRef<number[]>([]);
  const currentPointRef = useRef<Point | null>(null);
  const sprayStartedAtRef = useRef<number | null>(null);
  const sprayStrokeActiveRef = useRef(false);
  const frameRequested = useRef<{ id: number } | null>(null);
  const strokeSelectionRef = useRef<PaintSelectionSnapshot | null>(null);
  /** Document-space bounds of the captured selection's coverage; `null` builds a mask for every tile. */
  const strokeSupportRef = useRef<SelectionSupport | null>(null);
  const selectionMaskTilesRef = useRef<Map<string, OffscreenCanvas>>(new Map());
  /**
   * The pointer id this component's own claim was taken with. The cancel handler and the unmount
   * cleanup never see a pointer event, so the id is kept here for every release route to name the
   * claim it is releasing.
   */
  const claimedPointerIdRef = useRef<number | null>(null);
  const claimReceiptRef = useRef<DocumentGestureReceipt | null>(null);

  const { isPointerDownValid, isPointerMoveValid, isPointerUpValid, getLocalCoords, isMouseDown, releasePointer } =
    usePointerPosition({
      ref: containerRef,
      imageSize: totalSize,
      // The stroke ends here as well when the pointerup never reaches this element (see `finishLostStroke`).
      onPointerLost: (outcome) => finishLostStroke(outcome),
    });

  const cancelDrawingFrame = useCallback(() => {
    const pending = frameRequested.current;
    frameRequested.current = null;
    if (pending) cancelAnimationFrame(pending.id);
  }, []);

  const resetStroke = useCallback(() => {
    cancelDrawingFrame();
    sprayStrokeActiveRef.current = false;
    pointsRef.current = [];
    pointTimesRef.current = [];
    currentPointRef.current = null;
    sprayStartedAtRef.current = null;
    strokeSelectionRef.current = null;
    strokeSupportRef.current = null;
    retireSelectionMaskTiles(selectionMaskTilesRef.current);
  }, [cancelDrawingFrame]);

  function scheduleDrawingFrame() {
    const request: { id: number } = {
      id: requestAnimationFrame((time) => {
        if (frameRequested.current !== request) return;
        frameRequested.current = null;
        if (!holdsDocumentGesture(claimReceiptRef.current)) {
          abortStroke();
          return;
        }
        try {
          flushDrawingFrame(time);
        } catch (error) {
          abortFailedPreview(error);
        }
      }),
    };
    frameRequested.current = request;
  }

  const appendSpraySample = (point: Point, time: number) => {
    const startedAt = sprayStartedAtRef.current;
    if (startedAt === null) return;

    // Preserve the initial dab, then extend one stationary endpoint so held Flow accrues without
    // storing a point for every animation frame.
    const elapsed = Math.max(pointTimesRef.current[pointTimesRef.current.length - 1] ?? 0, time - startedAt);
    const points = pointsRef.current;
    const lastPoint = points[points.length - 1];
    if (!lastPoint || lastPoint.x !== point.x || lastPoint.y !== point.y) {
      points.push(point);
      pointTimesRef.current.push(elapsed);
    } else if (points.length === 1 && elapsed > (pointTimesRef.current[0] ?? 0)) {
      points.push(point);
      pointTimesRef.current.push(elapsed);
    } else if (points.length > 1) {
      pointTimesRef.current[pointTimesRef.current.length - 1] = elapsed;
    }
  };

  const selectionMaskTileSize = (tileX: number, tileY: number) => ({
    width: Math.min(SELECTION_MASK_TILE_SIZE, totalSize.width - tileX),
    height: Math.min(SELECTION_MASK_TILE_SIZE, totalSize.height - tileY),
  });

  const getSelectionMaskTile = (selection: PaintSelectionSnapshot, tileX: number, tileY: number): OffscreenCanvas => {
    const key = `${tileX}:${tileY}`;
    const cached = selectionMaskTilesRef.current.get(key);
    if (cached) return cached;

    const tileSize = selectionMaskTileSize(tileX, tileY);
    const documentOrigin = canvasToDocumentPoint({ x: tileX, y: tileY }, documentFrame);
    const snapshot = rebasePaintSelectionSnapshot(selection, documentOrigin);
    const canvas = createSelectionMaskCanvas(snapshot, tileSize);
    selectionMaskTilesRef.current.set(key, canvas);
    return canvas;
  };

  const clipPreviewToSelection = (ctx: CanvasRenderingContext2D) => {
    const selection = strokeSelectionRef.current;
    if (!isPaintTool || !selection || pointsRef.current.length === 0) return;

    const bounds = pointsBoundingPosOutward({ points: pointsRef.current, lineWidth: args.lineWidth });
    const left = Math.max(0, Math.floor(bounds.x));
    const top = Math.max(0, Math.floor(bounds.y));
    const right = Math.min(totalSize.width, Math.ceil(bounds.x + bounds.width));
    const bottom = Math.min(totalSize.height, Math.ceil(bounds.y + bounds.height));
    if (right <= left || bottom <= top) {
      clearCanvasBackingStore(ctx);
      return;
    }

    const support = strokeSupportRef.current;
    const scale = ctx.getTransform();
    const across = tileRange(left, right, scale.a, scale.e, totalSize.width);
    const down = tileRange(top, bottom, scale.d, scale.f, totalSize.height);
    for (let tileY = down.first; tileY < down.end; tileY += SELECTION_MASK_TILE_SIZE) {
      for (let tileX = across.first; tileX < across.end; tileX += SELECTION_MASK_TILE_SIZE) {
        const size = selectionMaskTileSize(tileX, tileY);
        const lastColumn = tileX + size.width === totalSize.width ? ctx.canvas.width : null;
        const lastRow = tileY + size.height === totalSize.height ? ctx.canvas.height : null;
        const columns = tileDeviceSpans(tileX, size.width, scale.a, scale.e, lastColumn);
        const rows = tileDeviceSpans(tileY, size.height, scale.d, scale.f, lastRow);
        const origin = canvasToDocumentPoint({ x: tileX, y: tileY }, documentFrame);
        if (support && isTileOutsideSupport(support, origin, size)) {
          // No coverage can reach this tile, so its stroke pixels are erased without building a mask.
          paintInSavedContext(ctx, () => {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            for (const column of columns) {
              for (const row of rows) ctx.clearRect(column.start, row.start, column.length, row.length);
            }
          });
          continue;
        }
        const tile = getSelectionMaskTile(selection, tileX, tileY);
        const wholePixelEdges = [
          tileX * scale.a + scale.e,
          (tileX + size.width) * scale.a + scale.e,
          tileY * scale.d + scale.f,
          (tileY + size.height) * scale.d + scale.f,
        ].every(Number.isInteger);
        const slack = wholePixelEdges ? 0 : TILE_CLIP_SLACK;
        for (const column of columns) {
          for (const row of rows) clipPreviewRun(ctx, tile, { x: tileX, y: tileY }, column, row, scale, slack);
        }
      }
    }
  };

  // One stroke, one bracket, one repaint. `drawLine` re-strokes the whole accumulated path on
  // every call, so the repaint is coalesced into a single animation frame exactly as
  // `ShapeToolArea`/`useRect` already do: a pointer that carries several moves per display
  // frame otherwise repaints several times for one visible frame, and each repaint costs more than
  // the last.
  //
  // The `save()`/`restore()` around `setupDrawCtx` is not optional decoration. The tool overlay is
  // ONE 2D context for the whole session that every tool area is handed, `setupDrawCtx` writes
  // `globalAlpha` (and the composite operator) and leaves them, and the brush default is 0.9 — so
  // an unbracketed writer leaves the next tool painting at the previous tool's alpha. It cannot
  // live inside `setupDrawCtx` itself: `drawLine` reads what it wrote, and this function is called
  // once per frame against one context. Bracketing per paint also means no save level can outlive
  // the gesture, whatever happens to the pointer.
  const flushDrawingFrame = (frameTime?: number) => {
    if (frameTime !== undefined && sprayStrokeActiveRef.current && currentPointRef.current) {
      appendSpraySample(currentPointRef.current, frameTime);
    }

    const ctx = overlayCtxRef.current;
    if (!ctx) return;

    clearCanvasBackingStore(ctx);

    const documentPoints = pointsRef.current.map((point) => canvasToDocumentPoint(point, documentFrame));
    const rasterPosition = pointsBoundingPosOutward({ points: documentPoints, lineWidth: args.lineWidth });
    const canvasOrigin = {
      x: rasterPosition.x - documentFrame.x,
      y: rasterPosition.y - documentFrame.y,
    };
    const previewArgs = {
      ...args,
      points: documentPoints.map((point) => ({
        x: point.x - rasterPosition.x,
        y: point.y - rasterPosition.y,
      })),
      ...(args.penType === 'spray' ? { pointTimes: pointTimesRef.current } : {}),
    };
    paintInSavedContext(ctx, () => {
      // Draw the preview from the same crop-local path coordinates that commit rasterizes, then
      // place that cropped path at its document origin. Canvas can change endpoint antialiasing when
      // a path is rasterized at full-canvas coordinates versus translated crop-local coordinates.
      ctx.translate(canvasOrigin.x, canvasOrigin.y);
      setupDrawCtx(ctx, previewArgs);
      drawLine({
        args: previewArgs,
        ctx,
      });
    });

    clipPreviewToSelection(ctx);

    if (sprayStrokeActiveRef.current) {
      scheduleDrawingFrame();
    }
  };

  function releaseDocumentClaim() {
    releaseDocumentGesture('brush-stroke', claimedPointerIdRef.current, claimReceiptRef.current);
    claimedPointerIdRef.current = null;
    claimReceiptRef.current = null;
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!overlayCtxRef.current) return;
    // A press that could draw nothing claims neither the pointer nor the document. A pointer that already owns a
    // stroke still goes to the hook, which is how a lost release is noticed.
    const inkless = args.alpha === 0 && args.blockStamp !== true;
    if (inkless && claimedPointerIdRef.current !== event.pointerId) return;
    if (!isPointerDownValid(event)) return;
    if (inkless) {
      releasePointer();
      return;
    }

    // The stroke commits from `handlePointerUp`, so the press-to-release window is exactly the
    // window a document-mutating shortcut would corrupt: an undo there replaces `selections` from
    // the SAME history array, so `history.length` never moves and the pending commit's
    // `entries.slice(0, cursor + 1)` truncates the redo tail with no other symptom. Claimed after
    // `isPointerDownValid`, so a refused press claims nothing, and only when the claim succeeded, so
    // a loser never records an id it does not own.
    if (!claimDocumentGesture('brush-stroke', event.pointerId, claimReceiptRef)) {
      releasePointer();
      return;
    }
    claimedPointerIdRef.current = event.pointerId;

    try {
      resetStroke();
      const activeSelection = isPaintTool ? getActiveSelection(selections ?? [], activeSelectionId ?? null) : null;
      strokeSelectionRef.current = activeSelection ? capturePaintSelectionSnapshot(activeSelection) : null;
      strokeSupportRef.current = strokeSelectionRef.current ? paintSelectionSupport(strokeSelectionRef.current) : null;

      const point = getLocalCoords(event);
      pointsRef.current = [point];
      currentPointRef.current = point;
      pointTimesRef.current = args.penType === 'spray' ? [0] : [];
      sprayStartedAtRef.current = args.penType === 'spray' ? performance.now() : null;
      sprayStrokeActiveRef.current = args.penType === 'spray';

      // Synchronous, deliberately: this is the only paint a single-point stroke gets, and waiting
      // for a frame would leave a click with no visible mark until the pointer moved again.
      flushDrawingFrame();
      if (sprayStrokeActiveRef.current && frameRequested.current === null) {
        scheduleDrawingFrame();
      }
    } catch (error) {
      abortFailedPreview(error);
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isMouseDown.current || !isPointerMoveValid(event)) return;
    if (!holdsDocumentGesture(claimReceiptRef.current)) {
      abortStroke();
      return;
    }

    try {
      const point = getLocalCoords(event);
      currentPointRef.current = point;
      if (sprayStrokeActiveRef.current) appendSpraySample(point, performance.now());
      else pointsRef.current.push(point);

      if (frameRequested.current !== null) return;

      scheduleDrawingFrame();
    } catch (error) {
      abortFailedPreview(error);
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!isPointerUpValid(event)) return;

    let point: Point;
    try {
      point = getLocalCoords(event);
    } catch (error) {
      abortFailedPreview(error);
    }
    commitStroke(point);
  };

  /**
   * The stroke's one commit, run from the release and from `finishLostStroke`. `coords` is where the
   * pointer was at the end; it is appended when it differs from the last point, as the release always did.
   */
  function commitStroke(coords: Point) {
    // A stroke whose claim was taken from it commits nothing: asked before the release below, which ends the claim.
    if (!holdsDocumentGesture(claimReceiptRef.current)) {
      abortStroke();
      return;
    }
    // First, and inside the branch: a release the validator refuses — a foreign pointer — must not
    // hand the document back on the first pointer's behalf, and this runs before every early return
    // in the commit path below.
    releaseDocumentClaim();
    const wasSpray = sprayStrokeActiveRef.current;
    sprayStrokeActiveRef.current = false;

    // The final flush below consumes the live tiles before the stroke gives them back.
    cancelDrawingFrame();
    try {
      // The opacity can reach zero while the stroke is held; it must not add a layer nobody can see.
      if (args.alpha === 0 && args.blockStamp !== true) return;
      currentPointRef.current = coords;
      const lastPoint = pointsRef.current[pointsRef.current.length - 1];
      if (wasSpray) {
        appendSpraySample(coords, performance.now());
      } else if (!lastPoint || lastPoint.x !== coords.x || lastPoint.y !== coords.y) {
        pointsRef.current.push(coords);
      }

      // Always flush the final pointer-up coordinate before commit so ordinary strokes do not lose
      // their tail. A selected stroke also needs that final clipped preview before checking whether
      // any visible pixels were painted; its rectangular bounds alone can overlap a distant selection.
      flushDrawingFrame();
      retireSelectionMaskTiles(selectionMaskTilesRef.current);

      const oldPoints = pointsRef.current.map((point) => canvasToDocumentPoint(point, documentFrame));
      const pos = pointsBoundingPosOutward({ points: oldPoints, lineWidth: args.lineWidth });
      const newPoints = oldPoints.map((point) => ({ x: point.x - pos.x, y: point.y - pos.y }));
      const capturedSelection = isPaintTool ? strokeSelectionRef.current : null;
      const selection = capturedSelection ? rebasePaintSelectionSnapshot(capturedSelection, pos) : undefined;

      if (selection && !paintSelectionOverlapsRaster(selection, { width: pos.width, height: pos.height })) return;

      const overlayContext = overlayCtxRef.current;
      if (
        selection &&
        overlayContext &&
        hasVisibleSelectionPreview(overlayContext, pointsRef.current, args.lineWidth) === false
      )
        return;

      const finalArgs = {
        ...toolArgs,
        points: newPoints,
        ...(wasSpray ? { pointTimes: [...pointTimesRef.current] } : {}),
        ...(selection ? { selection } : {}),
      } as FullArgs['args'];
      const fullArgs: FullArgs = {
        args: finalArgs,
        pos,
      };

      // `null` is a refusal (a stale document, another document gesture, an unpublished render). The stroke is
      // abandoned, not retried: replaying it later could land it in a document it was not drawn on. The reset below
      // therefore runs for both answers, so a refused stroke keeps no claim, no samples and no overlay, and the next
      // press starts clean. The user is told in the footer, scoped to the state this render saw (as Invert does):
      // the footer commits that same scope, so the reason shows while the document, its history position and the
      // active layer are still the ones the stroke ran against. If any of them has moved on, the footer retires the
      // reason, which is right: it described a state the user has left.
      if (createLayerFromTool(fullArgs) === null) {
        reportCommandRefusal(
          STROKE_REFUSED,
          commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
        );
      } else {
        // As Invert does on success: an older refusal must not come back when undo returns to the state it was reported in.
        clearCommandStatus();
      }
    } finally {
      resetStroke();
      if (overlayCtxRef.current) clearFinishedPreview(overlayCtxRef.current);
    }
  }

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    // Cancellation belongs to one pointer stream. A second pointer can cancel while this stroke
    // still owns the document, so only the pointer that opened this claim may abort its preview.
    if (claimedPointerIdRef.current !== event.pointerId) return;

    abortStroke();
  };

  /** Drop the stroke without committing: no layer, no history state, no preview. */
  function abortStroke() {
    releasePointer();
    releaseDocumentClaim();
    resetStroke();
    if (overlayCtxRef.current) clearFinishedPreview(overlayCtxRef.current);
  }

  function abortFailedPreview(error: unknown): never {
    try {
      abortStroke();
    } catch (cleanupError) {
      reportPreviewCleanupFailure(cleanupError);
    }
    throw error;
  }

  /**
   * The stroke's pointer is gone and its `pointerup` never reached `handlePointerUp` (PEWORK-213:
   * a release swallowed or delivered to another element, a capture that was lost, or the same pointer
   * pressing again). `usePointerPosition` has already dropped the pointer.
   *
   * `'ended'` commits the stroke the way the release would, because that is what the user did: a mouse
   * released outside the canvas or the window after drawing is a finished stroke, as in any raster
   * editor. It commits the path that was previewed (the last point seen), and adds no point of its own:
   * a lost release has no reliable position. `'cancelled'` is the browser killing the pointer, and takes
   * the app's pointercancel convention: abort, commit nothing.
   *
   * Window `blur` deliberately does not reach here: it neither ends nor cancels a pointer's stream.
   */
  function finishLostStroke(outcome: PointerLossOutcome) {
    // No stroke of this component's own is open: the press was refused (claim lost), or already ended.
    if (claimedPointerIdRef.current === null) return;

    const lastPoint = currentPointRef.current;
    if (outcome === 'ended' && lastPoint) commitStroke(lastPoint);
    else abortStroke();
  }

  useEffect(() => {
    // Captured in the BODY, not read in the cleanup: React detaches refs in the mutation phase,
    // before passive destroys run, so `overlayCtxRef.current` is already null by the time this
    // returns.
    const ctx = overlayCtxRef.current;

    return () => {
      // Invalidate queued paints before retiring the preview that belongs to this mount.
      resetStroke();
      // An unmount between claim and commit is an abort like any other.
      releaseDocumentClaim();

      // The overlay canvas is shared, long-lived and only ever `display`-toggled
      // (`Main.tsx:239-284`), which never touches a backing store, and the pointer-up clear at :146
      // never runs for a gesture the user abandoned by switching tools — which is the ordinary way a
      // stroke ends. Without this the last previewed stroke stays painted over the next tool's
      // document. Safe for the reason it is safe in `useRect` and `MagicWandToolArea`: exactly one
      // tool area is mounted at a time, and React runs passive destroys before passive creates, so
      // an outgoing area's cleanup cannot wipe the incoming area's mount paint. The size is read off
      // `ctx.canvas` at call time rather than off `totalSize` for the same reason as in `useRect`:
      // a render-scope size frozen into this cleanup under-clears after a document resize.
      if (ctx) clearFinishedPreview(ctx);
    };
  }, [overlayCtxRef, resetStroke]);

  return (
    <div
      className={`${className} cursor-draw`}
      // A press inside a text selection that spans this surface (one left by a drag without pointer capture, or Select
      // All) is a text-drag candidate, and Chrome starts that drag as soon as the pointer moves (macOS after 150 ms):
      // the browser then cancels the mouse pointer and the stroke is lost. There is no text to drag on a drawing surface.
      onDragStart={handleDragStart}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    />
  );
};
