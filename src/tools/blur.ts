import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';
import { retireScratch } from '../contexts/retire-scratch.ts';
import { gaussianBlurRgba8, gaussianWeights } from '../filters/gaussian.ts';
import { clampBrushTipSettings } from '../util/brush-engine.ts';
import {
  FOCUS_SPACING,
  blendThroughCoveragePremultipliedInPlace,
  focusStrokeCoverage,
  paddedCoverageBounds,
} from '../util/focus-stroke.ts';
import type { Point, Size } from '../contexts/general-types.ts';
import type { SelectionProcessorSnapshot } from '../util/selection.ts';
import { BLUR_RADIUS_SLIDER_RANGE, buildBlurFilter, normalizeBlurRadius } from './functions.ts';

/**
 * The Blur tool's args. It has two forms, told apart by the args alone so a replay of a saved
 * history entry always takes the form it was recorded in:
 *
 * - WHOLE-LAYER: `radius`, no `points`. The canvas `blur()` filter over the entire raster, retained
 *   as an `apply-filter` operation. Every entry recorded before the brush form existed has this
 *   shape, and it replays byte for byte as it always did.
 * - STROKE: `points` (the brush path, in this raster's own pixels) together with `strength`. The
 *   brush footprint comes from `size` and `hardness`, and `selection` is the committed selection the
 *   stroke started under. The deterministic Gaussian blur runs with a radius derived from `strength`
 *   (see `blurStrokeRadius`) and is blended in through the footprint, retained as an
 *   `apply-raster-processor` operation (see `commitKindForArgs`). `radius` is not read in this form;
 *   the field stays required so both forms are one type, as for Sharpen's `amount` and `radius`.
 *
 * The stroke form needs both a non-empty `points` and a finite numeric `strength`. Either one missing,
 * or a `strength` that is `NaN`, infinite or `null`, is the whole-layer form, which is what an entry with `points` but no `strength` (the shape of the removed
 * first focus-stroke build) has always replayed as.
 *
 * Photoshop's tool also has a blend `Mode`. It is not carried here, for the reason Sharpen gives.
 */
export type BlurToolArgs = {
  radius: number;
  toolName: 'blur';
  points?: Point[];
  /** Brush tip diameter in px (stroke form). */
  size?: number;
  /** Brush tip hardness, 0-100 (stroke form). */
  hardness?: number;
  /** Photoshop's Strength, 0-100 (stroke form). Also what selects the stroke form. */
  strength?: number;
  /** The selection the stroke started under, in this raster's local space (stroke form). */
  selection?: SelectionProcessorSnapshot;
};

export type BlurStrokeArgs = BlurToolArgs & { points: Point[]; strength: number };

export { BLUR_RADIUS_SLIDER_RANGE };

export function normalizeBlurToolArgs(args: BlurToolArgs): BlurToolArgs {
  return { ...args, radius: normalizeBlurRadius(args.radius) };
}

/**
 * Whether `args` ask for the brush stroke form (see `BlurToolArgs`): a non-empty `points` and a
 * FINITE numeric `strength`. Finite, not merely a number, because history is persisted as JSON, which
 * writes `NaN` and `Infinity` as `null`: a stroke that carried one must be classified as the
 * whole-layer form when it is made, exactly as its saved copy is when it replays, or the recorded
 * entry and the live edit would disagree. It takes any value, because the
 * callers that classify a history entry hold it as plain data and not as typed `ToolArgs`, and a
 * shape that is not a blur stroke answers `false` rather than throwing.
 */
export const isBlurStrokeArgs = (args: unknown): args is BlurStrokeArgs => {
  if (!args || typeof args !== 'object') return false;
  const candidate = args as { toolName?: unknown; points?: unknown; strength?: unknown };
  return (
    candidate.toolName === 'blur' &&
    Array.isArray(candidate.points) &&
    candidate.points.length > 0 &&
    Number.isFinite(candidate.strength)
  );
};

/**
 * The brush stroke's radius ramp, in tenths of a pixel: `0.5` px as the strength approaches 0 up to
 * `6.0` px at strength 100. A brush softens local detail, so the kernel stays small; the top of the
 * ramp is a clearly soft but still local blur, and its reach (3 sigma, 18 px) keeps the filtered
 * region close to the stroke.
 */
const STROKE_RADIUS_FLOOR_TENTHS = 5;
const STROKE_RADIUS_SPAN_TENTHS = 55;

/**
 * The Gaussian radius a Strength value runs, or `null` when that Strength does nothing (0, negative
 * or not finite, the same reading `blendThroughCoveragePremultiplied` gives it).
 *
 * THIS MAPPING IS APP-DEFINED, NOT PHOTOSHOP'S. Photoshop publishes no formula for the Blur tool's
 * Strength, so one has to come from somewhere. It is pinned by test because a saved document replays
 * through it: changing the ramp changes every stored stroke, so a retune must be a new args shape and
 * not an edit here.
 *
 *   s       = Strength clamped to 0-100
 *   radius  = (5 + round(55 * s / 100)) / 10          0.5 px (s near 0) to 6.0 px (s = 100), 0.1 steps
 *
 * Strength is applied TWICE on purpose: here it sets how wide the blur is, and then the blend lerps
 * the result toward the source by the same Strength. So the bottom of the slider is both a narrow
 * kernel and a faint blend, and the response rises faster than linearly. The radius is the Gaussian's
 * sigma in pixels (`gaussianBlurRgba8`), not a Photoshop radius.
 *
 * `Math.round` is half up on these positives, and every term is an exact IEEE-754 operation on small
 * numbers, so every engine gets the same ramp.
 */
export const blurStrokeRadius = (strength: number): number | null => {
  const clamped = Number.isFinite(strength) ? Math.min(100, strength) : 0;
  if (!(clamped > 0)) return null;

  return (STROKE_RADIUS_FLOOR_TENTHS + Math.round((STROKE_RADIUS_SPAN_TENTHS * clamped) / 100)) / 10;
};

/** `Size` reduced to the integer extents a pixel buffer can address. */
const rasterSize = (size: Size): Size => ({
  width: Number.isFinite(size.width) ? Math.max(0, Math.floor(size.width)) : 0,
  height: Number.isFinite(size.height) ? Math.max(0, Math.floor(size.height)) : 0,
});

/**
 * The brush stroke form: the deterministic Gaussian blur, blended in through the brush footprint.
 *
 * Everything after the coverage field is integer or IEEE-exact arithmetic on the layer's own bytes
 * (the Gaussian weights are integers built without `Math.exp`): no `ctx.filter`, no scratch canvas,
 * no `Math.random`. That is what lets `requiresRaster` replay restore, on one engine and after any
 * number of undo/redo cycles, the pixels the user saw while dragging. The one canvas the caller
 * allocated is only read from and written back to. It is also why this form needs no
 * `requireCanvasFilter`, which the whole-layer form does.
 *
 * WHAT IS NOT GUARANTEED ACROSS ENGINES. The coverage field comes from the shared brush tip
 * (`tipAlphaAt`), which uses `Math.cos` and `Math.sqrt`; engines may differ in the last bit of those,
 * which can move a rounded byte at a pixel on the edge of the footprint. Same-engine replay is
 * exact; cross-engine last-bit equality is not promised, as for Dodge and Burn. *
 * THE FILTERED REGION IS BOUNDED, AND STILL BYTE-IDENTICAL TO FILTERING THE WHOLE FRAME. The blur
 * clamps to the edge of whatever image it is given, so a pixel's result depends only on the pixels
 * within the kernel's reach of it (the horizontal pass reads `reach` columns either side, the
 * vertical pass reads `reach` rows of horizontal results either side). Cropping to the stroke's
 * bounds grown by `reach` therefore gives the same bytes at every covered pixel as the whole frame,
 * with one exception that is not one: where the crop's edge is the frame's edge, the clamp is the
 * frame's own. Pixels outside the stroke's bounds have zero coverage, so the blend returns them
 * unchanged. The clamp is also why a layer needs no widening: the old canvas filter sampled a
 * transparent surround and eroded the alpha at the layer edge, and this does not.
 *
 * WHAT IT COSTS. The pixels read, blurred and written back are that bounding box, NOT the brush
 * tip: the box of a long or diagonal stroke is large, up to the whole frame, and the kernel cost
 * grows with it and with the reach. Two costs are still per FRAME pixel on every call, because
 * `buildStrokeCoverage` returns a whole-frame float field (allocated and filled per call) and
 * `paddedCoverageBounds` scans all of it. The live preview re-renders the whole stroke on every
 * pointer move, so a long stroke on a large layer pays this once per move (PEWORK-397).
 *
 * WHAT IS NOT EXACT. A polygon selection reaches the stroke as a coverage mask that the shared
 * selection helper rasterizes on a canvas, so the anti-aliased or feathered pixels along the
 * selection's edge depend on the engine's rasterizer: a replay on another engine can differ there by
 * a rounding step. Pixels well inside or outside the selection, and every step after the mask, are
 * exact.
 *
 * The blend is the premultiplied one because the blur changes alpha: a straight-alpha lerp would
 * dim the colour of an opaque pixel fading toward a transparent one and tint a transparent pixel the
 * blur spills into.
 */
const blurStroke = (ctx: OffscreenCanvasRenderingContext2D, extent: Size, args: BlurStrokeArgs): void => {
  const radius = blurStrokeRadius(args.strength);
  if (radius === null) return;

  // The same clamp Dodge and Burn put in front of the engine: a persisted `NaN` size must fall back to
  // the default tip rather than make every bound `NaN`.
  const tip = clampBrushTipSettings({
    size: args.size,
    hardness: args.hardness,
    opacity: 1,
    spacing: FOCUS_SPACING,
  });
  const coverage = focusStrokeCoverage(extent, args.points, { size: tip.size, hardness: tip.hardness }, args.selection);
  if (!coverage) return;

  const reach = (gaussianWeights(radius).length - 1) >> 1;
  const region = paddedCoverageBounds(coverage, extent, reach);
  if (!region) return;

  // Only the stroke's box is read back and written back.
  const image = ctx.getImageData(region.left, region.top, region.width, region.height);
  const source = image.data;
  // A reduced canvas that answers with the wrong amount of data has nothing safe to convolve.
  if (!source || source.length !== region.width * region.height * 4) return;

  const filtered = gaussianBlurRgba8(source, region.width, region.height, radius);
  // `source` is this call's private read-back and the blur has finished with it, so it takes the blend itself, one row
  // at a time through views: the box of a long stroke can be the whole frame, so its coverage is not copied.
  const rowBytes = region.width * 4;
  for (let row = 0; row < region.height; row++) {
    const frameIndex = (region.top + row) * extent.width + region.left;
    blendThroughCoveragePremultipliedInPlace(
      source.subarray(row * rowBytes, (row + 1) * rowBytes),
      filtered.subarray(row * rowBytes, (row + 1) * rowBytes),
      coverage.subarray(frameIndex, frameIndex + region.width),
      args.strength
    );
  }
  ctx.putImageData(image, region.left, region.top);
};

export const blur =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: BlurToolArgs): ToolResult => {
    if (!bitmap) throw new Error('Blur tool requires a source bitmap');

    const stroke = isBlurStrokeArgs(args);
    let radius = 0;
    if (!stroke) {
      requireCanvasFilter('blur');
      radius = normalizeBlurToolArgs(args).radius;
    }

    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('A 2D canvas context is required for Blur');
      if (!stroke) ctx.filter = buildBlurFilter(radius);
      ctx.drawImage(bitmap, 0, 0);

      if (!stroke) return [canvas];

      const extent = rasterSize(size);
      // A reduced context without read-back still returns the source drawn above.
      if (extent.width < 1 || extent.height < 1 || typeof ctx.getImageData !== 'function') return [canvas];
      if (typeof ctx.putImageData !== 'function') return [canvas];

      blurStroke(ctx, extent, args);
      return [canvas];
    } catch (error) {
      // A reset that does not take stays owed to the page; the failure keeps its own error.
      retireScratch(canvas);
      throw error;
    }
  };
