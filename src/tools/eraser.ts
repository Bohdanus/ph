import { drawLine } from '../util/draw.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { setupDrawCtx, type DrawToolArgs } from './draw.ts';
import {
  BRUSH_HARDNESS_MAX,
  BRUSH_HARDNESS_MIN,
  BRUSH_SPACING_DEFAULT,
  brushDabCenters,
  clampBrushTipSettings,
  tipAlphaAt,
  type BrushTipSettings,
} from '../util/brush-engine.ts';
import { pixelIndex } from '../util/pixels.ts';
import { parseHexColorBytes } from '../util/smudge-linear-color.ts';
import { createSelectionAlphaMask, createSelectionRegionMask } from '../util/selection.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from '../util/selection-mask.ts';
import { completeRectangleRegion } from '../util/selection-coverage.ts';
import { advanceFlowCoverage, FLOW_COVERAGE_SCALE } from '../util/flow-coverage.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type {
  Point,
  Pos,
  PositionedRasterSelectionMask,
  SelectionPointPaths,
  Size,
} from '../contexts/general-types.ts';
import type { CreatorToolParams, ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * The three eraser modes Photoshop's bar offers, all of which this renderer can now produce.
 *
 * `brush` is the soft tip and it is the seeded default, because Photoshop's is too — Adobe
 * describes it as erasing "with adjustable softness and opacity settings", and a first stroke
 * that comes out hard-edged is the opposite of what the tool is for. `pencil` and `block` are
 * the hard-tip mode and uses the flow-aware dab renderer for new actions that carry `flow`;
 * historical Pencil actions without `flow` keep the legacy single-path renderer. `block` stays
 * the square-stamp mode.
 */
export type EraserMode = 'brush' | 'pencil' | 'block';

/**
 * Photoshop's eraser default tip is a soft round brush, so the seeded `Hardness` is a real
 * falloff rather than the engine's own 100%. A hard seeded edge would leave the defect in place
 * for every user who never opened the bar.
 */
export const ERASER_HARDNESS_DEFAULT = 50;
export const ERASER_HARDNESS_MIN = BRUSH_HARDNESS_MIN;
export const ERASER_HARDNESS_MAX = BRUSH_HARDNESS_MAX;

/**
 * The dab spacing, as a percentage of the tip diameter, and the engine's default rather than a
 * setting of this tool's own — the same reasoning `SMUDGE_SPACING_PERCENT` in
 * `src/tools/smudge.ts:38-40` records. Photoshop's eraser bar does expose `Spacing`, so this is
 * the value that bar's slider starts and stops at rather than a constant: a tool that carried no
 * spacing would stamp one tip per pointer sample and the density would follow the pointer's rate.
 */
export const ERASER_SPACING_PERCENT = BRUSH_SPACING_DEFAULT;

/** Photoshop's Flow percentage for Brush and Pencil eraser strokes. */
export const ERASER_FLOW_MIN = 1;
export const ERASER_FLOW_MAX = 100;
export const ERASER_FLOW_DEFAULT = 100;

export type EraserToolArgs = {
  mode: EraserMode;
  /**
   * Tip size in pixels, the same scalar `DrawToolArgs.lineWidth` carries. Not the `Size` type: an
   * eraser tip is a single edge length, and the Options bar caps it — see `ERASER_SIZE_MAX`. It
   * is also the DIAMETER in `brush` mode, because the tip is stamped rather than stroked.
   */
  lineWidth: number;
  /** 0..1, the convention `DrawToolArgs.alpha` already uses. Ignored by `block` mode. */
  alpha: number;
  /** 0-100, the tip's falloff. `brush` mode only; the hard modes have no edge to soften. */
  hardness: number;
  /** 1-100 percent of the tip diameter between dab centres in Brush and Flow-aware Pencil mode. */
  spacing: number;
  /** 1-100 percent; absent on historical strokes, which retain their legacy renderer. */
  flow?: number;
  /**
   * The store's foreground colour. An eraser subtracts alpha, so this never reaches the pixels; it
   * is carried so the Block stamp and the options-bar swatch agree on one value, and so a stroke
   * handed to the shared painter always has a `fillStyle`/`strokeStyle` to write.
   */
  color: string;
  /**
   * Set only for a stroke on the Background, which cannot hold transparency: the stroke paints this
   * colour, as it was when the stroke started, over the same pixels it would otherwise have erased.
   */
  backgroundPaint?: string;
  points: Point[];
  /** The committed selection snapshot that clips this stroke during replay. */
  selection?: {
    points: SelectionPointPaths;
    rasterMask?: PositionedRasterSelectionMask;
    featherRadius: number;
    antiAlias: boolean;
  };

  toolName: 'eraser';
};

/**
 * `EraserToolArgs` as the shared stroke painter's args: alpha subtraction, hard edge, no dash.
 *
 * The two hard modes only. A `brush` stroke never reaches `drawLine`, because a `ctx.stroke()`
 * is a path with a constant `lineWidth` and has nowhere to put a per-dab falloff; the tip path
 * below is the only route that can.
 */
export const buildEraseArgs = (args: ToolArgs): DrawToolArgs => {
  const { mode, alpha, color, lineWidth, points } = args as unknown as EraserToolArgs;

  return {
    alpha,
    blockStamp: mode === 'block',
    color,
    composite: 'destination-out',
    lineWidth,
    penType: 'pen',
    points,
    toolName: 'draw',
  };
};

/** The `brush` mode's args as the shared tip engine's settings, clamped once per stroke. */
const buildTipSettings = (args: ToolArgs): BrushTipSettings => {
  const { alpha, hardness, lineWidth, spacing } = args as unknown as EraserToolArgs;

  return clampBrushTipSettings({ hardness, opacity: alpha, size: lineWidth, spacing });
};

/** The Pencil's hard tip through the same flow-aware dab path. */
const buildPencilTipSettings = (args: ToolArgs): BrushTipSettings => {
  const { alpha, lineWidth, spacing } = args as unknown as EraserToolArgs;

  return clampBrushTipSettings({ hardness: BRUSH_HARDNESS_MAX, opacity: alpha, size: lineWidth, spacing });
};

/** A `Size` reduced to the integer extents a pixel buffer can address. */
const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/**
 * Stops a dab from writing outside the raster, as an INCLUSIVE pixel span, or `null` when the
 * whole disc is off the buffer — a stroke routinely leaves the canvas and must not throw there.
 *
 * A disc's bounding box is the cheaper filter, one `tipAlphaAt` per covered pixel rather than
 * one per pixel in the square. This is the same span as the private `dabSpan` in
 * `src/tools/smudge.ts:62-68` and `src/tools/cloneStamp.ts`, spelled out again rather than
 * imported because all of them are private.
 */
type PixelSpan = { left: number; top: number; right: number; bottom: number };

const dabSpan = (center: Point, radius: number, width: number, height: number): PixelSpan | null => {
  const left = Math.max(0, Math.ceil(center.x - radius));
  const right = Math.min(width - 1, Math.floor(center.x + radius));
  const top = Math.max(0, Math.ceil(center.y - radius));
  const bottom = Math.min(height - 1, Math.floor(center.y + radius));

  return left > right || top > bottom ? null : { left, top, right, bottom };
};

/**
 * One dab of the Brush eraser: multiply every alpha the tip covers by `1 - coverage`.
 *
 * THAT MULTIPLICATION IS `destination-out`. The canvas operator is defined as `da' = da * (1 - sa)`
 * on the destination alpha, with colour left alone, and this is that formula applied in the
 * layer's own straight-alpha buffer — the same buffer the rest of the paint family reads and
 * writes (`src/util/pixels.ts`, `src/tools/smudge.ts`). The colour channels are deliberately
 * untouched, which is what keeps an erase from smearing black into the pixels around the hole.
 *
 * `stampBrushDab` cannot do this. It is `blendPixel`, which is source-over and no-ops outright on
 * `src.a <= 0`, so a "zero-alpha colour" stamp is arithmetically a no-op rather than an erase —
 * which is the trap `src/util/brush-engine.ts:281-284` names when it says the eraser is "the same
 * dab with the inverse coverage". The inverse coverage is computed here and shares the engine's
 * `tipAlphaAt`, so a change to the falloff still reaches the eraser and cannot skip it.
 */
const eraseDab = (data: Uint8ClampedArray, raster: Size, center: Point, tip: BrushTipSettings): void => {
  const radius = tip.size / 2;
  const span = dabSpan(center, radius, raster.width, raster.height);
  if (!span) return;

  for (let y = span.top; y <= span.bottom; y++) {
    const distanceY = y - center.y;
    for (let x = span.left; x <= span.right; x++) {
      const distanceX = x - center.x;
      const weight =
        tipAlphaAt(Math.sqrt(distanceX * distanceX + distanceY * distanceY), radius, tip.hardness) * tip.opacity;
      if (!(weight > 0)) continue;

      const offset = pixelIndex(x, y, raster.width);
      if (offset < 0 || offset + 3 >= data.length) continue;
      data[offset + 3] = data[offset + 3] * (1 - weight);
    }
  }
};

/**
 * The whole `brush` stroke: `brushDabCenters` over the path, then one erased dab per centre,
 * straight into the layer raster the source was already drawn into.
 *
 * A single-point stroke is a click and it still lays down one dab, which is the one thing the
 * legacy path cannot do at all — a zero-length `ctx.stroke()` draws nothing unless it is given a
 * line cap.
 *
 * The floor matters: the document size reduced to whole pixels, because a fractional bound
 * addresses a byte offset the buffer does not have. `raster.width === 0` is the arm a zero-size
 * layer takes, and it is a no-op rather than a throw for the same reason `dabSpan` returns null.
 */
const eraseWithTip = (ctx: OffscreenCanvasRenderingContext2D, size: Size, points: Point[], tip: BrushTipSettings) => {
  if (points.length === 0 || !(tip.opacity > 0)) return;

  const raster: Size = { width: extent(size.width), height: extent(size.height) };
  if (raster.width === 0 || raster.height === 0) return;

  const image = ctx.getImageData(0, 0, raster.width, raster.height);
  for (const center of brushDabCenters(points, tip.size, tip.spacing)) {
    eraseDab(image.data, raster, center, tip);
  }
  ctx.putImageData(image, 0, 0);
};

const FLOW_TILE_SIZE = 64;
const FLOW_TILE_AREA = FLOW_TILE_SIZE * FLOW_TILE_SIZE;

type FlowCoverageTile = {
  originalAlpha: Uint8Array;
  coverage: Uint16Array;
};

const normalizeEraserFlow = (flow: number): number => {
  const safe = Number.isFinite(flow) ? Math.min(ERASER_FLOW_MAX, Math.max(ERASER_FLOW_MIN, flow)) : ERASER_FLOW_DEFAULT;
  return safe / ERASER_FLOW_MAX;
};

/**
 * A read of a few thousand pixels converts partial alpha differently from a whole-raster read in Chrome with the GPU on
 * (measured: reads up to 4000 px differ, 8000 px and more do not), so a bounded read is never smaller than this square.
 */
const MIN_READ_SIDE = 256;

/** `first .. last` widened to at least `MIN_READ_SIDE`, kept inside `0 .. limit - 1`. */
const widen = (first: number, last: number, limit: number): [number, number] => {
  const length = last - first + 1;
  const side = Math.min(limit, Math.max(MIN_READ_SIDE, length));
  const start = Math.max(0, Math.min(limit - side, first - Math.floor((side - length) / 2)));
  return [start, start + side - 1];
};

/**
 * The rectangle to read for these dabs: every pixel they can reach, widened as above, or `null` when none reaches the
 * raster. A raster too narrow to give that many pixels around the stroke is read whole.
 */
const strokeRegion = (centers: Point[], radius: number, raster: Size): PixelSpan | null => {
  let region: PixelSpan | null = null;
  for (const center of centers) {
    const span = dabSpan(center, radius, raster.width, raster.height);
    // A centre that is not a number bounds no pixel, and its dab paints none.
    if (!span || Number.isNaN(span.left + span.right + span.top + span.bottom)) continue;
    region = region
      ? {
          left: Math.min(region.left, span.left),
          top: Math.min(region.top, span.top),
          right: Math.max(region.right, span.right),
          bottom: Math.max(region.bottom, span.bottom),
        }
      : span;
  }
  if (!region) return null;
  const [left, right] = widen(region.left, region.right, raster.width);
  const [top, bottom] = widen(region.top, region.bottom, raster.height);
  return (right - left + 1) * (bottom - top + 1) < MIN_READ_SIDE * MIN_READ_SIDE
    ? { left: 0, top: 0, right: raster.width - 1, bottom: raster.height - 1 }
    : { left, top, right, bottom };
};

/**
 * Apply a new Flow-aware stroke. Per-pixel coverage accumulates across dabs but is bounded by
 * Opacity, so overlap builds toward the stroke ceiling instead of repeatedly erasing the
 * remaining alpha past it. The extra state is allocated lazily in 64x64 tiles touched by the
 * stroke rather than for the whole layer.
 */
const eraseWithFlow = (
  ctx: OffscreenCanvasRenderingContext2D,
  size: Size,
  points: Point[],
  tip: BrushTipSettings,
  flow: number,
  wholeRaster: boolean
) => {
  const flowRate = normalizeEraserFlow(flow);
  if (points.length === 0 || !(tip.opacity > 0) || !(flowRate > 0)) return;

  const raster: Size = { width: extent(size.width), height: extent(size.height) };
  if (raster.width === 0 || raster.height === 0) return;

  const radius = tip.size / 2;
  const centers = brushDabCenters(points, tip.size, tip.spacing);
  // PEWORK-2065: only a rectangle around the stroke is read and written back. Coverage stays addressed by raster
  // position, so the tiles and the order of the dabs are what they were.
  const region = wholeRaster
    ? { left: 0, top: 0, right: raster.width - 1, bottom: raster.height - 1 }
    : strokeRegion(centers, radius, raster);
  if (!region) return;
  const regionWidth = region.right - region.left + 1;
  const image = ctx.getImageData(region.left, region.top, regionWidth, region.bottom - region.top + 1);
  const tileColumns = Math.ceil(raster.width / FLOW_TILE_SIZE);
  const tiles = new Map<number, FlowCoverageTile>();

  for (const center of centers) {
    const span = dabSpan(center, radius, raster.width, raster.height);
    if (!span) continue;

    let currentTileRow = -1;
    let currentTileColumn = -1;
    let tile: FlowCoverageTile | undefined;
    for (let y = span.top; y <= span.bottom; y++) {
      const tileRow = Math.floor(y / FLOW_TILE_SIZE);
      if (tileRow !== currentTileRow) {
        currentTileRow = tileRow;
        currentTileColumn = -1;
        tile = undefined;
      }

      const distanceY = y - center.y;
      for (let x = span.left; x <= span.right; x++) {
        const distanceX = x - center.x;
        const dabCoverage = tipAlphaAt(Math.sqrt(distanceX * distanceX + distanceY * distanceY), radius, tip.hardness);
        const depositedCoverage = dabCoverage * flowRate;
        if (!(depositedCoverage > 0)) continue;

        const tileColumn = Math.floor(x / FLOW_TILE_SIZE);
        if (tileColumn !== currentTileColumn) {
          currentTileColumn = tileColumn;
          tile = undefined;
        }
        if (!tile) {
          const tileKey = tileRow * tileColumns + tileColumn;
          tile = tiles.get(tileKey);
          if (!tile) {
            tile = { originalAlpha: new Uint8Array(FLOW_TILE_AREA), coverage: new Uint16Array(FLOW_TILE_AREA) };
            tiles.set(tileKey, tile);
          }
        }

        const localIndex = (y % FLOW_TILE_SIZE) * FLOW_TILE_SIZE + (x % FLOW_TILE_SIZE);
        const offset = pixelIndex(x - region.left, y - region.top, regionWidth);
        if (offset < 0 || offset + 3 >= image.data.length) continue;

        let originalAlpha = tile.originalAlpha[localIndex]!;
        if (originalAlpha === 0) {
          originalAlpha = image.data[offset + 3]!;
          if (originalAlpha === 0) continue;
          tile.originalAlpha[localIndex] = originalAlpha;
        }

        const coverage = advanceFlowCoverage(tile.coverage[localIndex]!, depositedCoverage, tip.opacity);
        tile.coverage[localIndex] = coverage;
        image.data[offset + 3] = originalAlpha * (1 - coverage / FLOW_COVERAGE_SCALE);
      }
    }
  }

  ctx.putImageData(image, region.left, region.top);
};

/** A selection's coverage over the one rectangle it is stored for; zero everywhere else in the raster. */
interface EraserCoverage {
  alpha: Uint8Array;
  bounds: Pos;
}

/** A selection that reaches no pixel of the raster. It is still a selection, so the stroke erases nothing. */
const NOTHING_COVERED: EraserCoverage = { alpha: new Uint8Array(0), bounds: { x: 0, y: 0, width: 0, height: 0 } };

/**
 * A readable packed selection smaller than the raster, or a complete snapshot of one rectangle on whole pixels, is
 * covered over its own reach and feather halo only. Every other selection keeps the whole-raster mask.
 */
const selectionCoverage = (selection: NonNullable<EraserToolArgs['selection']>, size: Size): EraserCoverage => {
  // The raster as the masks measure it: whole pixels.
  const raster = { width: Math.max(0, Math.floor(size.width)), height: Math.max(0, Math.floor(size.height)) };
  const { rasterMask, featherRadius } = selection;
  if (
    rasterMask &&
    Number.isFinite(featherRadius) &&
    readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data })
  ) {
    // The halo on both sides, and what a fractional origin can add. It must not fall short: the region is refused
    // above the limit, where the whole-raster mask is not.
    const margin = 2 * Math.ceil(Math.max(0, featherRadius)) + 2;
    const reach = (rasterMask.width + margin) * (rasterMask.height + margin);
    if (reach <= MAX_RASTER_SELECTION_PIXELS && reach < raster.width * raster.height) {
      // The mask decides the region, so the outline is not read.
      return createSelectionRegionMask({ ...selection, points: [] }, raster) ?? NOTHING_COVERED;
    }
  }
  // PEWORK-2118: the size as given, so that a fractional one keeps the whole-raster mask.
  const rectangle = completeRectangleRegion(selection, size);
  if (rectangle !== undefined) return rectangle ?? NOTHING_COVERED;
  return { alpha: createSelectionAlphaMask(selection, raster, selection), bounds: { x: 0, y: 0, ...raster } };
};

const coverageAt = ({ alpha, bounds }: EraserCoverage, x: number, y: number): number => {
  const column = x - bounds.x;
  const row = y - bounds.y;
  return column >= 0 && column < bounds.width && row >= 0 && row < bounds.height
    ? alpha[row * bounds.width + column]! / 255
    : 0;
};

/**
 * The Background's stroke. `ctx` holds the stroke erased out of an opaque sheet, so the alpha missing
 * from each pixel is how much of the background colour covers `original` there.
 */
const paintBackground = (
  ctx: OffscreenCanvasRenderingContext2D,
  original: ImageData,
  [red, green, blue]: [number, number, number],
  selected: EraserCoverage | null
) => {
  const image = ctx.getImageData(0, 0, original.width, original.height);
  const from = original.data;
  const to = image.data;

  for (let y = 0, offset = 0; y < original.height; y++) {
    for (let x = 0; x < original.width; x++, offset += 4) {
      const weight = ((255 - to[offset + 3]) / 255) * (selected ? coverageAt(selected, x, y) : 1);
      const kept = (from[offset + 3] / 255) * (1 - weight);
      const alpha = weight + kept;

      // An untouched pixel keeps its bytes, a fully transparent one's colour channels included.
      if (!(weight > 0)) {
        to[offset] = from[offset];
        to[offset + 1] = from[offset + 1];
        to[offset + 2] = from[offset + 2];
        to[offset + 3] = from[offset + 3];
        continue;
      }

      to[offset] = Math.round((red * weight + from[offset] * kept) / alpha);
      to[offset + 1] = Math.round((green * weight + from[offset + 1] * kept) / alpha);
      to[offset + 2] = Math.round((blue * weight + from[offset + 2] * kept) / alpha);
      to[offset + 3] = Math.round(alpha * 255);
    }
  }

  ctx.putImageData(image, 0, 0);
};

const eraseInto = (canvas: OffscreenCanvas, params: ProcessorToolParams | CreatorToolParams, args: ToolArgs) => {
  const { size } = params;
  const eraserArgs = args as unknown as EraserToolArgs;
  const ctx = canvas.getContext('2d')!;

  // Always the committed layer raster, never a previous preview (PEWORK-234): each dab multiplies
  // alpha by (1 - weight), so extending a preview with only the appended segment would erase the
  // shared endpoint again and restart the dab spacing, and the preview would not match the commit.
  const sourceBitmap = 'bitmap' in params ? params.bitmap : null;
  if (sourceBitmap) ctx.drawImage(sourceBitmap, 0, 0, size.width, size.height);

  const { mode } = eraserArgs;
  const selected = eraserArgs.selection ? selectionCoverage(eraserArgs.selection, size) : null;
  const paint = eraserArgs.backgroundPaint;
  const original = selected || paint !== undefined ? ctx.getImageData(0, 0, size.width, size.height) : null;
  if (paint !== undefined) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
  }

  // `setupDrawCtx` writes the composite operator, stroke and alpha and deliberately leaves them on
  // the context, so the caller owns the bracket — the same contract `draw()` and `shape()` honour.
  // It cannot live inside `setupDrawCtx`: `drawLine` reads exactly the values it wrote. The alpha
  // is written at the tool's own value and never forced to 1, so a fresh canvas here still commits
  // a faded stroke. Only the two hard modes need it: the tip path writes the destination alpha
  // itself, so a context left carrying `destination-out` would be the only thing a later
  // `drawImage` on the same canvas could pick up.
  ctx.save();
  try {
    if (mode === 'brush') {
      const brushArgs = args as unknown as EraserToolArgs;
      if (typeof brushArgs.flow === 'number') {
        eraseWithFlow(
          ctx as OffscreenCanvasRenderingContext2D,
          size,
          brushArgs.points,
          buildTipSettings(args),
          brushArgs.flow,
          original !== null
        );
      } else {
        eraseWithTip(ctx as OffscreenCanvasRenderingContext2D, size, brushArgs.points, buildTipSettings(args));
      }
    } else if (mode === 'pencil' && typeof eraserArgs.flow === 'number') {
      eraseWithFlow(
        ctx as OffscreenCanvasRenderingContext2D,
        size,
        eraserArgs.points,
        buildPencilTipSettings(args),
        eraserArgs.flow,
        original !== null
      );
    } else if (
      mode === 'pencil' &&
      (!Number.isFinite(eraserArgs.alpha) || eraserArgs.alpha < 0 || eraserArgs.alpha > 1)
    ) {
      // Canvas ignores invalid globalAlpha assignments, leaving its previous value in place.
      // A fresh context would otherwise erase at full opacity for a malformed legacy stroke.
    } else {
      const strokeArgs = buildEraseArgs(args);
      setupDrawCtx(ctx, strokeArgs);
      drawLine({ args: strokeArgs, ctx });
    }

    if (paint !== undefined && original) {
      paintBackground(ctx as OffscreenCanvasRenderingContext2D, original, parseHexColorBytes(paint), selected);
    } else if (selected && original) {
      const image = ctx.getImageData(0, 0, size.width, size.height);
      for (let y = 0, offset = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++, offset += 4) {
          const coverage = coverageAt(selected, x, y);
          const erasedAlpha = original.data[offset + 3] - image.data[offset + 3];
          image.data[offset + 3] = Math.round(original.data[offset + 3] - erasedAlpha * coverage);
          image.data[offset] = original.data[offset];
          image.data[offset + 1] = original.data[offset + 1];
          image.data[offset + 2] = original.data[offset + 2];
        }
      }
      ctx.putImageData(image, 0, 0);
    }
  } finally {
    ctx.restore();
  }
};

/**
 * The built-in Eraser's coverage of one stroke: the stroke erased out of an opaque white sheet, so the alpha missing
 * from a pixel is how much of it the stroke removes. The sheet is filled on the canvas that is then erased, so no
 * second canvas is made only to be copied into it. The caller owns the answer and gives it back.
 */
export const produceBuiltinEraserCoverage = (size: Size, args: ToolArgs): OffscreenCanvas => {
  const canvas = new OffscreenCanvas(size.width, size.height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('An eraser coverage context is required');
    // Bracketed so that the stroke starts from the default context state, as it does over a drawn source.
    ctx.save();
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.restore();
    eraseInto(canvas, { size }, args);
  } catch (error) {
    // The caller never receives the canvas, so nothing else can release it.
    releaseCanvas(canvas);
    throw error;
  }
  return canvas;
};

/**
 * One eraser stroke, as a layer-sized raster. The source is drawn back in first whenever the caller
 * supplied one: `commit: 'raster'` replaces the layer's pixels with this canvas
 * (`src/contexts/materialization.ts:282-284`), so a stroke that skipped it would blank the layer
 * instead of cutting a hole in it. The `createLayerFromTool` path hands over `{ size }` with no
 * bitmap, and there the stroke correctly punches a hole in a fresh empty layer.
 *
 * There is no live overlay for any of the three modes. `EraserToolArea.tsx` previews by writing
 * through `tempUpdateLayer`, because an overlay starts every frame empty and `destination-out`
 * computes `da' = da * (1 - sa)`, which with `da = 0` is 0 for every pixel — so the tip path and
 * the stroke path are previewed by the same call, and there is nothing for them to disagree with.
 */
export const eraser =
  (params: ProcessorToolParams | CreatorToolParams) =>
  (args: ToolArgs): ToolResult => {
    const canvas = new OffscreenCanvas(params.size.width, params.size.height);
    try {
      eraseInto(canvas, params, args);
    } catch (error) {
      // The caller never receives the canvas, so nothing else can release it.
      releaseCanvas(canvas);
      throw error;
    }
    return [canvas];
  };
