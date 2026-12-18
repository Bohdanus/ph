import { describe, expect, it } from 'vitest';
import { reduceColorFringing } from '../../filters/reduce-color-fringing.ts';
import {
  QUALITY_CONTRACT,
  QUALITY_FIXTURES,
  QUALITY_PARAMS,
  compareRgba8,
  contractBreach,
  type Rgba8,
} from './defringe-quality-fixtures.ts';

/**
 * PEWORK-1038, DF-1: the quality oracle for Reduce Color Fringing.
 *
 * `libraryDefringe` below is an INDEPENDENT transcription of the method written in the header of
 * `util/defringe.ts` (the spec's section 5 plus its documented deviations), in float64 with the library
 * functions the deterministic version replaces: `Math.pow` for sRGB, `Math.cbrt` for Oklab, `Math.hypot`,
 * `Math.atan2` and `Math.cos` for the gates and the hue windows, `Math.exp` for the bilateral weights, and
 * the inverse matrices computed here by Cramer's rule instead of copied. It shares no code with
 * `defringe.ts`. Agreement within the contract therefore says the float reference implements the spec,
 * and the same contract (in `defringe-quality-fixtures.ts`) is what the integer algo 1 must meet against
 * the float reference (`filters/__tests__/defringe-int.test.ts`).
 */

type Spec = {
  purpleHue: number;
  purpleHalf: number;
  greenHue: number;
  greenHalf: number;
  /** Linear sRGB -> LMS. */
  m1: readonly (readonly number[])[];
  /** Cube-rooted LMS -> Oklab. */
  m2: readonly (readonly number[])[];
};

/** The spec's constants (Ottosson's Oklab matrices; the hue lobes of `util/defringe.ts`'s header). */
const SPEC: Spec = {
  purpleHue: 328,
  purpleHalf: 38,
  greenHue: 148,
  greenHalf: 35,
  m1: [
    [0.4122214708, 0.5363325363, 0.0514459929],
    [0.2119034982, 0.6806995451, 0.1073969566],
    [0.0883024619, 0.2817188376, 0.6299787005],
  ],
  m2: [
    [0.2104542553, 0.793617785, -0.0040720468],
    [1.9779984951, -2.428592205, 0.4505937099],
    [0.0259040371, 0.7827717662, -0.808675766],
  ],
};

type Params = { purpleAmount: number; greenAmount: number; fringeWidth: number; reach: number };

const inverse3 = (m: Spec['m1']): number[][] => {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
};

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const decode = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

const encode = (linear: number): number => {
  if (!(linear > 0)) return 0;
  if (linear >= 1) return 255;
  const c = linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.round(c * 255);
};

/** Raised-cosine window, `half` degrees either side of `centre`, on the circular hue distance. */
const hueWindow = (hue: number, centre: number, half: number): number => {
  let delta = Math.abs(hue - centre) % 360;
  if (delta > 180) delta = 360 - delta;
  return delta >= half ? 0 : 0.5 * (1 + Math.cos((Math.PI * delta) / half));
};

/** The spec, transcribed with library maths. Straight-alpha RGBA8 in, new array out, alpha kept. */
function libraryDefringe(image: Rgba8, params: Params, spec: Spec = SPEC): Uint8ClampedArray {
  const { width, height, data } = image;
  const count = width * height;
  const out = new Uint8ClampedArray(data);
  const m1Inverse = inverse3(spec.m1);
  const m2Inverse = inverse3(spec.m2);
  const red = new Float64Array(count);
  const green = new Float64Array(count);
  const blue = new Float64Array(count);
  const alpha = new Float64Array(count);
  const luma = new Float64Array(count);
  const okL = new Float64Array(count);
  const okA = new Float64Array(count);
  const okB = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    red[i] = decode(data[i * 4]);
    green[i] = decode(data[i * 4 + 1]);
    blue[i] = decode(data[i * 4 + 2]);
    alpha[i] = data[i * 4 + 3] / 255;
    luma[i] = 0.2126 * red[i] + 0.7152 * green[i] + 0.0722 * blue[i];
    const lms = spec.m1.map((row) => Math.cbrt(row[0] * red[i] + row[1] * green[i] + row[2] * blue[i]));
    const lab = spec.m2.map((row) => row[0] * lms[0] + row[1] * lms[1] + row[2] * lms[2]);
    okL[i] = lab[0];
    okA[i] = lab[1];
    okB[i] = lab[2];
  }
  const clampTo = (v: number, max: number) => (v < 0 ? 0 : v > max ? max : v);
  const at = (plane: Float64Array, x: number, y: number) =>
    plane[clampTo(y, height - 1) * width + clampTo(x, width - 1)];
  /** A (2r+1)^2 max or min with clamped edges, written directly in 2D (the reference is separable). */
  const extreme = (plane: Float64Array, r: number, max: boolean) => {
    const result = new Float64Array(count);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let v = plane[y * width + x];
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++)
            v = max ? Math.max(v, at(plane, x + dx, y + dy)) : Math.min(v, at(plane, x + dx, y + dy));
        }
        result[y * width + x] = v;
      }
    }
    return result;
  };
  /** Sobel magnitude / 8 (a unit step reads 0.5), clamped edges. */
  const sobel = (plane: Float64Array) => {
    const result = new Float64Array(count);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const gx =
          at(plane, x + 1, y - 1) +
          2 * at(plane, x + 1, y) +
          at(plane, x + 1, y + 1) -
          at(plane, x - 1, y - 1) -
          2 * at(plane, x - 1, y) -
          at(plane, x - 1, y + 1);
        const gy =
          at(plane, x - 1, y + 1) +
          2 * at(plane, x, y + 1) +
          at(plane, x + 1, y + 1) -
          at(plane, x - 1, y - 1) -
          2 * at(plane, x, y - 1) -
          at(plane, x + 1, y - 1);
        result[y * width + x] = Math.hypot(gx, gy) / 8;
      }
    }
    return result;
  };
  const lumaMax = extreme(luma, 3, true);
  const lumaMin = extreme(luma, 3, false);
  const gradR = sobel(red);
  const gradG = sobel(green);
  const gradB = sobel(blue);
  const axialRaw = new Float64Array(count);
  for (let i = 0; i < count; i++) axialRaw[i] = smoothstep(0.04, 0.2, Math.abs(gradR[i] + gradB[i] - 2 * gradG[i]));
  const axial = params.fringeWidth > 0 ? extreme(axialRaw, params.fringeWidth, true) : axialRaw;

  const gate = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const edge = smoothstep(0.18, 0.55, lumaMax[i] - lumaMin[i]) * smoothstep(0.45, 0.95, lumaMax[i]);
    if (edge === 0 || axial[i] === 0) continue;
    const alphaGate = smoothstep(0.02, 0.25, alpha[i]);
    if (alphaGate === 0) continue;
    const trust = smoothstep(0.015, 0.05, Math.hypot(okA[i], okB[i]));
    if (trust === 0) continue;
    let hue = (Math.atan2(okB[i], okA[i]) * 180) / Math.PI;
    if (hue < 0) hue += 360;
    const hueGate =
      trust *
      Math.max(
        (params.purpleAmount / 100) * hueWindow(hue, spec.purpleHue, spec.purpleHalf),
        (params.greenAmount / 100) * hueWindow(hue, spec.greenHue, spec.greenHalf)
      );
    gate[i] = edge * axial[i] * alphaGate * hueGate;
  }

  const r = params.reach;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const mix = gate[i];
      if (!(mix > 0)) continue;
      let sumA = 0;
      let sumB = 0;
      let sumW = 0;
      for (let dy = -r; dy <= r; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -r; dx <= r; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
          const j = ny * width + nx;
          const clean = 1 - gate[j];
          if (clean <= 0) continue;
          const dL = okL[j] - okL[i];
          const w =
            clean *
            clean *
            alpha[j] *
            Math.exp(-(dx * dx + dy * dy) / (2 * 2.5 * 2.5)) *
            Math.exp(-(dL * dL) / (2 * 0.2 * 0.2));
          sumA += w * okA[j];
          sumB += w * okB[j];
          sumW += w;
        }
      }
      if (!(sumW > 1e-9)) continue;
      const a = okA[i] + (sumA / sumW - okA[i]) * mix;
      const b = okB[i] + (sumB / sumW - okB[i]) * mix;
      const lms = m2Inverse.map((row) => {
        const v = row[0] * okL[i] + row[1] * a + row[2] * b;
        return v * v * v;
      });
      for (let c = 0; c < 3; c++) {
        out[i * 4 + c] = encode(m1Inverse[c][0] * lms[0] + m1Inverse[c][1] * lms[1] + m1Inverse[c][2] * lms[2]);
      }
    }
  }
  return out;
}

const fixtures = QUALITY_FIXTURES.map(({ name, make }) => ({ name, image: make() }));
const floatResults = new Map<string, Uint8ClampedArray>();
const floatOf = (name: string, image: Rgba8, params: Params): Uint8ClampedArray => {
  const key = `${name} ${JSON.stringify(params)}`;
  let result = floatResults.get(key);
  if (result === undefined) {
    result = reduceColorFringing(image, params);
    floatResults.set(key, result);
  }
  return result;
};

describe('Reduce Color Fringing quality oracle (DF-1)', () => {
  it('the inverse matrices computed here undo the forward ones (the transcription is self-consistent)', () => {
    for (const m of [SPEC.m1, SPEC.m2]) {
      const inv = inverse3(m);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          const v = inv[r][0] * m[0][c] + inv[r][1] * m[1][c] + inv[r][2] * m[2][c];
          expect(v).toBeCloseTo(r === c ? 1 : 0, 12);
        }
      }
    }
  });

  it.each(fixtures.flatMap((f) => QUALITY_PARAMS.map((p) => [f.name, p] as const)))(
    '%s %j: the library-maths transcription and the float reference agree within the contract',
    (name, params) => {
      const image = fixtures.find((f) => f.name === name)!.image;
      const report = compareRgba8(
        image,
        floatOf(name, image, params),
        libraryDefringe(image, params),
        QUALITY_CONTRACT.LEVEL
      );
      expect(contractBreach(`${name} ${JSON.stringify(params)}`, report)).toBeNull();
      // Measured, pinned: the two agree to 1 level on every pixel, and the fixture does exercise the filter.
      expect(report.over, name).toBe(0);
      expect(report.maxDiff, name).toBeLessThanOrEqual(1);
      expect(report.touched, name).toBeGreaterThan(report.pixels / 200);
    }
  );

  it('the contract bites: a purple centre moved by 2 degrees, or an LMS coefficient moved by 0.01, is a named breach', () => {
    const params = QUALITY_PARAMS[0];
    const mutants: [string, Spec][] = [
      ['purple centre 330', { ...SPEC, purpleHue: 330 }],
      [
        'm1[0][0] + 0.01',
        { ...SPEC, m1: [[SPEC.m1[0][0] + 0.01, SPEC.m1[0][1], SPEC.m1[0][2]], SPEC.m1[1], SPEC.m1[2]] },
      ],
    ];
    for (const [label, spec] of mutants) {
      for (const { name, image } of fixtures) {
        const report = compareRgba8(
          image,
          floatOf(name, image, params),
          libraryDefringe(image, params, spec),
          QUALITY_CONTRACT.LEVEL
        );
        const breach = contractBreach(`${label} on ${name}`, report);
        expect(breach, `${label} on ${name} stayed inside the contract`).not.toBeNull();
        expect(breach).toMatch(/first at \(\d+, \d+\): expected \d+,\d+,\d+,\d+, got \d+,\d+,\d+,\d+/);
      }
    }
  });
});
