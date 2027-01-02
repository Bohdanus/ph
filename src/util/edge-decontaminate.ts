import { decontaminateForeground, MAX_DECONTAMINATION_PIXELS } from './color-decontaminate.ts';

/**
 * Adapter between canvas pixels (8-bit sRGB, straight alpha) and `decontaminateForeground`
 * (linear-light floats). It is what selection cut-outs use to remove source-background colour from
 * their semi-transparent rim.
 *
 * PRECONDITION: `coverage` must be a real compositing matte, i.e. `I = a*F + (1 - a)*B` must hold for
 * the source pixels at that coverage (a matting or guided-filter result). It must NOT be a synthetic
 * feather ramp over clean pixels: there the pixels are pure foreground or pure background, the model
 * reads them as mixtures, and it pushes their colour away from the background (measured: pure yellow
 * at ramp coverage 0.6 comes out oversaturated, clean cyan outside the shape turns yellowish).
 * `copyFeatheredPolygonSelectionToCanvas` and the raster-mask branch of `copySelectionToCanvas` produce
 * exactly such ramps, so this module is deliberately not wired into them.
 *
 * NOT IDEMPOTENT. Run it once, on the original photo pixels. A decontaminated rim pixel paired with the
 * same coverage no longer looks like a mixture (its colour is already the foreground), so a second pass
 * reads it as one and overshoots: measured on a clean gradient rim, the worst rim error went from 4 to
 * 51 byte levels after two passes.
 *
 * The caller passes the coverage the cut-out is about to multiply into the alpha channel. This
 * function only rewrites the RGB of rim pixels (coverage 2..253 of 255, the maths module's
 * `0.005 < a < 0.995` band); every other byte, and every alpha byte, is left alone, so applying the
 * result of a later `alpha * coverage` step is unchanged.
 */

/** Cut-outs larger than this are left untouched: the maths needs about 45 bytes per pixel. */
export const MAX_EDGE_DECONTAMINATION_PIXELS = MAX_DECONTAMINATION_PIXELS;

/** `coverage / 255` strictly above 0.005 and strictly below 0.995. */
const RIM_MIN_COVERAGE = 2;
const RIM_MAX_COVERAGE = 253;

const SRGB_BYTE_TO_LINEAR = (() => {
  const table = new Float32Array(256);
  for (let value = 0; value < 256; value += 1) {
    const channel = value / 255;
    table[value] = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }
  return table;
})();

export function linearToSrgbByte(linear: number): number {
  const clamped = linear <= 0 ? 0 : linear >= 1 ? 1 : linear;
  const channel = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.round(channel * 255);
}

export function srgbByteToLinear(value: number): number {
  return SRGB_BYTE_TO_LINEAR[value] ?? 0;
}

export type DecontaminableImage = {
  /** RGBA, straight alpha. Rewritten in place for rim pixels. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

/**
 * Replaces the colour of rim pixels with the estimated uncontaminated foreground.
 *
 * Returns `true` when at least one byte changed. Returns `false`, leaving the image untouched, when
 * decontamination does not apply:
 * - `amount` is not a positive number, or buffers do not match the dimensions;
 * - the image exceeds `MAX_EDGE_DECONTAMINATION_PIXELS`;
 * - there is no rim pixel;
 * - any pixel has source alpha below 255. Straight RGB of translucent pixels cannot be trusted as a
 *   seed, and the premultiplied-input rule of the spec needs an unpremultiply pass that is not done
 *   here, so a source with its own transparency is skipped rather than guessed at.
 */
export function decontaminateImageEdges(image: DecontaminableImage, coverage: Uint8Array, amount = 1): boolean {
  const { data, width, height } = image;
  const pixelCount = width * height;
  if (!Number.isFinite(amount) || amount <= 0) return false;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return false;
  if (data.length !== pixelCount * 4 || coverage.length !== pixelCount) return false;
  if (pixelCount > MAX_EDGE_DECONTAMINATION_PIXELS) return false;

  let hasRim = false;
  for (let index = 0; index < pixelCount; index += 1) {
    if (data[index * 4 + 3] !== 255) return false;
    const value = coverage[index];
    if (value >= RIM_MIN_COVERAGE && value <= RIM_MAX_COVERAGE) hasRim = true;
  }
  if (!hasRim) return false;

  const rgb = new Float32Array(pixelCount * 3);
  const alpha = new Float32Array(pixelCount);
  for (let index = 0; index < pixelCount; index += 1) {
    rgb[index * 3] = SRGB_BYTE_TO_LINEAR[data[index * 4]];
    rgb[index * 3 + 1] = SRGB_BYTE_TO_LINEAR[data[index * 4 + 1]];
    rgb[index * 3 + 2] = SRGB_BYTE_TO_LINEAR[data[index * 4 + 2]];
    alpha[index] = coverage[index] / 255;
  }

  const foreground = decontaminateForeground({ width, height, rgb, alpha }, { amount: Math.min(1, amount) });

  let changed = false;
  for (let index = 0; index < pixelCount; index += 1) {
    const value = coverage[index];
    if (value < RIM_MIN_COVERAGE || value > RIM_MAX_COVERAGE) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      const next = linearToSrgbByte(foreground[index * 3 + channel]);
      if (data[index * 4 + channel] !== next) {
        data[index * 4 + channel] = next;
        changed = true;
      }
    }
  }
  return changed;
}
