/**
 * Custom 5x5 kernel, CPU reference (PEWORK-247, FLT-08). Pure util, not wired to any UI.
 *
 * `weights` holds 25 integers in row-major order: weights[(dy + 2) * 5 + (dx + 2)] multiplies the
 * pixel at (x + dx, y + dy), dx and dy in -2..2 (correlation, as Photoshop's Custom grid is laid
 * out; the centre cell is index 12). Edges clamp to the nearest pixel. On R, G and B:
 *   out = clamp(floor(S / scale + 0.5) + offset, 0, 255),   S = sum of weight * value,
 * computed exactly in integers as floor((2S + scale) / (2 * scale)), which equals the rounded
 * quotient for every integer S, negative sums included. Alpha is copied unchanged, and colour is
 * not weighted by alpha (the card's definition; transparent pixels' colour does take part).
 *
 * Ranges, from the card and still to be confirmed against Photoshop: weights -999..999, scale
 * 1..9999, offset -9999..9999, all integers; anything else throws RangeError.
 *
 * Optional coverage mask m (0..255 per pixel): out = floor((src * (255 - m) + filtered * m + 127)
 * / 255) on all four channels, so m = 0 is a bit-exact copy. The input is never mutated.
 */

export interface CustomKernelImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface CustomKernel {
  /** 25 integer weights, row-major, centre at index 12. */
  readonly weights: readonly number[];
  readonly scale: number;
  readonly offset: number;
}

export const CUSTOM_WEIGHT_LIMIT = 999;
export const CUSTOM_SCALE_MAX = 9999;
export const CUSTOM_OFFSET_LIMIT = 9999;

const isIntIn = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;

/**
 * The 25 weights as a fresh dense array, each read once. `Array.prototype.every` skips the holes of a sparse array, so
 * `new Array(25)` used to pass; the missing coefficients then read as undefined, undefined * sample is NaN, and a
 * Uint8ClampedArray writes NaN as 0, which blackened the selected RGB. Every index must be an OWN entry (an index
 * inherited from the prototype is refused too) holding an integer in range, and the value validated is the value used
 * (an accessor entry is read exactly once). Nothing is coerced, so a numeric string is still refused.
 */
function readDenseWeights(weights: readonly number[]): number[] {
  const refusal = () =>
    new RangeError(`weights must be 25 integers in -${CUSTOM_WEIGHT_LIMIT}..${CUSTOM_WEIGHT_LIMIT}`);
  // The legal types are unchanged: an array or a numeric typed array. Any other array-like (the old code needed
  // `.every`) is still a TypeError, not a kernel.
  if (!Array.isArray(weights) && !(ArrayBuffer.isView(weights) && !(weights instanceof DataView))) {
    throw new TypeError('weights must be an array or a typed array of 25 integers');
  }
  if (weights.length !== 25) throw refusal();
  const dense: number[] = [];
  for (let i = 0; i < 25; i++) {
    if (!Object.hasOwn(weights, i)) throw refusal();
    const w = weights[i];
    if (!isIntIn(w, -CUSTOM_WEIGHT_LIMIT, CUSTOM_WEIGHT_LIMIT)) throw refusal();
    dense.push(w);
  }
  return dense;
}

/** One channel: the rounded quotient plus offset, clamped, then blended over the source by coverage m. */
const quantizeBlend = (sum: number, source: number, m: number, scale: number, offset: number): number => {
  const value = Math.floor((2 * sum + scale) / (2 * scale)) + offset;
  const filtered = value < 0 ? 0 : value > 255 ? 255 : value;
  return Math.floor((source * (255 - m) + filtered * m + 127) / 255);
};

export function customKernel(
  image: CustomKernelImage,
  kernel: CustomKernel,
  mask?: Uint8Array | Uint8ClampedArray
): CustomKernelImage {
  const { scale, offset } = kernel;
  const weights = readDenseWeights(kernel.weights);
  if (!isIntIn(scale, 1, CUSTOM_SCALE_MAX)) throw new RangeError(`scale must be an integer in 1..${CUSTOM_SCALE_MAX}`);
  if (!isIntIn(offset, -CUSTOM_OFFSET_LIMIT, CUSTOM_OFFSET_LIMIT)) {
    throw new RangeError(`offset must be an integer in -${CUSTOM_OFFSET_LIMIT}..${CUSTOM_OFFSET_LIMIT}`);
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
  const clampX = (v: number) => (v < 0 ? 0 : v >= width ? width - 1 : v);
  const clampY = (v: number) => (v < 0 ? 0 : v >= height ? height - 1 : v);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const o = p * 4;
      const m = mask === undefined ? 255 : mask[p];
      // Zero coverage blends back to the source byte for every possible filtered value, so no tap is read.
      if (m === 0) {
        out[o] = data[o];
        out[o + 1] = data[o + 1];
        out[o + 2] = data[o + 2];
        out[o + 3] = data[o + 3];
        continue;
      }
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const row = clampY(y + dy) * width;
        for (let dx = -2; dx <= 2; dx++) {
          const w = weights[(dy + 2) * 5 + (dx + 2)];
          if (w === 0) continue;
          const s = (row + clampX(x + dx)) * 4;
          sumR += w * data[s];
          sumG += w * data[s + 1];
          sumB += w * data[s + 2];
        }
      }
      out[o] = quantizeBlend(sumR, data[o], m, scale, offset);
      out[o + 1] = quantizeBlend(sumG, data[o + 1], m, scale, offset);
      out[o + 2] = quantizeBlend(sumB, data[o + 2], m, scale, offset);
      out[o + 3] = data[o + 3];
    }
  }
  return { width, height, data: out };
}
