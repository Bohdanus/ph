import { retireScratch } from '../contexts/retire-scratch.ts';
import { gaussianWeights } from '../filters/gaussian.ts';
import { UNSHARP_MIN_AMOUNT, unsharpMask } from '../filters/unsharp-mask.ts';
import { clampBrushTipSettings } from '../util/brush-engine.ts';
import {
  FOCUS_SPACING,
  blendThroughCoverageInPlace,
  focusStrokeCoverage,
  paddedCoverageBounds,
} from '../util/focus-stroke.ts';
import { clampChannel, pixelIndex } from '../util/pixels.ts';
import type { Point, Size } from '../contexts/general-types.ts';
import type { RasterRowTarget } from '../util/homography-resample.ts';
import type { SelectionProcessorSnapshot } from '../util/selection.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/**
 * The Sharpen tool's args. It has two forms, told apart by the args alone so a replay of a saved
 * history entry always takes the form it was recorded in:
 *
 * - WHOLE-LAYER: `amount` and `radius`, no `points`. A box unsharp mask over the entire raster.
 *   Every entry recorded before the brush form existed has this shape, and it replays byte for byte
 *   as it always did.
 * - STROKE: `points` (the brush path, in this raster's own pixels) together with `strength`. The
 *   brush footprint comes from `size` and `hardness`, and `selection` is the committed selection the
 *   stroke started under. The deterministic Gaussian unsharp mask runs with a radius and amount
 *   derived from `strength` (see `sharpenStrokeParams`), and is blended in through the footprint.
 *   `amount` and `radius` are not read in this form.
 *
 * The stroke form needs both a non-empty `points` and a finite numeric `strength`. Either one
 * missing, or a `strength` that is `NaN`, infinite or `null`, is the whole-layer form, which is what an entry with `points` but no `strength` (the shape of the
 * removed first focus-stroke build) has always replayed as.
 *
 * Photoshop's tool also has a blend `Mode`. It is not carried here: no earlier build of this tool
 * had the field, so there is nothing recorded to stay compatible with, and a mode belongs to the
 * options-bar slice that can honour it.
 */
export type SharpenToolArgs = {
  amount: number;
  radius: number;
  toolName: 'sharpen';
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

type SharpenStrokeArgs = SharpenToolArgs & { points: Point[]; strength: number };

/**
 * Whether `args` ask for the brush stroke form (see `SharpenToolArgs`): a non-empty `points` and a
 * FINITE numeric `strength`. Finite, not merely a number, because history is persisted as JSON,
 * which writes `NaN` and `Infinity` as `null`: a stroke that carried one must be classified as the
 * whole-layer form when it is made, exactly as its saved copy is when it replays.
 */
const isSharpenStrokeArgs = (args: SharpenToolArgs): args is SharpenStrokeArgs =>
  Array.isArray(args.points) && args.points.length > 0 && Number.isFinite(args.strength);

/**
 * The brush stroke's radius ramp, in tenths of a pixel: `0.5` px as the strength approaches 0 up to
 * `2.0` px at strength 100. A brush sharpens local detail, so the kernel stays small; the ramp only
 * widens it enough that a harder stroke also reaches slightly coarser detail.
 */
const STROKE_RADIUS_FLOOR_TENTHS = 5;
const STROKE_RADIUS_SPAN_TENTHS = 15;

/** The brush stroke's amount ramp: percent of unsharp mask per point of strength (300% at 100). */
const STROKE_AMOUNT_PER_STRENGTH = 3;

/**
 * The unsharp mask a Strength value runs, or `null` when that Strength does nothing (0, negative or
 * not finite, the same reading `blendThroughCoverage` gives it).
 *
 * THIS MAPPING IS APP-DEFINED, NOT PHOTOSHOP'S. Photoshop publishes no formula for the Sharpen
 * tool's Strength, and the tool has no radius, so one has to come from somewhere. It is pinned by
 * test because a saved document replays through it: changing either ramp changes every stored
 * stroke, so a retune must be a new args shape and not an edit here.
 *
 *   s       = Strength clamped to 0-100
 *   radius  = (5 + round(15 * s / 100)) / 10          0.5 px (s near 0) to 2.0 px (s = 100), 0.1 steps
 *   amount  = max(1, round(3 * s))                    percent, 3% (s = 1) to 300% (s = 100)
 *
 * Strength is applied TWICE on purpose: here it sets how hard and how wide the unsharp mask is, and
 * then `blendThroughCoverage` lerps the result toward the source by the same Strength. So the bottom of
 * the slider is both a gentle mask and a faint blend, and the response rises faster than linearly.
 * The amount's floor of 1 is the unsharp mask's own minimum (it rejects 0); a Strength that small
 * is invisible after the blend rather than rejected.
 *
 * `Math.round` is half-up on these positives, and every term is an exact IEEE-754 operation on
 * small numbers, so every engine gets the same ramp.
 */
export const sharpenStrokeParams = (strength: number): { radius: number; amount: number } | null => {
  const clamped = Number.isFinite(strength) ? Math.min(100, strength) : 0;
  if (!(clamped > 0)) return null;

  const tenths = STROKE_RADIUS_FLOOR_TENTHS + Math.round((STROKE_RADIUS_SPAN_TENTHS * clamped) / 100);
  return {
    radius: tenths / 10,
    amount: Math.max(UNSHARP_MIN_AMOUNT, Math.round(STROKE_AMOUNT_PER_STRENGTH * clamped)),
  };
};

/**
 * `Amount` is a PERCENTAGE, as in Photoshop, and 0 is a legal choice: 0% is the
 * identity and is what the slider's own left end says. The ceiling is Photoshop's 500%.
 */
export const SHARPEN_AMOUNT_MIN = 0;
export const SHARPEN_AMOUNT_MAX = 500;

/** The divisor that turns the percentage above into the unsharp mask's multiplier. */
export const SHARPEN_AMOUNT_SCALE = 100;

/**
 * `Radius` is in PIXELS and 0 is a legal choice: a zero-radius box is a one-texel
 * kernel whose mean is the pixel itself, which makes the filter an exact identity in
 * exact arithmetic (and bit-identical in float, since the whole convolution is skipped
 * below rather than computed).
 *
 * The ceiling is 100 rather than the 250 Photoshop's Sharpen dialog allows, for the same
 * reason `BRUSH_SIZE_MAX` is 500 rather than 5000: this is a filter over the raster, and
 * a 250px radius is a 501-wide kernel walked over every pixel of the document on every
 * frame of a slider drag. 100 keeps the neighbour walk linear and bounded without
 * narrowing the control to a range where nothing visible happens.
 */
export const SHARPEN_RADIUS_MIN = 0;
export const SHARPEN_RADIUS_MAX = 100;

/** `Size` reduced to the integer extents a pixel buffer can address. */
const rasterSize = (size: { width: number; height: number }): { width: number; height: number } => ({
  width: Number.isFinite(size.width) ? Math.max(0, Math.floor(size.width)) : 0,
  height: Number.isFinite(size.height) ? Math.max(0, Math.floor(size.height)) : 0,
});

/**
 * Clamp one slider into its Photoshop range, substituting the NEAR end for a non-finite
 * value rather than throwing.
 *
 * The near end is 0 for both sliders, and 0 is the identity filter, so a `NaN` that
 * reached the kernel would not be able to hang the tab the way a `NaN` radius does in a
 * neighbourhood mean (`tipAlphaAt`'s own JSDoc makes that argument for `brushDabCenters`).
 * `Math.max` propagates `NaN`, and a `NaN` here would make `taps` `NaN` and every
 * divisor with it — a loop that silently emits transparent black instead of an error.
 */
const clampSetting = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

/**
 * Add (`sign` 1) or subtract (`sign` -1) one pixel into a four-channel accumulator,
 * PREMULTIPLIED.
 *
 * The premultiply is the whole alpha strategy of this file, so it is stated here once at
 * the arithmetic that implements it rather than at the call site that depends on it.
 */
const accumulatePixel = (data: Uint8ClampedArray, pixelOffset: number, sums: Float64Array, sign: number): void => {
  const alpha = data[pixelOffset + 3];
  const factor = alpha / 255;

  sums[0] += sign * data[pixelOffset] * factor;
  sums[1] += sign * data[pixelOffset + 1] * factor;
  sums[2] += sign * data[pixelOffset + 2] * factor;
  sums[3] += sign * alpha;
};

/**
 * The horizontal half of the blur: one box pass per row, running accumulator, O(1) per
 * pixel regardless of radius.
 *
 * THE KERNEL IS A BOX, NOT A GAUSSIAN, AND THAT IS THE POINT. A true Gaussian has no
 * finite support, so the usual approximations either truncate it (three box passes at
 * sigma/2.4, still three passes) or sample a per-pixel neighbourhood (O(radius^2) per
 * pixel, which is the naive mean this file exists to avoid: at `SHARPEN_RADIUS_MAX` it
 * would be 40000 additions per pixel and a 100px radius would hang the tab). One box pass
 * is the cheapest kernel that actually removes low frequencies, which is the only thing
 * the unsharp mask needs from it: `source - blurred` must vanish on a flat field and
 * survive on detail, and a box already does both.
 *
 * `sums` is a four-slot accumulator reused across every column of every row, so the pass
 * allocates nothing per row. It is a `Float64Array` on purpose: every term is an
 * integer below 255 and the running total stays under `201 * 255`, so a double accumulates
 * the window exactly, and the only rounding in the pass is the single division by `taps`.
 */
const horizontalBoxRow = (
  data: Uint8ClampedArray,
  out: Float32Array,
  y: number,
  width: number,
  radius: number,
  sums: Float64Array
): void => {
  const taps = radius * 2 + 1;
  const rowStart = pixelIndex(0, y, width);
  sums.fill(0);

  // The window for `x = 0` is columns `[-radius, radius]` with the edge REPLICATED, so
  // it is `radius + 1` reads of column 0 followed by columns `1..radius` clamped to the
  // last column. Counting TERMS rather than columns is what keeps the divisor at `taps`
  // when `radius >= width` and the window covers the row several times over.
  for (let repeat = 0; repeat <= radius; repeat++) accumulatePixel(data, rowStart, sums, 1);
  for (let x = 1; x <= radius; x++) {
    accumulatePixel(data, rowStart + Math.min(x, width - 1) * 4, sums, 1);
  }

  for (let x = 0; x < width; x++) {
    const offset = x * 4;
    out[offset] = sums[0] / taps;
    out[offset + 1] = sums[1] / taps;
    out[offset + 2] = sums[2] / taps;
    out[offset + 3] = sums[3] / taps;

    if (x + 1 >= width) break;
    // Slide the window one column right: `x - radius` leaves it, `x + radius + 1` joins,
    // each clamped to a real column so the replication stays exact.
    accumulatePixel(data, rowStart + Math.max(0, x - radius) * 4, sums, -1);
    accumulatePixel(data, rowStart + Math.min(width - 1, x + radius + 1) * 4, sums, 1);
  }
};

/**
 * The horizontal pass, computed as the vertical window asks for it and held for as long as it reads it.
 *
 * The window is at most `2 * radius + 1` consecutive rows, so that many slots (or one per row, on a shorter layer) hold
 * every row it can name. A row takes the slot of the one the window has just left, which is why the caller subtracts
 * the leaving row before it asks for the entering one. A row is computed from the untouched source, so when it is
 * computed does not change its values.
 */
const horizontalRowRing = (data: Uint8ClampedArray, width: number, height: number, radius: number) => {
  const slots = Math.min(height, radius * 2 + 1);
  const ring = new Float32Array(slots * width * 4);
  const held = new Array<number>(slots).fill(-1);
  const sums = new Float64Array(4);

  return (y: number): Float32Array => {
    const slot = y % slots;
    const row = ring.subarray(slot * width * 4, (slot + 1) * width * 4);
    if (held[slot] !== y) {
      horizontalBoxRow(data, row, y, width, radius, sums);
      held[slot] = y;
    }
    return row;
  };
};

/**
 * Add (`sign` 1) or subtract (`sign` -1) one whole row of the horizontal pass into the
 * per-column accumulators the vertical pass holds across rows.
 */
const accumulateRow = (horizontal: Float32Array, sums: Float32Array, sign: number): void => {
  for (let i = 0; i < horizontal.length; i++) sums[i] += sign * horizontal[i];
};

/**
 * One output row of the unsharp mask, written into `strip`.
 *
 * THE HALO IS AVOIDED BY PREMULTIPLYING, AND THIS IS THE ARITHMETIC THAT SAYS SO. The
 * unsharp mask is `source + amount * (source - blurred)`, and on a hard alpha edge the
 * difference term is huge in both directions. Applied to alpha as if it were a plain
 * channel, the ring just inside an opaque region goes negative (the region's own blurred
 * alpha is above its alpha) and the ring just outside it goes above 255; applied to STRAIGHT
 * colour, a fully transparent neighbour still contributes its stored RGB to the mean, so a
 * hole with hidden colour bleeds a ring into the opaque side. Both are the halo, and both
 * are wrong for a filter whose only job is to increase local contrast.
 *
 * So the blur runs on PREMULTIPLIED colour, the overshoot is clamped at 0 there (a
 * premultiplied channel below zero has no colour to describe, so a negative one is not a
 * dark pixel but a broken one), alpha is unsharp-masked and clamped on its own 0-255
 * scale, and the straight colour is recovered by dividing out the sharpened alpha. The
 * division is `unpremultiplyRgba`'s (`src/util/pixels.ts:371`) inlined for the same reason
 * the resampler inlines it at `src/util/homography-resample.ts:115-117`: one object per
 * pixel is a per-pixel allocation, and this runs over every pixel of the document on every
 * frame of a slider drag.
 */
const sharpenRow = (
  data: Uint8ClampedArray,
  sums: Float32Array,
  row: number,
  width: number,
  taps: number,
  factor: number,
  strip: ImageData
): void => {
  const pixels = strip.data;

  for (let x = 0; x < width; x++) {
    const source = pixelIndex(x, row, width);
    // The same byte offset in all three buffers: `strip` is one row of `width` pixels, and
    // `sums` is indexed in the image's own row-major layout, so `x * 4` addresses the column
    // of the row being emitted in each of them.
    const offset = x * 4;

    const sourceAlpha = data[source + 3];
    const sharpenAlpha = clampChannel(sourceAlpha + factor * (sourceAlpha - sums[offset + 3] / taps));
    const premultiply = sourceAlpha / 255;

    for (let channel = 0; channel < 3; channel++) {
      const straight = data[source + channel] * premultiply;
      const sharpened = straight + factor * (straight - sums[offset + channel] / taps);
      const premultiplied = clampChannel(sharpened);
      // `clampChannel` maps a non-finite channel to 0 rather than letting it through, so a
      // single bad term blackens one pixel instead of the whole output.
      pixels[offset + channel] = sharpenAlpha > 0 ? premultiplied * (255 / sharpenAlpha) : 0;
    }
    pixels[offset + 3] = sharpenAlpha;
  }
};

/**
 * The brush stroke form: the deterministic unsharp mask, blended in through the brush footprint.
 *
 * Everything after the coverage field is integer or IEEE-exact arithmetic on the frame's own bytes:
 * no `ctx.filter`, no scratch canvas, no `Math.random`. That is what lets `requiresRaster` replay
 * restore, on one engine and after any number of undo/redo cycles, the pixels the user saw while
 * dragging. The one canvas the caller allocated is only read from and written back to.
 *
 * WHAT IS NOT GUARANTEED ACROSS ENGINES. The coverage field comes from the shared brush tip
 * (`tipAlphaAt`), which uses `Math.cos` and `Math.sqrt`; engines may differ in the last bit of those,
 * which can move a rounded byte at a pixel on the edge of the footprint. Same-engine replay is
 * exact; cross-engine last-bit equality is not promised, as for Dodge and Burn.
 *
 * THE FILTERED REGION IS BOUNDED, AND STILL BYTE-IDENTICAL TO FILTERING THE WHOLE FRAME. The blur
 * clamps to the edge of whatever image it is given, so a pixel's result depends only on the pixels
 * within the kernel's reach of it (the horizontal pass reads `reach` columns either side, the
 * vertical pass reads `reach` rows of horizontal results either side, and each column of the
 * vertical pass is independent). Cropping to the stroke's bounds grown by `reach` therefore gives
 * the same bytes at every covered pixel as the whole frame, with one exception that is not one: where
 * the crop's edge is the frame's edge, the clamp is the frame's own. Pixels outside the stroke's
 * bounds have zero coverage, so the blend returns them unchanged.
 *
 * WHAT IT COSTS. The pixels read, filtered and written back are the stroke's bounding box grown by
 * `reach`, NOT the brush tip: a long or diagonal stroke has a large box, up to the whole frame, and
 * the filter cost grows with it. On top of that, every call allocates and scans one whole-frame float
 * coverage field (`buildStrokeCoverage` returns a whole-frame field and `paddedCoverageBounds`
 * scans all of it), and the live preview re-renders the whole stroke on every pointer move
 * (PEWORK-397).
 */
const sharpenStroke = (ctx: OffscreenCanvasRenderingContext2D, extent: Size, args: SharpenStrokeArgs): void => {
  const params = sharpenStrokeParams(args.strength);
  if (!params) return;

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

  const frame = ctx.getImageData(0, 0, extent.width, extent.height);
  const data = frame.data;
  // A reduced canvas that answers with the wrong amount of data has nothing safe to convolve.
  if (!data || data.length !== extent.width * extent.height * 4) return;

  const reach = (gaussianWeights(params.radius).length - 1) >> 1;
  const region = paddedCoverageBounds(coverage, extent, reach);
  if (!region) return;

  const rowBytes = region.width * 4;
  const source = new Uint8ClampedArray(rowBytes * region.height);
  for (let row = 0; row < region.height; row++) {
    const frameIndex = (region.top + row) * extent.width + region.left;
    source.set(data.subarray(frameIndex * 4, frameIndex * 4 + rowBytes), row * rowBytes);
  }

  const filtered = unsharpMask(
    { width: region.width, height: region.height, data: source },
    params.amount,
    params.radius,
    0
  ).data;
  // The frame still holds the unfiltered box, so it takes the blend itself, one row at a time through views: the box of
  // a long stroke can be the whole frame, so its coverage is not copied.
  for (let row = 0; row < region.height; row++) {
    const frameIndex = (region.top + row) * extent.width + region.left;
    blendThroughCoverageInPlace(
      data.subarray(frameIndex * 4, frameIndex * 4 + rowBytes),
      filtered.subarray(row * rowBytes, (row + 1) * rowBytes),
      coverage.subarray(frameIndex, frameIndex + region.width),
      args.strength
    );
  }
  ctx.putImageData(frame, 0, 0);
};

/**
 * Photoshop's Sharpen Tool: a real unsharp mask over the raster.
 *
 * `out = source + amount * (source - boxBlur(source, radius))`, with the blur split into
 * exactly TWO passes — one horizontal, one vertical — because a box blur factorises that way
 * and each pass is a running accumulator, so the cost is O(pixels) per pass rather than
 * O(pixels * radius^2).
 *
 * This is not a `ctx.filter` string, and there is no CSS sharpen filter to reach for
 * either. `blur.ts` gets away with `ctx.filter = 'blur(8px)'` precisely because the browser
 * has a cheap, already-implemented route to that ONE kernel; unsharp masking is `source
 * minus a blurred copy`, and a canvas filter string can only express the blurred copy, never
 * the subtraction. The subtraction is the tool.
 *
 * The output is emitted ROW-AT-A-TIME through the same `RasterRowTarget` seam
 * `resampleThroughHomographyRowByRow` (`src/util/homography-resample.ts:128-141`) uses, for
 * the same reason: the one-row `ImageData` strip is allocated once and rewritten per row, so
 * peak output memory is one row rather than a second full-image buffer. The vertical pass
 * reads rows below the one being written, so the horizontal result cannot be a single row:
 * it is a ring of the `2 * radius + 1` rows the window is reading (`horizontalRowRing`),
 * at 16 bytes per pixel of those rows alone.
 *
 * `amount` 0 and `radius` 0 both return the drawn source untouched and skip the
 * convolution entirely. That is a fast path rather than the only guarantee: a zero-radius
 * box is a one-texel kernel whose mean is the pixel, and a zero multiplier makes the
 * difference term vanish, so both are identities in exact arithmetic. Returning early is
 * what makes them bit-identical in float as well.
 */
export const sharpen =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: SharpenToolArgs): ToolResult => {
    const { amount, radius } = args;
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('A 2D canvas context is required for Sharpen');

      ctx.drawImage(bitmap, 0, 0);

      const { width, height } = rasterSize(size);
      if (width < 1 || height < 1) return [canvas];

      // The reduced-canvas guard the raster processors already use
      // (`src/tools/gradient.ts:126`): with no read-back there is no buffer to convolve, and
      // the source already drawn above is the honest answer rather than a throw.
      if (typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function') return [canvas];

      if (isSharpenStrokeArgs(args)) {
        sharpenStroke(ctx, { width, height }, args);
        return [canvas];
      }

      const factor = clampSetting(amount, SHARPEN_AMOUNT_MIN, SHARPEN_AMOUNT_MAX) / SHARPEN_AMOUNT_SCALE;
      // A fractional box radius has no meaning — the kernel is `2 * radius + 1` WHOLE texels
      // wide — so Photoshop's fractional steps round here rather than silently becoming a box
      // one texel narrower than the slider reads. It also means a `radius` below 0.5 rounds
      // to 0, which is the identity filter, and that is the same contract `brushDabCenters`
      // has for a non-positive size.
      const span = Math.round(clampSetting(radius, SHARPEN_RADIUS_MIN, SHARPEN_RADIUS_MAX));
      if (factor === 0 || span === 0) return [canvas];

      const source = ctx.getImageData(0, 0, width, height);
      const data = source.data;
      const taps = span * 2 + 1;

      const horizontalRow = horizontalRowRing(data, width, height, span);

      const target: RasterRowTarget = ctx;
      const strip = target.createImageData(width, 1);
      const sums = new Float32Array(width * 4);

      // The window for row 0 is rows `[-span, span]` with the edge row REPLICATED: `span + 1`
      // reads of row 0, then rows `1..span` clamped to the last row. Identical in form to the
      // horizontal pass's own seeding, because the two passes are the same box filter on two
      // axes.
      for (let repeat = 0; repeat <= span; repeat++) accumulateRow(horizontalRow(0), sums, 1);
      for (let y = 1; y <= span; y++) accumulateRow(horizontalRow(Math.min(y, height - 1)), sums, 1);

      for (let row = 0; row < height; row++) {
        sharpenRow(data, sums, row, width, taps, factor, strip);
        target.putImageData(strip, 0, row);
        if (row + 1 >= height) break;

        // Slide the window one row down: `row - span` leaves it, `row + span + 1` joins.
        // Replicating rather than renormalising is what keeps the divisor a constant `taps`
        // and the accumulator O(1) per row.
        accumulateRow(horizontalRow(Math.max(0, row - span)), sums, -1);
        accumulateRow(horizontalRow(Math.min(height - 1, row + span + 1)), sums, 1);
      }

      return [canvas];
    } catch (error) {
      // A reset that does not take stays owed to the page; the failure keeps its own error.
      retireScratch(canvas);
      throw error;
    }
  };
