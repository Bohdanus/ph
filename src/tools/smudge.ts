import {
  BRUSH_SPACING_DEFAULT,
  brushDabCenters,
  clampBrushTipSettings,
  tipAlphaAt,
  type BrushTipSettings,
} from '../util/brush-engine.ts';
import { blendPixel, clampPointToSize, pixelIndex, readRgba } from '../util/pixels.ts';
import type { Point, Pos, Size } from '../contexts/general-types.ts';
import { retireCanvas } from '../contexts/retire-canvas.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';

/** Photoshop's Smudge `Mode` list, in the options bar's order. */
export type SmudgeMode = 'normal' | 'darken' | 'lighten' | 'hue' | 'saturation' | 'color' | 'luminosity';

/** The renderer a recorded stroke was made with. Absent means 1, the stroke-start displaced-source renderer below. */
export type SmudgeAlgorithm = 1 | 2;

export type SmudgeToolArgs = {
  size: number;
  hardness: number;
  strength: number;
  points: Point[];
  toolName: 'smudge';
  /**
   * Which renderer replays this stroke. Every stroke recorded before the carried-pickup renderer
   * has no field and must keep rendering through `smudge` below, byte for byte; the gesture
   * stamps 2 explicitly, so the version is a property of the RECORD and never of current
   * toolbar state. See `smudgeTool` in `src/tools/smudgeV2.ts`.
   */
  algorithm?: SmudgeAlgorithm;
  /** Version 2 only. Start the stroke with a drop of the foreground colour (Photoshop's `Finger Painting`). */
  fingerPainting?: boolean;
  /** Version 2 only. The foreground colour captured at gesture start, `#rrggbb`. */
  color?: string;
  /** Version 2 only. Default `normal`. */
  mode?: SmudgeMode;
  /**
   * Version 2 only. The layer raster's bounds and the document frame (the visible document
   * rectangle, whose origin is not (0, 0) after some crops), both in document coordinates at
   * gesture time. With both, carried pixels may land outside the layer but inside the document
   * and the layer grows to hold them; without them the stroke is clipped to the layer as before.
   */
  layerBounds?: Pos;
  documentBounds?: Pos;
  /**
   * Version 2 only. Pick colour up from every visible layer (the document composite at stroke
   * start) while writing to this layer only: Photoshop's `Sample All Layers`. Needs `layerBounds`
   * to place the layer in the composite. See `src/tools/documentSample.ts`.
   */
  sampleAllLayers?: boolean;
  /**
   * Version 2 only. Write only inside the document frame (`documentBounds`): layer pixels outside
   * the canvas, which a crop retains as hidden data, are never changed. Stamped `true` on every
   * new stroke; version-2 strokes recorded before it lack the field and keep their original
   * window (the layer AND the document), so they replay byte for byte. See `smudgeWriteWindow`.
   */
  clipToDocument?: boolean;
};

/** Toolbar state. The per-gesture fields (`algorithm`, `color`, `layerBounds`, `documentBounds`) are stamped by `SmudgeToolArea`. */
export type SmudgeToolSettings = Omit<
  SmudgeToolArgs,
  'points' | 'algorithm' | 'color' | 'layerBounds' | 'documentBounds' | 'clipToDocument'
>;

/**
 * `Strength` is a PERCENTAGE of the carried colour blended per dab, as in Photoshop, and 0
 * is a legal choice: 0% is the identity and is what the slider's own left end says.
 */
export const SMUDGE_STRENGTH_MIN = 0;
export const SMUDGE_STRENGTH_MAX = 100;

/** The divisor that turns the percentage above into the tip engine's 0-1 `opacity`. */
export const SMUDGE_STRENGTH_SCALE = 100;

/**
 * The dab spacing, as a percentage of the tip diameter.
 *
 * `SmudgeToolArgs` has no `spacing` field, and that is not an oversight to be patched here:
 * Photoshop's Smudge bar exposes `Brush Preset Picker`, `Mode`, `Strength` and
 * `Finger Painting` and no spacing, because the smudge dabs are not a stamping density the
 * user tunes. So the value is a constant of the tool rather than a setting, and it is
 * `BRUSH_SPACING_DEFAULT` — the same 25% of the diameter Photoshop's round brushes use — so
 * a smudge tip lays down dabs at the density the rest of the paint family does. It is
 * exported so the fact is visible from the options bar rather than buried at the call site.
 */
export const SMUDGE_SPACING_PERCENT = BRUSH_SPACING_DEFAULT;

/** `Size` reduced to the integer extents a pixel buffer can address. */
const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/**
 * Stops a dab from writing outside the raster, returned as an INCLUSIVE pixel span.
 * `null` is the no-op arm: a stroke routinely leaves the canvas, and a tool that threw
 * there would take the whole stroke down for a dab that had nowhere to land.
 *
 * A disc's bounding box is the cheaper filter — one `tipAlphaAt` per covered pixel rather
 * than one per pixel in the square. This is the same span as the private `dabSpan` in
 * `src/tools/eraser.ts` and the private `stampClampedDab` span in
 * `src/util/brush-engine.ts`; it is spelled out again rather than imported because
 * all three are private, and a shared home for it is a change to `pixels.ts` that this file
 * does not own.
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
 * Clamp `strength` into Photoshop's 1-100% and return it as the tip engine's 0-1 coverage.
 *
 * This is the MAPPING between the two vocabularies, and it is a rename rather than a
 * reinterpretation: the brush engine's `BrushTipSettings.opacity` is the per-dab coverage,
 * called `opacity` because the Brush panel labels that control `Flow`, and Photoshop's Smudge
 * bar calls the same per-dab coverage `Strength`. Both are 0-1 by the time they reach a
 * pixel loop, which is what `clampBrushTipSettings` expects.
 *
 * A non-finite `strength` falls to `SMUDGE_STRENGTH_MIN` (0) rather than to 1. That is the
 * same reason `clampSetting` in `src/tools/sharpen.ts` picks the near end: `Math.max`
 * propagates `NaN`, and a `NaN` coverage makes every `tipAlphaAt * opacity` weight `NaN`,
 * which `blendPixel` cannot see as a no-op. 0 is the safe failure — the stroke disappears
 * and the layer is left alone, which is visible and recoverable.
 */
const toTipOpacity = (strength: number): number =>
  (Number.isFinite(strength) ? Math.min(SMUDGE_STRENGTH_MAX, Math.max(SMUDGE_STRENGTH_MIN, strength)) : 0) /
  SMUDGE_STRENGTH_SCALE;

/** A pixel rectangle of the raster: `x`/`y` is its top-left pixel. */
type SmudgeRegion = { x: number; y: number; width: number; height: number };

/** The two working copies of a stroke's region and where that region sits in the raster. */
type SmudgeBuffers = { source: Uint8ClampedArray; output: Uint8ClampedArray; region: SmudgeRegion };

/**
 * One dab of smudge: for every pixel the tip covers at `target`, blend in the SOURCE
 * colour that sat at the same offset inside the tip at `source`, then step forward.
 *
 * `out[p] = blend(out[p], sourceAt(p - (target - source)), strength * tipAlphaAt(dist))`.
 *
 * The two centres are the two ends of one consecutive pair from `brushDabCenters`, so
 * `target - source` IS the segment the pointer travelled, and each covered pixel reads the
 * texel directly behind it. That is the smudge: the brush picks up a disc of colour at
 * `source` and puts the same disc down at `target`, displaced along the drag.
 *
 * THREE THINGS ARE LOAD-BEARING HERE.
 *
 * **The read is from `sourceData`, never from the buffer being written.** Sampling the
 * output would make each dab read the smear the previous dab just laid down, which
 * compounds: the stroke carries its own tail forward and a long drag degenerates into a
 * single colour smeared across the whole path. Reading the untouched source bounds how far
 * colour can travel to exactly one segment per dab, and that is why the dab count matters.
 *
 * **`Math.round` before `clampPointToSize`, not after.** `brushDabCenters` emits fractional
 * centres, so `p - (target - source)` is fractional, and `readRgba` reads TRANSPARENT for a
 * fractional byte offset rather than rounding — which would make every dab read a hole and
 * erase instead of smearing. Rounding matches the engine's own distance convention, which
 * measures to the pixel's integer coordinate so a tip centred on `(2, 2)` covers `(2, 2)` at
 * full weight (`stampClampedDab()`); reading the texel one step behind along
 * the same integer grid is the consistent choice. The clamp then keeps the read inside the
 * raster, so a dab whose footprint hangs over an edge samples the nearest real texel rather
 * than reading out of range.
 *
 * **The falloff is `tipAlphaAt`, not a second curve.** The tip shape, the half-open rim and
 * the cosine-squared falloff are the shared engine's, which is what makes the Smudge's soft
 * edge the same soft edge the preview ring and every other paint-family tool draw.
 */
const smudgeDab = (
  { source: sourceData, output: outputData, region }: SmudgeBuffers,
  raster: Size,
  source: Point,
  target: Point,
  settings: BrushTipSettings
): void => {
  const { width, height } = raster;
  const radius = settings.size / 2;
  const span = dabSpan(target, radius, width, height);
  if (!span) return;

  const deltaX = source.x - target.x;
  const deltaY = source.y - target.y;

  for (let y = span.top; y <= span.bottom; y++) {
    const distanceY = y - target.y;
    for (let x = span.left; x <= span.right; x++) {
      const distanceX = x - target.x;
      const weight =
        tipAlphaAt(Math.sqrt(distanceX * distanceX + distanceY * distanceY), radius, settings.hardness) *
        settings.opacity;
      // `blendPixel` no-ops on a non-positive weight too; this is the cheap half of it.
      if (!(weight > 0)) continue;

      const from = clampPointToSize({ x: Math.round(x + deltaX), y: Math.round(y + deltaY) }, raster);
      blendPixel(
        outputData,
        pixelIndex(x - region.x, y - region.y, region.width),
        readRgba(sourceData, from.x - region.x, from.y - region.y, region.width),
        weight
      );
    }
  }
};

/**
 * Pixels of slack beyond the tip radius on every side of the working region. The bound in
 * `smudgeRegionForCenters` is already exact without it; the slack only keeps a future change to
 * the rounding in `smudgeDab` from silently reading outside the copied region.
 */
const SMUDGE_REGION_SLACK = 1;

/**
 * The part of the raster a stroke can read or write: the bounding box of its dab centres grown
 * by the tip radius, clamped onto the raster. `null` when no centre has a usable position.
 *
 * WHY THIS BOX HOLDS EVERY ACCESS. Dab `k` writes the pixels of `dabSpan(centers[k + 1])`, which
 * lie within `radius` of that centre, and reads the texel at
 * `round(p + centers[k] - centers[k + 1])` for each written `p`, which lies within `radius + 0.5`
 * of `centers[k]` before `clampPointToSize` moves it onto the raster. Both centres are in the
 * box, so the unclamped read is inside `[floor(min) - ceil(radius), ceil(max) + ceil(radius)]`,
 * and clamping is monotone, so the clamped read is inside the same bounds clamped the same way.
 *
 * NON-FINITE CENTRES. `brushDabCenters` passes a non-finite input point through as a centre. A
 * centre with a `NaN` coordinate neither writes (its span has `NaN` bounds, so no loop runs)
 * nor reads (its displaced coordinate is `NaN`, which `readRgba` answers with transparent and
 * `blendPixel` ignores), so it is skipped here. An infinite centre is kept: it writes nothing,
 * but as the SOURCE of a dab it displaces the read to infinity, which `clampPointToSize` lands
 * on the raster edge, and the infinite bound clamps to that same edge.
 */
const smudgeRegionForCenters = (centers: Point[], radius: number, raster: Size): SmudgeRegion | null => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const center of centers) {
    if (Number.isNaN(center.x) || Number.isNaN(center.y)) continue;
    minX = Math.min(minX, center.x);
    minY = Math.min(minY, center.y);
    maxX = Math.max(maxX, center.x);
    maxY = Math.max(maxY, center.y);
  }
  // No usable centre: `minX` is still `Infinity`, and no dab can touch a pixel.
  if (minX > maxX || minY > maxY) return null;

  const margin = Math.ceil(radius) + SMUDGE_REGION_SLACK;
  const clampX = (value: number) => Math.min(raster.width - 1, Math.max(0, value));
  const clampY = (value: number) => Math.min(raster.height - 1, Math.max(0, value));
  const left = clampX(Math.floor(minX) - margin);
  const top = clampY(Math.floor(minY) - margin);
  const right = clampX(Math.ceil(maxX) + margin);
  const bottom = clampY(Math.ceil(maxY) + margin);

  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
};

/**
 * Smudge a whole stroke onto a copy of the source raster.
 *
 * WHY THIS CANNOT BE THE RESAMPLER'S ROW-AT-A-TIME SHAPE.
 * `resampleThroughHomographyRowByRow()` streams
 * because its output row `n` is a function of source row `n` and nothing else — the strip is
 * allocated once and every pixel of it is final the moment it is written. A smudge dab has no
 * such locality. Dab `k` reads the source texel behind each of its own pixels, so the pixels
 * it writes span the disc around `centers[k]` while the texels it reads span the disc around
 * `centers[k-1]`: output row `n` is written by every dab whose disc reaches row `n`, and
 * each of those dabs reads rows up to a full tip diameter away. A dab near the end of a
 * stroke therefore reads source rows that earlier dabs' output rows are also reading, and
 * there is no order over rows that keeps a one-row buffer correct. Row-at-a-time here would
 * not be a bounded-memory optimization, it would be wrong.
 *
 * So the buffers are two copies of the stroke's working region (`smudgeRegionForCenters`): the
 * source, because it is the immutable operand every dab reads, and a copy of it to write into,
 * because the output is a read-modify-write (`blendPixel` composites over what is already there,
 * and a smudge accumulates along the stroke). Nothing outside that region is read or written, so
 * neither buffer needs the rest of the raster, and pixels outside it never pass through a
 * read-back at all.
 *
 * Every coordinate stays in RASTER space and only the buffer offset is shifted by the region
 * origin. That keeps the floating-point arithmetic of every weight and every displaced read the
 * same as a whole-raster pass, which is what makes the bounded pass byte-identical to it.
 *
 * `origin` is where the raster's pixel (0, 0) sits on the canvas: (0, 0) for a whole layer, the
 * window's corner for `smudgeOntoContext` callers that confine the stroke to part of one.
 */
const smudgeStroke = (
  ctx: OffscreenCanvasRenderingContext2D,
  size: Size,
  points: Point[],
  settings: BrushTipSettings,
  origin: Point
): void => {
  if (points.length === 0 || !(settings.opacity > 0) || settings.size <= 0) return;

  // The document size reduced to whole-pixel extents. Flooring is not cosmetic here: it is
  // what makes `clampPointToSize` below hand `readRgba` an INTEGER bound, and a fractional
  // bound clamps a rounded coordinate straight back to a fraction — which `readRgba` answers
  // with transparent rather than a neighbour, so every dab along such a stroke would read a
  // hole and erase instead of smearing.
  const raster: Size = { width: extent(size.width), height: extent(size.height) };
  if (raster.width === 0 || raster.height === 0) return;

  // A single-point stroke is a click, and a click still picks colour up and puts it down.
  // `brushDabCenters` emits that one centre, and a dab with both ends on the same centre
  // reads each covered texel from itself — which is the identity, because a smudge tool
  // that had something to say about a click would be sampling a different brush than the
  // one the drag uses. The pair is emitted rather than skipped so the click costs one dab
  // of the same work a drag does, and not zero.
  const centers = brushDabCenters(points, settings.size, settings.spacing);
  const region = smudgeRegionForCenters(centers, settings.size / 2, raster);
  if (!region) return;

  const image = ctx.getImageData(origin.x + region.x, origin.y + region.y, region.width, region.height);
  // A read-back that does not honour the requested rectangle cannot be addressed or written back as it.
  if (image.width !== region.width || image.height !== region.height) return;
  // The source is a COPY, because it is the immutable operand every dab reads and the buffer
  // that comes back from `getImageData` is the one the dabs write into.
  const buffers: SmudgeBuffers = { source: new Uint8ClampedArray(image.data), output: image.data, region };

  for (let i = 0; i + 1 < centers.length; i++) {
    smudgeDab(buffers, raster, centers[i], centers[i + 1], settings);
  }
  if (centers.length === 1) {
    smudgeDab(buffers, raster, centers[0], centers[0], settings);
  }

  ctx.putImageData(image, origin.x + region.x, origin.y + region.y);
};

/**
 * Smudge the pixels already on `ctx`, in place, confined to the `size` rectangle at `origin`
 * (whole canvas pixels). `args.points` are relative to that rectangle, and a dab hanging over its
 * edge samples the nearest texel INSIDE it, exactly as at a layer's own edge.
 *
 * On a reduced canvas with no read-back there is no raster to drag pixels through, and what is
 * already drawn is the honest answer rather than a throw (the readback-capability guard in `gradient`).
 */
export const smudgeOntoContext = (
  ctx: OffscreenCanvasRenderingContext2D,
  size: Size,
  { size: tipSize, hardness, strength, points }: SmudgeToolArgs,
  origin: Point = { x: 0, y: 0 }
): void => {
  if (typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function') return;

  const settings = clampBrushTipSettings({
    size: tipSize,
    hardness,
    opacity: toTipOpacity(strength),
    spacing: SMUDGE_SPACING_PERCENT,
  });

  smudgeStroke(ctx, size, points, settings, origin);
};

/**
 * Photoshop's Smudge Tool: the pixels under the brush are dragged along the drag.
 *
 * `Size` is the tip DIAMETER (not a stroke width) and `Hardness` 0-100 is the tip's falloff,
 * both from the shared tip engine — `clampBrushTipSettings`, `brushDabCenters` and
 * `tipAlphaAt` — so the Smudge's soft edge is the same soft edge the Brush, Eraser, Dodge,
 * Burn and Clone Stamp stamp, and a change to that curve reaches all of them at once. This
 * file contributes the drag, not the tip.
 *
 * `strength` is mapped onto the engine's `opacity` inside `toTipOpacity`, because the args
 * speak Photoshop's Smudge vocabulary and the engine speaks the Brush panel's, and the two
 * name the same per-dab coverage.
 *
 * The returned canvas is always FULL DOCUMENT SIZE and always freshly allocated, even for an
 * empty path. `tempUpdateLayer()` assigns the result straight to
 * `layer.tmpCanvas`, so handing back the source bitmap instead would leave the layer's
 * `tmpCanvas` holding the very object it already had, and the preview would show no edit at
 * all.
 */
export const smudge =
  ({ bitmap, size }: ProcessorToolParams) =>
  (args: SmudgeToolArgs): ToolResult => {
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      smudgeOntoContext(ctx, size, args);
      return [canvas];
    } catch (error) {
      retireCanvas(canvas);
      throw error;
    }
  };
