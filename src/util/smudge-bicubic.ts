/**
 * Monotone-clamped Catmull-Rom resampling for the Smudge pickup engine.
 *
 * A plain 4x4 Catmull-Rom kernel has negative outer lobes. Resampled over many recursive
 * dabs that overshoots around specular highlights (Gibbs ringing) and, on premultiplied
 * data, produces `rgb > alpha` or `alpha < 0`, which no later stage can undo. The fix used
 * here keeps the kernel's sharpness but bounds its result:
 *
 * 1. sum the 16 taps with the Catmull-Rom weights,
 * 2. clamp each channel to the min/max of the central 2x2 taps (the four texels the sample
 *    point sits between), so the result can never leave the range of its own neighbourhood,
 * 3. unless `hdr`, force the premultiplication invariant `0 <= rgb <= alpha <= 1`.
 *
 * Coordinates: texel `(i, j)` has its CENTRE at the integer point `(i, j)`, the same
 * convention the brush engine uses (a tip centred on `(2, 2)` covers pixel `(2, 2)` at full
 * weight). The spec's WGSL reference works in texel-corner coordinates and subtracts 0.5;
 * the two are the same sampler written in different units.
 *
 * Reads outside the raster clamp to the nearest edge texel.
 */

/** The four 1-D Catmull-Rom weights for the taps at offsets -1, 0, +1, +2 around `floor(x)`. */
export const catmullRomWeights = (fraction: number, out: Float64Array | number[], offset = 0): void => {
  const f = fraction;
  out[offset] = f * (f * (-0.5 * f + 1) - 0.5);
  out[offset + 1] = f * f * (1.5 * f - 2.5) + 1;
  out[offset + 2] = f * (f * (-1.5 * f + 2) + 0.5);
  out[offset + 3] = f * f * (0.5 * f - 0.5);
};

const clampIndex = (value: number, max: number): number => (value < 0 ? 0 : value > max ? max : value);

/**
 * Sample the raster with PRECOMPUTED separable weights.
 *
 * `i0`/`j0` are the integer parts of the sample position and `wx`/`wy` hold the weights for
 * taps `i0-1 .. i0+2` and `j0-1 .. j0+2`. A caller sampling a whole grid at one fixed
 * sub-pixel phase (the pickup update and the deposit both do) computes the weights once
 * per dab and reuses them for every texel.
 *
 * An exactly-zero phase on both axes returns the texel itself with no arithmetic, which is
 * what makes "carried texels are an exact index match" literally true.
 */
export const sampleCatmullRomWeighted = (
  source: Float32Array,
  width: number,
  height: number,
  i0: number,
  j0: number,
  wx: ArrayLike<number>,
  wy: ArrayLike<number>,
  out: Float32Array,
  outIndex: number,
  hdr: boolean
): void => {
  const maxX = width - 1;
  const maxY = height - 1;

  if (wx[1] === 1 && wy[1] === 1) {
    const index = (clampIndex(j0, maxY) * width + clampIndex(i0, maxX)) * 4;
    out[outIndex] = source[index];
    out[outIndex + 1] = source[index + 1];
    out[outIndex + 2] = source[index + 2];
    out[outIndex + 3] = source[index + 3];
    return;
  }

  const x0 = clampIndex(i0 - 1, maxX) * 4;
  const x1 = clampIndex(i0, maxX) * 4;
  const x2 = clampIndex(i0 + 1, maxX) * 4;
  const x3 = clampIndex(i0 + 2, maxX) * 4;

  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;

  for (let tap = 0; tap < 4; tap++) {
    const rowWeight = wy[tap];
    const rowBase = clampIndex(j0 - 1 + tap, maxY) * width * 4;
    const w0 = wx[0] * rowWeight;
    const w1 = wx[1] * rowWeight;
    const w2 = wx[2] * rowWeight;
    const w3 = wx[3] * rowWeight;
    const p0 = rowBase + x0;
    const p1 = rowBase + x1;
    const p2 = rowBase + x2;
    const p3 = rowBase + x3;

    r += source[p0] * w0 + source[p1] * w1 + source[p2] * w2 + source[p3] * w3;
    g += source[p0 + 1] * w0 + source[p1 + 1] * w1 + source[p2 + 1] * w2 + source[p3 + 1] * w3;
    b += source[p0 + 2] * w0 + source[p1 + 2] * w1 + source[p2 + 2] * w2 + source[p3 + 2] * w3;
    a += source[p0 + 3] * w0 + source[p1 + 3] * w1 + source[p2 + 3] * w2 + source[p3 + 3] * w3;
  }

  // The central 2x2: the four texels the sample point lies between. `Math.min`/`Math.max`
  // with four arguments keeps this allocation-free.
  const upperRow = clampIndex(j0, maxY) * width * 4;
  const lowerRow = clampIndex(j0 + 1, maxY) * width * 4;
  const c00 = upperRow + x1;
  const c10 = upperRow + x2;
  const c01 = lowerRow + x1;
  const c11 = lowerRow + x2;
  const minR = Math.min(source[c00], source[c10], source[c01], source[c11]);
  const maxR = Math.max(source[c00], source[c10], source[c01], source[c11]);
  const minG = Math.min(source[c00 + 1], source[c10 + 1], source[c01 + 1], source[c11 + 1]);
  const maxG = Math.max(source[c00 + 1], source[c10 + 1], source[c01 + 1], source[c11 + 1]);
  const minB = Math.min(source[c00 + 2], source[c10 + 2], source[c01 + 2], source[c11 + 2]);
  const maxB = Math.max(source[c00 + 2], source[c10 + 2], source[c01 + 2], source[c11 + 2]);
  const minA = Math.min(source[c00 + 3], source[c10 + 3], source[c01 + 3], source[c11 + 3]);
  const maxA = Math.max(source[c00 + 3], source[c10 + 3], source[c01 + 3], source[c11 + 3]);

  r = r < minR ? minR : r > maxR ? maxR : r;
  g = g < minG ? minG : g > maxG ? maxG : g;
  b = b < minB ? minB : b > maxB ? maxB : b;
  a = a < minA ? minA : a > maxA ? maxA : a;

  if (!hdr) {
    a = a < 0 ? 0 : a > 1 ? 1 : a;
    r = r < 0 ? 0 : r > a ? a : r;
    g = g < 0 ? 0 : g > a ? a : g;
    b = b < 0 ? 0 : b > a ? a : b;
  }

  out[outIndex] = r;
  out[outIndex + 1] = g;
  out[outIndex + 2] = b;
  out[outIndex + 3] = a;
};

const scratchX = new Float64Array(4);
const scratchY = new Float64Array(4);

/** Sample the raster at the continuous point `(x, y)`; the result goes to `out[outIndex..+3]`. */
export const sampleMonotoneCatmullRom = (
  source: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  out: Float32Array,
  outIndex = 0,
  hdr = false
): void => {
  const i0 = Math.floor(x);
  const j0 = Math.floor(y);
  catmullRomWeights(x - i0, scratchX);
  catmullRomWeights(y - j0, scratchY);
  sampleCatmullRomWeighted(source, width, height, i0, j0, scratchX, scratchY, out, outIndex, hdr);
};
