/**
 * Chart: the 5x clipped night chart (PEWORK-213, pass 2).
 *
 * The card names "a 5x clipped night chart" and nothing more, so this file states the simplest
 * reading that is useful and says what it leaves out. A night scene is mostly dark, and a capture that
 * multiplies it by a gain of 5 clips whatever the gain pushes past 1.0. The chart is that capture:
 * a dark scene, scaled 5x, clipped at 1.0, stored as LINEAR float32.
 *
 * Construction (all integers, no transcendental function).
 *  - 256 x 128 pixels. The SCENE is a gradient in both directions, scene(x, y) = (4x + y) / 4096 in
 *    linear light: 0 at the top left, 0.28 at the bottom right, every value a multiple of 2^-12 and so
 *    exact in float32. Its dark end is dark: the first column steps from 0 to 0.031 over 128 rows,
 *    1/4096 = 2.4e-4 per step.
 *  - The CHART is clipped(x, y) = min(5 * scene(x, y), 1), exactly as float32 (5 * n / 4096 is exact
 *    for n <= 1147). The gain reaches 1.0 where scene = 0.2, that is where 4x + y >= 820: 8,512 of
 *    the 32,768 pixels (26 percent) are on the clipped plateau at exactly 1.0 and 24,256 are below it.
 *    The chart takes 821 distinct values: 820 below the plateau and the plateau itself.
 *
 * What a pipeline must PRESERVE, and the metric for each (`nightPreservation`):
 *  - the DARK REGION (the 24,256 pixels under the plateau) with the relative error a half-precision
 *    texture is entitled to: `darkMaxRelativeError`, the largest |test - chart| / chart over those
 *    pixels where the chart is above zero. Round to nearest half precision keeps 11 significant bits:
 *    at most 2^-11 = 4.9e-4, which is what the independent run measures (4.87e-4); the tolerance
 *    for a GPU store is one half-precision step, 2^-10 = 9.8e-4. An 8-bit store of the same values
 *    is wrong by 100 percent at the darkest pixels (the independent run: 1.0).
 *  - the PLATEAU exactly: `plateauMisses` counts plateau pixels that are not exactly 1.0, and
 *    `plateauPixels` counts the pixels that are, which must be 8,512. Clipped detail is gone for good;
 *    what must not happen is a pipeline that moves the clip line or bends the plateau.
 *  - the EXPOSURE RECOVERY of the dark region: `recoveryMaxError`, the largest |test / 5 - scene| over
 *    the dark pixels, that is, dividing the gain back out must give the scene. Exactly 0 for the chart
 *    itself, and one half-precision step relative for a half store.
 * What is NOT preserved, by construction: the 8,512 pixels whose scene value is 0.2 or more. The chart
 * does not claim to model a camera (no noise, no tone curve, no colour); it is a deterministic
 * gradient with a known clip line.
 */
export const NIGHT_WIDTH = 256;
export const NIGHT_HEIGHT = 128;
export const NIGHT_GAIN = 5;
export const NIGHT_CLIP = 1;
/** The scene is (4x + y) / NIGHT_DENOMINATOR in linear light. */
export const NIGHT_DENOMINATOR = 4096;

/** The scene before the gain, `NIGHT_WIDTH * NIGHT_HEIGHT` float32 values, row-major. */
export function nightScene(): Float32Array {
  const out = new Float32Array(NIGHT_WIDTH * NIGHT_HEIGHT);
  for (let y = 0; y < NIGHT_HEIGHT; y++) {
    for (let x = 0; x < NIGHT_WIDTH; x++) out[y * NIGHT_WIDTH + x] = (4 * x + y) / NIGHT_DENOMINATOR;
  }
  return out;
}

/** The chart: the scene times `NIGHT_GAIN`, clipped at `NIGHT_CLIP`. */
export function nightClipped(scene: ArrayLike<number> = nightScene()): Float32Array {
  const out = new Float32Array(scene.length);
  for (let i = 0; i < scene.length; i++) out[i] = Math.min(NIGHT_GAIN * scene[i]!, NIGHT_CLIP);
  return out;
}

/** Grey values as interleaved RGBA, alpha 1: what a colour texture is given. */
export function greyToRgba(values: ArrayLike<number>): Float32Array {
  const out = new Float32Array(values.length * 4);
  for (let i = 0; i < values.length; i++) out.set([values[i]!, values[i]!, values[i]!, 1], i * 4);
  return out;
}

/** One channel (0 = red) of interleaved RGBA, as a plain array of values. */
export function rgbaChannel(rgba: ArrayLike<number>, channel: number): Float32Array {
  const out = new Float32Array(Math.floor(rgba.length / 4));
  for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + channel]!;
  return out;
}

export type NightPreservation = {
  /** Pixels under the plateau (the dark region). */
  darkPixels: number;
  /** Pixels of `test` that are exactly 1.0 where the chart is on the plateau. */
  plateauPixels: number;
  /** Plateau pixels of the chart where `test` is not exactly 1.0. */
  plateauMisses: number;
  /** Largest relative error over the dark pixels where the chart is above zero. */
  darkMaxRelativeError: number;
  /** Largest |test / gain - scene| over the dark pixels. */
  recoveryMaxError: number;
};

/**
 * Compares `test` (`NIGHT_WIDTH * NIGHT_HEIGHT` values, the chart after some pipeline) with the chart.
 * Every field is NaN when `test` has the wrong length or holds a non-finite value.
 */
export function nightPreservation(test: ArrayLike<number>): NightPreservation {
  const scene = nightScene();
  const chart = nightClipped(scene);
  const invalid: NightPreservation = {
    darkPixels: Number.NaN,
    plateauPixels: Number.NaN,
    plateauMisses: Number.NaN,
    darkMaxRelativeError: Number.NaN,
    recoveryMaxError: Number.NaN,
  };
  if (test.length !== chart.length) return invalid;
  let darkPixels = 0;
  let plateauPixels = 0;
  let plateauMisses = 0;
  let darkMaxRelativeError = 0;
  let recoveryMaxError = 0;
  for (let i = 0; i < chart.length; i++) {
    const value = test[i]!;
    if (!Number.isFinite(value)) return invalid;
    if (chart[i]! >= NIGHT_CLIP) {
      if (value === NIGHT_CLIP) plateauPixels += 1;
      else plateauMisses += 1;
      continue;
    }
    darkPixels += 1;
    if (chart[i]! > 0) darkMaxRelativeError = Math.max(darkMaxRelativeError, Math.abs(value - chart[i]!) / chart[i]!);
    recoveryMaxError = Math.max(recoveryMaxError, Math.abs(value / NIGHT_GAIN - scene[i]!));
  }
  return { darkPixels, plateauPixels, plateauMisses, darkMaxRelativeError, recoveryMaxError };
}
