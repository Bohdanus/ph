import { describe, expect, it } from 'vitest';

import {
  ACES_WHITE_XYZ,
  AP1_LUMINANCE_WEIGHTS,
  AP1_TO_XYZ_D60,
  D50_XYZ,
  D65_XYZ,
  DNG_ILLUMINANT_A_K,
  DNG_ILLUMINANT_D65_K,
  IDENTITY_MAT3,
  XYZ_D60_TO_AP1,
  ap1Luminance,
  ap1OklabChroma,
  ap1ToOklab,
  bradfordAdaptation,
  buildCameraToAp1,
  estimateWhiteFromNeutral,
  interpolateColorMatrix,
  interpolateXyzToCamera,
  mat3Apply,
  mat3Diagonal,
  mat3FromArray,
  mat3Inverse,
  mat3Multiply,
  miredInterpolationWeight,
  oklabToAp1,
  planckianXy,
  temperatureTintToXy,
  temperatureTintToXyz,
  xyToTemperatureTint,
  xyzD65ToOklab,
  type DualIlluminantProfile,
  type Mat3,
  type Vec3,
} from '../develop-color.ts';

function expectMatClose(actual: Mat3, expected: Mat3, digits = 9): void {
  for (let i = 0; i < 9; i += 1) {
    expect(actual[i]).toBeCloseTo(expected[i], digits);
  }
}

function expectVecClose(actual: Vec3, expected: Vec3, digits = 9): void {
  for (let i = 0; i < 3; i += 1) {
    expect(actual[i]).toBeCloseTo(expected[i], digits);
  }
}

/** Wyman, Sloan and Shirley (2013) multi-lobe fit of the CIE 1931 colour matching functions. */
function lobe(lambda: number, mu: number, sigmaLow: number, sigmaHigh: number): number {
  const sigma = lambda < mu ? sigmaLow : sigmaHigh;
  return Math.exp(-0.5 * ((lambda - mu) / sigma) ** 2);
}

/** Chromaticity of a blackbody integrated against the analytic colour matching functions: an independent oracle. */
function blackbodyXyFromSpectrum(temperatureK: number): [number, number] {
  let x = 0;
  let y = 0;
  let z = 0;
  for (let nm = 360; nm <= 830; nm += 1) {
    const meters = nm * 1e-9;
    const radiance = meters ** -5 / (Math.exp(1.4388e-2 / (meters * temperatureK)) - 1);
    x +=
      radiance *
      (1.056 * lobe(nm, 599.8, 37.9, 31) + 0.362 * lobe(nm, 442, 16, 26.7) - 0.065 * lobe(nm, 501.1, 20.4, 26.2));
    y += radiance * (0.821 * lobe(nm, 568.8, 46.9, 40.5) + 0.286 * lobe(nm, 530.9, 16.3, 31.1));
    z += radiance * (1.217 * lobe(nm, 437, 11.8, 36) + 0.681 * lobe(nm, 459, 26, 13.8));
  }
  const sum = x + y + z;
  return [x / sum, y / sum];
}

/** A camera-like pair of XYZ to RGB matrices: strongly different under tungsten and daylight. */
const COLOR_MATRIX_A: Mat3 = [0.9, -0.2, -0.1, -0.35, 1.2, 0.08, 0.02, 0.15, 0.55];
const COLOR_MATRIX_D65: Mat3 = [1.1, -0.4, -0.15, -0.5, 1.35, 0.1, 0.03, 0.1, 0.8];

const COLOR_ONLY_PROFILE: DualIlluminantProfile = { colorMatrix1: COLOR_MATRIX_A, colorMatrix2: COLOR_MATRIX_D65 };

/**
 * Builds a forward matrix from a colour matrix per the DNG definition: white-balanced camera RGB (1, 1, 1)
 * lands on XYZ_D50. Independent of the production forward path, which receives it as data.
 */
function forwardMatrixFor(colorMatrix: Mat3, whiteXyz: Vec3): Mat3 {
  const neutral = mat3Apply(colorMatrix, whiteXyz);
  return mat3Multiply(
    bradfordAdaptation(whiteXyz, D50_XYZ),
    mat3Multiply(mat3Inverse(colorMatrix), mat3Diagonal(neutral))
  );
}

function profileWithForward(): DualIlluminantProfile {
  const whiteA = temperatureTintToXyz(DNG_ILLUMINANT_A_K, 0);
  const whiteD = temperatureTintToXyz(DNG_ILLUMINANT_D65_K, 0);
  return {
    ...COLOR_ONLY_PROFILE,
    forwardMatrix1: forwardMatrixFor(COLOR_MATRIX_A, whiteA),
    forwardMatrix2: forwardMatrixFor(COLOR_MATRIX_D65, whiteD),
  };
}

describe('develop-color matrices', () => {
  it('inverts a matrix and rejects a singular one', () => {
    const m: Mat3 = [2, 0.5, 0, 0.1, 3, 0.2, 0, 0.4, 1.5];
    expectMatClose(mat3Multiply(m, mat3Inverse(m)), IDENTITY_MAT3);
    expect(() => mat3Inverse([1, 2, 3, 2, 4, 6, 0, 0, 1])).toThrow(RangeError);
  });

  it('rejects arrays of the wrong length or with non-finite values', () => {
    expect(() => mat3FromArray(new Float32Array(8))).toThrow(RangeError);
    expect(() => mat3FromArray([1, 0, 0, 0, 1, 0, 0, 0, Number.NaN])).toThrow(RangeError);
    expect(mat3FromArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]))).toEqual(IDENTITY_MAT3);
  });

  it('keeps AP1 to XYZ and XYZ to AP1 inverse to published precision, with D60 white at (1, 1, 1)', () => {
    expectMatClose(mat3Multiply(XYZ_D60_TO_AP1, AP1_TO_XYZ_D60), IDENTITY_MAT3, 6);
    expectVecClose(mat3Apply(AP1_TO_XYZ_D60, [1, 1, 1]), ACES_WHITE_XYZ, 4);
  });

  it('uses the AP1 luminance weights the spec lists', () => {
    expect(AP1_LUMINANCE_WEIGHTS[0]).toBeCloseTo(0.2722287, 7);
    expect(AP1_LUMINANCE_WEIGHTS[1]).toBeCloseTo(0.6740818, 7);
    expect(AP1_LUMINANCE_WEIGHTS[2]).toBeCloseTo(0.0536895, 7);
    expect(ap1Luminance([0.8, 0.2, 0.1])).toBeCloseTo(0.3579682783, 9);
  });

  it('adapts white to white, is the identity for equal whites, and round-trips', () => {
    expectVecClose(mat3Apply(bradfordAdaptation(D50_XYZ, ACES_WHITE_XYZ), D50_XYZ), ACES_WHITE_XYZ);
    expectMatClose(bradfordAdaptation(D65_XYZ, D65_XYZ), IDENTITY_MAT3);
    const there = bradfordAdaptation(D50_XYZ, D65_XYZ);
    const back = bradfordAdaptation(D65_XYZ, D50_XYZ);
    expectMatClose(mat3Multiply(back, there), IDENTITY_MAT3);
  });

  it('reproduces the published Bradford D65 to D50 matrix', () => {
    // Lindbloom's published Bradford D65 -> D50 adaptation (white points D65 0.95047/1/1.08883, D50 0.96422/1/0.82521).
    const published: Mat3 = [
      1.0478112, 0.0228866, -0.050127, 0.0295424, 0.9904844, -0.0170491, -0.0092345, 0.0150436, 0.7521316,
    ];
    expectMatClose(bradfordAdaptation(D65_XYZ, D50_XYZ), published, 3);
  });

  it('shows why the spec chain XYZ_D50 to AP1 needs a D60 step: a D50 white would not be neutral', () => {
    const naive = mat3Apply(XYZ_D60_TO_AP1, D50_XYZ);
    expect(Math.abs(naive[0] - naive[2])).toBeGreaterThan(0.2);
    const adapted = mat3Apply(XYZ_D60_TO_AP1, mat3Apply(bradfordAdaptation(D50_XYZ, ACES_WHITE_XYZ), D50_XYZ));
    expectVecClose(adapted, [1, 1, 1], 3);
  });
});

describe('develop-color temperature and tint', () => {
  it('matches published blackbody chromaticities (CIE 1931, 2 degree) to 5e-4 in xy', () => {
    const published: ReadonlyArray<readonly [number, number, number]> = [
      [2000, 0.5267, 0.4133],
      [3000, 0.4369, 0.4041],
      [4000, 0.3805, 0.3768],
      [5000, 0.3451, 0.3516],
      [6000, 0.3221, 0.3318],
      [7000, 0.3064, 0.3166],
      [8000, 0.2952, 0.3048],
      [10000, 0.2807, 0.2884],
    ];
    for (const [kelvin, px, py] of published) {
      const [x, y] = planckianXy(kelvin);
      expect(Math.hypot(x - px, y - py)).toBeLessThan(5e-4);
    }
  });

  it("agrees with an independent spectral integration to within that oracle's own accuracy", () => {
    // The analytic colour matching functions are a coarse oracle: against the published table above it is
    // already 3.4e-3 off at 2000 K. This guards against gross formula errors, not fine accuracy.
    for (const kelvin of [2000, 2856, 3500, 4000, 5000, 6500, 8000, 10000, 15000]) {
      const [x, y] = planckianXy(kelvin);
      const [rx, ry] = blackbodyXyFromSpectrum(kelvin);
      expect(Math.hypot(x - rx, y - ry)).toBeLessThan(4e-3);
    }
  });

  it('puts the standard illuminants where CIE publishes them', () => {
    const a = planckianXy(2856);
    expect(a[0]).toBeCloseTo(0.4476, 3);
    expect(a[1]).toBeCloseTo(0.4074, 3);
    const planck6500 = planckianXy(6500);
    expect(planck6500[0]).toBeCloseTo(0.3135, 3);
    expect(planck6500[1]).toBeCloseTo(0.3237, 3);
  });

  it('treats positive tint as magenta (below the locus) and negative as green', () => {
    const neutral = temperatureTintToXy(5500, 0);
    expect(temperatureTintToXy(5500, 60)[1]).toBeLessThan(neutral[1]);
    expect(temperatureTintToXy(5500, -60)[1]).toBeGreaterThan(neutral[1]);
  });

  it('moves in the uv plane by tint over 3000', () => {
    const [x0, y0] = temperatureTintToXy(5000, 0);
    const [x1, y1] = temperatureTintToXy(5000, 30);
    const du = (xyToUvLocal(x1, y1)[0] - xyToUvLocal(x0, y0)[0]) ** 2;
    const dv = (xyToUvLocal(x1, y1)[1] - xyToUvLocal(x0, y0)[1]) ** 2;
    expect(Math.sqrt(du + dv)).toBeCloseTo(30 / 3000, 5);
  });

  it('round-trips temperature and tint through xy', () => {
    const cases: ReadonlyArray<readonly [number, readonly number[]]> = [
      [5000, [-100, -20, 0, 35, 120]],
      [6500, [-100, -20, 0, 35, 120]],
      [9000, [-100, -20, 0, 35, 120]],
      [20000, [-100, -20, 0, 35, 120]],
      // Strong green tint at tungsten temperatures saturates; see the saturation test.
      [2000, [-20, 0, 35, 120]],
      [3200, [-60, -20, 0, 35, 120]],
      [2500, [-20, 0, 35, 120]],
    ];
    for (const [kelvin, tints] of cases) {
      for (const tint of tints) {
        const [x, y] = temperatureTintToXy(kelvin, tint);
        const back = xyToTemperatureTint(x, y);
        expect(back.temperatureK / kelvin).toBeCloseTo(1, 3);
        expect(back.tint).toBeCloseTo(tint, 1);
      }
    }
  });

  it('reads CIE D65 as about 6500 K with the published Duv of +0.0032 (negative tint)', () => {
    const { temperatureK, tint } = xyToTemperatureTint(0.3127, 0.329);
    expect(temperatureK).toBeGreaterThan(6450);
    expect(temperatureK).toBeLessThan(6560);
    expect(tint / -3000).toBeCloseTo(0.0032, 3);
  });

  it('saturates extreme green tint at low temperature instead of leaving the chromaticity diagram', () => {
    for (const kelvin of [2000, 2300, 2856]) {
      const [x, y] = temperatureTintToXy(kelvin, -150);
      expect(x + y).toBeLessThan(1);
      expect(() => buildCameraToAp1(COLOR_ONLY_PROFILE, kelvin, -150)).not.toThrow();
    }
    // Where the full offset is usable it is applied untouched.
    const [fx, fy] = temperatureTintToXy(6500, -150);
    const [bx, by] = planckianXy(6500);
    expect(
      Math.hypot(xyToUvLocal(fx, fy)[0] - xyToUvLocal(bx, by)[0], xyToUvLocal(fx, fy)[1] - xyToUvLocal(bx, by)[1])
    ).toBeCloseTo(150 / 3000, 5);
  });

  it('clamps out-of-range inputs instead of extrapolating', () => {
    expect(temperatureTintToXy(100, 0)).toEqual(temperatureTintToXy(2000, 0));
    expect(temperatureTintToXy(5000, 900)).toEqual(temperatureTintToXy(5000, 150));
  });
});

function xyToUvLocal(x: number, y: number): [number, number] {
  const d = -2 * x + 12 * y + 3;
  return [(4 * x) / d, (6 * y) / d];
}

describe('develop-color dual-illuminant interpolation', () => {
  it('weights linearly in mireds and clamps outside the calibration range', () => {
    expect(miredInterpolationWeight(2856, 2856, 6504)).toBe(0);
    expect(miredInterpolationWeight(6504, 2856, 6504)).toBeCloseTo(1, 12);
    expect(miredInterpolationWeight(1500, 2856, 6504)).toBe(0);
    expect(miredInterpolationWeight(12000, 2856, 6504)).toBe(1);
    const midMired = (1e6 / 2856 + 1e6 / 6504) / 2;
    expect(miredInterpolationWeight(1e6 / midMired, 2856, 6504)).toBeCloseTo(0.5, 12);
    expect(miredInterpolationWeight(4000, 5000, 5000)).toBe(0);
  });

  it('returns the calibration matrices at their own temperatures', () => {
    expectMatClose(interpolateColorMatrix(COLOR_ONLY_PROFILE, 2856), COLOR_MATRIX_A);
    expectMatClose(interpolateColorMatrix(COLOR_ONLY_PROFILE, 6504), COLOR_MATRIX_D65, 9);
  });
});

describe('develop-color camera to AP1', () => {
  const temperatures = [2300, 2856, 3400, 4200, 5200, 6504, 7800, 12000];

  it('maps the camera neutral of any temperature and tint onto equal AP1 channels (colour-matrix path)', () => {
    for (const kelvin of temperatures) {
      for (const tint of [-80, 0, 45]) {
        const result = buildCameraToAp1(COLOR_ONLY_PROFILE, kelvin, tint);
        expect(result.usedForwardMatrix).toBe(false);
        expectVecClose(mat3Apply(result.rawToAp1, result.cameraNeutral), [1, 1, 1], 6);
      }
    }
  });

  it('maps the camera neutral onto equal AP1 channels on the forward-matrix path too', () => {
    const profile = profileWithForward();
    for (const kelvin of temperatures) {
      const result = buildCameraToAp1(profile, kelvin, 10);
      expect(result.usedForwardMatrix).toBe(true);
      expectVecClose(mat3Apply(result.rawToAp1, result.cameraNeutral), [1, 1, 1], 6);
    }
  });

  it('agrees between the two independent derivations at the calibration endpoints', () => {
    const profile = profileWithForward();
    for (const kelvin of [DNG_ILLUMINANT_A_K, DNG_ILLUMINANT_D65_K]) {
      const viaColor = buildCameraToAp1(COLOR_ONLY_PROFILE, kelvin, 0);
      const viaForward = buildCameraToAp1(profile, kelvin, 0);
      expectMatClose(viaForward.rawToAp1, viaColor.rawToAp1, 8);
    }
  });

  it('normalises white-balance gains to green and equalises the neutral', () => {
    const result = buildCameraToAp1(COLOR_ONLY_PROFILE, 5200, 0);
    expect(result.wbGains[1]).toBe(1);
    const balanced: Vec3 = [
      result.cameraNeutral[0] * result.wbGains[0],
      result.cameraNeutral[1] * result.wbGains[1],
      result.cameraNeutral[2] * result.wbGains[2],
    ];
    expect(balanced[0]).toBeCloseTo(balanced[1], 12);
    expect(balanced[2]).toBeCloseTo(balanced[1], 12);
  });

  it('produces the same AP1 colour from raw camera RGB or from its white-balanced form', () => {
    const result = buildCameraToAp1(COLOR_ONLY_PROFILE, 4100, -15);
    const raw: Vec3 = [0.31, 0.22, 0.09];
    const balanced: Vec3 = [raw[0] * result.wbGains[0], raw[1] * result.wbGains[1], raw[2] * result.wbGains[2]];
    expectVecClose(mat3Apply(result.wbToAp1, balanced), mat3Apply(result.rawToAp1, raw), 9);
  });

  it('keeps saturated camera colours unbounded rather than clipping to a smaller gamut', () => {
    // A camera response outside sRGB must survive: AP1 holds it in [0, inf) or with mild negatives, never clamped.
    const result = buildCameraToAp1(COLOR_ONLY_PROFILE, 6504, 0);
    const out = mat3Apply(result.rawToAp1, [0.05, 0.9, 0.02]);
    expect(Number.isFinite(out[0] + out[1] + out[2])).toBe(true);
    expect(out[1]).toBeGreaterThan(1);
  });

  it('recovers the white point from the camera neutral it produced', () => {
    for (const [kelvin, tint] of [
      [3000, 0],
      [5200, 20],
      [6504, -30],
      [8000, 10],
    ] as const) {
      const { cameraNeutral } = buildCameraToAp1(COLOR_ONLY_PROFILE, kelvin, tint);
      const estimate = estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, cameraNeutral);
      expect(estimate.temperatureK / kelvin).toBeCloseTo(1, 3);
      expect(estimate.tint).toBeCloseTo(tint, 1);
    }
  });

  it('rejects a neutral that is not positive', () => {
    expect(() => estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, [0.5, 0, 0.3])).toThrow(RangeError);
  });
});

describe('develop-color estimateWhiteFromNeutral outside the physical range', () => {
  it('names the problem when the neutral inverts to non-positive luminance', () => {
    expect(() => estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, [0.01, 0.01, 1])).toThrow(/no physical white/);
    expect(() => estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, [0.02, 0.02, 1])).toThrow(/no physical white/);
    expect(() => estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, [0.05, 0.05, 1])).not.toThrow();
  });
});

describe('develop-color CameraCalibration and AnalogBalance (DNG 1.6 chapter 6)', () => {
  // A unit whose sensor reads AB * CC times what the reference camera reads. With the tags set,
  // the transform applied to that unit's raw data must equal the reference transform: that is
  // what CameraCalibration and AnalogBalance are for.
  const calibration1 = mat3FromArray([1.08, 0.01, 0, 0, 0.97, 0.02, 0, 0.01, 0.93]);
  const calibration2 = mat3FromArray([1.05, 0, 0.01, 0.02, 0.99, 0, 0, 0, 0.9]);
  const analogBalance: Vec3 = [1.1, 1, 0.95];

  it.each([
    ['colour matrices', COLOR_ONLY_PROFILE],
    ['forward matrices', profileWithForward()],
  ])('makes a calibrated unit match the reference camera through the %s', (_path, reference) => {
    const calibrated: DualIlluminantProfile = {
      ...reference,
      cameraCalibration1: calibration1,
      cameraCalibration2: calibration2,
      analogBalance,
    };
    for (const [temperatureK, tint] of [
      [DNG_ILLUMINANT_A_K, 0],
      [4300, 6],
      [DNG_ILLUMINANT_D65_K, -4],
    ] as const) {
      // Independent oracle for AB * CC: the mired weight by hand, the mix by hand, AB on the left.
      const w = (1 / temperatureK - 1 / DNG_ILLUMINANT_A_K) / (1 / DNG_ILLUMINANT_D65_K - 1 / DNG_ILLUMINANT_A_K);
      const mixed = mat3FromArray(calibration1.map((value, i) => (1 - w) * value + w * calibration2[i]!));
      const unit = mat3Multiply(mat3Diagonal(analogBalance), mixed);
      const xyzToCamera = interpolateXyzToCamera(calibrated, temperatureK);
      const expectedXyzToCamera = mat3Multiply(unit, interpolateColorMatrix(reference, temperatureK));
      for (let i = 0; i < 9; i += 1) {
        expect(xyzToCamera[i]).toBeCloseTo(expectedXyzToCamera[i]!, 12);
      }
      const expected = buildCameraToAp1(reference, temperatureK, tint).rawToAp1;
      const actual = mat3Multiply(buildCameraToAp1(calibrated, temperatureK, tint).rawToAp1, unit);
      for (let i = 0; i < 9; i += 1) {
        expect(actual[i]).toBeCloseTo(expected[i]!, 10);
      }
    }
  });

  it('defaults both tags to identity', () => {
    const plain = buildCameraToAp1(COLOR_ONLY_PROFILE, 5000, 3).rawToAp1;
    const explicit = buildCameraToAp1(
      {
        ...COLOR_ONLY_PROFILE,
        cameraCalibration1: IDENTITY_MAT3,
        cameraCalibration2: IDENTITY_MAT3,
        analogBalance: [1, 1, 1],
      },
      5000,
      3
    ).rawToAp1;
    expect(explicit).toEqual(plain);
  });

  it('needs both calibration matrices or neither', () => {
    expect(() => buildCameraToAp1({ ...COLOR_ONLY_PROFILE, cameraCalibration1: calibration1 }, 5000, 0)).toThrow(
      RangeError
    );
  });
});

describe('develop-color Oklab', () => {
  it('reproduces Ottosson reference values for sRGB red and white', () => {
    // Linear sRGB to XYZ (D65) and the published Oklab values for sRGB red: L 0.62796, a 0.22486, b 0.12585.
    const redXyz: Vec3 = [0.4124564, 0.2126729, 0.0193339];
    const red = xyzD65ToOklab(redXyz);
    expect(red.l).toBeCloseTo(0.62796, 3);
    expect(red.a).toBeCloseTo(0.22486, 3);
    expect(red.b).toBeCloseTo(0.12585, 3);
    const white = xyzD65ToOklab(D65_XYZ);
    expect(white.l).toBeCloseTo(1, 3);
    expect(Math.hypot(white.a, white.b)).toBeLessThan(2e-3);
  });

  it('treats AP1 white and every AP1 neutral as achromatic', () => {
    for (const level of [0.001, 0.18, 1, 8]) {
      expect(ap1OklabChroma([level, level, level])).toBeLessThan(2e-3);
    }
    expect(ap1ToOklab([1, 1, 1]).l).toBeCloseTo(1, 3);
  });

  it('round-trips AP1 through Oklab, including super-white and out-of-gamut values', () => {
    for (const rgb of [
      [0.18, 0.18, 0.18],
      [4, 1.5, 0.2],
      [0.02, 0.7, 0.05],
      [0.3, 0.001, 2],
    ] as Vec3[]) {
      expectVecClose(oklabToAp1(ap1ToOklab(rgb)), rgb, 7);
    }
  });

  it('orders chroma: a saturated colour has more than a mild one', () => {
    expect(ap1OklabChroma([0.9, 0.2, 0.1])).toBeGreaterThan(ap1OklabChroma([0.5, 0.4, 0.35]));
  });
});

describe('develop-color hardening', () => {
  it('rejects non-finite temperature, tint and chromaticity instead of returning NaN', () => {
    expect(() => temperatureTintToXy(Number.NaN, 0)).toThrow(RangeError);
    expect(() => temperatureTintToXy(5000, Number.NaN)).toThrow(RangeError);
    expect(() => temperatureTintToXy(Number.POSITIVE_INFINITY, 0)).toThrow(RangeError);
    expect(() => xyToTemperatureTint(Number.NaN, 0.3)).toThrow(RangeError);
    expect(() => xyToTemperatureTint(0.3, 0)).toThrow(RangeError);
    expect(() => miredInterpolationWeight(Number.NaN, 2856, 6504)).toThrow(RangeError);
    expect(() => miredInterpolationWeight(-100, 2856, 6504)).toThrow(RangeError);
    expect(() => interpolateColorMatrix(COLOR_ONLY_PROFILE, Number.NaN)).toThrow(RangeError);
    expect(() => buildCameraToAp1(COLOR_ONLY_PROFILE, Number.NaN, 0)).toThrow(RangeError);
  });

  it('rejects infinite or non-positive calibration temperatures', () => {
    for (const bad of [Number.POSITIVE_INFINITY, 0, -2856, Number.NaN]) {
      expect(() => interpolateColorMatrix({ ...COLOR_ONLY_PROFILE, calibrationTemperature1: bad }, 5000)).toThrow(
        RangeError
      );
      expect(() => interpolateColorMatrix({ ...COLOR_ONLY_PROFILE, calibrationTemperature2: bad }, 5000)).toThrow(
        RangeError
      );
    }
  });

  it('stays within a documented distance of the Kim et al. locus up to 25000 K', () => {
    // Kim et al. (2002) cubic-spline fit of the locus in xy, an independent published fit valid 4000-25000 K.
    const kimXy = (kelvin: number): [number, number] => {
      const x = -3.0258469e9 / kelvin ** 3 + 2.1070379e6 / kelvin ** 2 + 0.2226347e3 / kelvin + 0.24039;
      const y = 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
      return [x, y];
    };
    for (const [kelvin, tolerance] of [
      [4000, 3e-4],
      [5000, 3e-4],
      [6500, 3e-4],
      [10000, 3e-4],
      [15000, 3e-4],
      [20000, 7e-4],
      [25000, 1.1e-3],
    ] as const) {
      const [kx, ky] = kimXy(kelvin);
      const [px, py] = planckianXy(kelvin);
      const [ku, kv] = xyToUvLocal(kx, ky);
      const [pu, pv] = xyToUvLocal(px, py);
      expect(Math.hypot(ku - pu, kv - pv)).toBeLessThan(tolerance);
    }
  });

  it('keeps a saturated white estimate usable: out-of-range tint is reported, then saturated by the builder', () => {
    // A camera neutral far off the locus pins the temperature to its end and reports a tint beyond the slider range.
    const estimate = estimateWhiteFromNeutral(COLOR_ONLY_PROFILE, [1, 0.3, 1]);
    expect(Number.isFinite(estimate.temperatureK) && Number.isFinite(estimate.tint)).toBe(true);
    const built = buildCameraToAp1(COLOR_ONLY_PROFILE, estimate.temperatureK, estimate.tint);
    expect(built.cameraNeutral.every((value) => value > 0)).toBe(true);
    expectVecClose(mat3Apply(built.rawToAp1, built.cameraNeutral), [1, 1, 1], 6);
  });
});
