/**
 * Linear-light, premultiplied colour helpers for the Smudge pickup engine.
 *
 * The host stores 8-bit sRGB, straight-alpha pixels. Every operation in the pickup engine
 * (resampling, carrying colour, blending) is only physically meaningful on LINEAR-LIGHT,
 * PREMULTIPLIED floats, so this module is the one place the two representations meet:
 *
 * - `decodeSrgb8ToLinearPremul` / `encodeLinearPremulToSrgb8Pixel` are an exact round trip
 *   for every 8-bit value at every 8-bit alpha (pinned by a test), which is what lets the
 *   adapter promise that a pixel no dab touched keeps its original bytes.
 * - The Oklab helpers implement the `Luminosity` and `Color` modes without ever dividing by
 *   a vanishing alpha, feeding a negative cone response to a cube root, or returning an
 *   out-of-gamut colour.
 *
 * Everything here is allocation-free on the hot path: results are written into caller
 * supplied arrays.
 */

/** Below this alpha a pixel has no meaningful colour; unpremultiplying it would only amplify noise. */
export const ALPHA_EPSILON = 1e-4;

/** IEC 61966-2-1 sRGB electro-optical transfer, 0-1 in, 0-1 out. */
export const srgbToLinear = (value: number): number =>
  value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);

/** Inverse of `srgbToLinear`. Out-of-range input is clamped, so the result is always in 0-1. */
export const linearToSrgb = (value: number): number => {
  if (!(value > 0)) return 0;
  if (value >= 1) return 1;

  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
};

/** `srgbToLinear` for every byte, built once: the per-pixel decode is then a table read. */
const SRGB8_TO_LINEAR: Float32Array = (() => {
  const table = new Float32Array(256);
  for (let value = 0; value < 256; value++) table[value] = srgbToLinear(value / 255);

  return table;
})();

/**
 * Decode `pixelCount` straight-alpha sRGB8 pixels into linear-light premultiplied floats.
 *
 * `out` must hold `pixelCount * 4` floats. Every output is finite and satisfies
 * `0 <= rgb <= alpha <= 1`, whatever the input bytes were.
 */
export const decodeSrgb8ToLinearPremul = (bytes: Uint8ClampedArray, out: Float32Array, pixelCount: number): void => {
  for (let pixel = 0; pixel < pixelCount; pixel++) {
    const index = pixel * 4;
    const alpha = bytes[index + 3] / 255;
    out[index] = SRGB8_TO_LINEAR[bytes[index]] * alpha;
    out[index + 1] = SRGB8_TO_LINEAR[bytes[index + 1]] * alpha;
    out[index + 2] = SRGB8_TO_LINEAR[bytes[index + 2]] * alpha;
    out[index + 3] = alpha;
  }
};

/**
 * Encode ONE linear-light premultiplied pixel back to straight-alpha sRGB8.
 *
 * Only the pixels a dab actually wrote are encoded: re-encoding an untouched pixel would be
 * correct to within rounding but would still be a write the stroke never asked for.
 */
export const encodeLinearPremulToSrgb8Pixel = (
  source: Float32Array,
  sourceIndex: number,
  target: Uint8ClampedArray,
  targetIndex: number
): void => {
  const alpha = Math.min(1, Math.max(0, source[sourceIndex + 3]));
  const alphaByte = Math.round(alpha * 255);
  if (!(alpha > ALPHA_EPSILON) || alphaByte === 0) {
    // Fully transparent, or so faint that its alpha byte is 0. Colour is meaningless there, and a
    // canvas stores such a pixel as 0,0,0,0, so write that instead of colour bytes under alpha 0.
    target[targetIndex] = 0;
    target[targetIndex + 1] = 0;
    target[targetIndex + 2] = 0;
    target[targetIndex + 3] = 0;
    return;
  }

  target[targetIndex] = Math.round(linearToSrgb(source[sourceIndex] / alpha) * 255);
  target[targetIndex + 1] = Math.round(linearToSrgb(source[sourceIndex + 1] / alpha) * 255);
  target[targetIndex + 2] = Math.round(linearToSrgb(source[sourceIndex + 2] / alpha) * 255);
  target[targetIndex + 3] = alphaByte;
};

/** `#rgb`, `#rrggbb` or the same without `#` to 0-255 bytes. Anything else is black, as `colorReplacement` does. */
export const parseHexColorBytes = (color: string): [number, number, number] => {
  const hex = typeof color === 'string' ? color.trim().replace(/^#/, '') : '';
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [0, 0, 0];

  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
};

/** An opaque sRGB8 colour as a linear-light premultiplied `[r, g, b, a]` quadruple. */
export const srgb8ToLinearPremulColor = (
  red: number,
  green: number,
  blue: number
): [number, number, number, number] => [
  SRGB8_TO_LINEAR[Math.min(255, Math.max(0, Math.round(red)))],
  SRGB8_TO_LINEAR[Math.min(255, Math.max(0, Math.round(green)))],
  SRGB8_TO_LINEAR[Math.min(255, Math.max(0, Math.round(blue)))],
  1,
];

// --- Oklab (Ottosson, 2020) --------------------------------------------------------------

/**
 * Linear sRGB to Oklab, written into `out[0..2]`.
 *
 * The cone responses are clamped to be non-negative BEFORE the cube root: a wide-gamut or
 * slightly negative linear value would otherwise reach `Math.cbrt` as a negative number and
 * silently invert the lightness axis.
 */
export const linearRgbToOklab = (red: number, green: number, blue: number, out: Float64Array): void => {
  const l = Math.cbrt(Math.max(0, 0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue));
  const m = Math.cbrt(Math.max(0, 0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue));
  const s = Math.cbrt(Math.max(0, 0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue));

  out[0] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
};

/** Oklab to linear sRGB, written into `out[0..2]`. NOT gamut mapped: see `oklabToGamutLinearRgb`. */
export const oklabToLinearRgb = (lightness: number, a: number, b: number, out: Float64Array): void => {
  const l = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const m = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const s = lightness - 0.0894841775 * a - 1.291485548 * b;
  const l3 = l * l * l;
  const m3 = m * m * m;
  const s3 = s * s * s;

  out[0] = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  out[1] = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  out[2] = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
};

/** Slack that keeps a colour sitting exactly on the gamut boundary from being "clipped" by rounding noise. */
const GAMUT_SLACK = 1e-6;

const inGamut = (rgb: Float64Array, hdr: boolean): boolean =>
  rgb[0] >= -GAMUT_SLACK &&
  rgb[1] >= -GAMUT_SLACK &&
  rgb[2] >= -GAMUT_SLACK &&
  (hdr || (rgb[0] <= 1 + GAMUT_SLACK && rgb[1] <= 1 + GAMUT_SLACK && rgb[2] <= 1 + GAMUT_SLACK));

/** Bisection steps for the chroma search: 2^-18 of the chroma range is far below one 8-bit level. */
const GAMUT_CLIP_STEPS = 18;

/**
 * Oklab to an in-gamut linear sRGB colour, written into `out[0..2]`.
 *
 * A colour already inside the gamut is returned untouched. Otherwise chroma is attenuated
 * along CONSTANT HUE and constant lightness towards the achromatic axis `(L, 0, 0)`, which is
 * always in gamut for `L` in 0-1, by bisection (the spec permits "Halley/bisection"; bisection
 * cannot diverge and only runs for the rare out-of-gamut pixel). `hdr` lifts the upper bound.
 */
export const oklabToGamutLinearRgb = (
  lightness: number,
  a: number,
  b: number,
  hdr: boolean,
  out: Float64Array
): void => {
  const clampedLightness = hdr ? Math.max(0, lightness) : Math.min(1, Math.max(0, lightness));
  oklabToLinearRgb(clampedLightness, a, b, out);
  if (inGamut(out, hdr)) {
    out[0] = Math.max(0, out[0]);
    out[1] = Math.max(0, out[1]);
    out[2] = Math.max(0, out[2]);
    if (!hdr) {
      out[0] = Math.min(1, out[0]);
      out[1] = Math.min(1, out[1]);
      out[2] = Math.min(1, out[2]);
    }
    return;
  }

  let low = 0;
  let high = 1;
  for (let step = 0; step < GAMUT_CLIP_STEPS; step++) {
    const mid = (low + high) / 2;
    oklabToLinearRgb(clampedLightness, a * mid, b * mid, out);
    if (inGamut(out, hdr)) low = mid;
    else high = mid;
  }

  oklabToLinearRgb(clampedLightness, a * low, b * low, out);
  out[0] = Math.max(0, hdr ? out[0] : Math.min(1, out[0]));
  out[1] = Math.max(0, hdr ? out[1] : Math.min(1, out[1]));
  out[2] = Math.max(0, hdr ? out[2] : Math.min(1, out[2]));
};
