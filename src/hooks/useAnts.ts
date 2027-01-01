import { type RefObject, useCallback, useEffect, useRef } from 'react';
import type { Point, Pos } from '../contexts/general-types.ts';
import type { Layer } from '../contexts/layer-types.ts';
import {
  getLayerAffineTransform,
  getLayerPresentationCorners,
  isIdentityAffineTransform,
} from '../contexts/affine-transform.ts';
import { resetOverlayAlpha } from '../util/canvas.ts';

export const DASH_LENGTH = 6;
export const GAP_LENGTH = 6;
export const LINE_WIDTH = 1;

/**
 * CSS px per frame the dash offset advances, so one 12px cycle takes 30 frames.
 *
 * Adobe documents no rate for the ants — `helpx.adobe.com` characterises the border only as
 * "animated"/"marching", and the Guides/Grid/Slices preferences that expose guides colour and
 * line style expose nothing for a selection edge — so this is a judgement call and not a
 * derived constant. It was 1 CSS px per frame, which at 60fps walks a full 6/6 dash cycle in
 * 0.2s: fast enough to read as noise rather than as a border, and fast enough that the eye
 * cannot follow which dash moved. 0.4 is the operator's 2.5x reduction, which puts a cycle at
 * half a second.
 *
 * Every consumer divides this by the contain fit in the same place it divides the dash length,
 * so the rate is a screen speed and does not vary with zoom.
 */
export const SPEED = 0.4;

/** How many times a clear of the painted outline may fail before the record of it is dropped. */
const MAX_CLEAR_FAILURES = 3;

export type AntsProps = {
  overlayRef: RefObject<HTMLCanvasElement | null>;
  containerRef?: RefObject<HTMLDivElement | null>;
  /**
   * CSS px per document px, as a ref — the contain fit. See `useContainScale`.
   *
   * The constants above are CSS px, but the overlay canvas is sized to the DOCUMENT and displayed
   * with `object-contain`, so a context draws in document px and every one of them has to be
   * divided by this to stay constant on screen. Omitting it leaves the divisor at 1, which is
   * exactly what this hook did before the divisor existed: correct at scale 1, sub-pixel below it.
   */
  scaleRef?: RefObject<number>;
  /** Live view magnification applied on top of the contain fit. */
  viewZoomRef?: RefObject<number>;
};

/** The shortest dash, in backing-store pixels, that still alternates on screen instead of blurring together. */
const MIN_DASH_BACKING_PX = 2;

/**
 * What to divide `LINE_WIDTH` and `DASH_LENGTH` by, for a border on an overlay shown at `fitScale` x `viewZoom`.
 *
 * The overlay holds `data-hidpi-ratio` pixels per document px, so view zoom cannot thin a stroke below one of them or
 * shorten a dash below two: past that the border only turned fainter until it vanished (PEWORK-599, measured on
 * screen). `Math.max(fitScale, ...)` leaves unit zoom and zooming out as they were. A view zoom that is not a
 * positive finite number counts as 1.
 */
export function antsScales(canvas: HTMLCanvasElement, fitScale: number, viewZoom: number | undefined) {
  const zoom = typeof viewZoom === 'number' && Number.isFinite(viewZoom) && viewZoom > 0 ? viewZoom : 1;
  const scale = fitScale * zoom;
  // A fit or zoom that overflows is passed on, so the caller still sees that there is nothing it can draw.
  if (!Number.isFinite(scale)) return { stroke: scale, dash: scale };
  const backingRatio = Number(canvas.getAttribute('data-hidpi-ratio')) || 1;
  return {
    stroke: Math.min(scale, Math.max(fitScale, backingRatio)),
    dash: Math.min(scale, Math.max(fitScale, (backingRatio * DASH_LENGTH) / MIN_DASH_BACKING_PX)),
  };
}

type Outline = { bounds: Pos; path?: Path2D };

function hasUsableBounds({ x, y, width, height }: Pos, allowLine: boolean): boolean {
  return (
    [x, y, width, height, x + width, y + height].every(Number.isFinite) &&
    (allowLine ? width >= 0 && height >= 0 && (width > 0 || height > 0) : width > 0 && height > 0)
  );
}

function isFinitePoint({ x, y }: Point): boolean {
  return Number.isFinite(x) && Number.isFinite(y);
}

/** `isContextLost` is newer than the context itself: a context without it is taken as not lost. */
function contextIsLost(ctx: CanvasRenderingContext2D): boolean {
  const { isContextLost } = ctx as { isContextLost?: () => boolean };
  return typeof isContextLost === 'function' && isContextLost.call(ctx) === true;
}

// Use an overlay owned by this hook: clearing an outline also clears its interior.
export function useMarchingAnts({ overlayRef, containerRef, scaleRef, viewZoomRef }: AntsProps) {
  const animationIdRef = useRef<number | null>(null);
  const dashOffsetRef = useRef(0);
  const outlineRef = useRef<Outline | null>(null);
  const paintedRef = useRef<{ ctx: CanvasRenderingContext2D; bounds: Pos; failures: number } | null>(null);
  const cursorContainerRef = useRef<HTMLDivElement | null>(null);

  const erase = useCallback(() => {
    const painted = paintedRef.current;
    if (!painted) return;
    const { x, y, width, height } = painted.bounds;
    // What was painted stays recorded until it has been cleared, so a clear that throws is tried again by the next
    // frame or hover instead of leaving pixels nobody knows about. A clear that keeps failing is given up after a few
    // tries, so that one dead record cannot keep every later frame from painting.
    try {
      painted.ctx.clearRect(x, y, width, height);
    } catch (error) {
      painted.failures += 1;
      if (painted.failures >= MAX_CLEAR_FAILURES) paintedRef.current = null;
      throw error;
    }
    paintedRef.current = null;
  }, []);

  const clear = useCallback(() => {
    if (animationIdRef.current !== null) cancelAnimationFrame(animationIdRef.current);
    animationIdRef.current = null;
    outlineRef.current = null;
    cursorContainerRef.current?.classList.remove('cursor-grab');
    cursorContainerRef.current = null;
    // The overlay is cosmetic: a clear that fails here is left recorded for the next frame or hover to try again, and
    // it does not fail the pointer handler, the effect cleanup or the hover that asked for the outline to end.
    try {
      erase();
    } catch {
      // Recorded by erase.
    }
  }, [erase]);

  const stopFrame = () => {
    dashOffsetRef.current = 0;
    clear();
  };

  const animate = () => {
    animationIdRef.current = null;
    try {
      const outline = outlineRef.current;
      const canvas = overlayRef.current;
      const ctx = canvas?.getContext('2d');
      // A context that was kept can report that it was lost: it draws nothing, so the outline ends as it does for none.
      if (!outline || !canvas || !ctx || contextIsLost(ctx)) {
        stopFrame();
        return;
      }

      const scales = antsScales(canvas, scaleRef?.current ?? 1, viewZoomRef?.current);
      const lineWidth = LINE_WIDTH / scales.stroke;
      const dashLength = DASH_LENGTH / scales.dash;
      const gapLength = GAP_LENGTH / scales.dash;
      const step = SPEED / scales.dash;
      const period = dashLength + gapLength;
      const { x, y, width, height } = outline.bounds;
      const eraseBounds = {
        x: x - lineWidth,
        y: y - lineWidth,
        width: width + lineWidth * 2,
        height: height + lineWidth * 2,
      };
      const offset = Number.isFinite(dashOffsetRef.current) ? dashOffsetRef.current : 0;
      const whiteOffset = offset + dashLength;
      const nextOffset = (offset - step) % period;
      if (
        ![scales.stroke, scales.dash, lineWidth, dashLength, gapLength, step, period].every(
          (value) => Number.isFinite(value) && value > 0
        ) ||
        !Number.isFinite(whiteOffset) ||
        !Number.isFinite(nextOffset) ||
        !hasUsableBounds(eraseBounds, true)
      ) {
        stopFrame();
        return;
      }

      erase();
      ctx.save();
      // A failed draw can still leave pixels. Record the clear area before painting.
      paintedRef.current = { ctx, bounds: eraseBounds, failures: 0 };
      try {
        resetOverlayAlpha(ctx);
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'butt';
        ctx.setLineDash([dashLength, gapLength]);
        ctx.strokeStyle = 'black';
        ctx.lineDashOffset = offset;
        if (outline.path) ctx.stroke(outline.path);
        else ctx.strokeRect(x, y, width, height);
        ctx.strokeStyle = 'white';
        ctx.lineDashOffset = whiteOffset;
        if (outline.path) ctx.stroke(outline.path);
        else ctx.strokeRect(x, y, width, height);
      } catch (error) {
        try {
          ctx.restore();
        } catch {
          // A restore failure must not replace the error from painting.
        }
        throw error;
      }
      ctx.restore();

      // The crawl rate is a screen speed like the dash length and uses the same scale.
      dashOffsetRef.current = nextOffset;
      animationIdRef.current = requestAnimationFrame(animate);
    } catch (error) {
      stopFrame();
      throw error;
    }
  };

  const schedule = (outline: Outline, grabCursor = false) => {
    if (!hasUsableBounds(outline.bounds, outline.path !== undefined && !grabCursor)) {
      clear();
      return;
    }
    outlineRef.current = outline;
    cursorContainerRef.current?.classList.remove('cursor-grab');
    cursorContainerRef.current = grabCursor ? (containerRef?.current ?? null) : null;
    cursorContainerRef.current?.classList.add('cursor-grab');
    if (animationIdRef.current === null) {
      animationIdRef.current = requestAnimationFrame(animate);
    }
  };

  const draw = (layer: Layer, posPatch?: Partial<Pos>) => {
    const position = { ...layer.pos, ...posPatch };
    if (!hasUsableBounds(position, false)) {
      clear();
      return;
    }
    const transform = getLayerAffineTransform(layer);
    if (isIdentityAffineTransform(transform)) {
      schedule({ bounds: position }, true);
      return;
    }

    // A collapsed affine rectangle can have a nonempty axis-aligned bounding box (a diagonal line).
    const determinant = transform.a * transform.d - transform.b * transform.c;
    if (!Number.isFinite(determinant) || determinant === 0) {
      clear();
      return;
    }
    const corners = getLayerPresentationCorners(layer, position);
    if (!corners.every(isFinitePoint)) {
      clear();
      return;
    }
    const path = new Path2D();
    path.moveTo(corners[0].x, corners[0].y);
    for (const corner of corners.slice(1)) path.lineTo(corner.x, corner.y);
    path.closePath();
    const xs = corners.map(({ x }) => x);
    const ys = corners.map(({ y }) => y);
    schedule(
      {
        path,
        bounds: {
          x: Math.min(...xs),
          y: Math.min(...ys),
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
        },
      },
      true
    );
  };

  // Path and bounds use overlay coordinates. Bounds must enclose all subpaths/curves.
  const drawPath = (path: Path2D, bounds: Pos) => {
    schedule({ path, bounds: { ...bounds } });
  };

  // Closed by default for polygon/freehand selections; open paths support drafts.
  const drawPoints = (points: readonly Point[], closed = true) => {
    if (points.length < 2 || !points.every(isFinitePoint)) {
      clear();
      return;
    }
    const path = new Path2D();
    let minX = points[0].x;
    let maxX = minX;
    let minY = points[0].y;
    let maxY = minY;
    path.moveTo(minX, minY);
    for (let i = 1; i < points.length; i++) {
      const { x, y } = points[i];
      path.lineTo(x, y);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    if (closed) path.closePath();
    drawPath(path, { x: minX, y: minY, width: maxX - minX, height: maxY - minY });
  };

  useEffect(() => {
    return () => clear();
  }, [clear]);

  return { draw, drawPoints, drawPath, clear };
}
