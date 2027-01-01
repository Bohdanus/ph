import { brushDabCenters, tipAlphaAt, type BrushTipSettings } from './brush-engine.ts';
import { forEachPixelInRect } from './pixels.ts';
import type { Point, Pos, Size } from '../contexts/general-types.ts';
import { rectangleSelectionRegion } from './selection-coverage.ts';
import { MAX_RASTER_SELECTION_PIXELS, readRasterSelectionMask } from './selection-mask.ts';
import {
  createSelectionAlphaMask,
  createSelectionRegionMask,
  rasterSelectionRegionBounds,
  type SelectionProcessorSnapshot,
} from './selection.ts';

/**
 * The per-pixel coverage field of a brush STROKE: a `Float32Array` of the size's pixel
 * count where every entry is the tip's 0-1 falloff at that pixel, and `null` when the
 * stroke lands nowhere.
 *
 * It exists here rather than inside the tool that first needed it because two tools now
 * want the same field and neither of them wants the other's arithmetic. `dodgeBurn.ts`
 * carried it privately, and the Sponge wants the identical field to scale chroma with,
 * so the shape moved out rather than being written twice.
 *
 * The Dodge, Burn and Sponge now hold the same weights for the dabs' own rectangle only
 * (`buildRegionalStrokeCoverage`); the whole-raster field here is what the Blur and Sharpen
 * strokes use.
 *
 * **The field is GEOMETRY, not paint.** It is the answer to "how strongly does the tip
 * touch this pixel", which is a question about the tip and the path alone. It carries no
 * colour and no mode, so a tool whose effect is a per-pixel AMOUNT (the Dodge and Burn
 * scale channels, the Sponge scales chroma) consumes it directly instead of compositing
 * something over the destination first. Compositing a colour would also premultiply by
 * the destination's alpha and make the answer depend on the layer's transparency rather
 * than on the tonal band or the mode the user picked.
 *
 * **Dabs are UNIONED, not summed.** Overlapping dabs take the larger coverage rather than
 * adding. Summing would make the amount a function of how many dabs happened to land on a
 * pixel, which is a function of the pointer's own sample rate — the same defect
 * `brushDabCenters` exists to rule out for the dab SPACING. Unioning also makes a commit
 * idempotent under the registry's replay, because a sum would compound every time the
 * same args were rendered again.
 *
 * Only the two geometric halves of the shared engine are used: `brushDabCenters` for the
 * centres along the path and `tipAlphaAt` for the falloff, which is that module's single
 * definition of a soft edge and is deliberately not re-derived here.
 *
 * **PRECONDITION: `size` must already be integral.** `new Float32Array(width * height)`
 * throws a `RangeError` on a fractional product, and this function only guards `=== 0`, so it
 * is not total over `Size`. That is a contract rather than a hole: a caller reduces to
 * integers before asking. Flooring here instead would have meant the returned field's length
 * no longer matched the extent the caller walks it with.
 */
export const buildStrokeCoverage = (size: Size, points: Point[], settings: BrushTipSettings): Float32Array | null => {
  const centers = brushDabCenters(points, settings.size, settings.spacing);
  if (centers.length === 0 || size.width === 0 || size.height === 0) return null;

  const coverage = new Float32Array(size.width * size.height);
  return unionDabs(size, centers, settings, wholeRaster(size), coverage) ? coverage : null;
};

/** The rectangle of a whole raster. Read field by field: a `Size` may carry an origin, or compute its extents. */
const wholeRaster = (size: Size): Pos => ({ x: 0, y: 0, width: size.width, height: size.height });

/** The square of pixels one dab can touch. */
const dabRect = (center: Point, radius: number): Parameters<typeof forEachPixelInRect>[1] => ({
  left: center.x - radius,
  top: center.y - radius,
  right: center.x + radius,
  bottom: center.y + radius,
});

/**
 * Union every dab's tip falloff into `coverage`, which holds the rectangle `window` of the raster row by row and must
 * contain every pixel the dabs can touch. Answers whether any pixel was covered.
 */
const unionDabs = (
  size: Size,
  centers: readonly Point[],
  settings: BrushTipSettings,
  window: Pos,
  coverage: Float32Array
): boolean => {
  const radius = settings.size / 2;
  let touched = false;

  for (const center of centers) {
    forEachPixelInRect(size, dabRect(center, radius), (x, y) => {
      const distanceY = y - center.y;
      const distance = Math.sqrt((x - center.x) * (x - center.x) + distanceY * distanceY);
      const weight = tipAlphaAt(distance, radius, settings.hardness);
      if (!(weight > 0)) return;

      const index = (y - window.y) * window.width + (x - window.x);
      if (weight > coverage[index]) coverage[index] = weight;
      touched = true;
    });
  }

  return touched;
};

/** A stroke's coverage over the rectangle `bounds` of the raster, row by row. It covers nothing outside them. */
export type RegionalStrokeCoverage = { coverage: Float32Array; bounds: Pos };

/** The rectangle of the pixels the dabs can touch, clipped as `forEachPixelInRect` clips each, or `null` when empty. */
const dabBounds = (size: Size, centers: readonly Point[], radius: number): Pos | null => {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;

  for (const center of centers) {
    const rect = dabRect(center, radius);
    const x0 = Math.max(0, Math.ceil(Math.min(rect.left, rect.right)));
    const x1 = Math.min(Math.floor(size.width) - 1, Math.floor(Math.max(rect.left, rect.right)));
    const y0 = Math.max(0, Math.ceil(Math.min(rect.top, rect.bottom)));
    const y1 = Math.min(Math.floor(size.height) - 1, Math.floor(Math.max(rect.top, rect.bottom)));
    // A dab off the raster, or one with a coordinate that is not a number, visits no pixel.
    if (!(x0 <= x1 && y0 <= y1)) continue;
    left = Math.min(left, x0);
    top = Math.min(top, y0);
    right = Math.max(right, x1);
    bottom = Math.max(bottom, y1);
  }

  return right < left ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
};

/**
 * `buildStrokeCoverage` without the rest of the raster: the same weights, held for the dabs' own rectangle only, so a
 * short stroke on a large layer allocates what it covers. The Dodge, Burn and Sponge use it (PEWORK-2102).
 */
export const buildRegionalStrokeCoverage = (
  size: Size,
  points: Point[],
  settings: BrushTipSettings
): RegionalStrokeCoverage | null => {
  const centers = brushDabCenters(points, settings.size, settings.spacing);
  const bounds = dabBounds(size, centers, settings.size / 2);
  if (!bounds) return null;

  const coverage = new Float32Array(bounds.width * bounds.height);
  return unionDabs(size, centers, settings, bounds, coverage) ? { coverage, bounds } : null;
};

/** The selection's 0-255 coverage over `bounds`; it selects nothing outside them. */
type SelectionWindow = { alpha: Uint8Array; bounds: Pos };

/**
 * Whether the regional mask of a packed selection can stand for the whole one without being refused. A raster within the
 * selection pixel limit always can. Over it, what the selection reaches must be within the limit, on whole-pixel sides,
 * under a feather the distance transform reads as a distance, and with the snapshot complete: the two masks do not read
 * a missing `antiAlias` or `points` alike (PEWORK-2109). Nothing is allocated to answer.
 */
const regionWithinLimit = (
  { points, antiAlias, featherRadius }: SelectionProcessorSnapshot,
  mask: NonNullable<SelectionProcessorSnapshot['rasterMask']>,
  size: Size
): boolean => {
  if (size.width * size.height <= MAX_RASTER_SELECTION_PIXELS) return true;
  if (!Number.isInteger(size.width) || !Number.isInteger(size.height)) return false;
  if (!Array.isArray(points) || typeof antiAlias !== 'boolean') return false;
  if (featherRadius < 0 || featherRadius >= 1_000_000) return false;
  const reach = rasterSelectionRegionBounds(mask, featherRadius, size);
  return !reach || reach.width * reach.height <= MAX_RASTER_SELECTION_PIXELS;
};

/**
 * The selection's coverage over no more of the raster than it can reach, where that is known to equal the whole-raster
 * mask: a readable packed selection, whose pixels and feather halo have computable bounds, or one rectangle on whole
 * pixels. Anything else, and one that reaches more than the selection pixel limit (which the regional mask refuses), is
 * answered over the whole raster.
 */
const selectionWindow = (size: Size, selection: SelectionProcessorSnapshot): SelectionWindow => {
  const { rasterMask, featherRadius } = selection;
  const nothing = { alpha: new Uint8Array(0), bounds: { x: 0, y: 0, width: 0, height: 0 } };
  if (
    rasterMask &&
    [rasterMask.x, rasterMask.y, featherRadius].every(Number.isFinite) &&
    readRasterSelectionMask({ width: rasterMask.width, height: rasterMask.height, data: rasterMask.data }) &&
    regionWithinLimit(selection, rasterMask, size)
  ) {
    return createSelectionRegionMask(selection, size) ?? nothing;
  }

  // The ordinary marquee (PEWORK-2116), taken only from a complete snapshot over a raster of whole pixels.
  if (
    Array.isArray(selection.points) &&
    typeof selection.antiAlias === 'boolean' &&
    Number.isFinite(featherRadius) &&
    Number.isInteger(size.width) &&
    Number.isInteger(size.height)
  ) {
    const rectangle = rectangleSelectionRegion(selection, size);
    if (rectangle !== undefined) return rectangle ?? nothing;
  }

  return { alpha: createSelectionAlphaMask(selection, size, selection), bounds: { x: 0, y: 0, ...size } };
};

/**
 * Scale a stroke's coverage field by the selection's own 0-255 coverage, in place, so a
 * pixel outside the selection gets 0 and a feathered edge pixel gets the tip's weight times
 * the edge's. With its regional form below, this is the ONE place a coverage-driven tool meets
 * the selection: the tool's per-pixel amount is linear in the coverage it reads, so multiplying
 * here applies the mask exactly once, and the Eraser's per-pixel blend against the selection
 * mask is the reference for that arithmetic.
 *
 * Returns `null` when nothing is left to paint — no stroke, or a stroke the selection fully
 * excludes — which the callers already treat as "hand back the source untouched".
 */
export const clipCoverageToSelection = (
  coverage: Float32Array | null,
  size: Size,
  selection: SelectionProcessorSnapshot | undefined
): Float32Array | null => {
  if (!coverage || !selection) return coverage;

  return multiplyBySelection(coverage, wholeRaster(size), size, selection) ? coverage : null;
};

/** `clipCoverageToSelection` for a regional field, in place. */
export const clipRegionalCoverageToSelection = (
  stroke: RegionalStrokeCoverage | null,
  size: Size,
  selection: SelectionProcessorSnapshot | undefined
): RegionalStrokeCoverage | null => {
  if (!stroke || !selection) return stroke;

  return multiplyBySelection(stroke.coverage, stroke.bounds, size, selection) ? stroke : null;
};

/** Scale the field holding the rectangle `held` by the selection's coverage. Answers whether anything is left. */
const multiplyBySelection = (
  coverage: Float32Array,
  held: Pos,
  size: Size,
  selection: SelectionProcessorSnapshot
): boolean => {
  const { alpha, bounds } = selectionWindow(size, selection);
  let touched = false;
  for (let index = 0; index < coverage.length; index++) {
    if (!(coverage[index] > 0)) continue;
    const column = held.x + (index % held.width) - bounds.x;
    const row = held.y + Math.floor(index / held.width) - bounds.y;
    const inside = column >= 0 && row >= 0 && column < bounds.width && row < bounds.height;
    const clipped = coverage[index] * (inside ? alpha[row * bounds.width + column] / 255 : 0);
    coverage[index] = clipped;
    if (clipped > 0) touched = true;
  }

  return touched;
};

/**
 * Hand over a regional stroke one row at a time: that row's pixels of `data` and its weights, both views, with the size
 * of the one-row raster they make. The per-pixel tonal routines run on them as they would on the whole raster.
 */
export const forEachStrokeRow = (
  data: Uint8ClampedArray,
  size: Size,
  { coverage, bounds }: RegionalStrokeCoverage,
  visit: (pixels: Uint8ClampedArray, weights: Float32Array, row: Size) => void
): void => {
  const row = { width: bounds.width, height: 1 };
  for (let y = 0; y < bounds.height; y++) {
    const start = ((bounds.y + y) * size.width + bounds.x) * 4;
    visit(
      data.subarray(start, start + bounds.width * 4),
      coverage.subarray(y * bounds.width, (y + 1) * bounds.width),
      row
    );
  }
};
