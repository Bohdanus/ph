import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';

import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useWorkspaceFitScale } from '../../hooks/useWorkspaceFitScale.ts';
import { useDevicePixelRatio } from '../../hooks/useDevicePixelRatio.ts';
import { useDisplayBackingRevision } from '../../contexts/display-backing.ts';
import { DEFAULT_VIEW_STATE, effectiveViewZoom } from '../../contexts/view-state.ts';
import { clearCanvasBackingStore, resetOverlayAlpha } from '../../util/canvas.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import { COLOR_SAMPLER_HIT_RADIUS, type ColorSampler, type ColorSamplerToolArgs } from '../../tools/colorSampler.ts';
import { readColorSampler } from '../../tools/color-sampler-readback.ts';
import { captureSamplingSource, isAcceptedPhoto } from './samplingSource.ts';
import {
  addColorSampler,
  colorSamplerAt,
  moveColorSampler,
  removeColorSampler,
  syncColorSamplerFrame,
  colorSamplerEpoch,
  isCurrentColorSampler,
  useColorSamplers,
} from '../../tools/color-sampler-store.ts';

type ColorSamplerToolAreaProps = {
  className?: string;
  overlayCtxRef?: RefObject<CanvasRenderingContext2D | null>;
};

type SamplerDrag = {
  sampler: ColorSampler;
  epoch: number;
  pointerId: number;
  /** The photo the press began on, and the replacement of it: a same-id reset keeps the marker list's identity. */
  documentId: string;
  documentRevision: number;
};

const isCurrentDrag = (drag: SamplerDrag) => isCurrentColorSampler(drag.sampler, drag.epoch);

/** The marker's arm half-width in screen (CSS) px, before the division by the screen scale. */
const MARKER_ARM_CSS = 7;

/** The label's offset beside the marker, in screen (CSS) px. */
const LABEL_OFFSET_CSS = 10;

/** The label's text size, in screen (CSS) px. */
const LABEL_FONT_CSS = 12;

/** The marker's outline, drawn two-tone for the Ruler's reason: readable over any photograph. */
const MARKER_DARK = '#1a1a1a';
const MARKER_LIGHT = '#ffffff';

/**
 * Draws one sampler: a crosshair with its number beside it.
 *
 * **A crosshair, and the glyph is not sourced.** Every description of Photoshop's marker agrees it
 * is a small glyph plus a sequential number and disagrees about the glyph: a crosshair in one
 * source, a target icon in another, and no Adobe sentence describes it at all. A crosshair is the
 * shape this tool's own cursor already is (`cursor-crosshair`, the Eyedropper's too), so the marker
 * reads as the same instrument rather than as a borrowed icon, and the disagreement is recorded
 * rather than papered over.
 *
 * **Drawn twice, dark then light**, so it survives a white document and a dark photograph alike —
 * `RulerToolArea`'s rule and its reason, reused rather than reinvented.
 *
 * `screenScale` is how many screen (CSS) pixels one document pixel occupies: the contain fit times the
 * effective view zoom. Every size here, the label's text included, is a screen size divided by it, so
 * the whole marker keeps its on-screen size at any fit or zoom.
 */
export const drawColorSamplerMarker = (
  ctx: CanvasRenderingContext2D,
  sampler: ColorSampler,
  screenScale: number
): void => {
  // A 0 scale is the unmeasured case, and dividing by it would put `Infinity` into every line width.
  const scale = screenScale || 1;
  const arm = MARKER_ARM_CSS / scale;
  const lineWidth = 1 / scale;
  const { x, y } = sampler.point;

  ctx.save();
  try {
    for (const [width, stroke] of [
      [lineWidth + 2 / scale, MARKER_DARK],
      [lineWidth, MARKER_LIGHT],
    ] as const) {
      ctx.beginPath();
      ctx.moveTo(x - arm, y);
      ctx.lineTo(x + arm, y);
      ctx.moveTo(x, y - arm);
      ctx.lineTo(x, y + arm);
      ctx.lineWidth = width;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    }

    // The number, which is the half of the marker Adobe's own sources agree on: they describe an
    // index label "#1", "#2", … beside the glyph. The text size is divided by the screen scale like
    // everything else, so the label stays 12 screen pixels tall: a fixed document-pixel size would
    // shrink to an unreadable smudge at 25% and grow to a slab at 800%.
    ctx.font = `${LABEL_FONT_CSS / scale}px sans-serif`;
    ctx.textBaseline = 'middle';
    const at = { x: x + LABEL_OFFSET_CSS / scale, y };
    ctx.lineWidth = 3 / scale;
    ctx.strokeStyle = MARKER_DARK;
    ctx.strokeText(String(sampler.id), at.x, at.y);
    ctx.fillStyle = MARKER_LIGHT;
    ctx.fillText(String(sampler.id), at.x, at.y);
  } finally {
    ctx.restore();
  }
};

/**
 * Whether a point is inside the document frame.
 *
 * The frame is `[0, 0, totalSize]` in overlay-canvas pixels: `totalSize` is
 * `documentFrameSize(documentFrame)`, so the origin here is the FRAME origin and this deliberately
 * does not subtract `documentFrame.x` — the same rule `RulerToolArea` states, for the same reason.
 */
const isInsideFrame = (point: Point, frame: Size): boolean =>
  point.x >= 0 && point.y >= 0 && point.x < frame.width && point.y < frame.height;

/**
 * The Color Sampler records NO history state.
 *
 * Adobe's line is that the tool "displays color values for up to four areas", and a measurement is
 * not part of the document. So this area dispatches nothing at all: no `COMMIT_DOCUMENT_EDIT`, no
 * `TOOL_ACTION`, no layer, no durable operation. That is also why there is no entry in
 * `src/tools/toolProcessors.ts` — the Color Sampler is in `PIXEL_FREE_TOOLS` — and why there is no
 * `updateLayerByTool` call here to make.
 *
 * **The colour is read, never written.** The Eyedropper beside it ends its handler in a `SET_COLOR`
 * dispatch; this one ends in a store write, and the store is module state rather than
 * `StoreContext` precisely because a sample is not a document fact.
 *
 * Four gestures, all of them Adobe's own:
 * - **click** places: "Click where you want to place a sampler."
 * - **drag a marker** moves it: "To move a color sampler, drag the sampler to the new location."
 * - **drag a marker out of the frame** deletes it: "To delete a color sampler, drag the sampler out
 *   of the document window."
 * - **Alt/Option-click a marker** deletes it: "hold down Alt (Windows) or Option (Mac OS) until the
 *   pointer becomes a scissors and click the sampler." The scissors CURSOR is not drawn — this app
 *   has no cursor registry, and a cursor is chrome the repository has no place to name — but the
 *   gesture it accompanies is the one Adobe uses it for, and it is implemented.
 * <https://helpx.adobe.com/photoshop/using/viewing-histograms-pixel-values.html>
 */
export const ColorSamplerToolArea = ({ className, overlayCtxRef }: ColorSamplerToolAreaProps) => {
  const [store] = useStore();
  const { containerRef, totalSize, documentId, documentRevision, documentFrame, viewState, getCurrentState } = store;
  const frame = documentFrame;
  const { toolArgs } = useCurrentTool();
  const samplers = useColorSamplers();

  const {
    getLocalCoords,
    isPointerDownValid,
    isPointerMoveValid,
    isPointerUpValid,
    pointerIdRef,
    releasePointer,
    dimensionsRef,
  } = usePointerPosition({
    ref: containerRef,
    imageSize: totalSize,
  });

  // The overlay is drawn in document pixels and shown through the contain fit AND the view zoom, so a
  // marker that is a fixed number of screen pixels divides by both (logical scale, not DPR: the
  // backing-store ratio is already in the canvas transform). Both are reactive, so a keyboard zoom, a
  // workspace resize or a display-density change repaints the markers, as `RulerToolArea` does.
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const backingRevision = useDisplayBackingRevision();
  const screenScale = fitScale * effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE);

  const draggingRef = useRef<SamplerDrag | null>(null);
  const [preview, setPreview] = useState<{ drag: SamplerDrag; point: Point } | null>(null);

  const clearDrag = () => {
    const drag = draggingRef.current;
    draggingRef.current = null;
    setPreview(null);
    return drag;
  };

  // A change of document id, frame origin or frame size means the samplers no longer belong to the frame
  // on screen, and the store drops them. See the store's own doc.
  // This effect can run after the Store accepted another photo, whose list is not this render's to reset.
  useEffect(() => {
    const rendered = { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
    if (!isAcceptedPhoto(getCurrentState(), { documentId, documentRevision, documentFrame: rendered })) return;
    syncColorSamplerFrame({ documentId, ...rendered });
  }, [documentId, documentRevision, frame.x, frame.y, frame.width, frame.height, getCurrentState]);

  useEffect(() => {
    const ctx = overlayCtxRef?.current;
    if (!ctx) return;
    // `resetOverlayAlpha` before the clear, not after: the overlay is ONE 2D context for the whole
    // session, so a previous tool's `globalAlpha` leaks into this one's stroke.
    resetOverlayAlpha(ctx);
    clearCanvasBackingStore(ctx);
    for (const sampler of samplers) {
      const displayed =
        preview && preview.drag.sampler === sampler && isCurrentDrag(preview.drag)
          ? { ...sampler, point: preview.point }
          : sampler;
      drawColorSamplerMarker(ctx, displayed, screenScale);
    }
    // `devicePixelRatio` and `backingRevision` are dependencies without being read: on either, Main may reset the
    // overlay's backing store (which wipes the pixels), and this repaint runs after that layout effect.
  }, [samplers, preview, screenScale, devicePixelRatio, backingRevision, overlayCtxRef]);

  // The overlay canvas is shared, so this area owns clearing what it drew. The size is read off the
  // canvas at call time rather than off `totalSize`, which is what keeps a resize from under-clearing.
  useEffect(
    () => () => {
      const ctx = overlayCtxRef?.current;
      if (!ctx) return;
      clearCanvasBackingStore(ctx);
    },
    [overlayCtxRef]
  );

  /** Whether a held marker is still the accepted photo's, in the marker list it was picked up from. */
  const isHeldDrag = (drag: SamplerDrag) =>
    drag.documentId === documentId &&
    drag.documentRevision === documentRevision &&
    captureSamplingSource(store).isCurrent() &&
    isCurrentDrag(drag);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (toolArgs.toolName !== 'color-sampler') return;
    const source = captureSamplingSource(store);
    if (!source.isCurrent() || !isPointerDownValid(event)) return;
    // Admission calls out (the viewport measurement, pointer capture), and another photo can be accepted from there.
    if (!source.isCurrent()) {
      releasePointer();
      return;
    }
    clearDrag();
    event.preventDefault();

    const pointer = getLocalCoords(event);
    // The grab area is as large on screen as the marker, whatever the zoom. The fit is the one this press was just admitted with.
    const pressScale = dimensionsRef.current.scale * effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE);
    const hit = colorSamplerAt(pointer, COLOR_SAMPLER_HIT_RADIUS / pressScale);

    // The Alt/Option delete, which is checked BEFORE the drag because it is a deletion and a drag
    // would otherwise pick the same marker up.
    if (hit && event.altKey) {
      removeColorSampler(hit.id);
      return;
    }

    // A press inside a marker moves it. Adobe does not publish a tolerance, so
    // `COLOR_SAMPLER_HIT_RADIUS` is this app's number and is declared as one in `colorSampler.ts`.
    if (hit) {
      draggingRef.current = {
        sampler: hit,
        epoch: colorSamplerEpoch(),
        pointerId: event.pointerId,
        documentId,
        documentRevision,
      };
      return;
    }

    // A press on empty canvas places. The cap refuses loudly and changes nothing; see
    // `samplerCapReached` for why it refuses rather than replacing.
    // During replay, the visible canvas is the previous accepted presentation, not the requested
    // history state. Do not create a measurement from that stale image, nor from one still marked with
    // another document.
    if (!source.mayReadPixels()) return;

    const args = toolArgs as ColorSamplerToolArgs;
    const readback = readColorSampler(source.canvas, pointer, args.sampleSize, totalSize);
    if (!source.mayReadPixels()) return;
    if (!readback.ok) {
      console.error(readback.reason, 'the color sampler cannot read the composited canvas');
      return;
    }
    if (readback.color === null) return;

    const placed = addColorSampler(pointer, readback.color);
    if (!placed.ok) console.error(placed.reason, `the color sampler holds ${placed.samplers.length} samples`);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isPointerMoveValid(event)) return;
    const dragging = draggingRef.current;
    if (!dragging) return;
    if (!isHeldDrag(dragging)) {
      clearDrag();
      return;
    }
    // The marker can go outside the frame while dragging. Only the overlay shows that draft.
    setPreview({ drag: dragging, point: getLocalCoords(event) });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!isPointerUpValid(event)) return;
    const dragging = clearDrag();
    if (!dragging) return;
    const pointer = getLocalCoords(event);
    if (!isHeldDrag(dragging)) return;
    // Adobe's first removal, tested on RELEASE rather than during the move for the Ruler's reason: a
    // drag out and back is one ordinary gesture and only the end of it is a decision.
    if (!isInsideFrame(pointer, totalSize)) {
      removeColorSampler(dragging.sampler.id);
      return;
    }
    moveColorSampler(dragging.sampler.id, pointer);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    // Native pointercancel may have already cleared the hook's pointer. The draft still names its owner.
    if (draggingRef.current?.pointerId !== event.pointerId && pointerIdRef.current !== event.pointerId) return;
    clearDrag();
    releasePointer();
  };

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      style={{ userSelect: 'none' }}
    />
  );
};

export { COLOR_SAMPLER_HIT_RADIUS };
