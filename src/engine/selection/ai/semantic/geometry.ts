/**
 * PEWORK-158 (ADR 0010): the analysed region, EXIF orientation and the pinned bilinear sampling convention.
 *
 * The predictor always sees an UPRIGHT raster with a known transform: the document's stored pixels are cropped to the
 * analysis rectangle, then reoriented by the EXIF orientation (1..8). The inverse mapping takes every stored crop
 * pixel back to the predictor map by the exact inverse transform, then samples the map at the pixel's centre.
 *
 * Bilinear convention (pinned, align-corners = false, half-pixel centres): destination index `d` of a `dstSize` axis
 * samples source coordinate `s = (d + 0.5) * srcSize / dstSize - 0.5`, clamped to `[0, srcSize - 1]`; the two taps are
 * `floor(s)` and `min(floor(s) + 1, srcSize - 1)` with weights `1 - f` and `f`, `f = s - floor(s)`. This equals
 * PyTorch `interpolate(mode='bilinear', align_corners=False)` without antialiasing. Arithmetic is float64.
 *
 * EXIF orientation, as `upright(x, y) = stored(...)` for a stored crop of `w x h` (5..8 swap the axes):
 *   1 stored(x, y)              2 stored(w-1-x, y)         3 stored(w-1-x, h-1-y)      4 stored(x, h-1-y)
 *   5 stored(y, x)              6 stored(y, h-1-x)         7 stored(w-1-y, h-1-x)      8 stored(w-1-y, x)
 */
import { isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import { readOnce, typedArrayKind, typedArrayLengthOf } from './foreground.ts';
import { accept, refuse, type DocumentRect, type RgbaRaster, type SemanticResult } from './types.ts';

export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** The region the predictor saw: a crop of the stored document pixels plus the orientation that makes it upright. */
export type AnalysisRegion = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  orientation: ExifOrientation;
}>;

const isOrientation = (v: unknown): v is ExifOrientation =>
  v === 1 || v === 2 || v === 3 || v === 4 || v === 5 || v === 6 || v === 7 || v === 8;

/** Validate a document rectangle (positive integer size within the raster selection budget). Never throws. */
export function validateDocumentRect(input: unknown): SemanticResult<DocumentRect> {
  const read = readOnce(input, ['width', 'height']);
  if (!read) return refuse('malformed', 'document-rect');
  const { width, height } = read;
  if (typeof width !== 'number' || typeof height !== 'number') return refuse('malformed', 'document-rect');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return refuse('malformed', 'document-rect');
  }
  if (!isRasterSelectionSizeWithinBudget(width, height)) return refuse('too-large', 'document-rect');
  return accept(Object.freeze({ width, height }));
}

/**
 * Validate an analysis region against the document: integer crop fully inside the document, orientation 1..8.
 * `undefined` means the whole document, orientation 1. Never throws.
 */
export function validateAnalysisRegion(input: unknown, doc: DocumentRect): SemanticResult<AnalysisRegion> {
  if (input === undefined) {
    return accept(Object.freeze({ x: 0, y: 0, width: doc.width, height: doc.height, orientation: 1 as const }));
  }
  const read = readOnce(input, ['x', 'y', 'width', 'height', 'orientation']);
  if (!read) return refuse('malformed', 'analysis-region');
  const { x, y, width, height, orientation } = read;
  const ints = [x, y, width, height];
  if (!ints.every((v) => typeof v === 'number' && Number.isSafeInteger(v))) {
    return refuse('malformed', 'analysis-region');
  }
  const [cx, cy, cw, ch] = ints as [number, number, number, number];
  if (!isOrientation(orientation)) return refuse('malformed', 'orientation');
  if (cw <= 0 || ch <= 0 || cx < 0 || cy < 0 || cx + cw > doc.width || cy + ch > doc.height) {
    return refuse('size-mismatch', 'analysis-region-outside-document');
  }
  return accept(Object.freeze({ x: cx, y: cy, width: cw, height: ch, orientation }));
}

/** Upright size of a `w x h` stored crop under `orientation`. */
export function uprightSize(w: number, h: number, orientation: ExifOrientation): [number, number] {
  return orientation >= 5 ? [h, w] : [w, h];
}

/** Stored crop pixel (sx, sy) of a `w x h` crop -> its upright pixel. Exact integer bijection. */
export function storedToUpright(
  sx: number,
  sy: number,
  w: number,
  h: number,
  orientation: ExifOrientation
): [number, number] {
  switch (orientation) {
    case 1:
      return [sx, sy];
    case 2:
      return [w - 1 - sx, sy];
    case 3:
      return [w - 1 - sx, h - 1 - sy];
    case 4:
      return [sx, h - 1 - sy];
    case 5:
      return [sy, sx];
    case 6:
      return [h - 1 - sy, sx];
    case 7:
      return [h - 1 - sy, w - 1 - sx];
    case 8:
      return [sy, w - 1 - sx];
  }
}

/** Upright pixel (ux, uy) -> stored crop pixel of a `w x h` stored crop (the table in the module comment). */
export function uprightToStored(
  ux: number,
  uy: number,
  w: number,
  h: number,
  orientation: ExifOrientation
): [number, number] {
  switch (orientation) {
    case 1:
      return [ux, uy];
    case 2:
      return [w - 1 - ux, uy];
    case 3:
      return [w - 1 - ux, h - 1 - uy];
    case 4:
      return [ux, h - 1 - uy];
    case 5:
      return [uy, ux];
    case 6:
      return [uy, h - 1 - ux];
    case 7:
      return [w - 1 - uy, h - 1 - ux];
    case 8:
      return [w - 1 - uy, ux];
  }
}

/** Pinned align-corners-false source coordinate of destination index `d` (see the module comment). */
export function sourceCoordinate(d: number, srcSize: number, dstSize: number): number {
  const s = ((d + 0.5) * srcSize) / dstSize - 0.5;
  return s < 0 ? 0 : s > srcSize - 1 ? srcSize - 1 : s;
}

/** Bilinear sample of a single-channel row-major `w x h` map at the clamped source coordinate (sx, sy). */
export function sampleBilinear(map: ArrayLike<number>, w: number, h: number, sx: number, sy: number): number {
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = sx - x0;
  const fy = sy - y0;
  const top = map[y0 * w + x0]! * (1 - fx) + map[y0 * w + x1]! * fx;
  const bottom = map[y1 * w + x0]! * (1 - fx) + map[y1 * w + x1]! * fx;
  return top * (1 - fy) + bottom * fy;
}

/** Validate a straight RGBA raster (exact length, size cap). Copies once. Never throws. */
export function validateRgbaRaster(input: unknown): SemanticResult<RgbaRaster> {
  const read = readOnce(input, ['width', 'height', 'data']);
  if (!read) return refuse('malformed', 'raster');
  const { width, height, data } = read;
  if (typeof width !== 'number' || typeof height !== 'number') return refuse('malformed', 'raster-dimensions');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return refuse('malformed', 'raster-dimensions');
  }
  if (!isRasterSelectionSizeWithinBudget(width, height)) return refuse('too-large', 'raster');
  const kind = typedArrayKind(data);
  if (kind !== 'Uint8Array' && kind !== 'Uint8ClampedArray') return refuse('malformed', 'raster-data-type');
  if (typedArrayLengthOf(data) !== width * height * 4) return refuse('malformed', 'raster-data-length');
  const copy = new Uint8Array(width * height * 4);
  copy.set(data as Uint8Array);
  return accept(Object.freeze({ width, height, data: copy }));
}

/** Crop the stored document raster to the analysis region and make it upright. `doc` must match `raster`. */
export function orientRaster(raster: RgbaRaster, region: AnalysisRegion): RgbaRaster {
  const { x, y, width: w, height: h, orientation } = region;
  const [uw, uh] = uprightSize(w, h, orientation);
  const out = new Uint8Array(uw * uh * 4);
  for (let uy = 0; uy < uh; uy += 1) {
    for (let ux = 0; ux < uw; ux += 1) {
      const [sx, sy] = uprightToStored(ux, uy, w, h, orientation);
      const from = ((y + sy) * raster.width + (x + sx)) * 4;
      const to = (uy * uw + ux) * 4;
      out[to] = raster.data[from]!;
      out[to + 1] = raster.data[from + 1]!;
      out[to + 2] = raster.data[from + 2]!;
      out[to + 3] = raster.data[from + 3]!;
    }
  }
  return Object.freeze({ width: uw, height: uh, data: out });
}
