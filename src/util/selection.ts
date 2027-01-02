import type {
  BitmapSource,
  Ctx2D,
  Point,
  PositionedRasterSelectionMask,
  Pos,
  RasterSelectionMask,
  RectXYSorted,
  Selection,
  SelectionPointPaths,
  SelectionSourceTool,
  Size,
} from '../contexts/general-types.ts';
import { pointsBoundingPos } from './draw.ts';
import { posToSortedRect, sortRect, trimRect } from './rect.ts';
import { resetOverlayAlpha } from './canvas.ts';
import { releaseCanvas } from './release-canvas.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from './raster-limits.ts';
import type { DocumentFrame } from '../contexts/document-frame.ts';
import { documentToCanvasPoint } from '../contexts/document-frame.ts';
import {
  isCanonicalRasterSelectionMask,
  readRasterSelectionMask,
  isRasterSelectionPixelSelectedAt,
  MAX_RASTER_SELECTION_PIXELS,
} from './selection-mask.ts';

export const SELECTION_ANCHOR_RADIUS = 5;
export const SELECTION_ANCHOR_HIT_RADIUS = 8;

// The anchor rim's stroke width, in CSS px. The tool overlay is sized to the DOCUMENT and displayed
// with `object-contain`, so a context draws in document px while this is CSS px, and
// `drawSelectionAnchors` divides it by the contain fit before it reaches a context. The border's own
// chrome is not here: `useAnts.ts` owns those constants and `useSelectionAnts` divides them the
// same way, because the ants are what draws the border now.
const OUTLINE_LINE_WIDTH = 2;

export function normalizeSelectionPoints(points: Point[]): Pick<Selection, 'points' | 'pos'> | null {
  return normalizeSelectionContours([points]);
}

/** Normalize every closed contour against the selection's shared bounds. */
export function normalizeSelectionContours(contours: Point[][]): Pick<Selection, 'points' | 'pos'> | null {
  const validContours = contours.filter((contour) => contour.length >= 3);
  if (validContours.length === 0) return null;

  const pos = pointsBoundingPos({ points: validContours.flat() });
  const normalizedPoints = validContours.map((contour) =>
    contour.map((point) => ({ x: point.x - pos.x, y: point.y - pos.y }))
  );

  return { points: normalizedPoints, pos };
}

/** Accept legacy one-path processor snapshots and preserve compound snapshots as contours. */
export function selectionPointPathsToContours(points: SelectionPointPaths): Point[][] {
  if (points.length === 0) return [];
  return Array.isArray(points[0]) ? (points as Point[][]) : [points as Point[]];
}

export function createCommittedPolygonSelection({
  id,
  metadata,
  points,
  sourceTool,
}: {
  id: string;
  metadata?: Selection['metadata'];
  points: Point[];
  sourceTool: Extract<
    SelectionSourceTool,
    'polygonal-lasso' | 'freehand-lasso' | 'feather-magnetic-lasso' | 'magic-wand' | 'quick-selection'
  >;
}): Selection | null {
  return createCommittedPolygonSelectionFromContours({ id, metadata, points: [points], sourceTool });
}

export function createCommittedPolygonSelectionFromContours({
  id,
  metadata,
  points,
  sourceTool,
}: {
  id: string;
  metadata?: Selection['metadata'];
  points: Point[][];
  sourceTool: Extract<
    SelectionSourceTool,
    'polygonal-lasso' | 'freehand-lasso' | 'feather-magnetic-lasso' | 'magic-wand' | 'quick-selection'
  >;
}): Selection | null {
  const normalized = normalizeSelectionContours(points);
  if (!normalized) return null;

  return {
    id,
    ...normalized,
    isActive: true,
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool,
    metadata,
  };
}

/** Create a committed pixel selection without expanding its boundary into a Point object per vertex. */
export function createCommittedRasterSelection({
  id,
  metadata,
  pos,
  rasterMask,
  sourceTool,
}: {
  id: string;
  metadata?: Selection['metadata'];
  pos: Pos;
  rasterMask: RasterSelectionMask;
  sourceTool: Extract<SelectionSourceTool, 'magic-wand' | 'quick-selection'>;
}): Selection | null {
  if (
    !isCanonicalRasterSelectionMask(rasterMask) ||
    !Number.isFinite(pos.x) ||
    !Number.isFinite(pos.y) ||
    pos.width !== rasterMask.width ||
    pos.height !== rasterMask.height
  ) {
    return null;
  }

  return {
    id,
    points: [],
    rasterMask: Object.freeze({
      width: rasterMask.width,
      height: rasterMask.height,
      data: rasterMask.data,
    }),
    isActive: true,
    pos: { ...pos },
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool,
    metadata,
  };
}

export function normalizeRectangleSelectionRect(
  rect: RectXYSorted,
  imageSize: Size
): Pick<Selection, 'points' | 'pos'> | null {
  const { x, y, width, height } = trimRect(sortRect(rect), imageSize);
  if (width <= 0 || height <= 0) return null;

  return {
    pos: { x, y, width, height },
    points: [
      [
        { x: 0, y: 0 },
        { x: width, y: 0 },
        { x: width, y: height },
        { x: 0, y: height },
      ],
    ],
  };
}

export function createCommittedRectangleSelection({
  id,
  rect,
  imageSize,
  metadata,
}: {
  id: string;
  rect: RectXYSorted;
  imageSize: Size;
  metadata?: Selection['metadata'];
}): Selection | null {
  const normalized = normalizeRectangleSelectionRect(rect, imageSize);
  if (!normalized) return null;

  return {
    id,
    ...normalized,
    isActive: true,
    lifecycle: 'committed',
    geometry: 'rectangle',
    sourceTool: 'rectangular-selection',
    metadata,
  };
}

export function getSelectionRect(selection: Selection): RectXYSorted {
  return posToSortedRect(selection.pos);
}

export function getActiveSelection(selections: Selection[], activeSelectionId: string | null): Selection | null {
  return (
    selections.find((selection) => selection.id === activeSelectionId) ??
    selections.find((selection) => selection.isActive) ??
    null
  );
}

export function getActiveRectangularSelection(
  selections: Selection[],
  activeSelectionId: string | null
): Selection | null {
  const activeSelection = getActiveSelection(selections, activeSelectionId);

  return activeSelection?.geometry === 'rectangle' ? activeSelection : null;
}

export function getSelectionAbsolutePoints(selection: Selection): Point[] {
  return getSelectionAbsoluteContours(selection).flat();
}

/** The selection's closed paths in document space, preserving each contour boundary. */
export function getSelectionAbsoluteContours(selection: Selection): Point[][] {
  return selection.points.map((contour) =>
    contour.map((point) => ({
      x: point.x + selection.pos.x,
      y: point.y + selection.pos.y,
    }))
  );
}

function selectionAntiAlias(selection: Pick<Selection, 'metadata'>): boolean {
  return selection.metadata?.antiAlias ?? selection.metadata?.magneticLasso?.antiAlias ?? true;
}

/**
 * A committed selection frozen into a processor raster's local space, as tool args carry it so
 * the live preview, the commit and every history replay clip against the same geometry.
 */
export type SelectionProcessorSnapshot = ReturnType<typeof getSelectionProcessorSnapshot>;

/**
 * The active selection as a processor snapshot, or `undefined` when nothing is selected. Taken
 * once per gesture: a stroke clips against the selection it started under.
 */
export function snapshotActiveSelectionForProcessor(
  selections: Selection[] | undefined,
  activeSelectionId: string | null | undefined,
  rasterOrigin: Point | null
): SelectionProcessorSnapshot | undefined {
  const active = getActiveSelection(selections ?? [], activeSelectionId ?? null);
  return active ? getSelectionProcessorSnapshot(active, rasterOrigin ?? { x: 0, y: 0 }) : undefined;
}

/** Snapshot selection geometry into a processor raster's local coordinate space. */
export function getSelectionProcessorSnapshot(
  selection: Selection,
  rasterOrigin: Point
): {
  points: Point[][];
  rasterMask?: PositionedRasterSelectionMask;
  featherRadius: number;
  antiAlias: boolean;
} {
  return {
    points: getSelectionAbsoluteContours(selection).map((contour) =>
      contour.map((point) => ({ x: point.x - rasterOrigin.x, y: point.y - rasterOrigin.y }))
    ),
    ...(selection.rasterMask
      ? {
          rasterMask: {
            ...selection.rasterMask,
            x: selection.pos.x - rasterOrigin.x,
            y: selection.pos.y - rasterOrigin.y,
          },
        }
      : {}),
    featherRadius: selection.metadata?.featherRadius ?? 0,
    antiAlias: selectionAntiAlias(selection),
  };
}

/**
 * The draggable vertices of a committed selection, drawn on the tool overlay.
 *
 * Only the anchors. The border itself is the animated marching-ants outline owned
 * by `useSelectionMarchingAnts` on its own canvas, so painting a second static
 * stroke here would show both.
 *
 * `scale` is CSS px per document px, the same divisor `useSelectionAnts` takes: the dot has to be
 * the same size on screen as the dashes it belongs to, and below a scale of 1 an undivided radius
 * puts a sub-pixel dot inside a hit target that does not move with it.
 */
export function drawSelectionAnchors(
  ctx: CanvasRenderingContext2D,
  selection: Selection,
  frame?: DocumentFrame,
  scale = 1
): void {
  if (!selection.isActive) return;
  // A traced boundary can carry hundreds of sampled points, so freehand and the
  // magic wand get a border and no handles.
  if (
    selection.sourceTool === 'freehand-lasso' ||
    selection.sourceTool === 'magic-wand' ||
    selection.sourceTool === 'quick-selection'
  )
    return;

  const points = getSelectionAbsolutePoints(selection).map((point) =>
    frame ? documentToCanvasPoint(point, frame) : point
  );
  if (points.length < 3) return;

  const lineWidth = OUTLINE_LINE_WIDTH / scale;
  const anchorRadius = SELECTION_ANCHOR_RADIUS / scale;

  ctx.save();
  // The tool overlay is one 2D context for the whole session and every tool area is handed the
  // same object, so an anchor drawn with no `globalAlpha` of its own renders at whatever the last
  // painting tool left behind. Resetting HERE rather than at the call sites is what makes the
  // anchors correct for every tool that draws one; the per-caller resets this retires were added
  // one tool at a time and were missing the magic wand's.
  resetOverlayAlpha(ctx);
  ctx.setLineDash([]);

  points.forEach((point, index) => {
    ctx.beginPath();
    ctx.fillStyle = 'white';
    ctx.strokeStyle = index === 0 ? 'rgba(0,123,255,1)' : 'rgba(0,0,0,0.65)';
    ctx.lineWidth = lineWidth;
    ctx.arc(point.x, point.y, anchorRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });

  ctx.restore();
}

export function distanceBetweenPoints(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * The anchor whose point falls within the grab radius, or null.
 *
 * `scale` is CSS px per document px, the same divisor `drawSelectionAnchors` uses. It is a parameter
 * rather than a measurement because this function and that one receive a document-space point from
 * the same caller, and a hit target that is not the same size on screen as the dot it is meant to
 * grab is a worse defect than the one the divisor fixes: making the dot constant on screen while
 * leaving the radius in document px shrinks the target below the visible dot at every zoom below 1.
 */
export function findSelectionAnchorAtPoint(selection: Selection, point: Point, scale = 1): number | null {
  if (
    selection.sourceTool === 'freehand-lasso' ||
    selection.sourceTool === 'magic-wand' ||
    selection.sourceTool === 'quick-selection'
  )
    return null;

  const hitRadius = SELECTION_ANCHOR_HIT_RADIUS / scale;
  const points = getSelectionAbsolutePoints(selection);
  const anchorIndex = points.findIndex((anchor) => distanceBetweenPoints(anchor, point) <= hitRadius);

  return anchorIndex === -1 ? null : anchorIndex;
}

export function isPointInPolygon(point: Point, polygon: Point[]): boolean {
  if (polygon.length < 3) return false;

  let isInside = false;

  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i];
    const pj = polygon[j];
    const intersects =
      pi.y > point.y !== pj.y > point.y && point.x < ((pj.x - pi.x) * (point.y - pi.y)) / (pj.y - pi.y) + pi.x;

    if (intersects) {
      isInside = !isInside;
    }
  }

  return isInside;
}

/** Membership in a compound selection path using the even-odd rule. */
export function isPointInContours(point: Point, contours: Point[][]): boolean {
  let isInside = false;
  for (const contour of contours) {
    if (isPointInPolygon(point, contour)) isInside = !isInside;
  }
  return isInside;
}

export function isPointInSelection(point: Point, selection: Selection): boolean {
  if (selection.rasterMask) {
    return isRasterSelectionPixelSelectedAt(
      selection.rasterMask,
      Math.floor(point.x - selection.pos.x),
      Math.floor(point.y - selection.pos.y)
    );
  }

  return isPointInContours(point, getSelectionAbsoluteContours(selection));
}

export function getSelectionAtPoint(selections: Selection[], point: Point): Selection | null {
  for (let i = selections.length - 1; i >= 0; i--) {
    const selection = selections[i];
    if (!selection.isActive) continue;

    if (isPointInSelection(point, selection)) {
      return selection;
    }
  }

  return null;
}

export function moveSelectionAnchor(selection: Selection, anchorIndex: number, point: Point): Selection {
  const contours = getSelectionAbsoluteContours(selection);
  const points = contours.flat();
  if (!points[anchorIndex]) return selection;

  points[anchorIndex] = point;

  if (selection.geometry === 'rectangle') {
    const pos = pointsBoundingPos({ points, lineWidth: 0 });

    return {
      ...selection,
      pos,
      points: [
        [
          { x: 0, y: 0 },
          { x: pos.width, y: 0 },
          { x: pos.width, y: pos.height },
          { x: 0, y: pos.height },
        ],
      ],
      metadata: {
        ...selection.metadata,
        movedAtVersion: (selection.metadata?.movedAtVersion ?? 0) + 1,
      },
    };
  }

  let offset = 0;
  const updatedContours = contours.map((contour) => {
    const localIndex = anchorIndex - offset;
    offset += contour.length;
    return contour.map((current, index) => (index === localIndex ? point : current));
  });
  const normalized = normalizeSelectionContours(updatedContours);
  if (!normalized) return selection;

  return {
    ...selection,
    ...normalized,
    metadata: {
      ...selection.metadata,
      movedAtVersion: (selection.metadata?.movedAtVersion ?? 0) + 1,
    },
  };
}

export function moveSelectionByDelta(selection: Selection, delta: Point): Selection {
  return {
    ...selection,
    pos: {
      ...selection.pos,
      x: selection.pos.x + delta.x,
      y: selection.pos.y + delta.y,
    },
    metadata: {
      ...selection.metadata,
      movedAtVersion: (selection.metadata?.movedAtVersion ?? 0) + 1,
    },
  };
}

/**
 * Whether two selections occupy the same geometry: the same `pos` and the same
 * `points`, element for element.
 *
 * `metadata` is deliberately excluded, and that exclusion is the whole point.
 * Both move builders bump `metadata.movedAtVersion` on every call, including a
 * zero delta, so a deep comparison of a dragged selection against the one it
 * came from can never report "unchanged" and the selection writers' own
 * deep-equal guard cannot suppress a drag that moved nothing. Geometry is what
 * the move builders actually change, so it is the only comparison a drag commit
 * can be gated on.
 */
export function hasSameSelectionGeometry(a: Selection, b: Selection): boolean {
  if (a === b) return true;

  const { pos: aPos, points: aPoints } = a;
  const { pos: bPos, points: bPoints } = b;
  if (aPos.x !== bPos.x || aPos.y !== bPos.y || aPos.width !== bPos.width || aPos.height !== bPos.height) return false;
  if (Boolean(a.rasterMask) !== Boolean(b.rasterMask)) return false;
  if (
    a.rasterMask &&
    b.rasterMask &&
    (a.rasterMask.width !== b.rasterMask.width ||
      a.rasterMask.height !== b.rasterMask.height ||
      a.rasterMask.data !== b.rasterMask.data)
  ) {
    return false;
  }
  if (aPoints.length !== bPoints.length) return false;

  return aPoints.every((contour, index) => {
    const other = bPoints[index];
    if (contour.length !== other.length) return false;
    return contour.every((point, i) => point.x === other[i].x && point.y === other[i].y);
  });
}

export type ClipboardCanvas = OffscreenCanvas | HTMLCanvasElement;

export type SelectionCanvasSnapshot = {
  bitmap: ClipboardCanvas;
  pos: Pos;
};

/** A caller-owned allocation used by the editor's admitted Copy/Layer via Copy producer. */
export type SelectionCanvasAllocation = Readonly<{
  canvas: ClipboardCanvas;
  /** Recheck owner and geometry; the primary allocation confirms its shared peak reservation here. */
  confirm(): void;
  /** Give back this exact private allocation, retaining a page receipt if reset is unconfirmed. */
  release(): void;
}>;
export type SelectionCanvasAllocator = (width: number, height: number) => SelectionCanvasAllocation;

/**
 * Where a canvas made inside a copy is handed when giving it back could not be confirmed (its sides are not both zero afterwards).
 * Such a canvas never reaches the caller, so without this its owner would count the memory as free while it may still be held
 * (PEWORK-1664, PEMSG-7632). Nothing is asked of a copy that passes none, and a reset that holds is never reported.
 */
export type StrandedCanvasSink = (canvas: ClipboardCanvas) => void;

/** `releaseCanvas`, and the canvas handed to `stranded` when the reset did not take. */
function releaseOrStrand(canvas: ClipboardCanvas, stranded?: StrandedCanvasSink): void {
  releaseCanvas(canvas);
  if (stranded && (canvas.width !== 0 || canvas.height !== 0)) stranded(canvas);
}

type SelectionSourceScale = Readonly<{ x: number; y: number }>;
const IDENTITY_SELECTION_SOURCE_SCALE: SelectionSourceScale = Object.freeze({ x: 1, y: 1 });

function drawSelectionSourceRegion(
  ctx: Ctx2D,
  sourceCanvas: BitmapSource,
  bounds: Pos,
  sourceScale: SelectionSourceScale
): void {
  ctx.drawImage(
    sourceCanvas as CanvasImageSource,
    bounds.x * sourceScale.x,
    bounds.y * sourceScale.y,
    bounds.width * sourceScale.x,
    bounds.height * sourceScale.y,
    0,
    0,
    bounds.width,
    bounds.height
  );
}

function createSelectionCanvas(width: number, height: number, stranded?: StrandedCanvasSink): ClipboardCanvas {
  const safeWidth = Math.max(1, Math.ceil(width));
  const safeHeight = Math.max(1, Math.ceil(height));

  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(safeWidth, safeHeight);
  }

  const canvas = document.createElement('canvas');
  try {
    canvas.width = safeWidth;
    canvas.height = safeHeight;
  } catch (error) {
    releaseOrStrand(canvas, stranded);
    throw error;
  }

  return canvas;
}

function createSelectionCanvasAllocation(
  width: number,
  height: number,
  stranded?: StrandedCanvasSink,
  allocate?: SelectionCanvasAllocator
): SelectionCanvasAllocation {
  if (allocate) return allocate(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)));
  const canvas = createSelectionCanvas(width, height, stranded);
  return {
    canvas,
    confirm: () => undefined,
    release: () => releaseOrStrand(canvas, stranded),
  };
}

function getSelectionCanvasContext(canvas: ClipboardCanvas): Ctx2D | null {
  return canvas.getContext('2d') as Ctx2D | null;
}

/**
 * A canvas this module must draw into handed back no 2D context.
 *
 * `getSelectionCanvasContext` admits null, so every call site has to decide what a
 * context-less canvas means. Naming the condition here keeps the failure readable
 * from a stack trace instead of arriving as a `TypeError` from deep inside a canvas
 * internals call, which names neither the operation nor the real cause.
 */
export class SelectionCanvasContextError extends Error {
  readonly operation: string;

  constructor(operation: string, width: number, height: number) {
    super(
      `${operation}: the ${width}x${height} selection canvas returned no 2D context ` +
        `(getContext('2d') was null), so this copy cannot be produced`
    );
    this.name = 'SelectionCanvasContextError';
    this.operation = operation;
  }
}

/**
 * For the copy paths that have no in-band failure channel.
 *
 * `cloneBitmapToCanvas` returns a `ClipboardCanvas`, so there is no `null` to hand
 * back, and both production callers already wrap it in a `try`/`catch` that logs and
 * returns `false` from the selection-copy helpers. A
 * named throw is therefore recoverable there, while returning a stand-in canvas would
 * paste a layer of silently wrong pixels.
 */
function requireSelectionCanvasContext(canvas: ClipboardCanvas, operation: string): Ctx2D {
  const ctx = getSelectionCanvasContext(canvas);
  if (!ctx) throw new SelectionCanvasContextError(operation, canvas.width, canvas.height);

  return ctx;
}

/**
 * For the snapshot-returning copy paths, which report the failure in band.
 *
 * `copyPolygonSelectionToCanvas`, `copyFeatheredPolygonSelectionToCanvas` and
 * `copyRectSelectionToCanvas` already return `null` for every other "no snapshot is
 * possible" case, and their one production consumer, `copySelectionToCanvas`, is itself
 * consumed through a null check: `copySelection` and `layerViaCopy` in
 * `src/contexts/useSelectionClipboard.ts` both return `false` when the snapshot is null.
 * So `null` is a real in-band channel on this path, and the named error is logged to
 * keep the cause readable instead of surfacing as a bare `null`. The canvas made for the
 * copy is given back first, since no caller will ever hold it (and handed to `stranded`, when one is given and the
 * give-back did not take).
 *
 * The bitmap-only wrappers `copyPolygonToCanvas` / `copyFeatheredPolygonToCanvas` cannot
 * use it. Their return value is committed as a layer's `tmpCanvas` with no null check
 * anywhere on the way, so they throw. The throw is what carries the named error out of the
 * tool processor: the only caller of `copyPolygonToCanvas` is the polygon processor
 * (`polygonSelection`), reached solely from `tempUpdateLayer()`, whose `catch`
 * inside `tempUpdateLayer()` logs it and returns. Nothing else observes it, which
 * is exactly why a stand-in canvas cannot be substituted here: a `null` would leave the
 * error with no in-band consumer at all. The outermost UI callers are a separate channel
 * and never reach these wrappers — they go through `copyActiveSelection`, whose `false`
 * return every caller now reads and reports: `Lasso.tsx`, `FreehandLasso.tsx`,
 * `FeatherMagneticLasso.tsx`, `MagicWand.tsx`, `QuickSelection.tsx`,
 * `EllipticalSelection.tsx`, `RectangularSelection.tsx` and the `AppKeyboardShortcuts.tsx`
 * copy shortcut each log it. That channel is therefore not silent, but it is not this one
 * either: it reports the missing snapshot, and says nothing about the context failure below.
 */
function unavailableSelectionCanvasContext(
  operation: string,
  canvas: ClipboardCanvas,
  stranded?: StrandedCanvasSink,
  release: () => void = () => releaseOrStrand(canvas, stranded)
): null {
  console.error(new SelectionCanvasContextError(operation, canvas.width, canvas.height));
  try {
    release();
  } catch (error) {
    // The exact receipt owns this reset and will retry it. Context refusal stays an in-band null result.
    console.error('Selection canvas retirement remains unsettled', error);
  }
  return null;
}

/**
 * Runs the drawing into a canvas made here. If it throws, no caller ever gets the canvas, so it is given back, and handed to
 * `stranded` when that could not be confirmed.
 */
function drawnOrReleased<T>(
  canvas: ClipboardCanvas,
  draw: () => T,
  stranded?: StrandedCanvasSink,
  release: () => void = () => releaseOrStrand(canvas, stranded)
): T {
  try {
    return draw();
  } catch (error) {
    try {
      release();
    } catch (retirementError) {
      // Preserve the operation error; exact backing custody keeps any failed reset as page debt.
      console.error('Selection canvas retirement remains unsettled', retirementError);
    }
    throw error;
  }
}

/**
 * The margin the feathered copy path adds around the polygon's own bounds, shared so the
 * bitmap-only wrapper can tell a degenerate polygon from a context failure the same way
 * the snapshot function it delegates to does.
 */
function featheredBoundsPadding(antiAlias: boolean, featherRadius: number): number {
  return Math.max(antiAlias ? 1 : 0, Math.ceil(featherRadius));
}

function drawPolygonPath(ctx: Ctx2D, points: Point[]): void {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.closePath();
}

function drawPolygonContoursPath(ctx: Ctx2D, contours: Point[][]): void {
  ctx.beginPath();
  for (const points of contours) {
    if (points.length < 3) continue;
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.closePath();
  }
}

/**
 * The snapshot the selection would occupy, or `null` when the polygon encloses nothing.
 *
 * The `null` cases are states rather than failures — too few points to bound, or bounds
 * that collapse or clamp to zero — so a caller that must hand back a canvas anyway can
 * tell them apart from a context failure, which has to be reported.
 */
function getSelectionCanvasBounds(points: Point[], padding = 0, imageSize?: Size): Pos | null {
  if (points.length < 3) return null;

  const bounds = pointsBoundingPos({ points, lineWidth: padding });
  let minX = Math.floor(bounds.x);
  let minY = Math.floor(bounds.y);
  let maxX = Math.ceil(bounds.x + bounds.width);
  let maxY = Math.ceil(bounds.y + bounds.height);

  if (imageSize) {
    minX = Math.max(0, minX);
    minY = Math.max(0, minY);
    maxX = Math.min(imageSize.width, maxX);
    maxY = Math.min(imageSize.height, maxY);
  }

  const width = maxX - minX;
  const height = maxY - minY;
  if (width <= 0 || height <= 0) return null;

  return { x: minX, y: minY, width, height };
}

export function cloneBitmapToCanvas(source: BitmapSource, ownedDestination?: ClipboardCanvas): ClipboardCanvas {
  const destCanvas = ownedDestination ?? createSelectionCanvas(source.width, source.height);
  const draw = () => {
    const ctx = requireSelectionCanvasContext(destCanvas, 'cloneBitmapToCanvas');
    ctx.drawImage(source as CanvasImageSource, 0, 0);
    return destCanvas;
  };
  // A scoped caller, not this drawing helper, owns exact retirement of its canvas.
  return ownedDestination ? draw() : drawnOrReleased(destCanvas, draw);
}

export function copyPolygonSelectionToCanvas(
  sourceCanvas: BitmapSource,
  points: Point[],
  {
    imageSize,
    sourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
    stranded,
    allocate,
  }: {
    imageSize?: Size;
    sourceScale?: SelectionSourceScale;
    stranded?: StrandedCanvasSink;
    allocate?: SelectionCanvasAllocator;
  } = {}
): SelectionCanvasSnapshot | null {
  if (points.length < 3) return null;

  const bounds = getSelectionCanvasBounds(points, 0, imageSize);
  if (!bounds) return null;

  const allocation = createSelectionCanvasAllocation(bounds.width, bounds.height, stranded, allocate);
  const destCanvas = allocation.canvas;
  return drawnOrReleased(
    destCanvas,
    () => {
      const { x: minX, y: minY } = bounds;

      const ctx = getSelectionCanvasContext(destCanvas);
      if (!ctx)
        return unavailableSelectionCanvasContext(
          'copyPolygonSelectionToCanvas',
          destCanvas,
          stranded,
          allocation.release
        );

      ctx.save();

      // Build polygon path relative to new canvas
      drawPolygonPath(
        ctx,
        points.map((point) => ({ x: point.x - minX, y: point.y - minY }))
      );

      // Clip drawing to polygon
      // Note: Self-intersecting polygons are handled gracefully using the non-zero winding rule.
      // The clipping will simply exclude regions based on the winding number, which prevents crashes.
      ctx.clip();

      // Draw the logical source region so high-DPI backing pixels map to the
      // selection's document-pixel coordinates before clipping.
      if (sourceScale.x === 1 && sourceScale.y === 1) ctx.drawImage(sourceCanvas as CanvasImageSource, -minX, -minY);
      else drawSelectionSourceRegion(ctx, sourceCanvas, bounds, sourceScale);

      ctx.restore();
      allocation.confirm();

      return { bitmap: destCanvas, pos: bounds };
    },
    stranded,
    allocation.release
  );
}

export function copyPolygonToCanvas(sourceCanvas: BitmapSource, points: Point[]): ClipboardCanvas {
  // The bounds are derived here as well as inside `copyPolygonSelectionToCanvas`, and
  // the arguments match, so a null snapshot beside a non-null `bounds` is exactly the
  // null-context failure and nothing else.
  const bounds = getSelectionCanvasBounds(points, 0);
  const snapshot = copyPolygonSelectionToCanvas(sourceCanvas, points);
  if (snapshot) return snapshot.bitmap;

  // A polygon that encloses nothing is a real state rather than a failure: every lasso
  // tool seeds `points: []`, and a click commits the tool with whatever the drag
  // accumulated, so this case still has to hand back a canvas.
  if (!bounds) return createSelectionCanvas(1, 1);

  // Every other null is a failure, and a stand-in bitmap would be published as pixels:
  // `tempUpdateLayer` (src/contexts/useLayer.ts), the `kind: 'tool'` arm of
  // `createLayerSource` (src/contexts/layer-utils.ts) and `applyRasterTool`
  // (src/contexts/useHistory.ts) all take this return value unchecked, and
  // `layer-renderer.ts` rejects only zero dimensions, so a blank 1x1 survives as a
  // permanently transparent layer. Fail loud instead.
  throw new SelectionCanvasContextError('copyPolygonToCanvas', bounds.width, bounds.height);
}

export function copyPolygonContoursSelectionToCanvas(
  sourceCanvas: BitmapSource,
  contours: Point[][],
  {
    imageSize,
    sourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
    stranded,
    allocate,
  }: {
    imageSize?: Size;
    sourceScale?: SelectionSourceScale;
    stranded?: StrandedCanvasSink;
    allocate?: SelectionCanvasAllocator;
  } = {}
): SelectionCanvasSnapshot | null {
  const validContours = contours.filter((contour) => contour.length >= 3);
  if (validContours.length === 0) return null;
  if (validContours.length === 1) {
    return copyPolygonSelectionToCanvas(sourceCanvas, validContours[0], { imageSize, sourceScale, stranded, allocate });
  }

  const bounds = getSelectionCanvasBounds(validContours.flat(), 0, imageSize);
  if (!bounds) return null;

  const allocation = createSelectionCanvasAllocation(bounds.width, bounds.height, stranded, allocate);
  const destCanvas = allocation.canvas;
  return drawnOrReleased(
    destCanvas,
    () => {
      const ctx = getSelectionCanvasContext(destCanvas);
      if (!ctx)
        return unavailableSelectionCanvasContext(
          'copyPolygonContoursSelectionToCanvas',
          destCanvas,
          stranded,
          allocation.release
        );

      ctx.save();
      drawPolygonContoursPath(
        ctx,
        validContours.map((contour) => contour.map((point) => ({ x: point.x - bounds.x, y: point.y - bounds.y })))
      );
      // Even-odd fill preserves disconnected islands and makes each nested contour an exclusion.
      ctx.clip('evenodd');
      if (sourceScale.x === 1 && sourceScale.y === 1) {
        ctx.drawImage(sourceCanvas as CanvasImageSource, -bounds.x, -bounds.y);
      } else {
        drawSelectionSourceRegion(ctx, sourceCanvas, bounds, sourceScale);
      }
      ctx.restore();
      allocation.confirm();

      return { bitmap: destCanvas, pos: bounds };
    },
    stranded,
    allocation.release
  );
}

type RasterizedPolygonMask = {
  values: Uint8Array;
  preservesCoverage: boolean;
};

function rasterizePolygonMask(
  contours: Point[][],
  width: number,
  height: number,
  stranded?: StrandedCanvasSink,
  allocate?: SelectionCanvasAllocator
): RasterizedPolygonMask {
  const validContours = contours.filter((contour) => contour.length >= 3);
  if (validContours.length === 0 || width === 0 || height === 0) {
    return { values: new Uint8Array(width * height), preservesCoverage: false };
  }

  const allocation = createSelectionCanvasAllocation(width, height, stranded, allocate);
  const canvas = allocation.canvas;
  // Only `mask`, a copy, leaves this block, so the canvas is given back before the CPU fallback allocates and loops.
  try {
    const ctx = getSelectionCanvasContext(canvas);
    let nativeMask: RasterizedPolygonMask | undefined;

    if (ctx) {
      try {
        ctx.save();
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = 'black';
        drawPolygonContoursPath(ctx, validContours);
        if (validContours.length === 1) ctx.fill();
        else ctx.fill('evenodd');
        ctx.restore();

        const imageData = ctx.getImageData(0, 0, width, height);
        const mask = new Uint8Array(width * height);
        for (let i = 0; i < mask.length; i++) {
          mask[i] = imageData.data[i * 4 + 3];
        }
        nativeMask = { values: mask, preservesCoverage: true };
      } catch {
        // Fall through to CPU rasterization for tests and reduced canvas environments.
      }
    }

    // Custody failures are not unsupported-readback failures and must never authorize the CPU fallback.
    if (nativeMask) {
      allocation.confirm();
      return nativeMask;
    }
  } finally {
    allocation.release();
  }

  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      mask[y * width + x] = isPointInContours({ x: x + 0.5, y: y + 0.5 }, validContours) ? 1 : 0;
    }
  }

  return { values: mask, preservesCoverage: false };
}

function rasterizePackedMaskCoverage(
  mask: RasterSelectionMask,
  isSelected: (x: number, y: number) => boolean,
  origin: Point,
  width: number,
  height: number
): RasterizedPolygonMask {
  const values = new Uint8Array(width * height);
  const minX = Math.max(0, Math.floor(origin.x));
  const minY = Math.max(0, Math.floor(origin.y));
  const maxX = Math.min(width, Math.ceil(origin.x + mask.width));
  const maxY = Math.min(height, Math.ceil(origin.y + mask.height));

  // On a whole-pixel origin each destination cell is exactly one source cell: fully covered or not at all.
  if (Number.isSafeInteger(origin.x) && Number.isSafeInteger(origin.y)) {
    for (let y = minY; y < maxY; y += 1) {
      const row = y * width;
      const sourceY = y - origin.y;
      for (let x = minX; x < maxX; x += 1) {
        if (isSelected(x - origin.x, sourceY)) values[row + x] = 255;
      }
    }
    return { values, preservesCoverage: true };
  }

  for (let y = minY; y < maxY; y += 1) {
    const sourceTop = y - origin.y;
    const sourceBottom = sourceTop + 1;
    const firstSourceY = Math.floor(sourceTop);
    const lastSourceY = Math.ceil(sourceBottom) - 1;

    for (let x = minX; x < maxX; x += 1) {
      const sourceLeft = x - origin.x;
      const sourceRight = sourceLeft + 1;
      const firstSourceX = Math.floor(sourceLeft);
      const lastSourceX = Math.ceil(sourceRight) - 1;
      let coverage = 0;

      for (let sourceY = firstSourceY; sourceY <= lastSourceY; sourceY += 1) {
        const overlapY = Math.max(0, Math.min(sourceBottom, sourceY + 1) - Math.max(sourceTop, sourceY));
        if (overlapY === 0) continue;

        for (let sourceX = firstSourceX; sourceX <= lastSourceX; sourceX += 1) {
          if (!isSelected(sourceX, sourceY)) continue;
          const overlapX = Math.max(0, Math.min(sourceRight, sourceX + 1) - Math.max(sourceLeft, sourceX));
          coverage += overlapX * overlapY;
        }
      }

      values[y * width + x] = Math.round(coverage * 255);
    }
  }

  return { values, preservesCoverage: true };
}

/**
 * Each pixel's chamfer distance to the nearest seed, a pixel whose coverage byte is within `lowest`..`highest`. A pixel
 * past the end of `coverage` has no byte (it compares false both ways) and is never a seed. Every entry of `distance`,
 * which is width * height long, is overwritten.
 */
function chamferDistanceFromSeeds(
  coverage: Uint8Array,
  width: number,
  height: number,
  lowest: number,
  highest: number,
  distance: Float32Array
): void {
  const infinity = 1_000_000;

  for (let i = 0; i < distance.length; i++) {
    const byte = coverage[i]!;
    distance[i] = byte >= lowest && byte <= highest ? 0 : infinity;
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      let best = distance[index];

      if (x > 0) best = Math.min(best, distance[index - 1] + 1);
      if (y > 0) best = Math.min(best, distance[index - width] + 1);
      if (x > 0 && y > 0) best = Math.min(best, distance[index - width - 1] + Math.SQRT2);
      if (x < width - 1 && y > 0) best = Math.min(best, distance[index - width + 1] + Math.SQRT2);

      distance[index] = best;
    }
  }

  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const index = y * width + x;
      let best = distance[index];

      if (x < width - 1) best = Math.min(best, distance[index + 1] + 1);
      if (y < height - 1) best = Math.min(best, distance[index + width] + 1);
      if (x < width - 1 && y < height - 1) best = Math.min(best, distance[index + width + 1] + Math.SQRT2);
      if (x > 0 && y < height - 1) best = Math.min(best, distance[index + width - 1] + Math.SQRT2);

      distance[index] = best;
    }
  }
}

function smoothStep(value: number): number {
  return value * value * (3 - 2 * value);
}

export function alphaFromSignedDistance(signedDistance: number, featherRadius: number, antiAlias = true): number {
  const safeFeatherRadius = Math.max(0, featherRadius);

  if (safeFeatherRadius === 0) {
    if (!antiAlias) return signedDistance > 0 ? 255 : 0;

    return Math.round(Math.max(0, Math.min(1, signedDistance + 0.5)) * 255);
  }

  const t = Math.max(0, Math.min(1, (signedDistance + safeFeatherRadius) / (safeFeatherRadius * 2)));

  return Math.round(smoothStep(t) * 255);
}

function featherAlphaMask(
  binaryMask: Uint8Array,
  width: number,
  height: number,
  featherRadius: number,
  antiAlias: boolean,
  preservesCoverage: boolean,
  ownsBinaryMask: boolean
): Uint8Array {
  // Canvas read-back stores coverage as 0-255 alpha, while the CPU fallback deliberately
  // remains a 0/1 mask. The explicit flag keeps a canvas pixel with alpha 1 distinguishable
  // from that fallback's selected value.
  const useCoverage = preservesCoverage || binaryMask.some((value) => value > 1);

  // The distance transforms below are only needed to grow a feather or recover a
  // subpixel edge. A hard mask is already exact; allocating a Float32 distance
  // plane for a large raster selection would multiply its memory cost needlessly.
  if (Math.max(0, featherRadius) === 0) {
    const hardMask = ownsBinaryMask ? binaryMask : new Uint8Array(binaryMask.length);
    if (useCoverage && antiAlias) {
      if (hardMask !== binaryMask) hardMask.set(binaryMask);
    } else {
      for (let index = 0; index < binaryMask.length; index += 1) {
        hardMask[index] = useCoverage ? (binaryMask[index] >= 128 ? 255 : 0) : binaryMask[index] ? 255 : 0;
      }
    }
    return hardMask;
  }

  // One plane serves both sides of the edge in turn: a pixel needs only the distance to the side it is not on. The
  // result is a new array even when the coverage is the caller's to spend, as the second pass is seeded from it.
  const distance = new Float32Array(width * height);
  const alphaMask = new Uint8Array(binaryMask.length);

  // A byte of 0 is outside.
  chamferDistanceFromSeeds(binaryMask, width, height, 0, 0, distance);
  for (let i = 0; i < binaryMask.length; i++) {
    if (!binaryMask[i]) continue;

    const signedDistance = useCoverage && binaryMask[i] < 255 ? binaryMask[i] / 255 - 0.5 : distance[i];
    alphaMask[i] = alphaFromSignedDistance(signedDistance, featherRadius, antiAlias);
  }

  // Of a coverage mask only a full byte is inside; of the 0/1 fallback, any set one.
  chamferDistanceFromSeeds(binaryMask, width, height, useCoverage ? 255 : 1, 255, distance);
  for (let i = 0; i < binaryMask.length; i++) {
    if (binaryMask[i]) continue;

    alphaMask[i] = alphaFromSignedDistance(-distance[i], featherRadius, antiAlias);
  }

  return alphaMask;
}

/** The alpha of a coverage mask its caller keeps: a new array. */
export function createFeatheredAlphaMask(
  binaryMask: Uint8Array,
  width: number,
  height: number,
  featherRadius: number,
  antiAlias = true,
  preservesCoverage = false
): Uint8Array {
  return featherAlphaMask(binaryMask, width, height, featherRadius, antiAlias, preservesCoverage, false);
}

/**
 * Builds the alpha coverage a raster operation should receive from a committed polygon selection.
 * The points are local to the destination raster, so the same snapshot can be replayed without
 * consulting the live selection store.
 */
export function createSelectionAlphaMask(
  selection: SelectionPointPaths | { points: SelectionPointPaths; rasterMask?: PositionedRasterSelectionMask },
  size: Size,
  { featherRadius = 0, antiAlias = true }: { featherRadius?: number; antiAlias?: boolean } = {}
): Uint8Array {
  const width = Math.max(0, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  const rasterMask = Array.isArray(selection) ? undefined : selection.rasterMask;
  const points = Array.isArray(selection) ? selection : selection.points;
  const isSelected = rasterMask
    ? readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data })
    : null;
  const rasterized =
    rasterMask && isSelected
      ? rasterizePackedMaskCoverage(rasterMask, isSelected, rasterMask, width, height)
      : rasterizePolygonMask(selectionPointPathsToContours(points), width, height);
  // The coverage was rasterized just above and nothing else holds it.
  return featherAlphaMask(
    rasterized.values,
    width,
    height,
    featherRadius,
    antiAlias,
    rasterized.preservesCoverage,
    true
  );
}

/**
 * The region `createSelectionRegionMask` would allocate for a packed mask, found without allocating anything; `null` when
 * the mask reaches no pixel of the raster.
 */
export function rasterSelectionRegionBounds(
  mask: PositionedRasterSelectionMask,
  featherRadius: number,
  size: Size
): Pos | null {
  return getMaskedCopyBounds(rectContour(mask, mask), featherRadius, size);
}

/**
 * The coverage a raster operation should receive, computed only over the pixels the selection can
 * reach inside a `size` raster, halo included. `null` when it reaches none.
 *
 * Within `bounds` it equals `createSelectionAlphaMask` on the whole raster, without that function's
 * whole-raster allocations. A region over the selection pixel limit is refused before allocating.
 */
export function createSelectionRegionMask(
  selection: SelectionProcessorSnapshot,
  size: Size
): { alpha: Uint8Array; bounds: Pos } | null {
  const { rasterMask, featherRadius, antiAlias } = selection;
  const contours = selection.points.filter((contour) => contour.length >= 3);
  const bounds = getMaskedCopyBounds(
    rasterMask ? rectContour(rasterMask, rasterMask) : contours.flat(),
    featherRadius,
    size
  );
  if (!bounds) return null;
  if (bounds.width * bounds.height > MAX_RASTER_SELECTION_PIXELS) {
    throw new RangeError(
      `The selected area is too large (${bounds.width}x${bounds.height}). Maximum is ${MAX_RASTER_SELECTION_PIXELS} pixels.`
    );
  }

  const isSelected = rasterMask
    ? readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data })
    : null;
  const rasterized =
    rasterMask && isSelected
      ? rasterizePackedMaskCoverage(
          rasterMask,
          isSelected,
          { x: rasterMask.x - bounds.x, y: rasterMask.y - bounds.y },
          bounds.width,
          bounds.height
        )
      : rasterizeContoursInRegion(contours, bounds);
  return {
    bounds,
    alpha: featherAlphaMask(
      rasterized.values,
      bounds.width,
      bounds.height,
      featherRadius,
      antiAlias,
      rasterized.preservesCoverage,
      true
    ),
  };
}

export function copyFeatheredPolygonToCanvas(
  sourceCanvas: BitmapSource,
  points: Point[],
  {
    antiAlias = true,
    featherRadius = 0,
    imageSize,
    sourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
  }: {
    antiAlias?: boolean;
    featherRadius?: number;
    imageSize?: Size;
    sourceScale?: SelectionSourceScale;
  } = {}
): ClipboardCanvas {
  // Derived with the same rule `copyFeatheredPolygonSelectionToCanvas` uses, so the two
  // agree on which nulls are a polygon that encloses nothing and which are a failure.
  const bounds = getSelectionCanvasBounds(points, featheredBoundsPadding(antiAlias, featherRadius), imageSize);
  const snapshot = copyFeatheredPolygonSelectionToCanvas(sourceCanvas, points, {
    antiAlias,
    featherRadius,
    imageSize,
    sourceScale,
  });
  if (snapshot) return snapshot.bitmap;

  if (!bounds) return createSelectionCanvas(1, 1);

  // A `ClipboardCanvas` return has no null channel, and every consumer of it commits it
  // as a layer bitmap, so a context failure here cannot degrade into a stand-in bitmap.
  throw new SelectionCanvasContextError('copyFeatheredPolygonToCanvas', bounds.width, bounds.height);
}

export function copyFeatheredPolygonSelectionToCanvas(
  sourceCanvas: BitmapSource,
  points: Point[],
  {
    antiAlias = true,
    featherRadius = 0,
    imageSize,
    sourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
    stranded,
    allocate,
  }: {
    antiAlias?: boolean;
    featherRadius?: number;
    imageSize?: Size;
    sourceScale?: SelectionSourceScale;
    stranded?: StrandedCanvasSink;
    allocate?: SelectionCanvasAllocator;
  } = {}
): SelectionCanvasSnapshot | null {
  if (points.length < 3) {
    return null;
  }

  const padding = featheredBoundsPadding(antiAlias, featherRadius);
  const bounds = getSelectionCanvasBounds(points, padding, imageSize);
  if (!bounds) return null;

  return copyMaskedRegionToCanvas(
    sourceCanvas,
    bounds,
    { antiAlias, featherRadius, sourceScale, operation: 'copyFeatheredPolygonSelectionToCanvas', stranded, allocate },
    () => rasterizeContoursInRegion([points], bounds, stranded, allocate)
  );
}

function rasterizeContoursInRegion(
  contours: Point[][],
  { x, y, width, height }: Pos,
  stranded?: StrandedCanvasSink,
  allocate?: SelectionCanvasAllocator
): RasterizedPolygonMask {
  const relativeContours = contours.map((contour) => contour.map((point) => ({ x: point.x - x, y: point.y - y })));
  return rasterizePolygonMask(relativeContours, width, height, stranded, allocate);
}

/**
 * Copy one whole-pixel region of the source and multiply its alpha by the selection's coverage.
 *
 * `bounds` must already hold the feather's halo and be clipped to the document. Within it the
 * result matches what `createSelectionAlphaMask` gives a document-sized raster.
 */
function copyMaskedRegionToCanvas(
  sourceCanvas: BitmapSource,
  bounds: Pos,
  {
    antiAlias,
    featherRadius,
    operation,
    sourceScale,
    stranded,
    allocate,
  }: {
    antiAlias: boolean;
    featherRadius: number;
    operation: string;
    sourceScale: SelectionSourceScale;
    stranded?: StrandedCanvasSink;
    allocate?: SelectionCanvasAllocator;
  },
  rasterize: () => RasterizedPolygonMask
): SelectionCanvasSnapshot | null {
  const { width, height } = bounds;
  // Feathering holds a float distance plane and a second byte plane besides the pixels, so refuse before allocating.
  if (featherRadius > 0 && width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    console.error(
      new RangeError(
        `${operation}: the feathered selection is too large (${width}x${height}). ` +
          `Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
      )
    );
    return null;
  }

  const allocation = createSelectionCanvasAllocation(width, height, stranded, allocate);
  const destCanvas = allocation.canvas;
  return drawnOrReleased(
    destCanvas,
    () => {
      const ctx = getSelectionCanvasContext(destCanvas);
      if (!ctx) return unavailableSelectionCanvasContext(operation, destCanvas, stranded, allocation.release);

      drawSelectionSourceRegion(ctx, sourceCanvas, bounds, sourceScale);

      const imageData = ctx.getImageData(0, 0, width, height);
      const mask = rasterize();
      // Every caller rasterizes a mask of its own for this copy and keeps none, so a hard alpha is written into it; a
      // feathered one is a second array (PEWORK-2249).
      const alphaMask = featherAlphaMask(
        mask.values,
        width,
        height,
        featherRadius,
        antiAlias,
        mask.preservesCoverage,
        true
      );

      for (let i = 0; i < alphaMask.length; i++) {
        const alphaIndex = i * 4 + 3;
        imageData.data[alphaIndex] = Math.round((imageData.data[alphaIndex] * alphaMask[i]) / 255);
      }

      ctx.putImageData(imageData, 0, 0);
      allocation.confirm();

      return { bitmap: destCanvas, pos: bounds };
    },
    stranded,
    allocation.release
  );
}

export function copyRectSelectionToCanvas(
  sourceCanvas: BitmapSource,
  rect: RectXYSorted,
  imageSize: Size,
  sourceScale: SelectionSourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
  stranded?: StrandedCanvasSink,
  allocate?: SelectionCanvasAllocator
): SelectionCanvasSnapshot | null {
  const { x, y, width, height } = trimRect(sortRect(rect), imageSize);
  if (width <= 0 || height <= 0) return null;

  const allocation = createSelectionCanvasAllocation(width, height, stranded, allocate);
  const destCanvas = allocation.canvas;
  return drawnOrReleased(
    destCanvas,
    () => {
      const ctx = getSelectionCanvasContext(destCanvas);
      if (!ctx)
        return unavailableSelectionCanvasContext('copyRectSelectionToCanvas', destCanvas, stranded, allocation.release);

      drawSelectionSourceRegion(ctx, sourceCanvas, { x, y, width, height }, sourceScale);
      allocation.confirm();

      return { bitmap: destCanvas, pos: { x, y, width, height } };
    },
    stranded,
    allocation.release
  );
}

function rectContour({ x, y }: Point, { width, height }: Size): Point[] {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ];
}

/**
 * The document pixels a selection can cover, halo included, or `null` when it covers none.
 *
 * Every mask is feathered from the pixels selected inside the document, so a selection that lies
 * wholly outside it has no halo either, however close it is.
 */
export function getMaskedCopyBounds(outline: Point[], featherRadius: number, imageSize: Size): Pos | null {
  if (!getSelectionCanvasBounds(outline, 0, imageSize)) return null;
  return getSelectionCanvasBounds(outline, Math.ceil(Math.max(0, featherRadius)), imageSize);
}

/** A single lasso outline is copied through a coverage mask, which holds its anti-aliased edge. */
const isSingleLassoOutline = (selection: Selection, contours: readonly (readonly Point[])[]): boolean =>
  contours.length === 1 &&
  (selection.sourceTool === 'feather-magnetic-lasso' ||
    selection.sourceTool === 'polygonal-lasso' ||
    selection.sourceTool === 'freehand-lasso');

/**
 * Whether copying `selection` builds a coverage mask, with its scratch, rather than clipping straight into the snapshot
 * canvas. Admission has to know before the copy (PEWORK-1538).
 */
export function selectionCopyBuildsMask(selection: Selection): boolean {
  if ((selection.metadata?.featherRadius ?? 0) > 0) return true;
  if (selection.geometry === 'rectangle') return false;
  return Boolean(selection.rasterMask) || isSingleLassoOutline(selection, getSelectionAbsoluteContours(selection));
}

export function copySelectionToCanvas(
  sourceCanvas: BitmapSource | null | undefined,
  selection: Selection,
  imageSize: Size,
  sourceScale: SelectionSourceScale = IDENTITY_SELECTION_SOURCE_SCALE,
  stranded?: StrandedCanvasSink,
  allocate?: SelectionCanvasAllocator
): SelectionCanvasSnapshot | null {
  if (!sourceCanvas) return null;
  if (!Number.isFinite(sourceScale.x) || sourceScale.x <= 0 || !Number.isFinite(sourceScale.y) || sourceScale.y <= 0) {
    return null;
  }

  const featherRadius = selection.metadata?.featherRadius ?? 0;
  if (!Number.isFinite(featherRadius)) {
    console.error(new RangeError(`copySelectionToCanvas: the feather radius must be finite (${featherRadius})`));
    return null;
  }
  const isFeathered = featherRadius > 0;

  if (selection.geometry === 'rectangle' && !isFeathered) {
    return copyRectSelectionToCanvas(
      sourceCanvas,
      getSelectionRect(selection),
      imageSize,
      sourceScale,
      stranded,
      allocate
    );
  }

  const maskOptions = { antiAlias: selectionAntiAlias(selection), featherRadius, sourceScale, stranded, allocate };

  if (selection.geometry !== 'rectangle' && selection.rasterMask) {
    const { rasterMask, pos } = selection;
    const isSelected = readRasterSelectionMask(rasterMask);
    if (!isSelected) return null;

    const bounds = getMaskedCopyBounds(rectContour(pos, rasterMask), featherRadius, imageSize);
    if (!bounds) return null;

    return copyMaskedRegionToCanvas(
      sourceCanvas,
      bounds,
      { ...maskOptions, operation: 'copyRasterSelectionToCanvas' },
      () =>
        rasterizePackedMaskCoverage(
          rasterMask,
          isSelected,
          { x: pos.x - bounds.x, y: pos.y - bounds.y },
          bounds.width,
          bounds.height
        )
    );
  }

  const contours =
    selection.geometry === 'rectangle'
      ? [rectContour(selection.pos, selection.pos)]
      : getSelectionAbsoluteContours(selection);

  // Feathering depends on the selection's coverage, not on the tool or geometry that drew it.
  if (isFeathered) {
    const outline = contours.filter((contour) => contour.length >= 3).flat();
    const bounds = getMaskedCopyBounds(outline, featherRadius, imageSize);
    if (!bounds) return null;

    return copyMaskedRegionToCanvas(
      sourceCanvas,
      bounds,
      { ...maskOptions, operation: 'copyFeatheredSelectionToCanvas' },
      () => rasterizeContoursInRegion(contours, bounds, stranded, allocate)
    );
  }

  if (isSingleLassoOutline(selection, contours)) {
    return copyFeatheredPolygonSelectionToCanvas(sourceCanvas, contours[0] ?? [], {
      ...maskOptions,
      imageSize,
    });
  }

  return copyPolygonContoursSelectionToCanvas(sourceCanvas, contours, { imageSize, sourceScale, stranded, allocate });
}

/**
 * The size of the canvas `copySelectionToCanvas` would return, without allocating it; `null` when it would copy
 * nothing. Admission has to ask before the copy (PEWORK-1443).
 */
export function selectionCopySize(selection: Selection, imageSize: Size): Size | null {
  const featherRadius = selection.metadata?.featherRadius ?? 0;
  if (!Number.isFinite(featherRadius)) return null;
  const sized = ({ width, height }: Size): Size | null =>
    width > 0 && height > 0 ? { width: Math.max(1, Math.ceil(width)), height: Math.max(1, Math.ceil(height)) } : null;
  const boundsSize = (bounds: Pos | null) => bounds && sized(bounds);

  if (selection.geometry === 'rectangle') {
    if (!(featherRadius > 0)) return sized(trimRect(sortRect(getSelectionRect(selection)), imageSize));
    return boundsSize(getMaskedCopyBounds(rectContour(selection.pos, selection.pos), featherRadius, imageSize));
  }
  if (selection.rasterMask) {
    return boundsSize(getMaskedCopyBounds(rectContour(selection.pos, selection.rasterMask), featherRadius, imageSize));
  }
  const contours = getSelectionAbsoluteContours(selection);
  const points = contours.filter((contour) => contour.length >= 3).flat();
  if (featherRadius > 0) return boundsSize(getMaskedCopyBounds(points, featherRadius, imageSize));
  const padding = isSingleLassoOutline(selection, contours)
    ? featheredBoundsPadding(selectionAntiAlias(selection), 0)
    : 0;
  return boundsSize(getSelectionCanvasBounds(points, padding, imageSize));
}

function canvasToBlob(canvas: ClipboardCanvas): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return canvas.convertToBlob({ type: 'image/png' });
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error('Failed to serialize canvas'));
      }
    }, 'image/png');
  });
}

export async function copyCanvasToClipboard(canvas: ClipboardCanvas): Promise<void> {
  try {
    const blob = await canvasToBlob(canvas);
    await navigator.clipboard.write([
      new ClipboardItem({
        [blob.type]: blob,
      }),
    ]);
  } catch (error) {
    console.error('Failed to copy to clipboard:', error);
    throw error;
  }
}
