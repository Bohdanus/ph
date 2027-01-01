/**
 * Gaussian blur, deterministic integer CPU reference (PEWORK-243, FLT-05a).
 *
 * The arithmetic is fixed by the card so a later GPU pass (FLT-05b) can be byte-identical to it:
 * 14-bit integer weights from a local exp (no `Math.exp`, whose last bits differ between engines),
 * a horizontal pass on premultiplied colour stored at 16 bits, a vertical pass, and one
 * un-premultiply with floor division. The horizontal pass runs row by row just ahead of the
 * vertical one and keeps only the rows still to be read. sigma = radius; how Photoshop maps its radius is unconfirmed.
 * Edges clamp to the nearest pixel. Zero alpha (decided): the source colour is kept only when the
 * un-premultiply divisor D = (A + 128) >> 8 is 0. While D > 0 the colour is computed, even when the
 * output alpha (A + 2^21) >> 22 rounds to 0, so at r = 1 the 2x1 image [0,255,0,0, 255,0,0,1]
 * becomes [255,0,0,0, 255,0,0,1]. Every intermediate sum stays below 2^31, so `>>` is exact. The
 * WebGL2 passes in `webgl2-filter-runner.ts` (PEWORK-244) are byte-identical to this function. It
 * is the filter registry's `blur.gaussian` algo 1 (PEWORK-245), so its weights are pinned by test:
 * any change to them is a new algo.
 */

export const GAUSSIAN_MAX_RADIUS = 64;

const LN2 = 0.6931471805599453;
const WEIGHT_SCALE = 16384;
const WEIGHT_HALF = 8192;
const ALPHA_HALF_PASS1 = 32;
const ALPHA_HALF_PASS2 = 128;
const ALPHA_BIAS_PASS2 = 2097152; // 2^21
const MAX_CHANNEL = 255;

/**
 * Computes e^x for x <= 0 using range reduction and Taylor series.
 * Range reduction: x = k*ln2 + f with |f| <= ln2/2.
 * Then e^x = 2^k * e^f, where e^f is approximated by 11-term Taylor series.
 * For x < -50 returns 0 (underflow).
 */
function expApprox(x: number): number {
  if (x >= 0) return 1; // Not used per spec (inputs <= 0), but safe fallback
  if (x < -50) return 0;

  const k = Math.round(x / LN2);
  const f = x - k * LN2;

  // Taylor series for e^f: sum_{n=0}^{10} f^n/n!
  // Horner's method for stability: 1 + f*(1 + f/2*(1 + f/3*(...)))
  let ef = 1;
  for (let n = 10; n >= 1; n--) {
    ef = 1 + (f * ef) / n;
  }

  // Apply 2^k by repeated multiply/divide
  if (k > 0) {
    for (let i = 0; i < k; i++) ef *= 2;
  } else if (k < 0) {
    for (let i = 0; i < -k; i++) ef *= 0.5;
  }
  return ef;
}

/**
 * Validates that radius is finite and in [0, 64]. The UI steps by 0.1, but any value in range is
 * accepted: the arithmetic is defined for every real radius.
 * @throws RangeError if invalid
 */
function validateRadius(radius: number, context: string): void {
  if (!Number.isFinite(radius) || radius < 0 || radius > GAUSSIAN_MAX_RADIUS) {
    throw new RangeError(`${context}: radius must be a finite number in [0, ${GAUSSIAN_MAX_RADIUS}], got ${radius}`);
  }
}

/**
 * Validates image dimensions and source buffer length.
 * @throws RangeError if invalid
 */
function validateImageParams(width: number, height: number, src: Uint8ClampedArray, context: string): void {
  if (!Number.isInteger(width) || width <= 0) {
    throw new RangeError(`${context}: width must be a positive integer`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new RangeError(`${context}: height must be a positive integer`);
  }
  const expected = width * height * 4;
  if (src.length !== expected) {
    throw new RangeError(`${context}: src.length (${src.length}) must equal width*height*4 (${expected})`);
  }
}

/**
 * Computes 1D Gaussian weights for given radius.
 * Weights are scaled by 16384 and sum to exactly 16384.
 * @param radius Blur radius in [0, 64]
 * @returns Int32Array of length 2*ceil(3r)+1
 */
export function gaussianWeights(radius: number): Int32Array {
  validateRadius(radius, 'gaussianWeights');

  if (radius === 0) return new Int32Array([WEIGHT_SCALE]);

  const h = Math.ceil(3 * radius);
  const len = 2 * h + 1;
  const g = new Float64Array(len);
  const twoRR = 2 * radius * radius;

  // Compute unnormalized Gaussian values g_i = exp(-i^2 / (2r^2)). The centre tap is exactly e^0 = 1 by
  // definition, not by dividing 0 by 2r^2: that quotient is 0/0 once 2r^2 underflows to 0 (a radius below
  // about 1e-162), which poisoned every weight and erased the image. For every other radius expApprox(-0)
  // is 1 already, so no table changes; the neighbours of an underflowed radius are exp(-Infinity) = 0.
  let sumG = 0;
  for (let i = -h; i <= h; i++) {
    const idx = i + h;
    const val = i === 0 ? 1 : expApprox(-(i * i) / twoRR);
    g[idx] = val;
    sumG += val;
  }

  // Quantize weights: w_i = floor(16384 * g_i / sumG + 0.5)
  const weights = new Int32Array(len);
  let sumW = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.floor((WEIGHT_SCALE * g[i]) / sumG + 0.5);
    weights[i] = w;
    sumW += w;
  }

  // Adjust center weight to make sum exactly 16384
  weights[h] += WEIGHT_SCALE - sumW;

  return weights;
}

/**
 * Applies separable Gaussian blur to straight-alpha RGBA8 image.
 * Two passes: horizontal then vertical, with clamped edges.
 * @param src Input Uint8ClampedArray (length = width*height*4)
 * @param width Image width (positive integer)
 * @param height Image height (positive integer)
 * @param radius Blur radius in [0, 64]
 * @returns New Uint8ClampedArray with blurred result
 */
export function gaussianBlurRgba8(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number
): Uint8ClampedArray {
  validateRadius(radius, 'gaussianBlurRgba8');
  validateImageParams(width, height, src, 'gaussianBlurRgba8');

  if (radius === 0) {
    return new Uint8ClampedArray(src);
  }

  const weights = gaussianWeights(radius);
  const h = (weights.length - 1) >> 1;
  const w = width;
  const ht = height;
  const hw = h; // half-width of kernel

  // Pass 1 buffers: horizontal
  // tcRing stores Tc = (C_c + 8192) >> 14 for R,G,B (3 channels)
  // taRing stores Ta = (A + 32) >> 6 for alpha
  // Both fit 16 bits: no weight is negative and they sum to 16384, so Tc <= 255 * 255 = 65025 and
  // Ta <= 255 * 256 = 65280. gaussian.test.ts proves the sign for every radius in range.
  // Output row y reads rows y - h to y + h, clamped: at most min(height, taps) of them, so source row n is
  // held in slot n % ringRows until no later output row reads it.
  const pixelCount = w * ht;
  const ringRows = Math.min(ht, weights.length);
  const tcRing = new Uint16Array(ringRows * w * 3);
  const taRing = new Uint16Array(ringRows * w);

  // Pass 1: horizontal convolution of one source row into its slot
  const blurRow = (y: number) => {
    const rowBase = y * w;
    const ringBase = (y % ringRows) * w;
    for (let x = 0; x < w; x++) {
      let sumR = 0,
        sumG = 0,
        sumB = 0,
        sumA = 0;

      for (let i = -hw; i <= hw; i++) {
        const wx = x + i;
        const clampedX = wx < 0 ? 0 : wx >= w ? w - 1 : wx;
        const srcIdx = (rowBase + clampedX) * 4;
        const weight = weights[i + hw];

        const a = src[srcIdx + 3];
        sumR += weight * src[srcIdx] * a;
        sumG += weight * src[srcIdx + 1] * a;
        sumB += weight * src[srcIdx + 2] * a;
        sumA += weight * a;
      }

      const baseIdx = (ringBase + x) * 3;
      tcRing[baseIdx] = (sumR + WEIGHT_HALF) >> 14;
      tcRing[baseIdx + 1] = (sumG + WEIGHT_HALF) >> 14;
      tcRing[baseIdx + 2] = (sumB + WEIGHT_HALF) >> 14;
      taRing[ringBase + x] = (sumA + ALPHA_HALF_PASS1) >> 6;
    }
  };

  // Pass 2: vertical convolution, write directly to output
  const out = new Uint8ClampedArray(pixelCount * 4);
  // Where each tap's row starts in the ring, found once per output row.
  const tapBases = new Int32Array(weights.length);
  let blurredRows = 0;

  // Row-major so the output and the buffers are walked in memory order.
  for (let y = 0; y < ht; y++) {
    const lastRead = Math.min(ht - 1, y + hw);
    while (blurredRows <= lastRead) blurRow(blurredRows++);
    for (let i = -hw; i <= hw; i++) {
      const wy = y + i;
      const clampedY = wy < 0 ? 0 : wy >= ht ? ht - 1 : wy;
      tapBases[i + hw] = (clampedY % ringRows) * w;
    }

    for (let x = 0; x < w; x++) {
      let sumR2 = 0,
        sumG2 = 0,
        sumB2 = 0,
        sumA2 = 0;

      for (let tap = 0; tap < tapBases.length; tap++) {
        const bufIdx = tapBases[tap] + x;
        const weight = weights[tap];

        const tcBase = bufIdx * 3;
        sumR2 += weight * tcRing[tcBase];
        sumG2 += weight * tcRing[tcBase + 1];
        sumB2 += weight * tcRing[tcBase + 2];
        sumA2 += weight * taRing[bufIdx];
      }

      const D = (sumA2 + ALPHA_HALF_PASS2) >> 8;
      const outIdx = (y * w + x) * 4;
      const srcIdx = outIdx; // same position in source

      if (D > 0) {
        const halfD = D >> 1;
        out[outIdx] = Math.min(MAX_CHANNEL, Math.floor((sumR2 + halfD) / D));
        out[outIdx + 1] = Math.min(MAX_CHANNEL, Math.floor((sumG2 + halfD) / D));
        out[outIdx + 2] = Math.min(MAX_CHANNEL, Math.floor((sumB2 + halfD) / D));
      } else {
        // D = 0: nothing to un-premultiply, so the source colour is kept (only here; see the header)
        out[outIdx] = src[srcIdx];
        out[outIdx + 1] = src[srcIdx + 1];
        out[outIdx + 2] = src[srcIdx + 2];
      }
      out[outIdx + 3] = (sumA2 + ALPHA_BIAS_PASS2) >> 22;
    }
  }

  return out;
}
