/**
 * Box blur filter with clamp-to-edge sampling and optional mask blend.
 *
 * Algorithm (separable, O(w*h) per pass):
 *   1. Horizontal sums: for a source row, compute clamped-window sums of alpha (SA_row) and
 *      colour*alpha (SC_row) over width 2r+1, one reusable row of scratch at a time.
 *   2. Vertical totals: keep running per-column sums of those row sums over height 2r+1 (add the
 *      entering row, subtract the leaving row) to get window totals SA, SC. Scratch is three
 *      Float64 rows (96 bytes per column), not one intermediate per source pixel.
 *   3. Output alpha  = floor((SA + floor(n/2)) / n),  n = (2r+1)^2.
 *      Output colour = SA === 0 ? centre colour : floor((SC + floor(SA/2)) / SA).
 *   4. Optional mask m in [0,255]: out = floor((src*(255-m) + filt*m + 127) / 255).
 *
 * Zero-alpha rule: when SA === 0 the original centre colour is kept (even if
 * output alpha rounds to 0). Clamp-to-edge means the sampling window always
 * contains exactly n samples by replicating edge pixels.
 */

export interface BoxBlurImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export const BOX_BLUR_MAX_RADIUS = 100;

export function boxBlur(image: BoxBlurImage, radius: number, mask?: Uint8Array | Uint8ClampedArray): BoxBlurImage {
  if (!Number.isInteger(radius) || radius < 1 || radius > BOX_BLUR_MAX_RADIUS) {
    throw new RangeError('radius must be an integer in 1..100');
  }
  const { width, height, data } = image;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 0 ||
    height < 0 ||
    data.length !== width * height * 4
  ) {
    throw new RangeError('invalid image dimensions or data length');
  }
  if (mask !== undefined) {
    if (!(mask instanceof Uint8Array) && !(mask instanceof Uint8ClampedArray)) {
      throw new RangeError('mask must be Uint8Array or Uint8ClampedArray');
    }
    if (mask.length !== width * height) {
      throw new RangeError('mask length must equal width * height');
    }
  }

  if (width === 0 || height === 0) {
    return { width, height, data: new Uint8ClampedArray(0) };
  }

  const diameter = 2 * radius + 1;
  const windowArea = diameter * diameter;
  const halfWindowArea = Math.floor(windowArea / 2);

  // Bounded scratch: instead of keeping the horizontal sums of every row (32 bytes per source
  // pixel), keep only the vertical window totals for the current output row plus two reusable
  // rows. All three are interleaved (alpha, R, G, B) Float64 rows of `width` entries, so the
  // scratch is 96 * width bytes whatever the height or radius. Every sum is an integer far below
  // 2^53 (at radius 100: alpha <= 10_302_255, colour*alpha <= 2_627_075_025), so adding and
  // subtracting them in any order is exact and the totals equal the full-intermediate algorithm's.
  const columnSums = new Float64Array(width * 4);
  const enteringRow = new Float64Array(width * 4);
  const leavingRow = new Float64Array(width * 4);

  /** Horizontal clamped-window sums of source row `sy` into `out` (4 values per column). */
  const horizontalRowSums = (sy: number, out: Float64Array): void => {
    const rowOffset = sy * width;

    // Window at x = 0, with each distinct clamped column counted once and weighted by how many
    // of the 2r+1 offsets clamp to it: column 0 gets r + 1, column width-1 gets the offsets
    // beyond the right edge, every other column in 1..r exactly once.
    let sumA = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    const lastWindowColumn = radius < width - 1 ? radius : width - 1;
    for (let sx = 0; sx <= lastWindowColumn; sx++) {
      const idx = (rowOffset + sx) * 4;
      const a = data[idx + 3];
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      let weight = 1;
      if (sx === 0) weight += radius;
      if (sx === width - 1) weight += radius - sx;
      sumA += weight * a;
      sumR += weight * r * a;
      sumG += weight * g * a;
      sumB += weight * b * a;
    }
    out[0] = sumA;
    out[1] = sumR;
    out[2] = sumG;
    out[3] = sumB;

    // Slide the window across the row.
    for (let x = 1; x < width; x++) {
      const leaveX = x - radius - 1;
      const enterX = x + radius;

      const leaveSx = leaveX < 0 ? 0 : leaveX >= width ? width - 1 : leaveX;
      const leaveIdx = (rowOffset + leaveSx) * 4;
      const leaveA = data[leaveIdx + 3];
      sumA -= leaveA;
      sumR -= data[leaveIdx] * leaveA;
      sumG -= data[leaveIdx + 1] * leaveA;
      sumB -= data[leaveIdx + 2] * leaveA;

      const enterSx = enterX < 0 ? 0 : enterX >= width ? width - 1 : enterX;
      const enterIdx = (rowOffset + enterSx) * 4;
      const enterA = data[enterIdx + 3];
      sumA += enterA;
      sumR += data[enterIdx] * enterA;
      sumG += data[enterIdx + 1] * enterA;
      sumB += data[enterIdx + 2] * enterA;

      const o = x * 4;
      out[o] = sumA;
      out[o + 1] = sumR;
      out[o + 2] = sumG;
      out[o + 3] = sumB;
    }
  };

  // Window at y = 0: each distinct clamped row 0..min(radius, height - 1) once, weighted by the
  // number of the 2r+1 offsets that clamp to it (row 0 gets r + 1, the last row gets the offsets
  // beyond the bottom edge).
  const lastWindowRow = radius < height - 1 ? radius : height - 1;
  for (let sy = 0; sy <= lastWindowRow; sy++) {
    horizontalRowSums(sy, enteringRow);
    let weight = 1;
    if (sy === 0) weight += radius;
    if (sy === height - 1) weight += radius - sy;
    for (let i = 0; i < width * 4; i++) columnSums[i] += weight * enteringRow[i];
  }

  const outData = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    if (y > 0) {
      // Slide the vertical window: one clamped row enters, one leaves (each generated once).
      const leaveY = y - radius - 1;
      const enterY = y + radius;
      horizontalRowSums(leaveY < 0 ? 0 : leaveY >= height ? height - 1 : leaveY, leavingRow);
      horizontalRowSums(enterY < 0 ? 0 : enterY >= height ? height - 1 : enterY, enteringRow);
      for (let i = 0; i < width * 4; i++) columnSums[i] += enteringRow[i] - leavingRow[i];
    }

    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const o = p * 4;
      const m = mask === undefined ? 255 : mask[p];
      if (m === 0) {
        outData[o] = data[o];
        outData[o + 1] = data[o + 1];
        outData[o + 2] = data[o + 2];
        outData[o + 3] = data[o + 3];
        continue;
      }

      const sumA = columnSums[x * 4];
      const sumR = columnSums[x * 4 + 1];
      const sumG = columnSums[x * 4 + 2];
      const sumB = columnSums[x * 4 + 3];

      // Colour is computed even when the output alpha rounds to 0; only an all-transparent
      // window keeps the source colour.
      const halfSumA = Math.floor(sumA / 2);
      const filteredR = sumA === 0 ? data[o] : Math.floor((sumR + halfSumA) / sumA);
      const filteredG = sumA === 0 ? data[o + 1] : Math.floor((sumG + halfSumA) / sumA);
      const filteredB = sumA === 0 ? data[o + 2] : Math.floor((sumB + halfSumA) / sumA);
      const filteredA = Math.floor((sumA + halfWindowArea) / windowArea);

      if (m === 255) {
        outData[o] = filteredR;
        outData[o + 1] = filteredG;
        outData[o + 2] = filteredB;
        outData[o + 3] = filteredA;
      } else {
        const keep = 255 - m;
        outData[o] = Math.floor((data[o] * keep + filteredR * m + 127) / 255);
        outData[o + 1] = Math.floor((data[o + 1] * keep + filteredG * m + 127) / 255);
        outData[o + 2] = Math.floor((data[o + 2] * keep + filteredB * m + 127) / 255);
        outData[o + 3] = Math.floor((data[o + 3] * keep + filteredA * m + 127) / 255);
      }
    }
  }

  return { width, height, data: outData };
}
