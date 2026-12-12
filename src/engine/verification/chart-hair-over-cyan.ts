/**
 * Chart: hair over a cyan field (PEWORK-213, pass 2).
 *
 * The card asks for "a thin-line/hair alpha mask over a cyan field" with the metric "edge colour
 * contamination or matte error against the analytic composite". This is the simplest reading: a
 * dark hair colour covers a cyan background through a known, deterministic matte of thin strands, and
 * a CUTOUT (recover the hair from the composite) is judged against the matte and the hair colour the
 * chart was built from. It is a generator, not a file.
 *
 * Construction.
 *  - 128 x 96 pixels. FOREGROUND (hair) colour `HAIR_FOREGROUND` = (0.0625, 0.03125, 0.015625) and
 *    BACKGROUND (cyan) colour `HAIR_BACKGROUND` = (0, 0.75, 0.875), both LINEAR light, every
 *    component a multiple of 2^-6 and so exact.
 *  - Six STRANDS, straight and slightly off vertical, each a band of constant horizontal width: the
 *    band's centre line crosses row 48 at x0 and moves one pixel sideways every |run| rows (to the
 *    right going down for a positive run, to the left for a negative one). Widths run from 0.5 px, a
 *    strand no pixel of which is more than half covered, to 2 px:
 *
 *        x0 (px)   run   width (px)
 *        14        +11   1.0
 *        36.5      -9    1.5
 *        58        +14   0.75
 *        80.25     -12   1.25
 *        101       +10   2.0
 *        118.5     -16   0.5
 *
 *  - The MATTE alpha of a pixel is the fraction of a 16 x 16 grid of samples inside the pixel that lie
 *    in a strand, k / 256. A sample lies in a strand where |run * (x - x0) - (y - 48)| < |run| * w / 2,
 *    in integer units of 1/32 pixel, ties outside; the test is integer arithmetic, so the matte is the
 *    same on every engine. 1,258 pixels have a non-zero alpha, 1,102 of them a fractional one, and 960
 *    of those have alpha at least 1/8.
 *  - The COMPOSITE is the analytic over operation, color = alpha * hair + (1 - alpha) * cyan, per
 *    channel in float64, rounded to float32. With these dyadic colours and 8-bit alphas every product
 *    and sum is exact, so the float32 composite carries no rounding at all.
 *
 * The cutout and its metrics. The cutout used as the reference is the DIFFERENCE MATTE, exact for a
 * two-colour composite whose colours are known:
 *    alpha_hat = clamp(((C - cyan) . (hair - cyan)) / |hair - cyan|^2, 0, 1)
 *    hair_hat  = (C - (1 - alpha_hat) * cyan) / alpha_hat          (the straight foreground colour)
 *  - MATTE ERROR: the largest |alpha_hat - alpha| over all pixels.
 *  - EDGE COLOUR CONTAMINATION: the largest delta E_OK (unscaled Oklab distance) between `hair_hat`
 *    and the true hair colour over the EDGE pixels the cutout keeps: those whose true alpha is below 1
 *    and whose estimate is at least `HAIR_MIN_ALPHA` = 1/8. Below that, a pixel carries too little hair
 *    for its colour to be recovered through half precision (the error is divided by alpha). Cyan left
 *    in the hair's fringe shows up here as a distance from the hair colour.
 *  - NEGATIVE CONTROL, the HARD KEY: alpha_hat is 1 where the difference matte reads at least 0.5 and 0
 *    elsewhere, and a kept pixel keeps the composite colour as its foreground colour (the usual
 *    "cut it out at the threshold" result). Its matte error is 0.5 and its fringe is cyan-contaminated
 *    by a delta E_OK of 0.363 (the independent run), which a cutout of any quality must beat.
 *
 * Expected values (digests, counts, errors) come from an independent Python implementation of the
 * strand test and the metrics, and are pinned in `chart-hair-over-cyan.test.ts`.
 */
import { deltaEOkLinearRgb } from './metrics.ts';

export const HAIR_WIDTH = 128;
export const HAIR_HEIGHT = 96;
export const HAIR_SUPERSAMPLE = 16;
export const HAIR_REFERENCE_ROW = 48;
export const HAIR_MIN_ALPHA = 0.125;

export const HAIR_FOREGROUND: readonly [number, number, number] = [0.0625, 0.03125, 0.015625];
export const HAIR_BACKGROUND: readonly [number, number, number] = [0, 0.75, 0.875];

export type HairStrand = { readonly x0: number; readonly run: number; readonly width: number };
/** The strands, as in the table of the file comment. */
export const HAIR_STRANDS: readonly HairStrand[] = [
  { x0: 14, run: 11, width: 1 },
  { x0: 36.5, run: -9, width: 1.5 },
  { x0: 58, run: 14, width: 0.75 },
  { x0: 80.25, run: -12, width: 1.25 },
  { x0: 101, run: 10, width: 2 },
  { x0: 118.5, run: -16, width: 0.5 },
];

/** Units of 1/32 pixel per pixel: the supersampling grid has 16 samples a side, so sample positions are odd multiples of 1/32. */
const UNITS = 2 * HAIR_SUPERSAMPLE;

/** The matte: `HAIR_WIDTH * HAIR_HEIGHT` float32 alpha values k / 256, row-major. */
export function hairAlpha(): Float32Array {
  const out = new Float32Array(HAIR_WIDTH * HAIR_HEIGHT);
  const strands = HAIR_STRANDS.map((s) => ({
    x0: s.x0 * UNITS,
    run: s.run,
    reach: (Math.abs(s.run) * s.width * UNITS) / 2,
  }));
  const referenceRow = HAIR_REFERENCE_ROW * UNITS;
  for (let py = 0; py < HAIR_HEIGHT; py++) {
    for (let px = 0; px < HAIR_WIDTH; px++) {
      let covered = 0;
      for (let j = 0; j < HAIR_SUPERSAMPLE; j++) {
        const y = UNITS * py + 2 * j + 1;
        for (let i = 0; i < HAIR_SUPERSAMPLE; i++) {
          const x = UNITS * px + 2 * i + 1;
          for (const s of strands) {
            if (Math.abs(s.run * (x - s.x0) - (y - referenceRow)) < s.reach) {
              covered += 1;
              break;
            }
          }
        }
      }
      out[py * HAIR_WIDTH + px] = covered / (HAIR_SUPERSAMPLE * HAIR_SUPERSAMPLE);
    }
  }
  return out;
}

/** The analytic composite as linear RGBA float32, alpha 1: `HAIR_WIDTH * HAIR_HEIGHT * 4` samples. */
export function hairComposite(alpha: ArrayLike<number> = hairAlpha()): Float32Array {
  const out = new Float32Array(alpha.length * 4);
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i]!;
    for (let c = 0; c < 3; c++) out[i * 4 + c] = a * HAIR_FOREGROUND[c]! + (1 - a) * HAIR_BACKGROUND[c]!;
    out[i * 4 + 3] = 1;
  }
  return out;
}

/** The difference matte of an RGBA composite over the chart's cyan: `alpha_hat` per pixel, clamped to 0..1. */
export function differenceMatte(rgba: ArrayLike<number>): Float64Array {
  const pixels = Math.floor(rgba.length / 4);
  const out = new Float64Array(pixels);
  const span = HAIR_FOREGROUND.map((v, c) => v - HAIR_BACKGROUND[c]!);
  const norm = span.reduce((sum, v) => sum + v * v, 0);
  for (let i = 0; i < pixels; i++) {
    let dot = 0;
    for (let c = 0; c < 3; c++) dot += (rgba[i * 4 + c]! - HAIR_BACKGROUND[c]!) * span[c]!;
    // Written so a NaN sample stays NaN: Math.min and Math.max both return NaN for it.
    out[i] = Math.min(1, Math.max(0, dot / norm));
  }
  return out;
}

/** The hard key of a matte estimate: 1 where it reads at least `threshold`, 0 elsewhere. */
export function hardKey(alphaHat: ArrayLike<number>, threshold = 0.5): Float64Array {
  const out = new Float64Array(alphaHat.length);
  for (let i = 0; i < alphaHat.length; i++) out[i] = alphaHat[i]! >= threshold ? 1 : 0;
  return out;
}

/** The largest |estimate - truth| over all pixels; NaN for a length mismatch, an empty input or a non-finite value. */
export function matteError(alphaHat: ArrayLike<number>, alpha: ArrayLike<number> = hairAlpha()): number {
  if (alphaHat.length === 0 || alphaHat.length !== alpha.length) return Number.NaN;
  let worst = 0;
  for (let i = 0; i < alpha.length; i++) {
    const d = Math.abs(alphaHat[i]! - alpha[i]!);
    if (Number.isNaN(d)) return Number.NaN;
    if (d > worst) worst = d;
  }
  return worst;
}

/**
 * The largest delta E_OK between the straight foreground colour a cutout recovers, (C - (1 - a) * cyan)
 * / a, and the true hair colour, over the edge pixels the cutout keeps (see the file comment). 0 when
 * it keeps none. NaN for a length mismatch, an empty input or a non-finite sample.
 */
export function edgeContamination(
  rgba: ArrayLike<number>,
  alphaHat: ArrayLike<number>,
  alpha: ArrayLike<number> = hairAlpha()
): number {
  if (alpha.length === 0 || alphaHat.length !== alpha.length || rgba.length !== alpha.length * 4) return Number.NaN;
  let worst = 0;
  for (let i = 0; i < alpha.length; i++) {
    const a = alphaHat[i]!;
    if (Number.isNaN(a) || Number.isNaN(alpha[i]!)) return Number.NaN;
    if (!(a >= HAIR_MIN_ALPHA) || !(alpha[i]! < 1)) continue;
    const hair: [number, number, number] = [0, 0, 0];
    for (let c = 0; c < 3; c++) hair[c] = (rgba[i * 4 + c]! - (1 - a) * HAIR_BACKGROUND[c]!) / a;
    const d = deltaEOkLinearRgb(hair, HAIR_FOREGROUND);
    if (Number.isNaN(d)) return Number.NaN;
    if (d > worst) worst = d;
  }
  return worst;
}

export type CutoutReport = { matteError: number; edgeContamination: number };

/** Both metrics for the difference-matte cutout of `rgba` (default: the chart's own composite). */
export function differenceMatteReport(rgba: ArrayLike<number> = hairComposite()): CutoutReport {
  const alphaHat = differenceMatte(rgba);
  return { matteError: matteError(alphaHat), edgeContamination: edgeContamination(rgba, alphaHat) };
}

/** Both metrics for the hard-key cutout of `rgba`: the negative control. */
export function hardKeyReport(rgba: ArrayLike<number> = hairComposite()): CutoutReport {
  const alphaHat = hardKey(differenceMatte(rgba));
  return { matteError: matteError(alphaHat), edgeContamination: edgeContamination(rgba, alphaHat) };
}
