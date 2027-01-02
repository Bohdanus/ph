import { retireCanvas } from '../contexts/retire-canvas.ts';
import type { Point, Pos, Size } from '../contexts/general-types.ts';
import type { ProcessorToolParams, ToolResult } from './toolProcessors.ts';
import { blendPixel, forEachPixelInSize, fromHex, type Rgba } from '../util/pixels.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from '../util/selection-mask.ts';
import { completeRectangleRegion } from '../util/selection-coverage.ts';
import {
  createSelectionAlphaMask,
  createSelectionRegionMask,
  type SelectionProcessorSnapshot,
} from '../util/selection.ts';

export type GradientType = 'linear' | 'radial' | 'angle' | 'reflected' | 'diamond';

export type GradientToolArgs = {
  type: GradientType;
  from: Point;
  to: Point;
  colorA: string;
  colorB: string;
  alpha: number;
  /** Swaps the two colours. Present only when on, so args recorded without it keep their shape. */
  reverse?: true;
  /**
   * The committed selection the drag started under, in this raster's local space. Absent
   * means no selection, and the gradient fills the whole layer.
   */
  selection?: SelectionProcessorSnapshot;
  toolName: 'gradient';
};

/** `{ size }` reduced to the integer extents a pixel buffer can hold, matching `pixels.ts`. */
const rasterSize = (size: { width: number; height: number }): { width: number; height: number } => ({
  width: Number.isFinite(size.width) ? Math.max(0, Math.floor(size.width)) : 0,
  height: Number.isFinite(size.height) ? Math.max(0, Math.floor(size.height)) : 0,
});

/**
 * `fromHex` throws on anything that is not `#rgb`/`#rrggbb`, which is the right contract for
 * a literal and the wrong one for a tool argument: an unparseable stop must leave the layer
 * untouched rather than abort the fill from inside a pointer handler, where
 * `tempUpdateLayer`'s catch would turn it into a click that appears to do nothing.
 */
const readStop = (color: string): Rgba | null => {
  try {
    return fromHex(color);
  } catch {
    return null;
  }
};

/**
 * One stop sampled at `t` in [0, 1], un-premultiplied, written into `into`. The endpoints are exact. The walk reuses one
 * sample: a new object per pixel was measurably slower on large rasters.
 */
const sampleStop = (a: Rgba, b: Rgba, t: number, into: Rgba): Rgba => {
  into.r = a.r + (b.r - a.r) * t;
  into.g = a.g + (b.g - a.g) * t;
  into.b = a.b + (b.b - a.b) * t;
  return into;
};

/**
 * A gradient's axis, in the form every shape is measured against. `lengthSquared` is the
 * denominator of the projected shapes; `radius` is the radial falloff distance. Both are zero
 * for a zero-length drag, which is the degenerate case `isDegenerate` exists to catch —
 * dividing by either would put a `NaN` or an `Infinity` into every channel of every pixel.
 */
type GradientAxis = {
  dx: number;
  dy: number;
  lengthSquared: number;
  radius: number;
};

const readAxis = (from: Point, to: Point): GradientAxis | null => {
  if (!Number.isFinite(from.x) || !Number.isFinite(from.y)) return null;
  if (!Number.isFinite(to.x) || !Number.isFinite(to.y)) return null;

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSquared = dx * dx + dy * dy;
  // Non-finite covers a coordinate pair whose difference overflows to Infinity as well as a
  // NaN, and both make the projection below meaningless.
  if (!Number.isFinite(lengthSquared) || lengthSquared === 0) return null;

  return { dx, dy, lengthSquared, radius: Math.sqrt(lengthSquared) };
};

/**
 * The gradient's own zero-length falloff. `floodFill`'s `null` covers the analogous bucket
 * case, but a bucket that matched nothing is a normal outcome while a zero-length gradient is
 * not, so the tool area is the place that decides not to commit one — this is the
 * processor-level backstop for a replayed or otherwise-constructed one.
 */
const isDegenerate = (from: Point, to: Point): boolean => {
  const axis = readAxis(from, to);
  return axis === null;
};

/**
 * The angle gradient's position: the turns swept counterclockwise on screen (y down) from the
 * drag direction to the pixel, in [0, 1]. `along` and `across` are the dot and cross products of
 * the pixel's offset with the drag.
 *
 * The first branch holds the start ray at the first colour. It covers the start point itself,
 * which has no direction (`atan2(0, -0)` answers half a turn), and a pixel on the ray that
 * rounding puts a hair behind it, which would otherwise wrap round to the second colour.
 */
const sweptTurns = (along: number, across: number): number => {
  if (Math.abs(across) <= along * 1e-9) return 0;
  const angle = Math.atan2(across, along);
  return (angle < 0 ? angle + 2 * Math.PI : angle) / (2 * Math.PI);
};

/** Where the pixel at offset `(px, py)` from `from` falls between the two stops, unclamped. */
const readShape = (type: GradientType, { dx, dy, lengthSquared, radius }: GradientAxis) => {
  switch (type) {
    case 'radial':
      return (px: number, py: number) => Math.sqrt(px * px + py * py) / radius;
    case 'angle':
      return (px: number, py: number) => sweptTurns(px * dx + py * dy, px * dy - py * dx);
    case 'reflected':
      return (px: number, py: number) => Math.abs(px * dx + py * dy) / lengthSquared;
    case 'diamond':
      return (px: number, py: number) => (Math.abs(px * dx + py * dy) + Math.abs(px * dy - py * dx)) / lengthSquared;
    default:
      return (px: number, py: number) => (px * dx + py * dy) / lengthSquared;
  }
};

/** The distance transform's own "no seed" value: from this radius up, a feather reaches past any halo. */
const FEATHER_LIMIT = 1_000_000;

/**
 * Whether `createSelectionRegionMask` gives exactly the whole-raster mask's coverage: a readable packed mask on whole
 * pixels whose padded region is within the helper's limit. Fractional origins and malformed or incomplete snapshots (old
 * history) keep the whole-raster path, as does every outline but one rectangle on whole pixels.
 *
 * Not `regionalSelectionMask`, which accepts fractional origins and snapshots without `points` or flags; this path
 * keeps the whole-raster mask for those.
 */
const qualifiesForRegion = (selection: SelectionProcessorSnapshot, { width, height }: Size): boolean => {
  const { points, rasterMask, featherRadius, antiAlias } = selection;
  if (!rasterMask || !Array.isArray(points) || typeof antiAlias !== 'boolean') return false;
  if (!Number.isFinite(featherRadius) || featherRadius < 0 || featherRadius >= FEATHER_LIMIT) return false;
  if (!Number.isSafeInteger(rasterMask.x) || !Number.isSafeInteger(rasterMask.y)) return false;
  const { width: maskWidth, height: maskHeight, data } = rasterMask;
  if (!readRasterSelectionMask({ width: maskWidth, height: maskHeight, data })) return false;
  const halo = 2 * Math.ceil(featherRadius);
  return Math.min(width, maskWidth + halo) * Math.min(height, maskHeight + halo) <= MAX_RASTER_SELECTION_PIXELS;
};

/** The selection's coverage, and the part of the raster that `alpha` describes row by row. */
const readCoverage = (selection: SelectionProcessorSnapshot, size: Size): { alpha: Uint8Array; bounds: Pos } => {
  const region = qualifiesForRegion(selection, size)
    ? createSelectionRegionMask(selection, size)
    : completeRectangleRegion(selection, size);
  if (region === undefined) {
    return { alpha: createSelectionAlphaMask(selection, size, selection), bounds: { x: 0, y: 0, ...size } };
  }
  return region ?? { alpha: new Uint8Array(0), bounds: { x: 0, y: 0, width: 0, height: 0 } };
};

/**
 * Photoshop's Gradient Tool, rasterized in the pixel buffer rather than through
 * `createLinearGradient` / `createRadialGradient`.
 *
 * The choice is testability, and it is not a close one. This repo's canvas context is a mock
 * in every test environment, and `src/test/setup.ts:148-149` stubs both gradient factories to
 * return a bare `{ addColorStop: vi.fn() }` that never rasterizes anything — so a
 * canvas-gradient implementation would paint a uniform mock colour and every assertion about
 * where colourA ends and colourB begins would be asserting nothing. Doing the arithmetic
 * against the `Uint8ClampedArray` the processor already owns puts the result where jsdom can
 * read it back byte for byte, which is why the endpoints, the midpoint and the radial radius
 * are pinned as exact numbers in `src/tools/__tests__/gradient.test.ts`.
 *
 * It is also the same arithmetic the canvas would do, stated explicitly rather than delegated:
 *
 * - LINEAR projects the pixel onto the `from`->`to` axis and clamps to the ends, so the pixel
 *   AT `from` is `t = 0` and the pixel at `to` is `t = 1`, and everything before or after the
 *   axis holds its nearest end colour rather than fading to transparent — which is Photoshop's
 *   "clamp to the ends" behaviour and the reason a short drag fills the whole layer.
 * - RADIAL falls off with Euclidean distance from `from` against the drag's own length as the
 *   radius, so `from` is the centre and the circle through `to` is the second stop. Past that
 *   circle it holds the second colour.
 * - ANGLE sweeps counterclockwise around `from`, starting in the drag direction. The hard edge
 *   along that ray, where the second colour meets the first, is the shape's own.
 * - REFLECTED is the linear ramp mirrored to both sides of `from`.
 * - DIAMOND is centred on `from` with `to` on one outer corner: the distance along the drag plus
 *   the distance across it, clamped beyond the corners.
 *
 * `reverse` swaps the two stops and changes nothing else.
 *
 * `alpha` is applied through `blendPixel` as the source's effective alpha, so it is the
 * Photoshop opacity of the whole gradient rather than a third stop.
 */
export const gradient =
  ({ bitmap, size }: ProcessorToolParams) =>
  ({ type, from, to, colorA, colorB, alpha, reverse, selection }: GradientToolArgs): ToolResult => {
    const { width, height } = rasterSize(size);
    const canvas = new OffscreenCanvas(size.width, size.height);
    try {
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);

      if (isDegenerate(from, to)) return [canvas];

      const axis = readAxis(from, to)!;
      const a = readStop(reverse ? colorB : colorA);
      const b = readStop(reverse ? colorA : colorB);
      if (!a || !b) return [canvas];

      // The reduced-canvas guard production already uses elsewhere (`src/test/setup.ts:191`
      // documents why the global context has no read-back): with no buffer to walk, there is
      // nothing to rasterize into.
      if (typeof ctx.getImageData !== 'function' || typeof ctx.putImageData !== 'function') return [canvas];

      const imageData = ctx.getImageData(0, 0, width, height);
      const positionOf = readShape(type, axis);
      // The selection scales the gradient's opacity per pixel, once, the way the Eraser scales its
      // erase: 0 outside leaves the source byte for byte, a feathered edge gets a partial fill.
      // Only the walk and the mask are regional. The raster is still read and written whole, because a smaller
      // read-back could change the bytes of partly transparent pixels.
      const coverage = selection ? readCoverage(selection, { width, height }) : null;
      const bounds = coverage?.bounds ?? { x: 0, y: 0, width, height };

      // `blendPixel` reads it before returning and keeps no reference.
      const sample: Rgba = { r: 0, g: 0, b: 0, a: 255 };

      forEachPixelInSize(bounds, (column, row) => {
        const selectionCoverage = coverage ? (coverage.alpha[row * bounds.width + column] ?? 0) / 255 : 1;
        if (!(selectionCoverage > 0)) return;

        const x = bounds.x + column;
        const y = bounds.y + row;
        const projected = positionOf(x - from.x, y - from.y);

        // Clamp rather than skip: a projection below 0 or above 1 is a defined position on the
        // axis (behind `from`, past `to`), and Photoshop holds the nearest end colour there.
        // Written so that the NaN of an astronomically distant drag (-Infinity + Infinity) takes the
        // first colour instead of being painted as black.
        const t = projected > 0 ? (projected < 1 ? projected : 1) : 0;
        blendPixel(imageData.data, (y * width + x) * 4, sampleStop(a, b, t, sample), alpha * selectionCoverage);
      });

      ctx.putImageData(imageData, 0, 0);

      return [canvas];
    } catch (error) {
      retireCanvas(canvas);
      throw error;
    }
  };
