/**
 * Exact conversion between the two Liquify displacement representations (PEWORK-219).
 *
 * - `SparseDisplacementField` (`liquify-tiled-field.ts`, used by the `liquify-brush.ts` engine):
 *   unbounded 256 x 256 Float32 tiles, lattice coordinates (continuous `x = i` is pixel `i`).
 * - `LiquifyField` (`liquify-field.ts`, the PEWORK-188 contract prototype): one dense Float32 array
 *   over the canvas, pixel-centre coordinates (continuous `x = i + 0.5` is pixel `i`).
 *
 * Both store the same quantity per pixel: the backward offset `source - destination` in pixels, so
 * per-pixel values copy unchanged and only continuous positions shift by half a pixel
 * (`dense = sparse + 0.5`). The two modules are kept, not merged: the sparse field and brush are the
 * bounded-memory editing engine, and the dense module is the reference for rendering
 * (`warpWithField`), composition, inversion and fold-over analysis. This adapter lets the reference
 * consume what the brush produced. See docs/LIQUIFY-FIELD.md section 1.4.
 */
import { createLiquifyField, type LiquifyField } from './liquify-field';
import { LIQUIFY_TILE_SIZE, SparseDisplacementField } from './liquify-tiled-field';

/** Continuous lattice position (sparse convention) to the dense pixel-centre convention. */
export function latticeToPixelCentre(value: number): number {
  return value + 0.5;
}

/** Continuous dense pixel-centre position to the sparse lattice convention. */
export function pixelCentreToLattice(value: number): number {
  return value - 0.5;
}

/**
 * Dense copy of `sparse` over `[0, width) x [0, height)`. Values are copied bit for bit and the
 * result's `dirty` rectangle is the exact bounding box of its non-zero entries (null when none).
 * Throws `RangeError` when `sparse` holds a non-zero site outside the canvas, because the dense
 * field cannot represent it and dropping it silently would change the image; the brush never writes
 * there when given `bounds`. Size limits are those of `createLiquifyField`; `maxPixels` can lower them. Both
 * checks run before the dense array is allocated.
 */
export function denseFieldFromSparse(
  sparse: SparseDisplacementField,
  width: number,
  height: number,
  maxPixels?: number
): LiquifyField {
  let x0 = width;
  let y0 = height;
  let x1 = 0;
  let y1 = 0;
  const visit = (each: (x: number, y: number, ux: number, uy: number) => void): void => {
    for (const { tileX, tileY } of sparse.tileCoordinates()) {
      const originX = tileX * LIQUIFY_TILE_SIZE;
      const originY = tileY * LIQUIFY_TILE_SIZE;
      const tile = sparse.readWindow(originX, originY, LIQUIFY_TILE_SIZE, LIQUIFY_TILE_SIZE);
      for (let ly = 0; ly < LIQUIFY_TILE_SIZE; ly++) {
        for (let lx = 0; lx < LIQUIFY_TILE_SIZE; lx++) {
          const source = (ly * LIQUIFY_TILE_SIZE + lx) * 2;
          const ux = tile[source]!;
          const uy = tile[source + 1]!;
          if (ux !== 0 || uy !== 0) each(originX + lx, originY + ly, ux, uy);
        }
      }
    }
  };
  // Check every site first: the dense array can be 128 MiB and must not be allocated for a field that is refused.
  visit((x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) {
      throw new RangeError(`liquify: sparse displacement at (${x}, ${y}) lies outside the ${width}x${height} canvas`);
    }
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x + 1 > x1) x1 = x + 1;
    if (y + 1 > y1) y1 = y + 1;
  });
  const dense = createLiquifyField(width, height, maxPixels);
  visit((x, y, ux, uy) => {
    const target = (y * width + x) * 2;
    dense.data[target] = ux;
    dense.data[target + 1] = uy;
  });
  dense.dirty = x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
  return dense;
}

/**
 * Sparse copy of `dense`. Only entries inside `dense.dirty` are read, per the dense contract that
 * everything outside it is zero; zero entries allocate no tile. Values are copied bit for bit.
 */
export function sparseFieldFromDense(dense: LiquifyField): SparseDisplacementField {
  const sparse = new SparseDisplacementField();
  const rect = dense.dirty;
  if (!rect) return sparse;
  const { width, data } = dense;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const i = (y * width + x) * 2;
      const ux = data[i]!;
      const uy = data[i + 1]!;
      if (ux !== 0 || uy !== 0) sparse.set(x, y, ux, uy);
    }
  }
  return sparse;
}
