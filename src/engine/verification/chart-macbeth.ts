/**
 * Chart: a 24-patch Macbeth / ColorChecker fixture and a skin-tone ramp (PEWORK-213, pass 2).
 *
 * WHAT THIS IS NOT. The 24 sRGB 8-bit triples below are COMMONLY PUBLISHED APPROXIMATIONS of the
 * ColorChecker Classic patches. Their source could not be verified when this file was written: no
 * measurement, no vendor table and no standard was available to check them against, and they were
 * transcribed from a recalled table. The harness therefore NEVER claims colorimetric accuracy of
 * them. They are used as a DETERMINISTIC FIXTURE only: 24 well-spread, named colours (a hue circle of
 * saturated and muted patches, two skin tones and a six-step neutral ramp) whose round trip through a
 * colour path can be measured against themselves. A wrong digit in the table would still be a fixed
 * input, and the round trip would still measure the path. The repository already carries one of the
 * values, "light skin" #c29682 (194, 150, 130), in `src/util/__tests__/scene-linear-tonal.test.ts`;
 * it agrees with this table, and no other copy of the table exists in the repository.
 *
 * The chart. 6 columns by 4 rows of patches in the order below (dark skin first, black last, the
 * neutral ramp along the bottom row), each patch `MACBETH_PATCH_SIZE` = 16 px square, no gaps: 96 x 64
 * pixels. Each pixel holds the patch colour as LINEAR light, RGBA float32, alpha 1. The decode from
 * sRGB 8-bit uses the repository's table-driven `srgbDecode8`, built from `+ - * /` only, so the same
 * float32 bytes come out on every engine; a pinned digest in the test says so.
 *
 * What the harness measures with it: a ROUND TRIP. The linear colours go through a half-precision
 * (rgba16float) texture, on the CPU by `quantizeToHalf` and on the GPU by a compute-shader store, and
 * come back. The metric is the largest delta E_OK (unscaled Oklab distance, see `metrics.ts`)
 * between each pixel and its original, with a tolerance of 5e-4 (half precision keeps 11 significant
 * bits, a relative error of 2^-11 = 4.9e-4 per channel, which costs 9.4e-5 in delta E_OK at the
 * worst patch, white, and 3.0e-4 if a conversion is one half-precision step off), and the 8-bit sRGB
 * codes of the result against the original's, as the number of pixels whose code changed
 * (`codeMismatches`) and the largest change in any channel (`maxCodeDelta`). For the PATCHES the first
 * must be 0: a patch colour is an 8-bit code, which sits at least 0.47 percent (relative, in linear
 * light) from the threshold where it would round to a neighbour, and a half-precision step is 0.1
 * percent. It does not hold for a colour that is not a code, such as a step of the skin ramp: that one
 * may lie any distance from a threshold, so a conversion that is a step off on one adapter and not
 * on another (the micro-ramp measured exactly that) can flip its code. A code cannot move by two, a
 * code spacing being at least 0.9 percent, so the ramp's gate is `maxCodeDelta` <= 1.
 *
 * The skin-tone ramp. `SKIN_RAMP_STEPS` = 33 colours from patch 0 (dark skin, 115, 82, 68) to patch 1
 * (light skin, 194, 150, 130), derived from the patches by a straight blend IN LINEAR LIGHT:
 * colour k is `dark + (light - dark) * k / 32` per channel, k = 0..32, in float64 from the decoded
 * patch values, then rounded to float32. Linear light is where light adds, so the ramp reads as the
 * same skin lit more brightly, not as a blend of encoded numbers; it is a ramp BETWEEN TWO
 * APPROXIMATE PATCHES, not a measured skin gamut. Step 0 equals dark skin and step 32 equals light
 * skin exactly. Its colours are not 8-bit codes (see above): through round-to-nearest binary16 none of
 * the 33 changes code, and on Apple's Metal adapter one does, by one code. In Oklab the ramp rises in lightness from 0.470 to 0.709, each step 0.0053 to 0.0116
 * in delta E_OK, 0.239 in all, so a quantisation of the ramp at 1e-4 cannot reverse a step.
 *
 * Expected values (digests, the 33 8-bit codes, the worst-case delta E_OK) come from an independent
 * Python implementation that decodes with `pow`, converts to binary16 with `struct`, and has its own
 * Oklab; they are pinned in `chart-macbeth.test.ts`.
 */
import { quantizeToHalf } from '../backends/webgpu/half.ts';
import { linearToSrgb8, srgbDecode8 } from '../../filters/deterministic-math.ts';
import { deltaEOkLinearRgb, linearSrgbToOklab } from './metrics.ts';

export type Srgb8 = readonly [number, number, number];
export type MacbethPatch = { readonly name: string; readonly srgb8: Srgb8 };

/** The 24 patches, in chart order. Approximations; see the file comment. */
export const MACBETH_PATCHES: readonly MacbethPatch[] = [
  { name: 'dark skin', srgb8: [115, 82, 68] },
  { name: 'light skin', srgb8: [194, 150, 130] },
  { name: 'blue sky', srgb8: [98, 122, 157] },
  { name: 'foliage', srgb8: [87, 108, 67] },
  { name: 'blue flower', srgb8: [133, 128, 177] },
  { name: 'bluish green', srgb8: [103, 189, 170] },
  { name: 'orange', srgb8: [214, 126, 44] },
  { name: 'purplish blue', srgb8: [80, 91, 166] },
  { name: 'moderate red', srgb8: [193, 90, 99] },
  { name: 'purple', srgb8: [94, 60, 108] },
  { name: 'yellow green', srgb8: [157, 188, 64] },
  { name: 'orange yellow', srgb8: [224, 163, 46] },
  { name: 'blue', srgb8: [56, 61, 150] },
  { name: 'green', srgb8: [70, 148, 73] },
  { name: 'red', srgb8: [175, 54, 60] },
  { name: 'yellow', srgb8: [231, 199, 31] },
  { name: 'magenta', srgb8: [187, 86, 149] },
  { name: 'cyan', srgb8: [8, 133, 161] },
  { name: 'white', srgb8: [243, 243, 242] },
  { name: 'neutral 8', srgb8: [200, 200, 200] },
  { name: 'neutral 6.5', srgb8: [160, 160, 160] },
  { name: 'neutral 5', srgb8: [122, 122, 121] },
  { name: 'neutral 3.5', srgb8: [85, 85, 85] },
  { name: 'black', srgb8: [52, 52, 52] },
];

export const MACBETH_COLUMNS = 6;
export const MACBETH_ROWS = 4;
export const MACBETH_PATCH_SIZE = 16;
export const MACBETH_WIDTH = MACBETH_COLUMNS * MACBETH_PATCH_SIZE;
export const MACBETH_HEIGHT = MACBETH_ROWS * MACBETH_PATCH_SIZE;

/** The stated tolerance of the colour round trip, in unscaled Oklab distance. */
export const COLOUR_ROUND_TRIP_TOLERANCE = 5e-4;

/** Linear light for the patch at `index`, in float64: the table-driven sRGB decode of each channel. */
export function macbethPatchLinear(index: number): readonly [number, number, number] {
  const patch = MACBETH_PATCHES[index];
  if (!patch) return [Number.NaN, Number.NaN, Number.NaN];
  return [srgbDecode8(patch.srgb8[0]), srgbDecode8(patch.srgb8[1]), srgbDecode8(patch.srgb8[2])];
}

/** The chart as linear RGBA float32, row-major, alpha 1: `MACBETH_WIDTH * MACBETH_HEIGHT * 4` samples. */
export function macbethLinearRgba(): Float32Array {
  const out = new Float32Array(MACBETH_WIDTH * MACBETH_HEIGHT * 4);
  for (let y = 0; y < MACBETH_HEIGHT; y++) {
    for (let x = 0; x < MACBETH_WIDTH; x++) {
      const patch = Math.floor(y / MACBETH_PATCH_SIZE) * MACBETH_COLUMNS + Math.floor(x / MACBETH_PATCH_SIZE);
      const [r, g, b] = macbethPatchLinear(patch);
      out.set([r, g, b, 1], (y * MACBETH_WIDTH + x) * 4);
    }
  }
  return out;
}

/** The 8-bit sRGB code of every pixel of the chart: the patch it lies in, three bytes per pixel. */
export function macbethSrgb8(): Uint8Array {
  const out = new Uint8Array(MACBETH_WIDTH * MACBETH_HEIGHT * 3);
  for (let y = 0; y < MACBETH_HEIGHT; y++) {
    for (let x = 0; x < MACBETH_WIDTH; x++) {
      const patch = Math.floor(y / MACBETH_PATCH_SIZE) * MACBETH_COLUMNS + Math.floor(x / MACBETH_PATCH_SIZE);
      out.set(MACBETH_PATCHES[patch]!.srgb8, (y * MACBETH_WIDTH + x) * 3);
    }
  }
  return out;
}

export const SKIN_RAMP_STEPS = 33;
/** Indices into `MACBETH_PATCHES`: the ramp runs from dark skin to light skin. */
export const SKIN_RAMP_FROM = 0;
export const SKIN_RAMP_TO = 1;

/** The skin-tone ramp as linear RGBA float32, one pixel per step, alpha 1: `SKIN_RAMP_STEPS * 4` samples. */
export function skinRampLinearRgba(): Float32Array {
  const from = macbethPatchLinear(SKIN_RAMP_FROM);
  const to = macbethPatchLinear(SKIN_RAMP_TO);
  const out = new Float32Array(SKIN_RAMP_STEPS * 4);
  for (let k = 0; k < SKIN_RAMP_STEPS; k++) {
    const t = k / (SKIN_RAMP_STEPS - 1);
    out.set(
      [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t, 1],
      k * 4
    );
  }
  return out;
}

/** The 8-bit sRGB code of every pixel of an RGBA image of linear light: three bytes per pixel, alpha dropped. */
export function linearRgbaToSrgb8(rgba: ArrayLike<number>): Uint8Array {
  const pixels = Math.floor(rgba.length / 4);
  const out = new Uint8Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) out[i * 3 + c] = linearToSrgb8(rgba[i * 4 + c]!);
  }
  return out;
}

/** The same image after a trip through binary16, rounded to nearest even, as the CPU does it. */
export function viaHalf(rgba: ArrayLike<number>): Float32Array {
  const out = new Float32Array(rgba.length);
  for (let i = 0; i < rgba.length; i++) out[i] = quantizeToHalf(rgba[i]!);
  return out;
}

export type ColourRoundTrip = {
  /** Largest delta E_OK between a pixel of the reference and the same pixel of the test. */
  maxDeltaE: number;
  /** Pixels whose 8-bit sRGB code differs from the reference's in any channel. */
  codeMismatches: number;
  /** The largest difference between a channel's 8-bit sRGB code in the test and in the reference. */
  maxCodeDelta: number;
  /** The largest difference between the alpha of a pixel in the test and in the reference (not part of delta E). */
  maxAlphaDelta: number;
};

/**
 * Compares `test` with `reference`, both RGBA linear light of the same length: the largest delta E_OK,
 * how many pixels re-encode to a different 8-bit code, by how many codes at most, and the largest
 * change of alpha (delta E sees only RGB; a store that dropped alpha would otherwise pass). All are NaN
 * when the comparison cannot be made (different lengths, empty, not a whole number of pixels, a
 * non-finite sample).
 */
export function colourRoundTrip(reference: ArrayLike<number>, test: ArrayLike<number>): ColourRoundTrip {
  const n = reference.length;
  const invalid: ColourRoundTrip = {
    maxDeltaE: Number.NaN,
    codeMismatches: Number.NaN,
    maxCodeDelta: Number.NaN,
    maxAlphaDelta: Number.NaN,
  };
  if (n === 0 || n !== test.length || n % 4 !== 0) return invalid;
  let worst = 0;
  let mismatches = 0;
  let maxCodeDelta = 0;
  let maxAlphaDelta = 0;
  for (let i = 0; i < n; i += 4) {
    const a = [reference[i]!, reference[i + 1]!, reference[i + 2]!] as const;
    const b = [test[i]!, test[i + 1]!, test[i + 2]!] as const;
    const d = deltaEOkLinearRgb(a, b);
    if (Number.isNaN(d)) return invalid;
    if (d > worst) worst = d;
    const alphaDelta = Math.abs(reference[i + 3]! - test[i + 3]!);
    if (Number.isNaN(alphaDelta)) return invalid;
    if (alphaDelta > maxAlphaDelta) maxAlphaDelta = alphaDelta;
    let changed = false;
    for (let c = 0; c < 3; c++) {
      const delta = Math.abs(linearToSrgb8(a[c]!) - linearToSrgb8(b[c]!));
      if (delta > 0) changed = true;
      if (delta > maxCodeDelta) maxCodeDelta = delta;
    }
    if (changed) mismatches += 1;
  }
  return { maxDeltaE: worst, codeMismatches: mismatches, maxCodeDelta, maxAlphaDelta };
}

export type RampShape = {
  /** Oklab lightness of the first and last step. */
  lightnessFirst: number;
  lightnessLast: number;
  /** The smallest rise in lightness from one step to the next; positive for a ramp that never reverses. */
  minLightnessStep: number;
};

/** The lightness (Oklab L) of an RGBA linear ramp of one pixel per step. NaN fields for an input with fewer than two pixels. */
export function rampShape(rgba: ArrayLike<number>): RampShape {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels < 2) return { lightnessFirst: Number.NaN, lightnessLast: Number.NaN, minLightnessStep: Number.NaN };
  const lightness = (i: number) => linearSrgbToOklab(rgba[i * 4]!, rgba[i * 4 + 1]!, rgba[i * 4 + 2]!)[0];
  let minStep = Number.POSITIVE_INFINITY;
  for (let i = 1; i < pixels; i++) minStep = Math.min(minStep, lightness(i) - lightness(i - 1));
  return { lightnessFirst: lightness(0), lightnessLast: lightness(pixels - 1), minLightnessStep: minStep };
}
