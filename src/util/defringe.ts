/**
 * Edge-gated chromatic-aberration defringe (purple / green fringes around blown highlights).
 *
 * Implements section 5 of the "Scene-Linear Dodge/Burn, Local Clarity/Dehaze & Defringe Brushes"
 * spec as a pure, host-independent function over LINEAR-LIGHT straight-alpha RGBA floats. It is a
 * new util with no callers: wiring it into a brush tool needs an options-bar and history decision
 * that is not this slice's to make.
 *
 * PER-PIXEL FRINGE LIKELIHOOD, G = phiEdge * phiAxial * phiHue (each 0..1):
 *
 *  - phiEdge  = smoothstep(0.18, 0.55, 7x7 luminance span) * smoothstep(0.45, 0.95, 7x7 max luminance).
 *               A fringe needs a strong luminance edge AND a bright (specular) pixel next to it, so a
 *               flat purple patch with no highlight nearby has phiEdge = 0 and is never touched.
 *  - phiAxial = smoothstep(0.04, 0.20, | |gradR| + |gradB| - 2 |gradG| |), dilated by `axialRadius`
 *               pixels and attenuated by smoothstep(0.02, 0.25, alpha) so a translucent cut-out rim
 *               cannot trigger it (spec section 6.3).
 *  - phiHue   = raised-cosine window around purple (328 deg, +-38) and green (148 deg, +-35) in
 *               Oklch, scaled by `purpleAmount` / `greenAmount` and by a chroma floor so a near-neutral
 *               pixel, whose hue is numerically meaningless, is never selected.
 *
 * CHROMA REPLACEMENT, NOT DESATURATION. A gated pixel keeps its Oklab lightness and has its (a, b)
 * mixed toward a 9x9 bilateral average of the CLEAN neighbours (weight (1 - G)^2, spatial Gaussian,
 * lightness-range Gaussian). Zeroing chroma instead would leave a grey halo around blond hair; the
 * propagated chroma carries the hair's own warmth into the fringe.
 *
 * DEVIATIONS FROM THE SPEC TEXT, all deliberate and covered by tests:
 *  1. The spec's phiAxial is evaluated per pixel from a central-difference gradient, which is exactly
 *     zero in the middle of a flat fringe 3 px or wider (both neighbours equal it), so the gate would
 *     skip the very pixels worst affected. phiAxial is therefore max-dilated by `axialRadius`
 *     (default 1, enough for the 3 px fringe of acceptance gate 4; 0 reproduces the spec literally).
 *  2. The spec's "align high-frequency R/B detail to the sharper G channel" step is NOT implemented.
 *     Lightness is preserved untouched and only chroma moves, which removes the colour fringe but
 *     does not re-sharpen a soft R/B edge. It is a separate, larger slice (a joint-bilateral
 *     upsample of R/B guided by G) and is left to a follow-up.
 *  3. Output is clamped to >= 0 only. Replacing chroma at a fixed lightness can land slightly
 *     outside the sRGB gamut; values above 1 are legitimate scene-referred highlights, so there is no
 *     upper clamp. The 8-bit adapter clamps both ends.
 *
 * Pixels whose final gate is 0 are copied BIT-EXACT: no Oklab round trip touches them.
 *
 * DETERMINISM (PEWORK-272). Every number this file decides is made of `+ - * /`, comparisons and the
 * functions of `filters/deterministic-math.ts`; there is no `Math.cbrt`, `atan2`, `cos`, `exp`, `hypot`,
 * `pow` or `**` here, so the result is the same bytes on every engine. `Float32Array` stores round to
 * nearest, which IEEE defines. Under ADR 0011 D9 the output is the QUALITY ORACLE for Reduce Color
 * Fringing and is never stored (the stored algo 1 is the integer design in `filters/defringe-int.ts`); it
 * differs from the library-function version in the last bits, never in design.
 *
 * EDGES. The luminance windows and the Sobel gradients clamp to the nearest edge pixel. The bilateral
 * propagation window instead SKIPS neighbours outside the image (they carry no weight), which is part of
 * algo 1 and is not a clamp.
 */

import {
  DET_PI,
  detAtan2,
  detCbrt,
  detCos,
  detExpNeg,
  detHypot,
  linearToSrgb8,
  srgbDecode8,
} from '../filters/deterministic-math.ts';

export interface LinearRgbaImage {
  readonly width: number;
  readonly height: number;
  /** Linear-light, straight (unpremultiplied) alpha, 4 floats per pixel. */
  readonly data: Float32Array;
}

export interface DefringeOptions {
  /** 0..1 strength of the purple/magenta lobe. Default 1. */
  purpleAmount?: number;
  /** 0..1 strength of the green/cyan lobe. Default 1. */
  greenAmount?: number;
  /** Per-pixel brush weight W_k in 0..1 (length width*height). Default: everywhere 1. */
  weights?: Float32Array;
  /** Pixels phiAxial is max-dilated by, whole numbers 0..3 (clamped). Default 1; 0 is the spec's literal gate. */
  axialRadius?: number;
  /** Half-size of the bilateral window, whole numbers 1..8 (clamped): 4 is the spec's 9x9. */
  propagationRadius?: number;
}

export const DEFRINGE_AXIAL_RADIUS_MAX = 3;
export const DEFRINGE_PROPAGATION_RADIUS_MAX = 8;

/**
 * A whole-number radius in [min, max]. NaN and a missing value give the default; +-Infinity and huge
 * values clamp, so no input can make a loop unbounded or silently turn the effect off.
 */
const radiusOption = (value: number | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined || value !== value) return fallback;
  const whole = Math.floor(value);
  return whole < min ? min : whole > max ? max : whole;
};

export const DEFRINGE_PURPLE_HUE = 328;
export const DEFRINGE_PURPLE_HALF_WIDTH = 38;
export const DEFRINGE_GREEN_HUE = 148;
export const DEFRINGE_GREEN_HALF_WIDTH = 35;
/** Oklab chroma below which hue is not trusted (smoothstep ramp). */
export const DEFRINGE_CHROMA_FLOOR: readonly [number, number] = [0.015, 0.05];
const WINDOW_RADIUS = 3; // 7x7
const SPATIAL_SIGMA = 2.5;
const LIGHTNESS_SIGMA = 0.2;

export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (!(x === x)) return 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

export interface Oklab {
  L: number;
  a: number;
  b: number;
}

export const linearToOklab = (r: number, g: number, b: number): Oklab => {
  const l = detCbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = detCbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = detCbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
};

export const oklabToLinear = (L: number, a: number, b: number): [number, number, number] => {
  const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s0 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l0 * l0 * l0;
  const m = m0 * m0 * m0;
  const s = s0 * s0 * s0;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
};

export const oklabHueDegrees = (a: number, b: number): number => {
  const degrees = (detAtan2(b, a) * 180) / DET_PI;
  return degrees < 0 ? degrees + 360 : degrees;
};

const hueWindow = (hue: number, centre: number, half: number): number => {
  let delta = Math.abs(hue - centre) % 360;
  if (delta > 180) delta = 360 - delta;
  if (delta >= half) return 0;
  return 0.5 * (1 + detCos((DET_PI * delta) / half));
};

const luminanceOf = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const clampIndex = (value: number, max: number): number => (value < 0 ? 0 : value > max ? max : value);

/** Separable running max (or min) over a (2r+1) window with clamped edges. */
const windowExtreme = (
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
  pick: (a: number, b: number) => number
): Float32Array => {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let v = src[row + x];
      for (let k = -radius; k <= radius; k++) v = pick(v, src[row + clampIndex(x + k, width - 1)]);
      tmp[row + x] = v;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = tmp[y * width + x];
      for (let k = -radius; k <= radius; k++) v = pick(v, tmp[clampIndex(y + k, height - 1) * width + x]);
      out[y * width + x] = v;
    }
  }
  return out;
};

/** Sobel gradient magnitude, normalised so a unit step reads 0.5 (= central difference). */
const gradientMagnitude = (plane: Float32Array, width: number, height: number): Float32Array => {
  const out = new Float32Array(plane.length);
  const at = (x: number, y: number): number => plane[clampIndex(y, height - 1) * width + clampIndex(x, width - 1)];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const gx =
        at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
      const gy =
        at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
      out[y * width + x] = detHypot(gx, gy) / 8;
    }
  }
  return out;
};

const assertImage = (image: LinearRgbaImage): void => {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 0 || image.height < 0) {
    throw new RangeError('defringe: width and height must be non-negative integers');
  }
  if (image.data.length !== image.width * image.height * 4) {
    throw new RangeError('defringe: data length must be width * height * 4');
  }
};

const clamp01 = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.min(1, Math.max(0, value));

/**
 * The brush-independent fringe likelihood G in 0..1 per pixel (no `weights`). Exposed so a caller
 * can preview the gate and so the propagation can tell clean pixels from fringe ones.
 */
export const defringeLikelihood = (image: LinearRgbaImage, options: DefringeOptions = {}): Float32Array => {
  assertImage(image);
  const { width, height, data } = image;
  const count = width * height;
  const gate = new Float32Array(count);
  if (count === 0) return gate;

  const purpleAmount = clamp01(options.purpleAmount, 1);
  const greenAmount = clamp01(options.greenAmount, 1);
  if (purpleAmount === 0 && greenAmount === 0) return gate;
  const axialRadius = radiusOption(options.axialRadius, 1, 0, DEFRINGE_AXIAL_RADIUS_MAX);

  const red = new Float32Array(count);
  const green = new Float32Array(count);
  const blue = new Float32Array(count);
  const luma = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    red[i] = data[i * 4];
    green[i] = data[i * 4 + 1];
    blue[i] = data[i * 4 + 2];
    luma[i] = luminanceOf(red[i], green[i], blue[i]);
  }

  const lumaMax = windowExtreme(luma, width, height, WINDOW_RADIUS, Math.max);
  const lumaMin = windowExtreme(luma, width, height, WINDOW_RADIUS, Math.min);

  const gradR = gradientMagnitude(red, width, height);
  const gradG = gradientMagnitude(green, width, height);
  const gradB = gradientMagnitude(blue, width, height);
  const axialRaw = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    axialRaw[i] = smoothstep(0.04, 0.2, Math.abs(gradR[i] + gradB[i] - 2 * gradG[i]));
  }
  const axial = axialRadius > 0 ? windowExtreme(axialRaw, width, height, axialRadius, Math.max) : axialRaw;

  for (let i = 0; i < count; i++) {
    const phiEdge = smoothstep(0.18, 0.55, lumaMax[i] - lumaMin[i]) * smoothstep(0.45, 0.95, lumaMax[i]);
    if (phiEdge === 0 || axial[i] === 0) continue;
    const alpha = data[i * 4 + 3];
    const phiAlpha = smoothstep(0.02, 0.25, alpha);
    if (phiAlpha === 0) continue;

    const lab = linearToOklab(red[i], green[i], blue[i]);
    const chroma = detHypot(lab.a, lab.b);
    const chromaTrust = smoothstep(DEFRINGE_CHROMA_FLOOR[0], DEFRINGE_CHROMA_FLOOR[1], chroma);
    if (chromaTrust === 0) continue;
    const hue = oklabHueDegrees(lab.a, lab.b);
    const phiHue =
      chromaTrust *
      Math.max(
        purpleAmount * hueWindow(hue, DEFRINGE_PURPLE_HUE, DEFRINGE_PURPLE_HALF_WIDTH),
        greenAmount * hueWindow(hue, DEFRINGE_GREEN_HUE, DEFRINGE_GREEN_HALF_WIDTH)
      );
    gate[i] = phiEdge * axial[i] * phiAlpha * phiHue;
  }
  return gate;
};

/** Defringe a linear-light image. Returns a NEW array; the input is never modified. */
export const defringeLinear = (image: LinearRgbaImage, options: DefringeOptions = {}): Float32Array => {
  assertImage(image);
  const { width, height, data } = image;
  const out = new Float32Array(data);
  const count = width * height;
  if (options.weights && options.weights.length !== count) {
    throw new RangeError('defringe: weights length must be width * height');
  }
  const likelihood = defringeLikelihood(image, options);
  const radius = radiusOption(options.propagationRadius, 4, 1, DEFRINGE_PROPAGATION_RADIUS_MAX);

  // Oklab of every pixel is needed only inside the propagation windows of gated pixels, so compute
  // lazily and cache.
  const labL = new Float32Array(count);
  const labA = new Float32Array(count);
  const labB = new Float32Array(count);
  const known = new Uint8Array(count);
  const labAt = (i: number): void => {
    if (known[i]) return;
    const lab = linearToOklab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    labL[i] = lab.L;
    labA[i] = lab.a;
    labB[i] = lab.b;
    known[i] = 1;
  };

  const spatialTwoSigmaSq = 2 * SPATIAL_SIGMA * SPATIAL_SIGMA;
  const rangeTwoSigmaSq = 2 * LIGHTNESS_SIGMA * LIGHTNESS_SIGMA;
  // Spatial Gaussian per offset, computed once: the same doubles a per-pixel call would give.
  const side = 2 * radius + 1;
  const spatialWeight = new Float64Array(side * side);
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      spatialWeight[(dy + radius) * side + dx + radius] = detExpNeg(-(dx * dx + dy * dy) / spatialTwoSigmaSq);
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const mix = likelihood[i] * (options.weights ? Math.min(1, Math.max(0, options.weights[i])) : 1);
      if (!(mix > 0)) continue;

      labAt(i);
      let sumA = 0;
      let sumB = 0;
      let sumW = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
          const j = ny * width + nx;
          const clean = 1 - likelihood[j];
          if (clean <= 0) continue;
          labAt(j);
          const dL = labL[j] - labL[i];
          const w =
            clean *
            clean *
            data[j * 4 + 3] *
            spatialWeight[(dy + radius) * side + dx + radius] *
            detExpNeg(-(dL * dL) / rangeTwoSigmaSq);
          sumA += w * labA[j];
          sumB += w * labB[j];
          sumW += w;
        }
      }
      if (!(sumW > 1e-9)) continue; // no clean neighbour: leave the pixel alone rather than guess

      const a = labA[i] + (sumA / sumW - labA[i]) * mix;
      const b = labB[i] + (sumB / sumW - labB[i]) * mix;
      const rgb = oklabToLinear(labL[i], a, b);
      out[i * 4] = Math.max(0, rgb[0]);
      out[i * 4 + 1] = Math.max(0, rgb[1]);
      out[i * 4 + 2] = Math.max(0, rgb[2]);
    }
  }
  return out;
};

export interface Rgba8Image {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

/**
 * 8-bit sRGB convenience wrapper. Only pixels the gate actually touched are rewritten, so the rest
 * of the image is byte-identical (no 8-bit -> float -> 8-bit drift over untouched pixels).
 * Returns a new `Uint8ClampedArray`.
 */
export const defringeRgba8 = (image: Rgba8Image, options: DefringeOptions = {}): Uint8ClampedArray => {
  const count = image.width * image.height;
  if (image.data.length !== count * 4) throw new RangeError('defringe: data length must be width * height * 4');
  const linear = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    linear[i * 4] = srgbDecode8(image.data[i * 4]);
    linear[i * 4 + 1] = srgbDecode8(image.data[i * 4 + 1]);
    linear[i * 4 + 2] = srgbDecode8(image.data[i * 4 + 2]);
    linear[i * 4 + 3] = image.data[i * 4 + 3] / 255;
  }
  const source: LinearRgbaImage = { width: image.width, height: image.height, data: linear };
  const result = defringeLinear(source, options);
  const out = new Uint8ClampedArray(image.data);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (result[o] === linear[o] && result[o + 1] === linear[o + 1] && result[o + 2] === linear[o + 2]) continue;
    out[o] = linearToSrgb8(result[o]);
    out[o + 1] = linearToSrgb8(result[o + 1]);
    out[o + 2] = linearToSrgb8(result[o + 2]);
  }
  return out;
};
