import { useEffect, useRef, type PointerEvent, type RefObject } from 'react';

import { usePointerPosition, type PointerLossOutcome } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useWorkspaceFitScale } from '../../hooks/useWorkspaceFitScale.ts';
import { useDevicePixelRatio } from '../../hooks/useDevicePixelRatio.ts';
import { useDisplayBackingRevision } from '../../contexts/display-backing.ts';
import { DEFAULT_VIEW_STATE, effectiveViewZoom } from '../../contexts/view-state.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { clearCanvasBackingStore, resetOverlayAlpha } from '../../util/canvas.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import { RULER_ENDPOINT_HIT_RADIUS, constrainRulerAngle, type RulerMeasurement } from '../../tools/ruler.ts';
import {
  captureRulerMeasurement,
  clearRulerMeasurement,
  rulerEpoch,
  setRulerMeasurement,
  syncRulerFrame,
  useRulerMeasurement,
} from '../../tools/ruler-measurement-store.ts';
import { isAcceptedPhoto } from './samplingSource.ts';

type RulerToolAreaProps = {
  className?: string;
  overlayCtxRef?: RefObject<CanvasRenderingContext2D | null>;
};

/**
 * The measuring line's rule, one CSS px at every contain fit.
 *
 * Divided by the contain fit for the reason `CropToolArea` divides its own chrome: the overlay
 * canvas is sized to the DOCUMENT (`resizeCanvas` in `src/util/canvas.ts` sets the backing store
 * 1:1 with document pixels and CSS `object-contain` does the fitting), so a line drawn at
 * `lineWidth: 1` is one document pixel — a hairline at 100% and all but invisible at 25%.
 * Dividing by `fit.scale` makes it one CSS px instead, the same weight as the marching ants and
 * the crop outline.
 */
const RULE_WIDTH_CSS = 1;

/** The tick at each end of the line, in CSS px before the fit division. */
const CAP_LENGTH_CSS = 6;

/**
 * The rule colour.
 *
 * Photoshop's measuring line is chrome drawn over an image, so it has to be readable over a white
 * page and over a dark photograph alike. The crop outline beside it uses one flat colour, so this
 * follows that precedent rather than inventing a two-tone rule with a shadow: a light rule reads
 * on a dark photograph, and `RULER_RULE_DARK` beneath it — one pixel wider — keeps it off a white
 * one. These are the overlay's own constants rather than theme tokens because the overlay is a
 * canvas and reads no CSS custom property of its own.
 */
const RULER_RULE_LIGHT = '#f0f0f0';
const RULER_RULE_DARK = '#1a1a1a';

/** One drawn segment: from the measuring line's start to its end, or a protractor's second leg. */
type RulerLeg = [from: Point, to: Point];

/**
 * The gesture in progress.
 *
 * A ref rather than state, because it changes on every pointer move and a state write per move
 * re-renders this area on every frame for a value nothing here renders. What the options bar reads
 * is the published measurement, which goes through the store.
 */
type RulerDraft = {
  /** The line the drag starts from: empty for a fresh measurement, the first leg for a protractor. */
  base: { start: Point; end: Point };
  /** Where the dragged segment starts; for an endpoint drag, the end that stays put. */
  from: Point;
  /**
   * What the gesture is: a fresh line, a protractor's second leg, one endpoint of the standing line pulled to a
   * new place, or the whole standing line carried by its body.
   */
  mode: 'measure' | 'protractor' | 'endpoint' | 'move';
  /** The measurement standing when the gesture began, restored on cancel and on a collapsed no-op. */
  before: RulerMeasurement | null;
  /** For an endpoint drag, which end of `before` follows the pointer. */
  moving?: 'start' | 'end';
  /** For a body or endpoint drag, where the pointer took hold: the line follows the pointer's movement, not its position. */
  grab?: Point;
  /** Most recent move after the document-coordinate and angle constraints. */
  lastPoint?: Point;
};

/** A tick of `cap` px across the segment's direction, centred on its end. */
const drawRulerCap = (ctx: CanvasRenderingContext2D, at: Point, towards: Point, cap: number): void => {
  const dx = towards.x - at.x;
  const dy = towards.y - at.y;
  const length = Math.hypot(dx, dy);
  // A collapsed segment has no direction, so a perpendicular is undefined and the tick is omitted
  // rather than drawn at the origin.
  if (length === 0) return;
  const half = cap / 2;
  const nx = (-dy / length) * half;
  const ny = (dx / length) * half;
  ctx.moveTo(at.x - nx, at.y - ny);
  ctx.lineTo(at.x + nx, at.y + ny);
};

const strokeRulerLegs = (ctx: CanvasRenderingContext2D, legs: readonly RulerLeg[], cap: number): void => {
  ctx.beginPath();
  for (const [from, to] of legs) {
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
  }
  ctx.stroke();

  // A tick at each OUTER end. A protractor's legs meet at their shared end, so capping all three
  // points would draw a mark across the vertex the two legs already meet at.
  const first = legs[0];
  const last = legs[legs.length - 1];
  ctx.beginPath();
  drawRulerCap(ctx, first[0], first[1], cap);
  drawRulerCap(ctx, last[1], last[0], cap);
  ctx.stroke();
};

/** The legs one measurement draws: the line, then the protractor's second leg when there is one. */
export const rulerLegs = (measurement: RulerMeasurement): RulerLeg[] => {
  const legs: RulerLeg[] = [[measurement.start, measurement.end]];
  if (measurement.legEnd) legs.push([measurement.end, measurement.legEnd]);
  return legs;
};

/**
 * Draws the rule for one measurement, dark edge first and light face over it.
 *
 * Exported so the geometry can be pinned without a canvas in the test: a stub context records the
 * path, and the test asserts the segments and the fit division rather than pixels.
 */
export const drawRulerRule = (ctx: CanvasRenderingContext2D, measurement: RulerMeasurement, fitScale: number): void => {
  // A 0 fit is the unmeasured case `cropOverhangPieces` also guards, and dividing by it would put
  // `Infinity` into every line width.
  const scale = fitScale || 1;
  const cap = CAP_LENGTH_CSS / scale;

  ctx.save();
  try {
    ctx.lineCap = 'butt';
    ctx.lineWidth = RULE_WIDTH_CSS / scale + 2 / scale;
    ctx.strokeStyle = RULER_RULE_DARK;
    strokeRulerLegs(ctx, rulerLegs(measurement), cap);

    ctx.lineWidth = RULE_WIDTH_CSS / scale;
    ctx.strokeStyle = RULER_RULE_LIGHT;
    strokeRulerLegs(ctx, rulerLegs(measurement), cap);
  } finally {
    ctx.restore();
  }
};

/**
 * The Ruler records NO history state.
 *
 * Adobe calls the measuring line a **nonprinting** line and gives its removals as dragging it out
 * of the image and clicking Clear in the options bar — neither of which is an undo. So this area
 * dispatches nothing at all: no `COMMIT_DOCUMENT_EDIT`, no `TOOL_ACTION`, no layer, no durable
 * operation. That is also why there is no entry in `src/tools/toolProcessors.ts` — the Ruler is in
 * `PIXEL_FREE_TOOLS` — and why there is no `updateLayerByTool` call here to make.
 *
 * The gesture is the whole tool: pointer-down fixes the start, a move extends the line under a 45°
 * constraint while Shift is held, and pointer-up leaves the line standing.
 */
export const RulerToolArea = ({ className, overlayCtxRef }: RulerToolAreaProps) => {
  const [{ containerRef, totalSize, documentId, documentRevision, documentFrame: frame, viewState, getCurrentState }] =
    useStore();
  const { toolArgs } = useCurrentTool();
  const measurement = useRulerMeasurement();

  const { getLocalCoords, isPointerDownValid, isPointerMoveValid, isPointerUpValid, releasePointer, dimensionsRef } =
    usePointerPosition({
      ref: containerRef,
      imageSize: totalSize,
      onPointerLost: finishLostGesture,
    });

  const draftRef = useRef<RulerDraft | null>(null);
  // The hook can clear its capture before React receives pointercancel.
  const draftPointerIdRef = useRef<number | null>(null);
  /** `rulerEpoch()` when the gesture began. */
  const draftEpochRef = useRef(0);
  /**
   * PEWORK-2375: the photo this render shows. The Store can accept another one while this area is still in the DOM, and its
   * handlers and effects then change nothing.
   */
  const rendered = { documentId, documentRevision, documentFrame: frame };
  /** The photo the gesture began on. */
  const draftPhotoRef = useRef(rendered);
  /** The gesture in progress, or none once another photo was accepted or its line is the one shown. */
  const liveDraft = (): RulerDraft | null =>
    draftEpochRef.current === rulerEpoch() && isAcceptedPhoto(getCurrentState(), draftPhotoRef.current)
      ? draftRef.current
      : null;

  // The overlay is drawn in document pixels and shown through the contain fit AND the view zoom, so a
  // rule that is one screen pixel wide divides by both (logical scale, not DPR: the backing-store ratio
  // is already in the canvas transform). Both are reactive, so a keyboard zoom, a workspace resize or a
  // display-density change repaints the stationary line instead of leaving it at its drawn width.
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const backingRevision = useDisplayBackingRevision();
  const screenScale = fitScale * effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE);

  // Another document, or another origin or size of this one: the line is dropped rather than shown on
  // a document it was not drawn on. See the store's own doc.
  const { x, y, width, height } = frame;
  useEffect(() => {
    // A render the Store has moved past would drop the line of the photo now accepted.
    const shown = { documentId, documentRevision, documentFrame: { x, y, width, height } };
    if (isAcceptedPhoto(getCurrentState(), shown)) syncRulerFrame({ documentId, x, y, width, height });
    // A gesture in progress belongs to the document it began on; its `before` must not be restored onto another.
    if (draftPointerIdRef.current !== null) {
      draftRef.current = null;
      draftPointerIdRef.current = null;
      releasePointer();
    }
  }, [documentId, documentRevision, x, y, width, height, getCurrentState, releasePointer]);

  useEffect(() => {
    const ctx = overlayCtxRef?.current;
    if (!ctx) return;
    // `resetOverlayAlpha` before the clear, not after: the overlay is ONE 2D context for the whole
    // session, so a previous tool's `globalAlpha` leaks into this one's stroke.
    resetOverlayAlpha(ctx);
    clearCanvasBackingStore(ctx);
    if (measurement) drawRulerRule(ctx, measurement, screenScale);
    // `devicePixelRatio` and `backingRevision` are dependencies without being read: on either, Main may reset the
    // overlay's backing store (which wipes the pixels), and this repaint runs after that layout effect.
  }, [measurement, screenScale, devicePixelRatio, backingRevision, overlayCtxRef]);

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

  /** The measurement the drag in progress publishes for a pointer at `pointer`. */
  const lineFor = (draft: RulerDraft, pointer: Point): RulerMeasurement => {
    const before = draft.before;
    if (draft.mode === 'protractor') return { ...draft.base, legEnd: pointer };
    // For an endpoint drag `pointer` is already the end's own target position (see `constrainedPoint`).
    if (draft.mode === 'endpoint' && before && draft.moving) return { ...before, [draft.moving]: pointer };
    if (draft.mode === 'move' && before && draft.grab) return translateMeasurement(before, pointer, draft.grab);
    return { start: draft.from, end: pointer };
  };

  /** Puts back the measurement that stood before the gesture, or none when there was none. */
  const restore = (draft: RulerDraft): void => {
    if (draft.before) setRulerMeasurement(draft.before);
    else clearRulerMeasurement();
  };

  /**
   * The pointer in overlay-canvas pixels, under the 45° constraint while Shift is held.
   *
   * The draft is an ARGUMENT rather than read from the ref, because the release path has already
   * cleared the ref by the time it needs this: a line whose last point escaped the constraint would
   * end a fraction of a degree off the multiple it spent the whole drag on.
   */
  const constrainedPoint = (event: PointerEvent<HTMLDivElement>, draft: RulerDraft): Point => {
    const raw = getLocalCoords(event);
    // An endpoint pulled by a press a few pixels off it keeps that offset, so a press and release without movement
    // leaves the line where it was instead of jumping the end onto the pointer.
    const pointer =
      draft.mode === 'endpoint' && draft.before && draft.moving && draft.grab
        ? {
            x: draft.before[draft.moving].x + raw.x - draft.grab.x,
            y: draft.before[draft.moving].y + raw.y - draft.grab.y,
          }
        : raw;
    return event.shiftKey && draft.mode !== 'move' ? constrainRulerAngle(draft.from, pointer) : pointer;
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (toolArgs.toolName !== 'ruler') return;
    if (!isAcceptedPhoto(getCurrentState(), rendered)) return;
    if (!isPointerDownValid(event)) return;
    // Admitting the press takes capture and can settle an earlier gesture, so ask again before reading the line.
    if (!isAcceptedPhoto(getCurrentState(), rendered)) {
      releasePointer();
      return;
    }
    event.preventDefault();
    draftPhotoRef.current = rendered;
    draftEpochRef.current = rulerEpoch();
    draftPointerIdRef.current = event.pointerId;

    const pointer = getLocalCoords(event);
    // The grab area in document pixels, from the fit this press was just admitted with.
    const radius =
      RULER_ENDPOINT_HIT_RADIUS / (dimensionsRef.current.scale * effectiveViewZoom(viewState ?? DEFAULT_VIEW_STATE));
    // A repeat press can synchronously settle an earlier gesture in the pointer hook.
    const standing = captureRulerMeasurement().measurement;

    /**
     * Adobe's protractor gesture: "Alt-drag (Windows) or Option-drag (Mac OS) at an angle from
     * one end of the measuring line". The hit radius is what keeps an ordinary Alt-drag elsewhere
     * on the canvas able to start a fresh measurement.
     */
    if (standing && event.altKey && isNearEitherEnd(standing, pointer, radius)) {
      const atStart = isNear(pointer, standing.start, radius);
      const from = atStart ? standing.start : standing.end;
      const other = atStart ? standing.end : standing.start;
      const draft: RulerDraft = {
        base: { start: other, end: from },
        from,
        mode: 'protractor',
        before: standing,
      };
      draftRef.current = draft;
      setRulerMeasurement(lineFor(draft, pointer));
      return;
    }

    // Without Alt, a press on the standing line takes hold of it: on an end it pulls that end (the other stays),
    // on the body it carries the whole line. Anywhere else it starts a fresh measurement.
    if (standing && !event.altKey) {
      const end = nearestEnd(standing, pointer, radius);
      if (end) {
        const draft: RulerDraft = {
          base: { start: standing.start, end: standing.end },
          from: end === 'start' ? standing.end : standing.start,
          mode: 'endpoint',
          before: standing,
          moving: end,
          grab: pointer,
        };
        draftRef.current = draft;
        return;
      }
      if (isOnBody(standing, pointer, radius)) {
        const draft: RulerDraft = {
          base: { start: standing.start, end: standing.end },
          from: standing.start,
          mode: 'move',
          before: standing,
          grab: pointer,
        };
        draftRef.current = draft;
        return;
      }
    }

    const draft: RulerDraft = {
      base: { start: pointer, end: pointer },
      from: pointer,
      mode: 'measure',
      before: standing ?? null,
    };
    draftRef.current = draft;
    setRulerMeasurement(lineFor(draft, pointer));
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isPointerMoveValid(event)) return;
    const draft = liveDraft();
    if (!draft) return;
    const point = constrainedPoint(event, draft);
    draft.lastPoint = point;
    setRulerMeasurement(lineFor(draft, point));
  };

  const takeDraft = () => {
    const draft = liveDraft();
    draftRef.current = null;
    draftPointerIdRef.current = null;
    return draft;
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!isPointerUpValid(event)) return;
    const draft = takeDraft();
    if (draft) finishGesture(draft, constrainedPoint(event, draft));
  };

  function finishLostGesture(outcome: PointerLossOutcome) {
    // The hook has already dropped this pointer. No release coordinate reached the tool.
    const draft = takeDraft();
    if (!draft) return;
    if (outcome === 'cancelled' || !draft.lastPoint) restore(draft);
    else finishGesture(draft, draft.lastPoint);
  }

  function finishGesture(draft: RulerDraft, pointer: Point) {
    // Adobe's first removal is to drag the line away: "To remove the line, drag it outside the
    // image area or press the Clear button". Tested on RELEASE rather than during the move, because
    // a drag out and back is one ordinary gesture and only the end of it is a decision.
    if (!isInsideFrame(pointer, totalSize)) {
      clearRulerMeasurement();
      return;
    }
    // A gesture that ends where it began changes nothing: a protractor released at its vertex keeps the measurement it
    // was pulled from (a zero-length leg is not a protractor), and a plain click returns the line it replaced rather
    // than leaving a zero-length one.
    const collapsed = draft.mode !== 'move' && pointer.x === draft.from.x && pointer.y === draft.from.y;
    if (collapsed) {
      // The whole measurement as it stood, in its own direction and with its protractor leg if it had one: `base` is
      // stored from the pulled end, so it can be reversed and carries no leg of the measurement that was there.
      restore(draft);
      return;
    }
    // Published from the same expression as the last move, so a released line is exactly the line
    // the pointer was holding.
    setRulerMeasurement(lineFor(draft, pointer));
  }

  /** A cancelled gesture (the browser took the pointer, or Escape) puts the previous measurement back. */
  const cancelGesture = () => {
    const draft = takeDraft();
    releasePointer();
    if (draft) restore(draft);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerId === draftPointerIdRef.current) cancelGesture();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && draftRef.current) cancelGesture();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      // Leaving the tool mid-drag puts the previous line back instead of leaving a half-drawn one published.
      if (draftRef.current) cancelGesture();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cancelGesture reads refs and the hook's stable releasePointer
  }, []);

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      style={{ userSelect: 'none' }}
    />
  );
};

/**
 * Whether a point is inside the document frame.
 *
 * The frame is `[0, 0, totalSize]` in overlay-canvas pixels: `totalSize` is
 * `documentFrameSize(documentFrame)`, so the origin here is the FRAME origin and this deliberately
 * does not subtract `documentFrame.x` — the same rule `CropToolArea` states, for the same reason.
 */
const isInsideFrame = (point: Point, frame: Size): boolean =>
  point.x >= 0 && point.y >= 0 && point.x <= frame.width && point.y <= frame.height;

const isNear = (point: Point, end: Point, radius: number): boolean =>
  Math.hypot(point.x - end.x, point.y - end.y) <= radius;

/** Whether an Alt-drag at `point` is close enough to either end of `line` to pull a leg from it. */
export const isNearEitherEnd = (line: RulerMeasurement, point: Point, radius: number): boolean =>
  isNear(point, line.start, radius) || isNear(point, line.end, radius);

/** The measurement carried by the vector from where the pointer took hold to where it is now. */
const translateMeasurement = (line: RulerMeasurement, pointer: Point, grab: Point): RulerMeasurement => {
  const dx = pointer.x - grab.x;
  const dy = pointer.y - grab.y;
  const move = (point: Point): Point => ({ x: point.x + dx, y: point.y + dy });
  return {
    start: move(line.start),
    end: move(line.end),
    ...(line.legEnd ? { legEnd: move(line.legEnd) } : {}),
  };
};

/** Which end of the line a press at `point` is on, the nearer when both are in reach. */
const nearestEnd = (line: RulerMeasurement, point: Point, radius: number): 'start' | 'end' | null => {
  const toStart = Math.hypot(point.x - line.start.x, point.y - line.start.y);
  const toEnd = Math.hypot(point.x - line.end.x, point.y - line.end.y);
  if (Math.min(toStart, toEnd) > radius) return null;
  return toStart <= toEnd ? 'start' : 'end';
};

/** Whether `point` is within `radius` of any segment of the measurement, the protractor leg included. */
const isOnBody = (line: RulerMeasurement, point: Point, radius: number): boolean =>
  rulerLegs(line).some(([from, to]) => distanceToSegment(point, from, to) <= radius);

const distanceToSegment = (point: Point, from: Point, to: Point): number => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(point.x - from.x, point.y - from.y);
  const t = Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (from.x + t * dx), point.y - (from.y + t * dy));
};
