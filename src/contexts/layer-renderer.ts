import type { BitmapSource, Pos, Size } from './general-types.ts';
import {
  isToolSourceRematerializedAtBounds,
  RETAINED_VECTOR_TOOL_NAMES,
  type Layer,
  type LayerOperation,
  type ToolLayerSource,
} from './layer-types.ts';
import type { ToolArgs } from './tool-types.ts';
import { findToolProcessor, type CreatorToolParams } from '../tools/toolProcessors.ts';
import type { DocumentSample } from '../tools/documentSample.ts';
import { documentFrameSize, type DocumentFrame } from './document-frame.ts';
import { forgetPaintedDocument, paintedDocument, restorePaintedDocument } from './painted-document.ts';
import { recordLayerRenderTelemetry, type LayerRenderOutcome } from './render-telemetry.ts';
import { retireCanvas } from './retire-canvas.ts';
import { retireScratch } from './retire-scratch.ts';
import { pageView } from './open-physical-scope.ts';
import { resizeBackingPeakBytes, type BackingSize } from './backing-resize.ts';
import { sourceIdentity } from './paint-view.ts';
import {
  CanvasFilterUnsupportedError,
  FilterArgumentUnrenderableError,
  requireCanvasFilter,
} from '../util/canvas-filter.ts';
import { clearCanvasBackingStore, resizeCanvas, writeBackingSize } from '../util/canvas.ts';
import {
  drawEvaluatedPresentation,
  evaluatePresentationForDraw,
  getPresentationFilter,
  scaleTextArgs,
  scaleVectorArgs,
  type PresentationDrawTarget,
  type PresentationOperation,
} from './presentation-evaluator.ts';
import { reportQuietly } from './quiet-report.ts';
import { drawLine } from '../util/draw.ts';
import { setupDrawCtx, type DrawToolArgs } from '../tools/draw.ts';
import { drawShape, normalizeFigure, setShapeCtx, type ShapeToolArgs } from '../tools/shape.ts';

function enabledFilterOperations(
  operations: readonly LayerOperation[]
): Array<Extract<LayerOperation, { args: unknown }>> {
  return operations.filter(
    (operation): operation is Extract<LayerOperation, { args: unknown }> =>
      operation.enabled && operation.kind !== 'affine-transform' && 'args' in operation
  );
}

export function getLayerFilter(operations: readonly LayerOperation[]): string {
  return getPresentationFilter(
    enabledFilterOperations(operations).map((operation) => ({
      kind: 'filter',
      toolName: operation.args.toolName,
      args: operation.args as unknown as Readonly<Record<string, unknown>>,
    }))
  );
}

/**
 * Assigning `ctx.filter` on an engine that ignores the write leaves the layer drawn unfiltered,
 * so the refusal happens before the assignment rather than after it. The label names the tool,
 * not the composed CSS string, because the string is what the user cannot act on.
 */
function requireLayerFilterSupport(operations: readonly LayerOperation[]): void {
  for (const operation of enabledFilterOperations(operations)) {
    const toolName = operation.args.toolName;
    if (findToolProcessor(toolName)?.requiresCanvasFilter) {
      requireCanvasFilter(`Layer filter tool "${toolName}"`);
    }
  }
}

const vectorToolNames = RETAINED_VECTOR_TOOL_NAMES;
const rasterPreviewCanvases = new WeakSet<object>();
const sourceOnlyShapeBitmapCache = new WeakMap<object, { source: object; isSourceOnly: boolean }>();
const SHAPE_BITMAP_COMPARE_TILE_SIZE = 256;
const MAX_SHAPE_BITMAP_COMPARE_PIXELS = 16_777_216;

function isPositionedDrawSource(source: Layer['source']): source is ToolLayerSource & { args: DrawToolArgs; pos: Pos } {
  return source?.kind === 'tool' && 'pos' in source && source.args.toolName === 'draw';
}

function outputScale(ctx: CanvasRenderingContext2D): number {
  const getTransform = (ctx as CanvasRenderingContext2D & { getTransform?: () => DOMMatrix }).getTransform;
  const transform = getTransform?.call(ctx);
  if (!transform) return 1;

  const trace = transform.a ** 2 + transform.b ** 2 + transform.c ** 2 + transform.d ** 2;
  const determinant = transform.a * transform.d - transform.b * transform.c;
  const scale = Math.sqrt((trace + Math.sqrt(Math.max(0, trace ** 2 - 4 * determinant ** 2))) / 2);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function validShapeGeometry(
  args: ShapeToolArgs | null,
  sourcePos: Pos | undefined,
  position: Pos
): { args: ShapeToolArgs; sourcePos: Pos } | null {
  const start = args?.start;
  const end = args?.end;
  if (
    !args ||
    !sourcePos ||
    !start ||
    !end ||
    !Number.isFinite(sourcePos.x) ||
    !Number.isFinite(sourcePos.y) ||
    !Number.isFinite(sourcePos.width) ||
    !Number.isFinite(sourcePos.height) ||
    sourcePos.width <= 0 ||
    sourcePos.height <= 0 ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.width) ||
    !Number.isFinite(position.height) ||
    position.width <= 0 ||
    position.height <= 0 ||
    !Number.isFinite(start.x) ||
    !Number.isFinite(start.y) ||
    !Number.isFinite(end.x) ||
    !Number.isFinite(end.y)
  ) {
    return null;
  }
  return { args, sourcePos };
}

/**
 * A temporary surface to draw a shape into, or null. `onOwed` is told when a surface it made would not empty: that one
 * stays owed to the page as an exact receipt, and no second surface is allocated beside it.
 */
function createShapeSurface(
  size: Size,
  onOwed?: () => void
): {
  surface: SnapshotSurface;
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
} | null {
  let surface: SnapshotSurface | null = null;
  let transferred = false;
  try {
    surface = createSnapshotSurface(size, onOwed);
    let context = surface.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context || typeof context.drawImage !== 'function') {
      const emptied = retireRenderSurface(surface);
      surface = null;
      if (!emptied) {
        onOwed?.();
        return null;
      }
      const fallback = document.createElement('canvas');
      // Owned before it is sized: a refused height must not strand the width it has already taken.
      surface = fallback;
      fallback.width = size.width;
      fallback.height = size.height;
      context = fallback.getContext('2d');
    }
    if (!context) return null;
    transferred = true;
    return { surface, context };
  } catch {
    return null;
  } finally {
    if (!transferred && !retireRenderSurface(surface)) onOwed?.();
  }
}

function hasUsableRaster(bitmap: BitmapSource | null): bitmap is BitmapSource {
  return Boolean(
    bitmap && Number.isFinite(bitmap.width) && Number.isFinite(bitmap.height) && bitmap.width > 0 && bitmap.height > 0
  );
}

/**
 * A visible layer with a positive extent that drew nothing although pixels belong to it. An imported image always
 * has pixels. A raster edit clears the source, so there the raster object the record holds is the only sign: one
 * with no usable size was retired. A record that holds none is empty, and a text or vector source redraws itself.
 */
function hasLostRaster(layer: Layer): boolean {
  if (!(layer.pos.width > 0 && layer.pos.height > 0)) return false;
  const source = layer.source;
  if (source?.kind === 'image') return true;
  if (source?.kind === 'tool' && isToolSourceRematerializedAtBounds(source.args.toolName)) return false;
  if (hasUsableRaster(layer.tmpCanvas) || hasUsableRaster(layer.bitmap)) return false;
  return Boolean(layer.tmpCanvas || layer.bitmap);
}

function hasDrawRasterAtBackingScale(bitmap: BitmapSource | null, position: Pos, backingScale: number): boolean {
  if (!hasUsableRaster(bitmap) || !Number.isFinite(backingScale) || backingScale <= 0) return false;
  // The Draw processor constructs OffscreenCanvas from `size * backingScale`; Web IDL
  // truncates its enforced integer dimensions, so compare against the resulting cache size.
  return (
    bitmap.width === Math.trunc(position.width * backingScale) &&
    bitmap.height === Math.trunc(position.height * backingScale)
  );
}

function bitmapMatchesShapeSource(bitmap: BitmapSource, source: object, args: ShapeToolArgs, sourcePos: Pos): boolean {
  if (bitmap.width > MAX_SHAPE_BITMAP_COMPARE_PIXELS / bitmap.height) return false;

  const bitmapKey = bitmap as object;
  // Only ImageBitmap exposes close(); unlike canvases and image elements, its
  // pixels cannot change while retaining the same object identity.
  const immutableBitmap = typeof (bitmap as { close?: unknown }).close === 'function';
  // The state's source object, whether this is the layer itself or the detached view a paint was shown of it.
  const identity = sourceIdentity(source);
  const cached = immutableBitmap ? sourceOnlyShapeBitmapCache.get(bitmapKey) : undefined;
  if (cached?.source === identity) return cached.isSourceOnly;

  let sourceSurface: ReturnType<typeof createShapeSurface> = null;
  let compareSurface: ReturnType<typeof createShapeSurface> = null;
  let isSourceOnly: boolean;
  try {
    const cacheSize = { width: bitmap.width, height: bitmap.height };
    sourceSurface = createShapeSurface(cacheSize);
    compareSurface = createShapeSurface({
      width: Math.min(bitmap.width, SHAPE_BITMAP_COMPARE_TILE_SIZE),
      height: Math.min(bitmap.height, SHAPE_BITMAP_COMPARE_TILE_SIZE),
    });
    if (!sourceSurface || !compareSurface) return false;

    const renderArgs = scaleVectorArgs(
      args as unknown as Record<string, unknown>,
      sourcePos,
      sourcePos
    ) as unknown as ShapeToolArgs;
    const normalizedArgs: ShapeToolArgs = {
      ...renderArgs,
      toolName: 'shape',
      figure: normalizeFigure(renderArgs.figure),
    };
    const sourceContext = sourceSurface.context as CanvasRenderingContext2D;
    sourceContext.setTransform(1, 0, 0, 1, 0, 0);
    sourceContext.globalAlpha = 1;
    sourceContext.globalCompositeOperation = 'source-over';
    sourceContext.filter = 'none';
    setShapeCtx(sourceContext, normalizedArgs);
    drawShape(sourceContext, normalizedArgs);

    const compareContext = compareSurface.context as CanvasRenderingContext2D;
    compareContext.setTransform(1, 0, 0, 1, 0, 0);
    compareContext.globalAlpha = 1;
    compareContext.globalCompositeOperation = 'source-over';
    compareContext.filter = 'none';
    isSourceOnly = true;
    for (let y = 0; y < bitmap.height && isSourceOnly; y += SHAPE_BITMAP_COMPARE_TILE_SIZE) {
      for (let x = 0; x < bitmap.width && isSourceOnly; x += SHAPE_BITMAP_COMPARE_TILE_SIZE) {
        const tileWidth = Math.min(SHAPE_BITMAP_COMPARE_TILE_SIZE, bitmap.width - x);
        const tileHeight = Math.min(SHAPE_BITMAP_COMPARE_TILE_SIZE, bitmap.height - y);
        const sourcePixels = sourceContext.getImageData(x, y, tileWidth, tileHeight).data;
        compareContext.clearRect(0, 0, compareSurface.surface.width, compareSurface.surface.height);
        compareContext.drawImage(bitmap, -x, -y, bitmap.width, bitmap.height);
        const cachedPixels = compareContext.getImageData(0, 0, tileWidth, tileHeight).data;
        isSourceOnly = sourcePixels.length === cachedPixels.length;
        for (let index = 0; isSourceOnly && index < sourcePixels.length; index += 1) {
          if (sourcePixels[index] !== cachedPixels[index]) isSourceOnly = false;
        }
      }
    }
  } catch {
    isSourceOnly = false;
  } finally {
    if (sourceSurface) releaseRenderScratch(sourceSurface.surface);
    if (compareSurface) releaseRenderScratch(compareSurface.surface);
  }

  if (immutableBitmap) sourceOnlyShapeBitmapCache.set(bitmapKey, { source: identity, isSourceOnly });
  return isSourceOnly;
}

function getLayerBitmap(layer: Layer, position: Pos, backingScale: number) {
  if (hasUsableRaster(layer.tmpCanvas)) return layer.tmpCanvas;
  const source = layer.source;
  if (!source || source.kind !== 'tool') return layer.bitmap;

  const toolName = source.args.toolName;
  if (!isToolSourceRematerializedAtBounds(toolName)) return layer.bitmap;
  const sourceArgs = source.args as unknown as Record<string, unknown>;
  const sourcePos = 'pos' in source ? source.pos : undefined;
  const args =
    toolName === 'text'
      ? (scaleTextArgs(sourceArgs, sourcePos, position) as unknown as ToolArgs)
      : (scaleVectorArgs(sourceArgs, sourcePos, position) as unknown as ToolArgs);
  const processor = findToolProcessor(args.toolName);
  // A vector source is only ever created by a creator tool, and a tool with no processor
  // (`PIXEL_FREE_TOOLS`) is never one, so this is unreachable — and falls back to the layer's own
  // bitmap rather than throwing on a lookup that produced nothing.
  if (!processor) return layer.bitmap;
  // The destination context already carries `backingScale`, and `createLayerSource()` built the
  // committed raster at that same scale. Rematerializing at 1x here made a promoted text layer
  // (its `tmpCanvas` released, so it lands on this path) paint half-resolution type on a HiDPI
  // canvas, while a replayed one, which still holds its `tmpCanvas`, painted at full resolution.
  const [canvas] = processor.imageProcessor({ size: position, backingScale } as CreatorToolParams)(args);
  return canvas;
}

export function drawLayerSource(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  position: Pos = layer.pos,
  documentFrame?: DocumentFrame,
  preferCachedSource = false,
  backingScale = 1
): boolean {
  const presentationBounds = layer.presentationBounds;
  const hasBakedPresentation =
    presentationBounds !== null &&
    presentationBounds !== undefined &&
    (hasUsableRaster(layer.tmpCanvas) || (layer.tmpCanvas === null && hasUsableRaster(layer.bitmap)));
  const effectivePosition = hasBakedPresentation ? presentationBounds : position;
  if (effectivePosition.width === 0 || effectivePosition.height === 0) return false;

  const operations: PresentationOperation[] = [];
  for (const operation of hasBakedPresentation ? [] : layer.operations) {
    if (!operation.enabled) continue;
    if (operation.kind === 'affine-transform') {
      operations.push({ kind: 'affine-transform', transform: operation.transform });
    } else {
      operations.push({
        kind: 'filter',
        toolName: operation.args.toolName,
        args: operation.args as unknown as Readonly<Record<string, unknown>>,
      });
    }
  }

  const source = layer.source;
  const isRetainedVectorSource = source?.kind === 'tool' && vectorToolNames.has(source.args.toolName);
  if (
    isPositionedDrawSource(source) &&
    !source.args.blockStamp &&
    source.args.composite !== 'destination-out' &&
    // Spray stamps overlap; any transparency must composite the cached stroke as a group.
    (source.args.penType !== 'spray' || (layer.opacity === 1 && (layer.fillOpacity ?? 1) === 1)) &&
    operations.length === 0 &&
    (presentationBounds === null || presentationBounds === undefined) &&
    layer.blendMode === 'source-over' &&
    source.pos.width === position.width &&
    source.pos.height === position.height &&
    !preferCachedSource &&
    // A promoted Draw bitmap preserves its commit/replay pixels only at the scale
    // that created it. Re-rasterize source args when that bitmap belongs to another scale.
    !hasUsableRaster(layer.tmpCanvas) &&
    !hasDrawRasterAtBackingScale(layer.bitmap, position, backingScale)
  ) {
    const x = position.x - (documentFrame?.x ?? 0);
    const y = position.y - (documentFrame?.y ?? 0);
    ctx.save();
    try {
      ctx.filter = 'none';
      ctx.beginPath();
      ctx.rect(x, y, position.width, position.height);
      ctx.clip();
      ctx.translate(x, y);
      const layerOpacity = ctx.globalAlpha;
      setupDrawCtx(ctx, source.args);
      if (source.args.penType !== 'spray') ctx.globalAlpha = source.args.alpha * layerOpacity;
      drawLine({ args: source.args, ctx });
    } finally {
      ctx.restore();
    }
    return true;
  }

  const shapeSourcePos = source?.kind === 'tool' && 'pos' in source ? source.pos : undefined;
  const shapeSourceArgs =
    source?.kind === 'tool' && 'figure' in source.args ? (source.args as unknown as ShapeToolArgs) : null;
  const shapeGeometry = isRetainedVectorSource ? validShapeGeometry(shapeSourceArgs, shapeSourcePos, position) : null;
  // Set when the surface the sharp shape is drawn through would not empty. It stays owed to the page, so this draw
  // allocates nothing more beside it: it draws what the layer already holds, or nothing.
  let owed = false;
  const markOwed = () => {
    owed = true;
  };
  const bitmapIsSourceOnly = Boolean(
    layer.bitmap &&
    !preferCachedSource &&
    isRetainedVectorSource &&
    source?.kind === 'tool' &&
    shapeGeometry &&
    bitmapMatchesShapeSource(layer.bitmap, source, shapeGeometry.args, shapeGeometry.sourcePos)
  );
  if (
    isRetainedVectorSource &&
    shapeGeometry &&
    operations.length === 0 &&
    (presentationBounds === null || presentationBounds === undefined) &&
    (layer.bitmap === null || bitmapIsSourceOnly) &&
    !preferCachedSource &&
    (shapeGeometry.args.toolMode === undefined || shapeGeometry.args.toolMode === 'shape')
  ) {
    const scaledArgs = scaleVectorArgs(
      shapeGeometry.args as unknown as Record<string, unknown>,
      shapeGeometry.sourcePos,
      position
    ) as unknown as ShapeToolArgs;
    const shapeArgs: ShapeToolArgs = {
      ...scaledArgs,
      toolName: 'shape',
      figure: normalizeFigure(scaledArgs.figure),
    };

    const scale = outputScale(ctx);
    const surfaceSize = {
      width: Math.max(1, Math.ceil(position.width * scale)),
      height: Math.max(1, Math.ceil(position.height * scale)),
    };
    const shapeSurface = createShapeSurface(surfaceSize, markOwed);
    if (shapeSurface) {
      let rendered = false;
      try {
        const shapeCtx = shapeSurface.context as CanvasRenderingContext2D;
        shapeCtx.save();
        try {
          shapeCtx.setTransform(surfaceSize.width / position.width, 0, 0, surfaceSize.height / position.height, 0, 0);
          shapeCtx.filter = 'none';
          shapeCtx.globalAlpha = 1;
          shapeCtx.globalCompositeOperation = 'source-over';
          setShapeCtx(shapeCtx, shapeArgs);
          drawShape(shapeCtx, shapeArgs);
        } finally {
          shapeCtx.restore();
        }

        ctx.save();
        try {
          ctx.filter = 'none';
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(
            shapeSurface.surface,
            position.x - (documentFrame?.x ?? 0),
            position.y - (documentFrame?.y ?? 0),
            position.width,
            position.height
          );
        } finally {
          ctx.restore();
        }
        rendered = true;
      } catch {
        // Failure in this optional sharp-render path must not hide a valid cached raster.
      } finally {
        if (!retireRenderSurface(shapeSurface.surface)) owed = true;
      }
      if (rendered) return true;
    }
  }

  const cachedRaster = isRetainedVectorSource
    ? preferCachedSource
      ? hasUsableRaster(layer.tmpCanvas)
        ? layer.tmpCanvas
        : hasUsableRaster(layer.bitmap)
          ? layer.bitmap
          : null
      : hasUsableRaster(layer.tmpCanvas)
        ? layer.tmpCanvas
        : hasUsableRaster(layer.bitmap)
          ? layer.bitmap
          : null
    : hasUsableRaster(layer.tmpCanvas)
      ? layer.tmpCanvas
      : hasBakedPresentation && hasUsableRaster(layer.bitmap)
        ? layer.bitmap
        : null;
  const bitmap =
    cachedRaster ??
    (owed
      ? // Nothing is made beside a surface that is still owed: only a raster the layer already holds is drawn.
        null
      : source?.kind === 'tool' && source.args.toolName === 'shape' && 'figure' in source.args && !shapeGeometry
        ? null
        : getLayerBitmap(layer, position, backingScale));
  if (!hasUsableRaster(bitmap)) return false;

  // The shape tool draws a new canvas for each call, which is given back once drawn. A text surface stays: the text
  // tool caches and shares it.
  const madeForThisDraw =
    !cachedRaster &&
    bitmap !== layer.bitmap &&
    source?.kind === 'tool' &&
    RETAINED_VECTOR_TOOL_NAMES.has(source.args.toolName);

  // `position` and presentation operations use document-space CSS pixels. The destination
  // context already carries `backingScale`, so drawing a HiDPI bitmap at its raw pixel size
  // here applies that scale twice and shifts/scales the layer's pixels in the document.
  const sourceSize = { width: effectivePosition.width, height: effectivePosition.height };

  try {
    const target: PresentationDrawTarget = { kind: 'document', frame: documentFrame };
    const evaluation = evaluatePresentationForDraw(
      {
        position: effectivePosition,
        sourceSize,
        operations,
        mode: 'layer-bounds',
      },
      // The `document` target is what makes the uncapped bounds safe here, and it is the same
      // object the draw below uses, so the two cannot drift apart.
      target
    );
    if (evaluation.filter !== 'none') requireLayerFilterSupport(layer.operations);

    ctx.save();
    try {
      drawEvaluatedPresentation(ctx, bitmap, evaluation, target);
    } finally {
      ctx.restore();
    }
  } finally {
    if (madeForThisDraw) retireRenderSurface(bitmap as { width: number; height: number });
  }
  return true;
}

export function drawLayer(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  documentFrame?: DocumentFrame,
  preferCachedSource = false,
  backingScale = 1
): boolean {
  ctx.save();
  try {
    ctx.globalAlpha = layer.opacity * (layer.fillOpacity ?? 1);
    ctx.globalCompositeOperation = layer.blendMode;
    return drawLayerSource(ctx, layer, layer.pos, documentFrame, preferCachedSource, backingScale);
  } finally {
    ctx.restore();
  }
}

/**
 * Sample All Layers: the visible `layers` (bottom to top) composited at 1x onto a fresh canvas
 * covering `documentFrame`, through the same `drawLayer` the presentation uses, so a stroke picks
 * up what the screen shows. The live preview and legacy history replay both call this, each with
 * the document as it was at stroke start; the durable path uses its own compositor over the
 * captured replay state (see `src/tools/documentSample.ts`). `null` without a 2D context, and `null` while the page owes
 * memory that one retry does not settle: the sample is a surface of its own and is never made beside that debt. A `passive`
 * caller (a preview, which asks on every pointer move) only looks at the debt and starts no retry of its own: the page's
 * settlement events and the next mandatory paint drive the retry.
 */
export function composeDocumentSample(
  layers: readonly Layer[],
  documentFrame: DocumentFrame,
  options?: { passive?: boolean }
): DocumentSample | null {
  const size = documentFrameSize(documentFrame);
  // The sample is a surface of its own: none is made beside memory the page owes.
  if (pageOwesMemory(options?.passive === true)) return null;
  const canvas = new OffscreenCanvas(Math.max(1, size.width), Math.max(1, size.height));
  let sampled = false;
  try {
    const context = canvas.getContext('2d') as unknown as CanvasRenderingContext2D | null;
    if (!context) return null;
    context.imageSmoothingEnabled = false;
    for (const layer of layers) {
      // A sample that left memory owed takes nothing more: no layer after it, and the surface goes back below.
      if (debtStands()) return null;
      if (!layer.visible) continue;
      try {
        // A layer the presentation would skip (no bitmap, a filter this browser cannot apply)
        // contributes nothing here either.
        drawLayer(context, layer, documentFrame, false, 1);
      } catch (error) {
        if (error instanceof FilterArgumentUnrenderableError || error instanceof CanvasFilterUnsupportedError) continue;
        throw error;
      }
    }
    if (debtStands()) return null;
    sampled = true;
    return { bitmap: canvas, x: documentFrame.x, y: documentFrame.y };
  } finally {
    // Without a sample no caller receives the surface, so nothing else can release it.
    if (!sampled) retireCanvas(canvas);
  }
}

type SnapshotSurface = OffscreenCanvas | HTMLCanvasElement;

/**
 * Whether the page still owes memory after it has been asked once to settle it, as every allocating producer asks first. A
 * paint or a sample allocates a surface of its own, so neither is begun beside memory the page owes: it is refused, and the
 * last accepted display is left as it was.
 */
function pageOwesMemory(passive = false): boolean {
  return passive ? pageView().hasUnsettledMemory() : pageView().retryUnsettledMemory();
}

/**
 * Whether the page owes memory now, without asking it again. A layer draw can succeed and still leave a surface it drew
 * through owed; the next layer, and the private copy of the target, would each allocate beside it.
 */
function debtStands(): boolean {
  return pageView().hasUnsettledMemory();
}

/**
 * A private surface of the given size. A DOM canvas that took part of its size and then refused the rest is given back
 * through the exact receipt before the failure goes on; one that will not empty stays owed to the page, and `onOwed` is
 * told, because the caller never receives the surface it could have given back itself.
 */
function createSnapshotSurface(backingSize: Size, onOwed?: () => void): SnapshotSurface {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(backingSize.width, backingSize.height);
  const snapshot = document.createElement('canvas');
  try {
    snapshot.width = backingSize.width;
    snapshot.height = backingSize.height;
    return snapshot;
  } catch (error) {
    if (!retireRenderSurface(snapshot)) onOwed?.();
    throw error;
  }
}

/** Release only owned temporary surfaces. Cleanup must never mask a render or restore outcome. */
function releaseRenderScratch(surface: SnapshotSurface | null): void {
  if (!surface) return;
  try {
    surface.width = 0;
  } catch {
    // A failed dimension setter must not prevent attempting the other dimension.
  }
  try {
    surface.height = 0;
  } catch {
    // Canvas implementations can refuse resizing. Preserve the original outcome.
  }
}

/**
 * Gives back one of the two surfaces a presentation draw owns (its staging canvas and its snapshot), verifying both axes.
 * A surface that will not empty still holds its pixels, so it stays owed to the page as an exact receipt (the page
 * refuses heavy work beside it until a retry confirms it) and the answer is false. True means it is empty. The two
 * surfaces that check a cached shape bitmap keep the unverified release of their own tests when they are done; only a
 * failure to make one goes through here.
 */
function retireRenderSurface(surface: { width: number; height: number } | null): boolean {
  if (!surface) return true;
  try {
    return retireScratch(surface);
  } catch (error) {
    // The receipt could not be taken: the surface may still hold its pixels. The outcome being reported stays.
    reportQuietly('Unable to retire a temporary render surface', error);
    return false;
  }
}

function snapshotVisibleCanvas(canvas: HTMLCanvasElement, backingSize: Size): SnapshotSurface | null {
  let snapshot: SnapshotSurface | null = null;
  let transferred = false;
  try {
    snapshot = createSnapshotSurface(backingSize);
    let context = snapshot.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context || typeof context.drawImage !== 'function') {
      const emptied = retireRenderSurface(snapshot);
      snapshot = null;
      // A surface that would not empty is still held: no second one is allocated beside it.
      if (!emptied) return null;
      const fallback = document.createElement('canvas');
      snapshot = fallback;
      fallback.width = backingSize.width;
      fallback.height = backingSize.height;
      context = fallback.getContext('2d') as CanvasRenderingContext2D | null;
    }
    if (!context) return null;
    // A copy that did not take the size asked of it could never put the old backing back: no paint is begun on top of it.
    if (snapshot.width !== backingSize.width || snapshot.height !== backingSize.height) {
      throw new Error('The private copy did not take the size of the backing it keeps');
    }
    // Copy backing pixels 1:1 without changing the source canvas transform.
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.drawImage(canvas, 0, 0);
    transferred = true;
    return snapshot;
  } catch (error) {
    reportQuietly('Unable to snapshot the visible runtime layer presentation', error);
    return null;
  } finally {
    if (!transferred) retireRenderSurface(snapshot);
  }
}

type MutableLayerRenderTelemetry = {
  documentWidth: number;
  documentHeight: number;
  visibleLayerCount: number;
  skippedLayerCount: number;
  failedLayerId: string | null;
  outcome: LayerRenderOutcome;
};

function monotonicNow(): number {
  const now = typeof performance !== 'undefined' ? performance.now : undefined;
  return typeof now === 'function' ? now.call(performance) : Date.now();
}

/**
 * Whether the context draws at `scale`, read back. A browser may keep the matrix in single precision: a ratio such as 1.1 reads
 * back a hair off, and is still the ratio. A context that cannot be asked is taken at its word.
 */
function transformIs(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, scale: number): boolean {
  if (typeof context.getTransform !== 'function') return true;
  const transform = context.getTransform();
  const near = (value: number, wanted: number) => Math.abs(value - wanted) <= 1e-5 * Math.max(1, Math.abs(wanted));
  return near(transform.a, scale) && near(transform.d, scale) && near(transform.b, 0) && near(transform.c, 0);
}

/** Whether a canvas took the backing a resize asked of it, and carries the ratio it was resized at, read back. */
function tookBacking(canvas: HTMLCanvasElement, backing: BackingSize, scale: number): boolean {
  if (canvas.width !== backing.width || canvas.height !== backing.height) return false;
  return canvas.getAttribute('data-hidpi-ratio') === (scale !== 1 ? String(scale) : null);
}

/**
 * Puts the previous presentation back after a publish may have partially changed the target.
 *
 * Resizing resets the canvas to transparent, and the clear issued during publish empties it
 * even when dimensions already match. Restore therefore blits the snapshot back after either
 * kind of partial write.
 */
function restoreVisibleCanvas(
  canvas: HTMLCanvasElement,
  backingSize: Size,
  backingScale: number,
  snapshot: SnapshotSurface | null
): boolean {
  try {
    if (!snapshot) return false;
    const context = canvas.getContext('2d');
    if (!context) return false;
    // Checked before resizing clears the visible canvas: a copy that is not the backing it is put back into is never blitted.
    if (snapshot.width !== backingSize.width || snapshot.height !== backingSize.height) {
      throw new Error('The private copy is not the size of the backing it is put back into');
    }
    // resizeCanvas's own primitive, so a crop or a rotation never goes back through a backing larger than both ends, and a
    // height that did not shrink stops the restore before the width grows. What the canvas took is read back: a setter that
    // was ignored is a failed restore, not a restored one.
    writeBackingSize(canvas, backingSize.width, backingSize.height, true);
    if (canvas.width !== backingSize.width || canvas.height !== backingSize.height) {
      throw new Error('The canvas did not take the backing it is put back into');
    }
    if (backingScale !== 1) {
      canvas.setAttribute('data-hidpi-ratio', String(backingScale));
    } else {
      canvas.removeAttribute('data-hidpi-ratio');
    }
    const expectedRatio = backingScale !== 1 ? String(backingScale) : null;
    if (canvas.getAttribute('data-hidpi-ratio') !== expectedRatio) {
      throw new Error('The canvas did not keep the ratio it is put back to');
    }
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.drawImage(snapshot, 0, 0);
    context.setTransform(backingScale, 0, 0, backingScale, 0, 0);
    if (!transformIs(context, backingScale)) {
      throw new Error('The context did not keep the transform it is put back to');
    }
    return true;
  } catch (error) {
    reportQuietly('Unable to restore runtime layer presentation', error);
    return false;
  }
}

/** What a paint needs in native backing, asked of the caller before anything is allocated or touched. */
export type PaintAdmission = Readonly<{
  /** The composition surface, at the new backing size. */
  staging: number;
  /** The private copy of what the target shows now, kept until the paint is accepted or put back. */
  snapshot: number;
  /** The largest target backing a resize passes through, the larger of going to the new size and coming back. */
  resizePeak: number;
}>;

export type PaintPreparation = Readonly<{
  /** Called once, before the first allocation, with what the paint and its way back need; a refusal touches nothing. */
  admit?: (needed: PaintAdmission) => boolean;
  /** Whether the target still belongs to the paint's owner: asked before anything is started and before the first destructive write. */
  stillCurrent?: () => boolean;
  /**
   * Whether the paint may still be PUT BACK: asked only by the way back, so an owner whose authority to start anything has ended
   * (its command was released) can still keep the right to restore, while every forward write stays refused. Defaults to
   * `stillCurrent`. It never permits a start: nothing allocates, draws or publishes under it.
   */
  rollbackCurrent?: () => boolean;
  /**
   * Every visible layer must be drawn: one that would be left out (no bitmap, a filter this browser cannot apply, arguments that
   * cannot be rendered) refuses the paint before the target is touched. Without it the paint is best effort, and the receipt
   * says whether it was complete.
   */
  requireComplete?: boolean;
}>;

/**
 * 'restored': the previous pixels, geometry, ratio and paint mark are back. 'kept': putting back failed and the private copy is
 * still held, so it can be asked again. Every other answer wrote nothing, and none of them is a restoration:
 * 'given-back': the copy was already accepted, put back or retired; 'not-current': the owner says the target is no longer
 * its own (the copy is retired); 'superseded-complete' | 'superseded-partial' | 'superseded-unknown': the target shows a
 * different paint than this receipt's, a later one that drew every visible layer, a later one that left a layer out, or one
 * whose state nobody can vouch for (a paint that failed and could not put its predecessor back, or a target the renderer has
 * never painted). Whether a later paint was also ACCEPTED is the owner's to know, not the renderer's.
 */
export type PaintRestore =
  | 'restored'
  | 'kept'
  | 'given-back'
  | 'not-current'
  | 'superseded-complete'
  | 'superseded-partial'
  | 'superseded-unknown';

/** What is left to an owner of a paint that reached the target: the held copy, and the way to put the old presentation back. */
type PaintRollback = Readonly<{
  readonly target: HTMLCanvasElement;
  /** Whether the private copy is still held. */
  readonly held: boolean;
  /** Puts the previous presentation back from the held copy; see `PaintRestore`. Never throws. */
  restore(): PaintRestore;
}>;

/**
 * A paint the target shows but its owner has not yet accepted. It holds the ONE private copy the renderer made of the previous
 * presentation, so that the owner can put the old pixels back without drawing or copying anything again, and gives that copy up
 * only when the paint stays or the old pixels are back.
 */
export type PreparedPaint = PaintRollback &
  Readonly<{
    kind: 'prepared';
    /** Every visible layer was drawn. Known without telemetry; a partial paint is never an accepted presentation. */
    readonly complete: boolean;
    /** The paint stays: gives the copy back. True when it is empty, false when it stays owed to the page. Never throws. */
    accept(): boolean;
  }>;

/**
 * A paint that failed AFTER it began to write the target: the target is cleared or partial and its old paint mark is forgotten.
 * Nothing has been put back yet, and the renderer never does it by itself. The one private copy is held, so that the owner under
 * which the paint was made puts the old pixels back with `restore()` (the one guarded way back; asked again while it says 'kept')
 * or, for a caller that repaints anyway, gives the copy up with `abandon()`. There is nothing to accept.
 */
export type FailedPaint = PaintRollback &
  Readonly<{
    kind: 'failed';
    /** Gives the copy back without putting anything back. True when it is empty, false when it stays owed to the page. */
    abandon(): boolean;
  }>;

/**
 * What a paint attempt leaves. Null: nothing was written to the target (refused or failed before its first destructive write),
 * and every surface the attempt made has been given back or is owed to the page (a surface that would not empty stays a
 * registered debt, which the page settles and which this result does not report). A receipt: the paint stands, pending the
 * owner's verdict. A failed paint: see `FailedPaint`; a write that began is always a receipt, never null.
 */
export type PaintPreparationResult = PreparedPaint | FailedPaint | null;

const backingOf = (size: Size, scale: number): BackingSize => ({
  width: Math.round(size.width * scale),
  height: Math.round(size.height * scale),
});
const backingBytes = ({ width, height }: BackingSize): number => width * height * 4;

/** A question put to the owner; an answer that throws is a no. */
function answers(ask: () => boolean): boolean {
  try {
    return ask();
  } catch {
    return false;
  }
}
const holdsTarget = (stillCurrent: (() => boolean) | undefined): boolean => !stillCurrent || answers(stillCurrent);

/**
 * Which paint a target shows now: every paint written to it is a fresh object, so an id is never reused. A receipt puts its old pixels back
 * only while the target still shows the paint the receipt was made with, so a later paint, or a second receipt restored out of
 * order, is never overwritten by an older presentation. What a paint that failed and put the old pixels back, or a receipt that
 * put them back, leaves is the paint that was shown before it, so receipts unwind in order.
 */
const paintShown = new WeakMap<HTMLCanvasElement, ShownPaint>();

/** `complete`: every visible layer was drawn; null until the paint has reached the target, and for ever if it failed there. */
type ShownPaint = { complete: boolean | null };

function showPaint(canvas: HTMLCanvasElement, id: ShownPaint | undefined): void {
  if (id === undefined) paintShown.delete(canvas);
  else paintShown.set(canvas, id);
}

type PaintHold = PaintRollback & { giveBack(): boolean };

function holdPaint(
  canvas: HTMLCanvasElement,
  snapshot: SnapshotSurface,
  previousSize: BackingSize,
  previousBackingScale: number,
  previousPaint: ReturnType<typeof paintedDocument>,
  stillCurrent: (() => boolean) | undefined,
  mine: ShownPaint,
  shownBefore: ShownPaint | undefined
): PaintHold {
  let held: SnapshotSurface | null = snapshot;
  let given: boolean | null = null;
  // The one way the copy leaves: whoever gives it back, and whichever way, the first answer is the answer. A copy that would
  // not empty is owed to the page, and neither asking again nor an earlier restoration turns that into a true.
  const retire = (): boolean => {
    if (given !== null) return given;
    const surface = held;
    held = null;
    given = retireRenderSurface(surface);
    return given;
  };
  return {
    target: canvas,
    get held() {
      return held !== null;
    },
    giveBack: retire,
    restore() {
      const surface = held;
      if (!surface) return 'given-back';
      if (!holdsTarget(stillCurrent)) {
        retire();
        return 'not-current';
      }
      const shown = paintShown.get(canvas);
      if (shown !== mine) {
        retire();
        return shown?.complete == null
          ? 'superseded-unknown'
          : shown.complete
            ? 'superseded-complete'
            : 'superseded-partial';
      }
      if (!restoreVisibleCanvas(canvas, previousSize, previousBackingScale, surface)) return 'kept';
      restorePaintedDocument(canvas, previousPaint);
      showPaint(canvas, shownBefore);
      retire();
      return 'restored';
    },
  };
}

const receiptOf = (hold: PaintHold, complete: boolean): PreparedPaint => ({
  kind: 'prepared',
  target: hold.target,
  complete,
  get held() {
    return hold.held;
  },
  accept: () => hold.giveBack(),
  restore: () => hold.restore(),
});

const failureOf = (hold: PaintHold): FailedPaint => ({
  kind: 'failed',
  target: hold.target,
  get held() {
    return hold.held;
  },
  abandon: () => hold.giveBack(),
  restore: () => hold.restore(),
});

function prepareLayersPaintAttempt(
  canvas: HTMLCanvasElement,
  layers: readonly Layer[],
  documentFrame: DocumentFrame,
  previewLayerIds: ReadonlySet<string> | undefined,
  backingScale: number,
  requireVisibleLayerBitmaps: boolean,
  purpose: 'display' | 'export',
  telemetry: MutableLayerRenderTelemetry | null,
  preparation: PaintPreparation,
  verifyGeometry: boolean
): PaintPreparationResult {
  const size = documentFrameSize(documentFrame);
  if (telemetry) {
    telemetry.documentWidth = size.width;
    telemetry.documentHeight = size.height;
  }
  const previousSize = { width: canvas.width, height: canvas.height };
  // A target that is not the paint's any more starts nothing: no reservation, no staging surface, no draw, no copy.
  if (!holdsTarget(preparation.stillCurrent)) {
    if (telemetry) telemetry.outcome = 'target-stale';
    return null;
  }
  // Nothing is reserved, staged or drawn beside memory the page owes: the last accepted display stays, an export is refused.
  // A paint with a preview in it is optional and comes on every pointer move: it looks at the debt and starts no retry.
  if (pageOwesMemory((previewLayerIds?.size ?? 0) > 0)) {
    if (telemetry) telemetry.outcome = 'admission-refused';
    return null;
  }
  if (preparation.admit) {
    const next = backingOf(size, backingScale);
    const needed: PaintAdmission = {
      staging: backingBytes(next),
      snapshot: backingBytes(previousSize),
      resizePeak: Math.max(resizeBackingPeakBytes(previousSize, next), resizeBackingPeakBytes(next, previousSize)),
    };
    // A size that is not a number cannot be reserved: refuse it rather than let the owner compare against NaN.
    if (!Object.values(needed).every(Number.isFinite) || !answers(() => preparation.admit!(needed))) {
      if (telemetry) telemetry.outcome = 'admission-refused';
      return null;
    }
    // The admission is the owner's own code and may have ended what it was admitting.
    if (!holdsTarget(preparation.stillCurrent)) {
      if (telemetry) telemetry.outcome = 'target-stale';
      return null;
    }
  }
  // The owner's admission is its own code and may have left memory owed: the staging surface is not made beside it.
  if (debtStands()) {
    if (telemetry) telemetry.outcome = 'admission-refused';
    return null;
  }
  const stagingCanvas = document.createElement('canvas');
  let snapshot: SnapshotSurface | null = null;
  try {
    resizeCanvas(stagingCanvas, size.width, size.height, backingScale);
    const stagingContext = stagingCanvas.getContext('2d');
    if (!stagingContext) {
      if (telemetry) telemetry.outcome = 'staging-context-missing';
      return null;
    }
    // A paint an owner judges afterwards is composed only on a surface that took its size and ratio: one that did not would be
    // drawn at the wrong scale and still reported complete. Nothing has touched the target.
    if (
      verifyGeometry &&
      !(
        tookBacking(stagingCanvas, backingOf(size, backingScale), backingScale) &&
        transformIs(stagingContext, backingScale)
      )
    ) {
      if (telemetry) telemetry.outcome = 'staging-geometry-mismatch';
      reportQuietly('The staging surface did not take the backing it was resized to');
      return null;
    }

    let skippedLayers = 0;
    // A draw that succeeded can still have left its surface owed: the paint stops where it is, before the next layer or the
    // private copy of the target allocates beside it. Nothing has touched the target, and a file is refused, not written short.
    const stoppedByDebt = (): boolean => {
      if (!debtStands()) return false;
      if (telemetry) telemetry.outcome = 'composition-failed';
      reportQuietly('Stopped a paint: the page owes memory');
      return true;
    };
    try {
      for (const layer of layers) {
        if (stoppedByDebt()) return null;
        if (!layer.visible) continue;
        if (telemetry) telemetry.visibleLayerCount += 1;
        // A filter unsupported by this browser, or arguments that cannot be rendered, only skips
        // this layer. The staging canvas is discarded on failure, preserving the current display.
        try {
          const isPreview = previewLayerIds?.has(layer.id) ?? false;
          if (isPreview && layer.tmpCanvas) rasterPreviewCanvases.add(layer.tmpCanvas as object);
          const hasRasterPreview = layer.tmpCanvas !== null && rasterPreviewCanvases.has(layer.tmpCanvas as object);
          if (!drawLayer(stagingContext, layer, documentFrame, isPreview || hasRasterPreview, backingScale)) {
            // A file must not be written without pixels the document holds. The display keeps what it can.
            if (
              requireVisibleLayerBitmaps ||
              preparation.requireComplete ||
              (purpose === 'export' && hasLostRaster(layer))
            ) {
              if (telemetry) {
                telemetry.failedLayerId = layer.id;
                telemetry.outcome = 'required-layer-bitmap-missing';
              }
              return null;
            }
            skippedLayers += 1;
            if (telemetry) telemetry.skippedLayerCount += 1;
            if (!isPreview) {
              reportQuietly('skipped layer without bitmap', layer.id);
            }
          }
        } catch (error) {
          // The display can show the remaining layers. A raster file cannot
          // recover an omitted layer, so propagate the cause to the Save dialog.
          if (purpose === 'export') {
            if (telemetry) telemetry.failedLayerId = layer.id;
            throw error;
          }
          if (
            preparation.requireComplete &&
            (error instanceof FilterArgumentUnrenderableError || error instanceof CanvasFilterUnsupportedError)
          ) {
            // A presentation that leaves a visible layer out is not the document: nothing is written to the target.
            if (telemetry) {
              telemetry.failedLayerId = layer.id;
              telemetry.outcome = 'required-layer-unrenderable';
            }
            reportQuietly(
              'refused a paint that would leave out a layer whose filter cannot be applied',
              layer.id,
              error
            );
            return null;
          }
          if (error instanceof FilterArgumentUnrenderableError) {
            skippedLayers += 1;
            if (telemetry) telemetry.skippedLayerCount += 1;
            reportQuietly('skipped layer whose filter arguments cannot be rendered', layer.id, error);
            continue;
          }
          if (!(error instanceof CanvasFilterUnsupportedError)) {
            if (telemetry) telemetry.failedLayerId = layer.id;
            throw error;
          }
          skippedLayers += 1;
          if (telemetry) telemetry.skippedLayerCount += 1;
          reportQuietly('skipped layer whose filter this browser cannot apply', layer.id, error);
        }
      }
      if (stoppedByDebt()) return null;
    } catch (error) {
      if (telemetry) telemetry.outcome = 'composition-failed';
      if (
        purpose === 'export' &&
        (error instanceof FilterArgumentUnrenderableError || error instanceof CanvasFilterUnsupportedError)
      ) {
        throw error;
      }
      reportQuietly('Unable to compose runtime layer presentation', error);
      return null;
    }

    const previousPaint = paintedDocument(canvas);
    const previousBackingScale = Number(canvas.getAttribute('data-hidpi-ratio')) || 1;
    // Publish resizes and clears the target before blitting. Keep the old pixels aside in every
    // case so a failure midway through the write can restore the last complete presentation.
    // The canvas publication sequence is covered by the publish and restore expectations in
    // useHistory.test.tsx; changing it belongs with that owning contract.
    let needsRestore = false;
    let shownBefore: ShownPaint | undefined;
    const mine: ShownPaint = { complete: null };
    let targetPhase: 'validate' | 'snapshot' = 'validate';
    // The one way back: the copy, the geometry, the ratio, the mark and the identity of this paint, judged by the rollback authority.
    const holdOf = (surface: SnapshotSurface) =>
      holdPaint(
        canvas,
        surface,
        previousSize,
        previousBackingScale,
        previousPaint,
        preparation.rollbackCurrent ?? preparation.stillCurrent,
        mine,
        shownBefore
      );
    // A write that failed after it began is never put back here: the receipt is made, and the copy detached from this function's
    // cleanup, and the old pixels come back through `restore()` only, which asks the rollback authority and the paint identity.
    const failedWrite = (provisional: MutableLayerRenderTelemetry['outcome'] | null): FailedPaint | null => {
      if (!snapshot) return null;
      if (telemetry && provisional) telemetry.outcome = provisional;
      const failure = failureOf(holdOf(snapshot));
      snapshot = null;
      return failure;
    };
    try {
      // Validate the target before any work so a missing context fails without resizing it.
      const validationContext = canvas.getContext('2d');
      if (!validationContext) {
        if (telemetry) telemetry.outcome = 'target-context-missing';
        return null;
      }
      // The staging draw and the validation took time in which the target may have moved on: no copy is made of one that has.
      if (!holdsTarget(preparation.stillCurrent)) {
        if (telemetry) telemetry.outcome = 'target-stale';
        return null;
      }
      targetPhase = 'snapshot';
      snapshot = snapshotVisibleCanvas(canvas, previousSize);
      if (!snapshot) {
        if (telemetry) telemetry.outcome = 'snapshot-failed';
        return null;
      }
      if (!holdsTarget(preparation.stillCurrent)) {
        // Nothing was written: the snapshot is given back below and the target is left as it is.
        if (telemetry) telemetry.outcome = 'target-stale';
        return null;
      }
      needsRestore = true;
      forgetPaintedDocument(canvas);
      shownBefore = paintShown.get(canvas);
      paintShown.set(canvas, mine);
      resizeCanvas(canvas, size.width, size.height, backingScale);
      // Before anything is drawn on it: a target that did not take its size or ratio is put back like any failed write.
      if (verifyGeometry && !tookBacking(canvas, backingOf(size, backingScale), backingScale)) {
        throw new Error('The target did not take the backing it was resized to');
      }
      const context = canvas.getContext('2d');
      if (!context) {
        // Resizing reset the old pixels: the target is cleared, and the only copy goes to the owner to put back.
        return failedWrite('target-context-missing-restored');
      }
      clearCanvasBackingStore(context);
      // Staging already contains device pixels. Reset the target transform so the blit copies them
      // 1:1 instead of applying backingScale a second time.
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.drawImage(stagingCanvas, 0, 0);
      if (telemetry) {
        telemetry.outcome = telemetry.skippedLayerCount > 0 ? 'published-with-skips' : 'published';
      }
      mine.complete = skippedLayers === 0;
      // The private copy now belongs to the receipt; the staging surface is still given back below, on its own.
      const receipt = receiptOf(holdOf(snapshot), skippedLayers === 0);
      snapshot = null;
      return receipt;
    } catch (error) {
      if (needsRestore) {
        // The target is cleared or partial: the receipt is made before anything is reported, and the old pixels come back through it.
        const failure = failedWrite('publish-failed-restored');
        if (failure) {
          reportQuietly('Unable to publish runtime layer presentation', error);
          return failure;
        }
      } else if (telemetry) {
        telemetry.outcome = targetPhase === 'snapshot' ? 'snapshot-failed' : 'target-context-missing';
      }
      reportQuietly('Unable to publish runtime layer presentation', error);
      return null;
    }
  } finally {
    // The target and layer sources are borrowed. Only these two local surfaces are owned; a snapshot handed to a receipt is no longer here.
    retireRenderSurface(snapshot);
    retireRenderSurface(stagingCanvas);
  }
}

function drawLayersToCanvasAttempt(
  canvas: HTMLCanvasElement,
  layers: readonly Layer[],
  documentFrame: DocumentFrame,
  previewLayerIds: ReadonlySet<string> | undefined,
  backingScale: number,
  requireVisibleLayerBitmaps: boolean,
  purpose: 'display' | 'export',
  telemetry: MutableLayerRenderTelemetry | null
): boolean {
  const prepared = prepareLayersPaintAttempt(
    canvas,
    layers,
    documentFrame,
    previewLayerIds,
    backingScale,
    requireVisibleLayerBitmaps,
    purpose,
    telemetry,
    {},
    false
  );
  if (!prepared) return false;
  if (prepared.kind === 'failed') {
    // The ordinary draw is its own owner: the old pixels are put back through the one guarded way back, as it always did. When they
    // cannot be, the copy is given back as it always was (it stays owed to the page) and the next draw repaints.
    const answer = prepared.restore();
    if (answer !== 'restored' && telemetry) telemetry.outcome = 'restore-failed';
    if (answer === 'kept') prepared.abandon();
    return false;
  }
  // The ordinary draw has no later owner to ask: what it painted stays, and giving the copy back cannot change that.
  prepared.accept();
  return true;
}

/**
 * Paints like `drawLayersToCanvas` but keeps the one private copy of the previous presentation in the returned receipt instead of
 * giving it back, so an owner that judges the paint afterwards (the History switch) can accept it or put the old pixels back
 * without drawing again. The surfaces it paints on are read back: a staging surface or a target that did not take its size and
 * ratio does not receive a paint reported complete. Null when nothing was written to the target
 * (a surface that would not empty can still be a registered page debt), a `FailedPaint` (never null) when the paint failed after
 * it began to write the target: the old presentation is put back through its `restore()` only. Dormant: no production caller yet.
 */
export function prepareLayersPaint(
  canvas: HTMLCanvasElement,
  layers: readonly Layer[],
  documentFrame: DocumentFrame,
  previewLayerIds: ReadonlySet<string> | undefined,
  backingScale: number,
  requireVisibleLayerBitmaps: boolean,
  preparation: PaintPreparation = {}
): PaintPreparationResult {
  if (typeof document === 'undefined') return null;
  return prepareLayersPaintAttempt(
    canvas,
    layers,
    documentFrame,
    previewLayerIds,
    backingScale,
    requireVisibleLayerBitmaps,
    'display',
    null,
    // A strict paint (the History switch) is a complete one: the skip a best-effort display may accept is not one it may.
    { ...preparation, requireComplete: preparation.requireComplete ?? requireVisibleLayerBitmaps },
    // An owner that judges the paint afterwards is told what the surfaces it paints on actually took.
    true
  );
}

/**
 * Composes an isolated runtime presentation and only publishes it after the visible layers draw.
 * Development telemetry records outcomes outside editor state and does not affect rendering.
 */
export function drawLayersToCanvas(
  canvas: HTMLCanvasElement,
  layers: readonly Layer[],
  documentFrame: DocumentFrame,
  previewLayerIds?: ReadonlySet<string>,
  backingScale = 1,
  requireVisibleLayerBitmaps = false,
  purpose: 'display' | 'export' = 'display'
): boolean {
  // Server-side rendering has no canvas attempt to measure; preserve the existing no-op result.
  if (typeof document === 'undefined') return true;

  let startedAt = 0;
  let telemetry: MutableLayerRenderTelemetry | null = null;
  if (import.meta.env.DEV) {
    try {
      const start = monotonicNow();
      telemetry = {
        documentWidth: 0,
        documentHeight: 0,
        visibleLayerCount: 0,
        skippedLayerCount: 0,
        failedLayerId: null,
        outcome: 'uncaught-error',
      };
      startedAt = start;
    } catch {
      // Diagnostics setup must not prevent the renderer from running.
    }
  }

  try {
    return drawLayersToCanvasAttempt(
      canvas,
      layers,
      documentFrame,
      previewLayerIds,
      backingScale,
      requireVisibleLayerBitmaps,
      purpose,
      telemetry
    );
  } catch (error) {
    if (telemetry && telemetry.outcome !== 'composition-failed') telemetry.outcome = 'uncaught-error';
    throw error;
  } finally {
    if (telemetry) {
      try {
        const completedAt = monotonicNow();
        recordLayerRenderTelemetry({
          recordedAtEpochMs: Date.now(),
          durationMs: Math.max(0, completedAt - startedAt),
          documentWidth: telemetry.documentWidth,
          documentHeight: telemetry.documentHeight,
          backingScale,
          visibleLayerCount: telemetry.visibleLayerCount,
          skippedLayerCount: telemetry.skippedLayerCount,
          failedLayerId: telemetry.failedLayerId,
          outcome: telemetry.outcome,
        });
      } catch {
        // Diagnostic collection must never change rendering or document behavior.
      }
    }
  }
}
