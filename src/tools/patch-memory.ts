import type { Pos, Size } from '../contexts/general-types.ts';
import {
  checkedAdd,
  checkedBytes,
  checkedMul,
  rgba8Bytes,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';

/**
 * Conservative peak of the rectangular Patch processor's explicit allocations.
 * Canvas backing, ImageData and the source copy coexist with the Poisson arrays.
 * This is an allocation estimate, not a browser or GPU memory measurement.
 */
export function patchWorkingBytes(size: Size, rect: Pos, stagingBytes = 0, previousPreviewBytes = 0): number {
  const raster = rgba8Bytes(size.width, size.height);
  const rounded = [rect.x, rect.y, rect.width, rect.height].map(Math.round);
  if (!rounded.every(Number.isSafeInteger)) throw new RangeError('Invalid Patch rectangle');
  const [x, y, w, h] = rounded;
  let solver = 0;
  if (rect.width > 0 && rect.height > 0) {
    const right = checkedAdd(x, Math.max(1, w) - 1);
    const bottom = checkedAdd(y, Math.max(1, h) - 1);
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const endX = Math.min(size.width - 1, right);
    const endY = Math.min(size.height - 1, bottom);
    const count = checkedMul(Math.max(0, endX - left + 1), Math.max(0, endY - top + 1));
    // The solver expands the span by one pixel, then pads its arrays by another.
    const boxWidth = Math.max(0, Math.min(size.width - 1, endX + 1) - Math.max(0, left - 1) + 1);
    const boxHeight = Math.max(0, Math.min(size.height - 1, endY + 1) - Math.max(0, top - 1) + 1);
    if (boxWidth && boxHeight) {
      const box = checkedMul(boxWidth, boxHeight);
      const padded = checkedMul(checkedAdd(boxWidth, 2), checkedAdd(boxHeight, 2));
      // inside/index/degree, three RHS channels, members and five CG vectors, correction.
      solver = checkedAdd(checkedAdd(checkedMul(6, padded), checkedMul(68, count)), checkedMul(12, box));
    }
  }
  return checkedAdd(
    checkedAdd(checkedMul(3, raster), solver),
    checkedAdd(checkedBytes(stagingBytes, 'staging bytes'), checkedBytes(previousPreviewBytes, 'preview bytes'))
  );
}
