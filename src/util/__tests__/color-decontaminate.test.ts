import { describe, expect, it } from 'vitest';

import {
  DECONTAMINATION_BAND_MAX_ALPHA,
  DECONTAMINATION_BAND_MIN_ALPHA,
  decontaminateForeground,
  premultiplyForeground,
  projectionGains,
  type DecontaminationInput,
} from '../color-decontaminate.ts';

type Rgb = readonly [number, number, number];

/** Linear sRGB to Oklab (Ottosson), used only to measure colour error. */
function toOklab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function deltaEOk(a: Rgb, b: Rgb): number {
  const labA = toOklab(a);
  const labB = toOklab(b);
  return Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
}

type Scene = {
  input: DecontaminationInput;
  /** Ground-truth straight foreground colour per pixel. */
  truth: Float32Array;
  /** Indices of the semi-transparent pixels. */
  band: number[];
};

type SceneSpec = {
  width: number;
  height: number;
  alphaAt: (x: number, y: number) => number;
  foregroundAt: (x: number, y: number) => Rgb;
  backgroundAt: (x: number, y: number) => Rgb;
};

function buildScene(spec: SceneSpec): Scene {
  const { width, height } = spec;
  const rgb = new Float32Array(width * height * 3);
  const alpha = new Float32Array(width * height);
  const truth = new Float32Array(width * height * 3);
  const band: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const a = spec.alphaAt(x, y);
      const f = spec.foregroundAt(x, y);
      const b = spec.backgroundAt(x, y);
      alpha[i] = a;
      for (let c = 0; c < 3; c++) {
        rgb[i * 3 + c] = a * f[c] + (1 - a) * b[c];
        truth[i * 3 + c] = f[c];
      }
      if (a > DECONTAMINATION_BAND_MIN_ALPHA && a < DECONTAMINATION_BAND_MAX_ALPHA) band.push(i);
    }
  }
  return { input: { width, height, rgb, alpha }, truth, band };
}

function pixel(data: Float32Array, i: number, stride: number): Rgb {
  return [data[i * stride], data[i * stride + 1], data[i * stride + 2]];
}

/** Mean Oklab error of `alpha * colour` against `alpha * truth` over the band (composite over black). */
function meanCompositeError(scene: Scene, colour: Float32Array): number {
  let total = 0;
  for (const i of scene.band) {
    const a = scene.input.alpha[i];
    const got = pixel(colour, i, 3).map((v) => a * v) as unknown as Rgb;
    const want = pixel(scene.truth, i, 3).map((v) => a * v) as unknown as Rgb;
    total += deltaEOk(got, want);
  }
  return total / scene.band.length;
}

const YELLOW: Rgb = [0.8, 0.7, 0.2];
const CYAN: Rgb = [0, 0.8, 1];

/** Solid yellow body | semi-transparent fringe | background only. */
function fringeScene(fringeAlpha: number, backgroundAt: SceneSpec['backgroundAt'] = () => CYAN): Scene {
  return buildScene({
    width: 48,
    height: 16,
    alphaAt: (x) => (x < 16 ? 1 : x < 24 ? fringeAlpha : 0),
    foregroundAt: () => YELLOW,
    backgroundAt,
  });
}

describe('decontaminateForeground', () => {
  it('removes the cyan halo from yellow hair over a pure cyan screen (acceptance gate 3)', () => {
    const scene = fringeScene(0.35);
    const naive = meanCompositeError(scene, scene.input.rgb);
    const result = decontaminateForeground(scene.input, { amount: 1 });
    const decontaminated = meanCompositeError(scene, result);

    expect(naive).toBeGreaterThan(0.05);
    expect(decontaminated).toBeLessThan(naive * 0.15);
    for (const i of scene.band) {
      expect(deltaEOk(pixel(result, i, 3), YELLOW)).toBeLessThan(0.01);
    }
  });

  it('still removes more than 85% of the cast when the background is a smooth gradient', () => {
    const scene = fringeScene(0.35, (x, y) => [0.04 * (x / 48), 0.8 - 0.12 * (x / 48), 1 - 0.06 * (y / 16)]);
    const naive = meanCompositeError(scene, scene.input.rgb);
    const decontaminated = meanCompositeError(scene, decontaminateForeground(scene.input));
    expect(decontaminated).toBeLessThan(naive * 0.15);
  });

  it('projects the prior onto the compositing hyperplane when the true colour drifts from the body', () => {
    // Hair darkens towards the tips, so the push-pull prior (the flat body colour) is wrong in the rim.
    const alpha = 0.35;
    const tip = (x: number): Rgb => {
      const t = (x - 16) / 8;
      return [YELLOW[0] * (1 - 0.4 * t), YELLOW[1] * (1 - 0.4 * t), YELLOW[2] * (1 - 0.4 * t)];
    };
    const scene = buildScene({
      width: 48,
      height: 16,
      alphaAt: (x) => (x < 16 ? 1 : x < 24 ? alpha : 0),
      foregroundAt: (x) => (x < 16 ? YELLOW : tip(x)),
      backgroundAt: () => CYAN,
    });
    const result = decontaminateForeground(scene.input);
    for (const i of scene.band) {
      const truth = pixel(scene.truth, i, 3);
      for (let c = 0; c < 3; c++) {
        // Background prior is exact, so the residual is a * (F_true - F_prior); gain 1 closes a of the gap.
        const expected = YELLOW[c] + alpha * (truth[c] - YELLOW[c]);
        expect(result[i * 3 + c]).toBeCloseTo(expected, 5);
      }
    }
  });

  it('recovers a 1 px strand that has no pure foreground neighbour', () => {
    const scene = buildScene({
      width: 40,
      height: 12,
      alphaAt: (x) => (x < 4 ? 1 : x === 20 ? 0.5 : 0),
      foregroundAt: () => YELLOW,
      backgroundAt: () => CYAN,
    });
    expect(scene.band).toHaveLength(12);
    const naive = meanCompositeError(scene, scene.input.rgb);
    const decontaminated = meanCompositeError(scene, decontaminateForeground(scene.input));
    expect(decontaminated).toBeLessThan(naive * 0.15);
  });

  it('leaves pixels outside the semi-transparent band bit-identical', () => {
    const scene = fringeScene(0.35);
    const result = decontaminateForeground(scene.input);
    const inBand = new Set(scene.band);
    for (let i = 0; i < scene.input.alpha.length; i++) {
      if (inBand.has(i)) continue;
      expect(Array.from(pixel(result, i, 3))).toEqual(Array.from(pixel(scene.input.rgb, i, 3)));
    }
  });

  it('treats the band limits as exclusive', () => {
    const width = 4;
    // Pixel 0 seeds the foreground, pixel 1 the background; pixels 2 and 3 sit exactly on the limits.
    const alpha = Float32Array.from([1, 0, DECONTAMINATION_BAND_MIN_ALPHA, DECONTAMINATION_BAND_MAX_ALPHA]);
    const rgb = Float32Array.from([0.8, 0.7, 0.2, 0, 0.8, 1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]);
    const result = decontaminateForeground({ width, height: 1, rgb, alpha });
    expect(Array.from(result)).toEqual(Array.from(rgb));
  });

  it('decontaminates pixels just inside the band limits', () => {
    const width = 4;
    const alpha = Float32Array.from([1, 0, 0.01, 0.99]);
    const rgb = Float32Array.from([0.8, 0.7, 0.2, 0, 0.8, 1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]);
    const result = decontaminateForeground({ width, height: 1, rgb, alpha });
    expect(Array.from(result.subarray(6, 12))).not.toEqual(Array.from(rgb.subarray(6, 12)));
  });

  it('returns the input untouched at amount 0 and interpolates linearly in between', () => {
    const scene = fringeScene(0.35);
    const none = decontaminateForeground(scene.input, { amount: 0 });
    expect(Array.from(none)).toEqual(Array.from(scene.input.rgb));

    const full = decontaminateForeground(scene.input, { amount: 1 });
    const half = decontaminateForeground(scene.input, { amount: 0.5 });
    for (const i of scene.band) {
      for (let c = 0; c < 3; c++) {
        const expected = 0.5 * scene.input.rgb[i * 3 + c] + 0.5 * full[i * 3 + c];
        expect(half[i * 3 + c]).toBeCloseTo(expected, 6);
      }
    }
  });

  it('clamps the decontaminated colour to the [0, 1] gamut', () => {
    // Observed colour brighter than any physically consistent mixture of the priors.
    const width = 9;
    const alpha = new Float32Array(width);
    const rgb = new Float32Array(width * 3);
    for (let x = 0; x < width; x++) {
      alpha[x] = x < 3 ? 1 : x < 6 ? 0.2 : 0;
      const value = x < 3 ? 0.1 : x < 6 ? 5 : 0.9;
      rgb.set([value, value, value], x * 3);
    }
    const result = decontaminateForeground({ width, height: 1, rgb, alpha });
    for (const v of result.subarray(9, 18)) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it('stays finite and inside [0, 1] on clipped white with sensor noise and noisy alpha', () => {
    const width = 32;
    const height = 32;
    const rgb = new Float32Array(width * height * 3);
    const alpha = new Float32Array(width * height);
    let seed = 12345;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < width * height; i++) {
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = 1 + (next() - 0.5) * 2e-4;
      alpha[i] = next();
    }
    const result = decontaminateForeground({ width, height, rgb, alpha });
    for (const value of result) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1.0002);
    }
  });

  it('falls back to the observed colour when there are no seeds at all', () => {
    const width = 6;
    const rgb = Float32Array.from({ length: width * 3 }, (_, i) => 0.1 + 0.01 * i);
    const alpha = new Float32Array(width).fill(0.5);
    const result = decontaminateForeground({ width, height: 1, rgb, alpha });
    expect(Array.from(result)).toEqual(Array.from(rgb));
  });

  it('derives the foreground from the background prior when no foreground seed exists', () => {
    const width = 8;
    const alpha = Float32Array.from([0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.5]);
    const rgb = new Float32Array(width * 3);
    for (let x = 0; x < width; x++) {
      const [r, g, b] =
        x < 3
          ? CYAN
          : [0.5 * YELLOW[0] + 0.5 * CYAN[0], 0.5 * YELLOW[1] + 0.5 * CYAN[1], 0.5 * YELLOW[2] + 0.5 * CYAN[2]];
      rgb.set([r, g, b], x * 3);
    }
    const result = decontaminateForeground({ width, height: 1, rgb, alpha }, { levels: 4 });
    for (const x of [3, 4]) expect(deltaEOk(pixel(result, x, 3), YELLOW)).toBeLessThan(0.01);
  });

  it('does not modify its inputs and is deterministic', () => {
    const scene = fringeScene(0.35);
    const rgbBefore = Array.from(scene.input.rgb);
    const alphaBefore = Array.from(scene.input.alpha);
    const first = decontaminateForeground(scene.input);
    const second = decontaminateForeground(scene.input);
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(Array.from(scene.input.rgb)).toEqual(rgbBefore);
    expect(Array.from(scene.input.alpha)).toEqual(alphaBefore);
  });

  it('with zero pyramid levels leaves unseeded rim pixels at the observed colour', () => {
    const scene = fringeScene(0.35);
    const result = decontaminateForeground(scene.input, { levels: 0 });
    expect(Array.from(result)).toEqual(Array.from(scene.input.rgb));
  });

  it('handles 1 x N and odd-sized images', () => {
    const column = buildScene({
      width: 1,
      height: 9,
      alphaAt: (_x, y) => (y < 3 ? 1 : y < 6 ? 0.4 : 0),
      foregroundAt: () => YELLOW,
      backgroundAt: () => CYAN,
    });
    const result = decontaminateForeground(column.input);
    expect(meanCompositeError(column, result)).toBeLessThan(meanCompositeError(column, column.input.rgb) * 0.15);

    const odd = buildScene({
      width: 7,
      height: 5,
      alphaAt: (x) => (x < 2 ? 1 : x < 4 ? 0.4 : 0),
      foregroundAt: () => YELLOW,
      backgroundAt: () => CYAN,
    });
    const oddResult = decontaminateForeground(odd.input);
    expect(meanCompositeError(odd, oddResult)).toBeLessThan(meanCompositeError(odd, odd.input.rgb) * 0.15);
  });

  it('rejects mismatched buffers and bad dimensions', () => {
    const good = fringeScene(0.35).input;
    expect(() => decontaminateForeground({ ...good, rgb: new Float32Array(3) })).toThrow(RangeError);
    expect(() => decontaminateForeground({ ...good, alpha: new Float32Array(3) })).toThrow(RangeError);
    expect(() => decontaminateForeground({ ...good, width: 0 })).toThrow(RangeError);
    expect(() => decontaminateForeground({ ...good, width: 2.5 })).toThrow(RangeError);
  });
});

describe('projectionGains', () => {
  it('keeps the corrected pair exactly on the compositing hyperplane for every alpha', () => {
    for (let a = 0.01; a < 1; a += 0.01) {
      const { foreground, background } = projectionGains(a);
      expect(a * foreground + (1 - a) * background).toBeCloseTo(1, 9);
      expect(foreground).toBeGreaterThan(0);
      expect(background).toBeGreaterThan(0);
    }
  });
});

describe('premultiplyForeground', () => {
  it('outputs (a*F, a)', () => {
    const result = premultiplyForeground(Float32Array.from([0.8, 0.6, 0.4, 1, 1, 1]), Float32Array.from([0.5, 0]));
    const expected = [0.4, 0.3, 0.2, 0.5, 0, 0, 0, 0];
    expected.forEach((value, index) => expect(result[index]).toBeCloseTo(value, 6));
  });

  it('rejects mismatched lengths', () => {
    expect(() => premultiplyForeground(new Float32Array(3), new Float32Array(2))).toThrow(RangeError);
  });
});
