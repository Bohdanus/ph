/**
 * Mosaic, integer CPU reference (PEWORK-247, FLT-08). Pure util, not wired to any UI.
 *
 * The grid starts at the layer's top-left corner. Every cell of `cellSize` x `cellSize` pixels
 * (partial at the right and bottom edges, which average only the pixels they hold) is filled with
 * one average, computed as Box Blur's (`box-blur.ts`):
 *   n = pixels in the cell, SA = sum of alpha, SC = sum of colour * alpha per channel,
 *   alpha = floor((SA + floor(n / 2)) / n),
 *   colour = floor((SC + floor(SA / 2)) / SA), or each pixel's own colour when SA = 0.
 * Colour is computed even when the output alpha rounds to 0.
 *
 * Optional coverage mask m (0..255 per pixel): out = floor((src * (255 - m) + filtered * m + 127)
 * / 255) on all four channels, so m = 0 is a bit-exact copy. The input is never mutated.
 */

export interface MosaicImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export const MOSAIC_MIN_CELL = 2;
export const MOSAIC_MAX_CELL = 200;

export function mosaic(image: MosaicImage, cellSize: number, mask?: Uint8Array | Uint8ClampedArray): MosaicImage {
  if (!Number.isInteger(cellSize) || cellSize < MOSAIC_MIN_CELL || cellSize > MOSAIC_MAX_CELL) {
    throw new RangeError(`cellSize must be an integer in ${MOSAIC_MIN_CELL}..${MOSAIC_MAX_CELL}`);
  }
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('width and height must be non-negative integers');
  }
  if (data.length !== width * height * 4) throw new RangeError('data length must equal width * height * 4');
  if (mask !== undefined && mask.length !== width * height) {
    throw new RangeError('mask length must equal width * height');
  }

  const out = new Uint8ClampedArray(data.length);
  for (let cy = 0; cy < height; cy += cellSize) {
    const yEnd = Math.min(height, cy + cellSize);
    for (let cx = 0; cx < width; cx += cellSize) {
      const xEnd = Math.min(width, cx + cellSize);
      const n = (yEnd - cy) * (xEnd - cx);
      let sa = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let y = cy; y < yEnd; y++) {
        for (let x = cx; x < xEnd; x++) {
          const i = (y * width + x) * 4;
          const a = data[i + 3];
          sa += a;
          sr += data[i] * a;
          sg += data[i + 1] * a;
          sb += data[i + 2] * a;
        }
      }
      const alpha = Math.floor((sa + Math.floor(n / 2)) / n);
      const half = Math.floor(sa / 2);
      const average = [Math.floor((sr + half) / sa), Math.floor((sg + half) / sa), Math.floor((sb + half) / sa), alpha];
      for (let y = cy; y < yEnd; y++) {
        for (let x = cx; x < xEnd; x++) {
          const p = y * width + x;
          const o = p * 4;
          const m = mask === undefined ? 255 : mask[p];
          for (let c = 0; c < 4; c++) {
            const filtered = c < 3 && sa === 0 ? data[o + c] : average[c];
            out[o + c] = Math.floor((data[o + c] * (255 - m) + filtered * m + 127) / 255);
          }
        }
      }
    }
  }
  return { width, height, data: out };
}
