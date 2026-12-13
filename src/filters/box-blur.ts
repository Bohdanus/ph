/**
 * Box blur filter with clamp-to-edge sampling and optional mask blend.
 *
 * Algorithm (separable, O(w*h) per pass):
 *   1. Horizontal pass: for each pixel, compute clamped-window row sums of
 *      alpha (SA_row) and colour*alpha (SC_row) over width 2r+1.
 *   2. Vertical pass: sum those row sums over height 2r+1 to get window totals SA, SC.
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

  // Horizontal pass: compute row sums of alpha and colour*alpha for each pixel.
  // Stored as Float64Array for exact integer accumulation up to 2^53.
  const rowAlphaSum = new Float64Array(width * height);
  const rowColourSum = new Float64Array(width * height * 3); // interleaved R,G,B

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    const rowColourOffset = rowOffset * 3;

    // Initial window at x = 0 (clamped left edge).
    let sumA = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      const sx = dx < 0 ? 0 : dx >= width ? width - 1 : dx;
      const idx = (rowOffset + sx) * 4;
      const a = data[idx + 3];
      sumA += a;
      sumR += data[idx] * a;
      sumG += data[idx + 1] * a;
      sumB += data[idx + 2] * a;
    }
    rowAlphaSum[rowOffset] = sumA;
    rowColourSum[rowColourOffset] = sumR;
    rowColourSum[rowColourOffset + 1] = sumG;
    rowColourSum[rowColourOffset + 2] = sumB;

    // Slide window across the row.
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

      const outOffset = rowOffset + x;
      const outColourOffset = outOffset * 3;
      rowAlphaSum[outOffset] = sumA;
      rowColourSum[outColourOffset] = sumR;
      rowColourSum[outColourOffset + 1] = sumG;
      rowColourSum[outColourOffset + 2] = sumB;
    }
  }

  // Vertical pass: sum the horizontal sums over the clamped column window.
  const outData = new Uint8ClampedArray(width * height * 4);
  const clampY = (y: number): number => (y < 0 ? 0 : y >= height ? height - 1 : y);

  for (let x = 0; x < width; x++) {
    let sumA = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let y = 0; y < height; y++) {
      if (y === 0) {
        for (let dy = -radius; dy <= radius; dy++) {
          const idx = clampY(dy) * width + x;
          sumA += rowAlphaSum[idx];
          sumR += rowColourSum[idx * 3];
          sumG += rowColourSum[idx * 3 + 1];
          sumB += rowColourSum[idx * 3 + 2];
        }
      } else {
        const leaveIdx = clampY(y - radius - 1) * width + x;
        const enterIdx = clampY(y + radius) * width + x;
        sumA += rowAlphaSum[enterIdx] - rowAlphaSum[leaveIdx];
        sumR += rowColourSum[enterIdx * 3] - rowColourSum[leaveIdx * 3];
        sumG += rowColourSum[enterIdx * 3 + 1] - rowColourSum[leaveIdx * 3 + 1];
        sumB += rowColourSum[enterIdx * 3 + 2] - rowColourSum[leaveIdx * 3 + 2];
      }

      const o = (y * width + x) * 4;
      // Colour is computed even when the output alpha rounds to 0; only an all-transparent
      // window keeps the source colour.
      const halfSumA = Math.floor(sumA / 2);
      const filtered = [
        sumA === 0 ? data[o] : Math.floor((sumR + halfSumA) / sumA),
        sumA === 0 ? data[o + 1] : Math.floor((sumG + halfSumA) / sumA),
        sumA === 0 ? data[o + 2] : Math.floor((sumB + halfSumA) / sumA),
        Math.floor((sumA + halfWindowArea) / windowArea),
      ];
      const m = mask === undefined ? 255 : mask[y * width + x];
      for (let c = 0; c < 4; c++) {
        outData[o + c] = Math.floor((data[o + c] * (255 - m) + filtered[c] * m + 127) / 255);
      }
    }
  }

  return { width, height, data: outData };
}
