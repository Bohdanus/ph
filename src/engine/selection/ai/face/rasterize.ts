/**
 * PEWORK-1026: face-oval polygon -> 8-bit coverage mask (ADR 0009, "Rasterization").
 *
 * Coverage is the EXACT area of (polygon intersected with the pixel square), computed analytically: the polygon is
 * clipped to the document rect, then each row accumulates signed trapezoid areas of the edges that cross it (the
 * accumulation scheme of font-rs, R. Levien 2016, done one row at a time so the workspace is one row), and a prefix
 * sum turns the per-cell deltas into per-pixel coverage. There is no supersampling, so fractional coverage at the
 * edge is preserved exactly up to floating-point rounding; the 8-bit value is round(coverage * 255).
 *
 * Bounds: the output covers only the integer bounds of the clipped polygon, which lie inside the document rect, and
 * the document rect is within MAX_RASTER_SELECTION_PIXELS (checked by the transform), so the mask is too.
 *
 * Transparent areas: with a document alpha plane, a pixel whose alpha is 0 gets coverage 0 (there is no face in a
 * fully transparent pixel). Any non-zero alpha leaves the geometric coverage unchanged: selection coverage is
 * geometry, not opacity, as in every other selection tool.
 */
import type { Point, PositionedRasterSelectionMask } from '../../../../contexts/general-types.ts';
import { encodeRasterSelectionMask, isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import { boundsOf, clipPolygonToRect } from './geometry.ts';
import { APPLY_COVERAGE_THRESHOLD, type CoverageMask } from './types.ts';

/** A document alpha plane (one byte per document pixel, row-major), or null for an opaque document. */
export type DocumentAlpha = Readonly<{ width: number; height: number; data: Uint8Array }> | null;

type Edge = { ax: number; ay: number; bx: number; by: number; dir: 1 | -1 };

/** Add the signed area of one segment piece inside a single row to the row's delta buffer (font-rs cell scheme). */
function deposit(acc: Float64Array, x: number, xnext: number, d: number): void {
  const lo = Math.min(x, xnext);
  const hi = Math.max(x, xnext);
  const loFloor = Math.floor(lo);
  const hiCeil = Math.ceil(hi);
  if (hiCeil <= loFloor + 1) {
    const xmf = 0.5 * (x + xnext) - loFloor;
    acc[loFloor]! += d - d * xmf;
    acc[loFloor + 1]! += d * xmf;
    return;
  }
  const s = 1 / (hi - lo);
  const x0f = lo - loFloor;
  const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
  const x1f = hi - hiCeil + 1;
  const am = 0.5 * s * x1f * x1f;
  acc[loFloor]! += d * a0;
  if (hiCeil === loFloor + 2) {
    acc[loFloor + 1]! += d * (1 - a0 - am);
  } else {
    const a1 = s * (1.5 - x0f);
    acc[loFloor + 1]! += d * (a1 - a0);
    for (let xi = loFloor + 2; xi < hiCeil - 1; xi += 1) acc[xi]! += d * s;
    const a2 = a1 + (hiCeil - loFloor - 3) * s;
    acc[hiCeil - 1]! += d * (1 - a2 - am);
  }
  acc[hiCeil]! += d * am;
}

type CoverageBounds = Readonly<{ x: number; y: number; width: number; height: number }>;
type PreparedCoverage = Readonly<{ bounds: CoverageBounds; edges: readonly Edge[] }>;

/**
 * Clip a polygon to [0, W] x [0, H] and collect its non-horizontal edges in local (bounds-relative) coordinates.
 * Null when the clipped polygon covers no pixel, a point is not finite, or the document is over budget.
 */
function prepareCoverage(
  polygon: readonly Point[],
  documentWidth: number,
  documentHeight: number
): PreparedCoverage | null {
  if (
    !isRasterSelectionSizeWithinBudget(documentWidth, documentHeight) ||
    documentWidth === 0 ||
    documentHeight === 0
  ) {
    return null;
  }
  for (const point of polygon) if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const clipped = clipPolygonToRect(polygon, 0, 0, documentWidth, documentHeight);
  if (clipped.length < 3) return null;
  const extent = boundsOf(clipped);
  const x0 = Math.max(0, Math.floor(extent.x));
  const y0 = Math.max(0, Math.floor(extent.y));
  const x1 = Math.min(documentWidth, Math.ceil(extent.x + extent.width));
  const y1 = Math.min(documentHeight, Math.ceil(extent.y + extent.height));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width <= 0 || height <= 0) return null;

  const edges: Edge[] = [];
  for (let i = 0; i < clipped.length; i += 1) {
    const p = clipped[i]!;
    const q = clipped[(i + 1) % clipped.length]!;
    const px = Math.min(width, Math.max(0, p.x - x0));
    const py = Math.min(height, Math.max(0, p.y - y0));
    const qx = Math.min(width, Math.max(0, q.x - x0));
    const qy = Math.min(height, Math.max(0, q.y - y0));
    if (py === qy) continue; // horizontal edges enclose no area in a row sweep
    edges.push(py < qy ? { ax: px, ay: py, bx: qx, by: qy, dir: 1 } : { ax: qx, ay: qy, bx: px, by: py, dir: -1 });
  }
  return { bounds: Object.freeze({ x: x0, y: y0, width, height }), edges };
}

/** Visit the exact coverage of every row of the prepared bounds; `row` is reused between calls. */
function sweepCoverage({ bounds, edges }: PreparedCoverage, visit: (localY: number, row: Float64Array) => void): void {
  const { width, height } = bounds;
  const acc = new Float64Array(width + 2);
  const row = new Float64Array(width);
  for (let localY = 0; localY < height; localY += 1) {
    acc.fill(0);
    for (const edge of edges) {
      if (edge.by <= localY || edge.ay >= localY + 1) continue;
      const top = Math.max(localY, edge.ay);
      const bottom = Math.min(localY + 1, edge.by);
      const dy = bottom - top;
      if (dy <= 0) continue;
      const dxdy = (edge.bx - edge.ax) / (edge.by - edge.ay);
      const xt = Math.min(width, Math.max(0, edge.ax + (top - edge.ay) * dxdy));
      const xb = Math.min(width, Math.max(0, edge.ax + (bottom - edge.ay) * dxdy));
      deposit(acc, xt, xb, dy * edge.dir);
    }
    let sum = 0;
    for (let x = 0; x < width; x += 1) {
      sum += acc[x]!;
      row[x] = Math.min(1, Math.abs(sum));
    }
    visit(localY, row);
  }
}

/** Float coverage over the polygon's integer bounds (for the oracle tests and a future soft-mask consumer). */
export function polygonCoverageFloat(
  polygon: readonly Point[],
  documentWidth: number,
  documentHeight: number
): Readonly<{ x: number; y: number; width: number; height: number; coverage: Float64Array }> | null {
  const prepared = prepareCoverage(polygon, documentWidth, documentHeight);
  if (!prepared) return null;
  const { bounds } = prepared;
  const coverage = new Float64Array(bounds.width * bounds.height);
  sweepCoverage(prepared, (localY, row) => coverage.set(row, localY * bounds.width));
  return { ...bounds, coverage };
}

/** Quantize a coverage fraction to 8 bits. */
export const quantizeCoverage = (fraction: number): number => Math.round(Math.min(1, Math.max(0, fraction)) * 255);

/**
 * Rasterize a document-space polygon to an 8-bit coverage mask, applying the transparent-area rule. Returns null when
 * no pixel has non-zero coverage, or when `alpha` does not match the document size.
 */
export function rasterizeCoverage(
  polygon: readonly Point[],
  documentWidth: number,
  documentHeight: number,
  alpha: DocumentAlpha
): CoverageMask | null {
  if (alpha && (alpha.width !== documentWidth || alpha.height !== documentHeight)) return null;
  if (alpha && alpha.data.length !== documentWidth * documentHeight) return null;
  const prepared = prepareCoverage(polygon, documentWidth, documentHeight);
  if (!prepared) return null;
  const { bounds } = prepared;
  const coverage = new Uint8Array(bounds.width * bounds.height);
  let any = false;
  sweepCoverage(prepared, (localY, row) => {
    const offset = localY * bounds.width;
    const alphaRow = (bounds.y + localY) * documentWidth + bounds.x;
    for (let x = 0; x < bounds.width; x += 1) {
      const value = alpha && alpha.data[alphaRow + x] === 0 ? 0 : quantizeCoverage(row[x]!);
      coverage[offset + x] = value;
      if (value !== 0) any = true;
    }
  });
  return any ? Object.freeze({ ...bounds, coverage }) : null;
}

/**
 * The documented Apply threshold: coverage >= APPLY_COVERAGE_THRESHOLD (128 of 255) joins the binary selection.
 * Returns the existing persisted selection type, cropped to the selected pixels, or null when nothing reaches it.
 */
export function thresholdCoverage(mask: CoverageMask): PositionedRasterSelectionMask | null {
  const { width, height, coverage } = mask;
  const binary = new Uint8Array(width * height);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (coverage[y * width + x]! >= APPLY_COVERAGE_THRESHOLD) {
        binary[y * width + x] = 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const encoded = encodeRasterSelectionMask(binary, width, height, {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  });
  if (!encoded) return null;
  return Object.freeze({ ...encoded, x: mask.x + minX, y: mask.y + minY });
}
