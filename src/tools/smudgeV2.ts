/**
 * Smudge version 2: the carried-pickup renderer wired as the Smudge tool, plus the version switch
 * that keeps every recorded version-1 stroke on its original renderer.
 *
 * WHY A SECOND RENDERER AND NOT A FIX TO THE FIRST. Version 1 (`smudge` in `./smudge.ts`) reads
 * every dab from the stroke-start raster one dab step behind, so each dab stamps a crisp copy of
 * the disc a quarter-diameter back: a drag leaves repeated hard-edged islands, not a streak
 * (user acceptance test of 10 Dec 2026, PEMSG-828). Changing it in place would change how every
 * saved document replays, so the renderer is chosen by `args.algorithm`, which the GESTURE stamps
 * (`SmudgeToolArea`) and history stores; an absent field is version 1 forever.
 *
 * Version 2 is the engine in `src/util/smudge-engine.ts` (PEWORK-80): a brush-local pickup that
 * travels with the brush, retention normalised by travelled distance so dab spacing does not change
 * the trail, deposit in linear-light premultiplied RGBA so transparent texels add no dark fringe.
 *
 * Two things are new here.
 *
 * STRENGTH IS A HALF-LIFE, NOT A PER-DAB FACTOR. The engine's `strength` is the retention over a
 * reference travel of 5% of the diameter. Mapping the 0-100% slider onto it linearly makes the
 * bottom three quarters of the slider useless (50% would halve the carried colour every 5% of a
 * diameter, which is no smear at all). `smudgeRetentionForStrength` maps the slider to a half-life
 * instead, and 100% is Photoshop's "infinite": the colour picked up at the start is pushed the whole
 * length of the drag.
 *
 * THE LAYER CAN GROW. A layer smaller than the document used to clip the stroke at its own edge,
 * so dragging texture off a small layer's edge into transparent document space lost it. With the
 * layer's document bounds and the document size recorded in the args, the stroke runs over the
 * document area it reaches, treating pixels outside the layer as transparent (never as clamped
 * copies of the edge), and the layer grows to the union of its old bounds and the outside pixels
 * the stroke actually left non-transparent: not to the stroke envelope, not to the canvas.
 * Untouched pixels keep their bytes and their document position, so growing left or up moves the
 * layer origin and nothing else. `preserveAlpha` can never grow it (outside alpha stays 0).
 */

import type { Point, Pos, Size } from '../contexts/general-types.ts';
import { retireScratch } from '../contexts/retire-scratch.ts';
import { clampBrushTipSettings } from '../util/brush-engine.ts';
import { emitResumableStrokeDabs } from '../util/smudge-spline.ts';
import { smudge, smudgeOntoContext, type SmudgeToolArgs } from './smudge.ts';
import {
  SAMPLING_MARGIN_PAD,
  SMUDGE_PICKUP_MAX_REGION_PIXELS,
  SMUDGE_PICKUP_SPACING,
  applySmudgePickupToRegion,
  type PixelRect,
  type SmudgePickupPlan,
} from './smudgePickup.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import { DocumentSampleMissingError, requiresDocumentSample, type DocumentSample } from './documentSample.ts';

export const SMUDGE_ALGORITHM_LEGACY = 1;
export const SMUDGE_ALGORITHM_PICKUP = 2;

/** A private canvas the stroke needs could not be used, or an earlier one could not be given back. No pixels result. */
export class SmudgeSurfaceError extends Error {
  constructor(reason: string) {
    super(`smudge: ${reason}`);
    this.name = 'SmudgeSurfaceError';
  }
}

/** Private canvases whose reset did not take. Nothing further is allocated until each is confirmed given back. */
const unsettled = new Set<{ width: number; height: number }>();

const giveBack = (canvas: { width: number; height: number }): boolean => {
  const settled = retireScratch(canvas);
  if (settled) unsettled.delete(canvas);
  else unsettled.add(canvas);
  return settled;
};

/** The set above outlives a test's page; a test that resets one resets both. */
export const resetSmudgeSurfacesForTests = () => unsettled.clear();

const requireSettled = () => {
  for (const canvas of unsettled) giveBack(canvas);
  if (unsettled.size > 0) throw new SmudgeSurfaceError('an earlier private canvas has not been given back');
};

/**
 * The slider value as a half-life of the carried colour, in reference travels (5% of the
 * diameter each): `H(u) = 10 * u^2 / (1.025 - u)` for `u = strength / 100`.
 *
 * 25% is under one reference travel (a short nudge), 50% about 4.8 (a quarter diameter), 85% about
 * 41 (two diameters), 99% about 280 (fourteen diameters). The curve is the half-life mapping of the
 * Smudge brief supplied on 10 Dec 2026; the property it is chosen for is that every part of the
 * slider changes the stroke visibly, which a linear per-travel retention does not.
 */
export const smudgeHalfLifeTravels = (strengthPercent: number): number => {
  const u = Number.isFinite(strengthPercent) ? Math.min(100, Math.max(0, strengthPercent)) / 100 : 0;
  return (10 * u * u) / (1 - u + 0.025);
};

/**
 * Engine retention (per reference travel) and the infinite-carry flag for a slider value.
 * 0% is the identity (retention 0, and the planner treats it as no stroke). 100% is infinite carry.
 */
export const smudgeRetentionForStrength = (strengthPercent: number): { retention: number; infinite: boolean } => {
  const percent = Number.isFinite(strengthPercent) ? Math.min(100, Math.max(0, strengthPercent)) : 0;
  if (percent >= 100) return { retention: 1, infinite: true };
  if (percent <= 0) return { retention: 0, infinite: false };
  const halfLife = smudgeHalfLifeTravels(percent);
  return { retention: Math.pow(0.5, 1 / Math.max(halfLife, 0.01)), infinite: false };
};

/** `Size` reduced to the integer extents a pixel buffer can address. */
const extent = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

type IntRect = { left: number; top: number; right: number; bottom: number };

/**
 * The layer-local pixel window the stroke may write. Raster pixel `i` covers document
 * `[x + i, x + i + 1)`, and it is inside the frame `[fx, fx + fw)` when that span INTERSECTS it: a
 * pixel the frame edge cuts is still partly visible, so a fractional origin must not make the
 * visible edge unpaintable. For integer geometry this is the same set as "fully inside".
 *
 * - A stroke recorded with `clipToDocument` (every new stroke) may write the document frame and
 *   nothing else: layer pixels outside the canvas stay exactly as they were. A crop keeps those
 *   pixels as hidden layer data (`docs/CROP-UX.md`), and a stroke the user cannot see landing must
 *   not change what Reveal All or a later frame expansion would show. No Adobe page states the
 *   painting rule outright; it follows from Adobe documenting the outside area as retained, and a
 *   painting tool's effect being limited to the canvas the user paints on.
 * - A version-2 stroke recorded before that field keeps its original window, the layer AND the
 *   document frame, so it replays byte for byte.
 * - Without usable geometry the stroke is clipped to the layer, as version 1 always was.
 *
 * Growth needs the recorded bounds to describe THIS raster: an integer origin offset is not
 * required, but the bounds' size must equal the raster's. When it does not (fractional bounds
 * staged onto a whole-pixel raster), an unclipped record is clipped to the layer as before, and a
 * clipped one to the layer AND the canvas, mapped through the actual scale. The clipped window
 * can be empty (a layer wholly off the canvas): `right < left` or `bottom < top`.
 */
export const smudgeWriteWindow = (args: SmudgeToolArgs, width: number, height: number): IntRect => {
  const layer: IntRect = { left: 0, top: 0, right: width - 1, bottom: height - 1 };
  const bounds = args.layerBounds;
  const frame = args.documentBounds;
  if (!bounds || !frame) return layer;
  const values = [bounds.x, bounds.y, bounds.width, bounds.height, frame.x, frame.y, frame.width, frame.height];
  if (!values.every(Number.isFinite)) return layer;
  const identityScale = Math.abs(bounds.width - width) <= 1e-6 && Math.abs(bounds.height - height) <= 1e-6;
  if (!identityScale) {
    if (args.clipToDocument !== true || !(bounds.width > 0) || !(bounds.height > 0)) return layer;
    // Fractional bounds whose raster is a pixel larger or smaller: no growth (the mapping is not
    // the identity), but the canvas still clips. Pixel `i` covers `x + i * scale` onward.
    const scaleX = bounds.width / width;
    const scaleY = bounds.height / height;
    return {
      left: Math.max(layer.left, Math.floor((frame.x - bounds.x) / scaleX)),
      top: Math.max(layer.top, Math.floor((frame.y - bounds.y) / scaleY)),
      right: Math.min(layer.right, Math.ceil((frame.x + frame.width - bounds.x) / scaleX) - 1),
      bottom: Math.min(layer.bottom, Math.ceil((frame.y + frame.height - bounds.y) / scaleY) - 1),
    };
  }

  const document: IntRect = {
    left: Math.floor(frame.x - bounds.x),
    top: Math.floor(frame.y - bounds.y),
    right: Math.ceil(frame.x + frame.width - bounds.x) - 1,
    bottom: Math.ceil(frame.y + frame.height - bounds.y) - 1,
  };
  if (args.clipToDocument === true) return document;
  return {
    left: Math.min(layer.left, document.left),
    top: Math.min(layer.top, document.top),
    right: Math.max(layer.right, document.right),
    bottom: Math.max(layer.bottom, document.bottom),
  };
};

/**
 * The over-budget fallback for a stroke recorded with `clipToDocument`. The version-1 renderer
 * writes anywhere on the layer, so it is confined to the part of the layer inside the canvas, as if
 * that part were the whole layer: pixels outside the canvas are neither written nor picked up, and
 * keep their bytes, as they do on the version-2 path. The version-1 renderer never grows a layer,
 * so that part is the layer clipped to the window. It runs in place on the one output canvas.
 */
export const smudgeLegacyClipped = (
  { bitmap, size }: ProcessorToolParams,
  args: SmudgeToolArgs,
  window: IntRect
): ToolResult => {
  const width = extent(size.width);
  const height = extent(size.height);
  const left = Math.max(0, window.left);
  const top = Math.max(0, window.top);
  const right = Math.min(width - 1, window.right);
  const bottom = Math.min(height - 1, window.bottom);
  const output = canvasWith(width, height, bitmap as CanvasImageSource, 0, 0);
  if (!output) throw new Error('smudge: no 2D context for the clipped fallback');
  if (right < left || bottom < top) return [output.canvas];

  try {
    const points = args.points.map((point) => ({ ...point, x: point.x - left, y: point.y - top }));
    smudgeOntoContext(
      output.ctx,
      { width: right - left + 1, height: bottom - top + 1 },
      { ...args, points },
      { x: left, y: top }
    );
    return [output.canvas];
  } catch (error) {
    giveBack(output.canvas);
    throw error;
  }
};

/** Plan a version-2 stroke in layer-local pixels, or `null` for the identity. */
export const planSmudgeV2 = (args: SmudgeToolArgs, width: number, height: number): SmudgePickupPlan | null => {
  if (width === 0 || height === 0 || !Array.isArray(args.points) || args.points.length === 0) return null;
  const { retention } = smudgeRetentionForStrength(args.strength);
  if (!(retention > 0)) return null;

  const tip = clampBrushTipSettings({ size: args.size, hardness: args.hardness });
  const { dabs, stableCount } = emitResumableStrokeDabs(args.points, {
    diameter: tip.size,
    spacing: SMUDGE_PICKUP_SPACING,
  });
  if (dabs.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const dab of dabs) {
    minX = Math.min(minX, dab.x);
    minY = Math.min(minY, dab.y);
    maxX = Math.max(maxX, dab.x);
    maxY = Math.max(maxY, dab.y);
  }

  const window = smudgeWriteWindow(args, width, height);
  const margin = Math.ceil(tip.size / 2) + SAMPLING_MARGIN_PAD;
  const left = Math.max(window.left, Math.floor(minX) - margin);
  const top = Math.max(window.top, Math.floor(minY) - margin);
  const right = Math.min(window.right, Math.ceil(maxX) + margin);
  const bottom = Math.min(window.bottom, Math.ceil(maxY) + margin);
  if (right < left || bottom < top) return null;

  return {
    dabs,
    stableDabCount: stableCount,
    region: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
    diameter: tip.size,
    hardness: tip.hardness,
    strength: retention,
    flow: 1,
    textureRadius: 0,
    textureAmount: 1,
  };
};

/**
 * The bounding box, in layer-local pixels, of the region pixels OUTSIDE the layer that the stroke
 * left with non-zero alpha. `null` when the stroke stayed inside (or left only transparency outside).
 */
export const smudgeGrowth = (
  pixels: Uint8ClampedArray,
  region: PixelRect,
  width: number,
  height: number
): IntRect | null => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (let row = 0; row < region.height; row++) {
    const y = region.y + row;
    const rowInside = y >= 0 && y < height;
    for (let column = 0; column < region.width; column++) {
      const x = region.x + column;
      if (rowInside && x >= 0 && x < width) continue;
      if (pixels[(row * region.width + column) * 4 + 3] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }

  return right < left ? null : { left, top, right, bottom };
};

/**
 * Whether a planned working region lies wholly outside the layer rectangle `[0, width) x [0, height)`, in the
 * same layer-local frame the plan uses. Half-open on both sides, so a region that merely touches the layer's edge
 * (its last column at `-1`, or its first at `width`) is outside, and one that shares even a single pixel is not.
 * The region already contains the dab radius and the sampling pad, so nothing the pickup reads lies beyond it.
 */
export const smudgeRegionOutsideLayer = (region: PixelRect, width: number, height: number): boolean =>
  region.x + region.width <= 0 || region.x >= width || region.y + region.height <= 0 || region.y >= height;

/** A fresh canvas holding `bitmap` at `offset`, or `null` without a usable 2D context. */
const canvasWith = (width: number, height: number, bitmap: CanvasImageSource, x: number, y: number) => {
  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      giveBack(canvas);
      return null;
    }
    ctx.drawImage(bitmap, x, y);
    return { canvas, ctx };
  } catch (error) {
    giveBack(canvas);
    throw error;
  }
};

/**
 * Sample All Layers: the composite's pixels under `region`, as sRGB8 RGBA bytes the region's size.
 * Layer pixel `i` covers document `layerBounds.x + i` (the identity scale the gesture records), so
 * region pixel `(0, 0)` reads composite pixel `(layerBounds.x + region.x - sample.x, ...)`. Region
 * pixels outside the composite (outside the document) read as transparent. Nearest-pixel copy: a
 * fractional layer origin must not blur what is picked up.
 */
export const sampleRegionFromComposite = (
  sample: DocumentSample,
  layerBounds: Point,
  region: PixelRect
): Uint8ClampedArray | null => {
  requireSettled();
  const canvas = new OffscreenCanvas(region.width, region.height);
  let read: Uint8ClampedArray | null = null;
  try {
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.getImageData === 'function') {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(
        sample.bitmap as CanvasImageSource,
        sample.x - (layerBounds.x + region.x),
        sample.y - (layerBounds.y + region.y)
      );
      const image = ctx.getImageData(0, 0, region.width, region.height);
      if (image.width === region.width && image.height === region.height) read = image.data;
    }
  } catch (error) {
    // The read's own failure is the one to report; a reset that does not take stays owed.
    giveBack(canvas);
    throw error;
  }
  // ImageData owns the returned bytes, so the surface has no further reader. While it is still held, nothing is built on
  // the bytes.
  if (!giveBack(canvas)) throw new SmudgeSurfaceError('the sampling canvas has not been given back');
  return read;
};

const LAYER_ORIGIN: Point = { x: 0, y: 0 };

/**
 * The recorded bounds, put where THIS replay holds the layer and as large as it is there.
 *
 * The record describes the layer the stroke saw. An earlier entry that grew, cut or resized it and is now switched
 * off leaves a layer of another extent, and the stroke's layer-local points travel with the layer onto it. Keeping the
 * recorded extent would make the write window map pixels through the ratio of two unrelated sizes (see
 * `smudgeWriteWindow`), so hidden pixels could be written and the layer could not grow (PEWORK-1575). The extent is
 * the staged one in document space: fractional bounds stay fractional, and the pixel grid is never read for it. The size
 * is only taken when `staged` is given, which the caller does for a stroke stamped `clipToDocument` alone.
 */
const rebasedLayerBounds = (bounds: Pos, origin: Point, staged: Size | undefined): Pos => ({
  ...bounds,
  x: origin.x,
  y: origin.y,
  ...(staged ? { width: staged.width, height: staged.height } : {}),
});

/**
 * The version-2 processor. Returns a fresh canvas the size of the (possibly grown) layer, and a
 * position patch in DOCUMENT coordinates when the layer grew. The patch is absolute, which is what
 * the preview, history replay and durable materialization all merge over the staged bounds.
 *
 * The canvas clip, the composite pickup and the growth all belong to `layerOrigin`, where the layer sits now. A
 * replay whose earlier entries were switched off can hold it somewhere else than the recorded `layerBounds` say.
 * The points are layer-local, so they travel with the layer. The record itself is never changed.
 */
export const smudgeV2 =
  ({ bitmap, size, documentSample, smudgePreview, layerOrigin, layerExtent }: ProcessorToolParams) =>
  (record: SmudgeToolArgs): ToolResult => {
    const args =
      record.layerBounds && layerOrigin
        ? {
            ...record,
            // Only a stroke stamped `clipToDocument` takes the staged size. An older record replays on the size it
            // recorded, as `smudgeWriteWindow` documents; it still follows the origin.
            layerBounds: rebasedLayerBounds(
              record.layerBounds,
              layerOrigin,
              record.clipToDocument === true ? layerExtent : undefined
            ),
          }
        : record;
    const width = extent(size.width);
    const height = extent(size.height);
    // Fail closed rather than silently sampling one layer: a Sample All Layers stroke replayed
    // without its composite would render different pixels from the ones the user saw.
    const sampleAllLayers = requiresDocumentSample(args);
    if (sampleAllLayers && (!documentSample || !args.layerBounds)) throw new DocumentSampleMissingError('smudge');
    const plan = planSmudgeV2(args, width, height);
    requireSettled();
    // Decided before any allocation, like the pickup processor: a stroke whose working region would
    // not fit the engine's memory budget is rendered by the version-1 renderer rather than risk the tab.
    // That renderer reads the active layer only, so such a stroke ignores Sample All Layers (a
    // region over 24M pixels; recorded as a known gap in `focus.notes.md`).
    if (plan && plan.region.width * plan.region.height > SMUDGE_PICKUP_MAX_REGION_PIXELS) {
      return args.clipToDocument === true
        ? smudgeLegacyClipped({ bitmap, size }, args, smudgeWriteWindow(args, width, height))
        : smudge({ bitmap, size })(args);
    }

    const source = bitmap as CanvasImageSource;
    // A copy the caller may keep. Without a context it would be blank, which is a different picture, not an unchanged one.
    const identity = (): ToolResult => {
      requireSettled();
      const copy = canvasWith(width, height, source, 0, 0);
      if (!copy) throw new SmudgeSurfaceError('no 2D context for an unchanged copy');
      return [copy.canvas];
    };
    if (!plan) return identity();

    // A region wholly outside the layer reads only transparent pixels. With no foreground drop (Finger Painting) and
    // no composite pickup (Sample All Layers) there is no colour to carry, so every output byte equals the layer and
    // no growth is possible: answer with the identity BEFORE building a canvas that spans the layer and the region
    // (a 32x32 layer and a far dab on a 6000x4000 document otherwise costs a 23.7-million-pixel canvas for 2,025
    // pixels of work). Anything uncertain, including any overlap at all, keeps the full path below.
    if (!sampleAllLayers && args.fingerPainting !== true && smudgeRegionOutsideLayer(plan.region, width, height)) {
      return identity();
    }

    // Work on a canvas covering the layer AND the region, so region pixels outside the layer read as
    // transparent and every write has somewhere to land.
    const { region } = plan;
    const workLeft = Math.min(0, region.x);
    const workTop = Math.min(0, region.y);
    const workRight = Math.max(width - 1, region.x + region.width - 1);
    const workBottom = Math.max(height - 1, region.y + region.height - 1);
    const work = canvasWith(workRight - workLeft + 1, workBottom - workTop + 1, source, -workLeft, -workTop);
    // The stroke is planned and overlaps the layer, so from here a surface that cannot be used is a refusal. Answering
    // the layer unchanged would record a stroke that was never rendered.
    if (!work) throw new SmudgeSurfaceError('no 2D context for the work canvas');
    let output: OffscreenCanvas | undefined;
    let returned: OffscreenCanvas | undefined;
    try {
      if (typeof work.ctx.getImageData !== 'function') throw new SmudgeSurfaceError('the work canvas cannot be read');
      if (typeof work.ctx.putImageData !== 'function')
        throw new SmudgeSurfaceError('the work canvas cannot be written');

      const image = work.ctx.getImageData(region.x - workLeft, region.y - workTop, region.width, region.height);
      if (image.width !== region.width || image.height !== region.height) {
        throw new SmudgeSurfaceError('the work canvas was read back at the wrong size');
      }

      const { infinite } = smudgeRetentionForStrength(args.strength);
      const engineArgs = { ...args, infiniteCarry: infinite, preserveTexture: false };
      const renderInFull = () => {
        let pickupPixels: Uint8ClampedArray | undefined;
        if (sampleAllLayers && documentSample && args.layerBounds) {
          const sampled = sampleRegionFromComposite(documentSample, args.layerBounds, region);
          if (!sampled) throw new DocumentSampleMissingError('smudge');
          pickupPixels = sampled;
        }
        return applySmudgePickupToRegion(image.data, plan, engineArgs, pickupPixels);
      };

      // A live preview may continue from its session instead: same bytes, only the changed end of the stroke run.
      // Not under a composite at a fractional offset, whose nearest-pixel copy could round by the rectangle read.
      const compositeAligned =
        !sampleAllLayers ||
        (Number.isInteger(documentSample!.x - args.layerBounds!.x) &&
          Number.isInteger(documentSample!.y - args.layerBounds!.y));
      const resumed =
        smudgePreview && compositeAligned
          ? smudgePreview.render({
              pixels: image.data,
              plan,
              args: engineArgs,
              size: { width, height },
              window: smudgeWriteWindow(args, width, height),
              readLayer: (rect) => sampleRegionFromComposite({ bitmap, x: 0, y: 0 }, LAYER_ORIGIN, rect),
              ...(sampleAllLayers
                ? {
                    sample: {
                      source: documentSample!,
                      read: (rect: PixelRect) => sampleRegionFromComposite(documentSample!, args.layerBounds!, rect),
                    },
                  }
                : {}),
            })
          : 'unsupported';
      // The session answers a failed read by asking for a full render. A canvas that was not given back refuses instead.
      requireSettled();
      const dirty = resumed === 'unsupported' ? renderInFull() : resumed.dirty;
      if (!dirty) return identity();
      work.ctx.putImageData(image, region.x - workLeft, region.y - workTop);

      const growth = smudgeGrowth(image.data, region, width, height);
      const finalLeft = growth ? Math.min(0, growth.left) : 0;
      const finalTop = growth ? Math.min(0, growth.top) : 0;
      const finalRight = growth ? Math.max(width - 1, growth.right) : width - 1;
      const finalBottom = growth ? Math.max(height - 1, growth.bottom) : height - 1;
      const finalWidth = finalRight - finalLeft + 1;
      const finalHeight = finalBottom - finalTop + 1;

      const sameAsWork =
        finalLeft === workLeft && finalTop === workTop && finalRight === workRight && finalBottom === workBottom;
      output = sameAsWork
        ? work.canvas
        : canvasWith(finalWidth, finalHeight, work.canvas, workLeft - finalLeft, workTop - finalTop)?.canvas;
      if (!output) throw new SmudgeSurfaceError('no 2D context for the output canvas');

      const grew = finalLeft !== 0 || finalTop !== 0 || finalWidth !== width || finalHeight !== height;
      if (!grew || !args.layerBounds) {
        returned = output;
        return [output];
      }

      const patch: Pos = {
        x: args.layerBounds.x + finalLeft,
        y: args.layerBounds.y + finalTop,
        width: finalWidth,
        height: finalHeight,
      };
      returned = output;
      return [output, patch];
    } finally {
      if (output && output !== work.canvas && output !== returned) giveBack(output);
      if (work.canvas !== returned) giveBack(work.canvas);
    }
  };

/**
 * The Smudge tool's registered processor: the recorded `algorithm` picks the renderer. Absent (every
 * stroke recorded before version 2) or 1 is the original renderer; 2 is the carried pickup.
 */
export const smudgeTool =
  (params: ProcessorToolParams) =>
  (args: SmudgeToolArgs): ToolResult =>
    args.algorithm === SMUDGE_ALGORITHM_PICKUP ? smudgeV2(params)(args) : smudge(params)(args);
