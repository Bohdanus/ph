/**
 * Colour-science reference for the Develop graph: temperature/tint to white point, dual-illuminant
 * camera matrices, camera RGB to ACEScg (AP1), and Oklab.
 *
 * This is the portable CPU oracle a shader port is tested against. It has no host dependencies and is
 * not wired into any tool.
 *
 * Conventions:
 * - Matrices are row-major 3x3 acting on column vectors.
 * - ColorMatrix1/2 follow DNG semantics: XYZ relative to the calibration illuminant to camera RGB.
 *   The Bradford step to the destination white is therefore applied after inverting the matrix. The
 *   Develop spec's interface comment calls these matrices XYZ_D50-relative; that reading would adapt
 *   twice, so it is not followed here.
 * - ForwardMatrix1/2 follow DNG semantics: white-balanced camera RGB straight to XYZ_D50.
 * - CameraCalibration1/2 and AnalogBalance follow DNG 1.6 chapter 6 and default to identity:
 *   XYZtoCamera = AB * CC * CM, ReferenceNeutral = (AB * CC)^-1 * CameraNeutral, and
 *   CameraToXYZ_D50 = FM * diag(1 / ReferenceNeutral) * (AB * CC)^-1.
 * - The working white is ACEScg's D60. The spec composes XYZ_D50 directly into AP1, which leaves a
 *   neutral with unequal channels (blue about 0.82 against red about 1.06 for a D50 white). The chain
 *   here adapts to the D60 white first so a neutral lands on equal channels.
 * - "Scene white" means Y = 1: a neutral at that luminance maps to AP1 (1, 1, 1).
 */

export type Vec3 = readonly [number, number, number];
export type Mat3 = readonly [number, number, number, number, number, number, number, number, number];
export type Vec2 = readonly [number, number];

const SINGULAR_EPSILON = 1e-12;

export const MIN_TEMPERATURE_K = 2000;
export const MAX_TEMPERATURE_K = 50000;
export const MIN_TINT = -150;
export const MAX_TINT = 150;
/** Adobe's tint scale: one tint unit is 1/3000 of a CIE 1960 uv distance. Positive tint is magenta. */
export const TINT_SCALE = 3000;

export const DNG_ILLUMINANT_A_K = 2856;
export const DNG_ILLUMINANT_D65_K = 6504;

export const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

// ---------------------------------------------------------------------------------------------------
// Small linear algebra
// ---------------------------------------------------------------------------------------------------

export function mat3FromArray(values: ArrayLike<number>): Mat3 {
  if (values.length !== 9) {
    throw new RangeError(`A 3x3 matrix needs 9 values, received ${values.length}`);
  }
  const out: number[] = [];
  for (let i = 0; i < 9; i += 1) {
    const value = values[i];
    if (!Number.isFinite(value)) {
      throw new RangeError('A 3x3 matrix cannot contain non-finite values');
    }
    out.push(value);
  }
  return out as unknown as Mat3;
}

export function mat3Multiply(a: Mat3, b: Mat3): Mat3 {
  const out: number[] = [];
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      out.push(a[row * 3] * b[col] + a[row * 3 + 1] * b[3 + col] + a[row * 3 + 2] * b[6 + col]);
    }
  }
  return out as unknown as Mat3;
}

export function mat3Apply(m: Mat3, v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

export function mat3Diagonal(v: Vec3): Mat3 {
  return [v[0], 0, 0, 0, v[1], 0, 0, 0, v[2]];
}

export function mat3Determinant(m: Mat3): number {
  return m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
}

export function mat3Inverse(m: Mat3): Mat3 {
  const det = mat3Determinant(m);
  const scale = Math.max(...m.map((value) => Math.abs(value)), 1e-300);
  if (!Number.isFinite(det) || Math.abs(det) <= SINGULAR_EPSILON * scale * scale * scale) {
    throw new RangeError('Cannot invert a singular 3x3 matrix');
  }
  const inv = 1 / det;
  return [
    (m[4] * m[8] - m[5] * m[7]) * inv,
    (m[2] * m[7] - m[1] * m[8]) * inv,
    (m[1] * m[5] - m[2] * m[4]) * inv,
    (m[5] * m[6] - m[3] * m[8]) * inv,
    (m[0] * m[8] - m[2] * m[6]) * inv,
    (m[2] * m[3] - m[0] * m[5]) * inv,
    (m[3] * m[7] - m[4] * m[6]) * inv,
    (m[1] * m[6] - m[0] * m[7]) * inv,
    (m[0] * m[4] - m[1] * m[3]) * inv,
  ];
}

function mixMat3(a: Mat3, b: Mat3, t: number): Mat3 {
  const out: number[] = [];
  for (let i = 0; i < 9; i += 1) {
    out.push((1 - t) * a[i] + t * b[i]);
  }
  return out as unknown as Mat3;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// ---------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------

/** ACES AP1 (ACEScg) to CIE XYZ with the D60 white point (S-2014-004). */
export const AP1_TO_XYZ_D60: Mat3 = [
  0.6624541811, 0.1340042065, 0.156187687, 0.2722287168, 0.6740817658, 0.0536895174, -0.0055746495, 0.0040607335,
  1.0103391003,
];

/** CIE XYZ (D60 white) to ACES AP1 (ACEScg). */
export const XYZ_D60_TO_AP1: Mat3 = [
  1.6410233797, -0.3248032942, -0.2364246952, -0.6636628587, 1.6153315917, 0.0167563477, 0.0117218943, -0.008284442,
  0.9883948585,
];

/** AP1 luminance weights: the Y row of AP1 to XYZ. */
export const AP1_LUMINANCE_WEIGHTS: Vec3 = [AP1_TO_XYZ_D60[3], AP1_TO_XYZ_D60[4], AP1_TO_XYZ_D60[5]];

export const BRADFORD: Mat3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];

/** CIE xy of the ACES white point (D60). */
export const ACES_WHITE_XY: Vec2 = [0.32168, 0.33767];
export const D50_XYZ: Vec3 = [0.96422, 1, 0.82521];
export const D65_XY: Vec2 = [0.3127, 0.329];

export function xyToXyz(x: number, y: number): Vec3 {
  if (!(y > 0) || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError('xy chromaticity needs a finite, positive y');
  }
  return [x / y, 1, (1 - x - y) / y];
}

export function xyzToXy(xyz: Vec3): Vec2 {
  const sum = xyz[0] + xyz[1] + xyz[2];
  if (!(sum > 0)) {
    throw new RangeError('XYZ needs a positive sum to produce a chromaticity');
  }
  return [xyz[0] / sum, xyz[1] / sum];
}

export const ACES_WHITE_XYZ: Vec3 = xyToXyz(ACES_WHITE_XY[0], ACES_WHITE_XY[1]);
export const D65_XYZ: Vec3 = xyToXyz(D65_XY[0], D65_XY[1]);

/** Bradford chromatic adaptation taking colours seen under `source` white to `destination` white. */
export function bradfordAdaptation(source: Vec3, destination: Vec3): Mat3 {
  const sourceCone = mat3Apply(BRADFORD, source);
  const destinationCone = mat3Apply(BRADFORD, destination);
  if (sourceCone.some((value) => !(value > 0))) {
    throw new RangeError('Bradford adaptation needs a source white with positive cone responses');
  }
  const scale = mat3Diagonal([
    destinationCone[0] / sourceCone[0],
    destinationCone[1] / sourceCone[1],
    destinationCone[2] / sourceCone[2],
  ]);
  return mat3Multiply(mat3Inverse(BRADFORD), mat3Multiply(scale, BRADFORD));
}

export function ap1Luminance(rgb: Vec3): number {
  return AP1_LUMINANCE_WEIGHTS[0] * rgb[0] + AP1_LUMINANCE_WEIGHTS[1] * rgb[1] + AP1_LUMINANCE_WEIGHTS[2] * rgb[2];
}

// ---------------------------------------------------------------------------------------------------
// Temperature and tint
// ---------------------------------------------------------------------------------------------------

/**
 * Planckian locus in CIE 1960 uv, Krystek (1985) rational approximation. Published for 1000 K to 15000 K;
 * above that the locus is nearly stationary and the fit stays within the error measured by the tests.
 */
export function planckianUv(temperatureK: number): Vec2 {
  const t = temperatureK;
  const t2 = t * t;
  const u = (0.860117757 + 1.54118254e-4 * t + 1.28641212e-7 * t2) / (1 + 8.42420235e-4 * t + 7.08145163e-7 * t2);
  const v = (0.317398726 + 4.22806245e-5 * t + 4.20481691e-8 * t2) / (1 - 2.89741816e-5 * t + 1.61456053e-7 * t2);
  return [u, v];
}

export function uvToXy(u: number, v: number): Vec2 {
  const denominator = 2 * u - 8 * v + 4;
  return [(3 * u) / denominator, (2 * v) / denominator];
}

export function xyToUv(x: number, y: number): Vec2 {
  const denominator = -2 * x + 12 * y + 3;
  return [(4 * x) / denominator, (6 * y) / denominator];
}

export function planckianXy(temperatureK: number): Vec2 {
  const [u, v] = planckianUv(temperatureK);
  return uvToXy(u, v);
}

/** Unit normal to the Planckian locus in uv, pointing above the locus (toward green). */
function planckianNormalUv(temperatureK: number): Vec2 {
  const delta = Math.max(1, temperatureK * 1e-4);
  const before = planckianUv(temperatureK - delta);
  const after = planckianUv(temperatureK + delta);
  const du = after[0] - before[0];
  const dv = after[1] - before[1];
  const length = Math.hypot(du, dv);
  // Temperature increases toward decreasing u, so (dv, -du) has a positive v component.
  return [dv / length, -du / length];
}

/** Smallest Bradford cone response a usable white may have; below this the adaptation divides by ~0. */
const MIN_WHITE_CONE_RESPONSE = 0.005;

function isUsableWhite(x: number, y: number): boolean {
  if (!(y > 0)) {
    return false;
  }
  const cone = mat3Apply(BRADFORD, xyToXyz(x, y));
  return cone[0] > MIN_WHITE_CONE_RESPONSE && cone[1] > MIN_WHITE_CONE_RESPONSE && cone[2] > MIN_WHITE_CONE_RESPONSE;
}

/**
 * Temperature and tint to CIE xy. Tint offsets along the locus normal: positive tint is magenta.
 *
 * Extreme green tint at low temperature leaves the chromaticity diagram (x + y > 1), where no camera
 * white exists. The offset is then scaled back along the same normal until the white is usable, so a
 * slider at its limit saturates instead of throwing.
 */
export function temperatureTintToXy(temperatureK: number, tint: number): Vec2 {
  if (!Number.isFinite(temperatureK) || !Number.isFinite(tint)) {
    throw new RangeError('Temperature and tint must be finite numbers');
  }
  const t = clamp(temperatureK, MIN_TEMPERATURE_K, MAX_TEMPERATURE_K);
  const tintClamped = clamp(tint, MIN_TINT, MAX_TINT);
  const [u0, v0] = planckianUv(t);
  const [nu, nv] = planckianNormalUv(t);
  const duv = -tintClamped / TINT_SCALE;
  const at = (scale: number): Vec2 => uvToXy(u0 + scale * duv * nu, v0 + scale * duv * nv);

  const full = at(1);
  if (isUsableWhite(full[0], full[1])) {
    return full;
  }
  let usable = 0;
  let unusable = 1;
  for (let i = 0; i < 50; i += 1) {
    const mid = (usable + unusable) / 2;
    const candidate = at(mid);
    if (isUsableWhite(candidate[0], candidate[1])) {
      usable = mid;
    } else {
      unusable = mid;
    }
  }
  return at(usable);
}

export function temperatureTintToXyz(temperatureK: number, tint: number): Vec3 {
  const [x, y] = temperatureTintToXy(temperatureK, tint);
  return xyToXyz(x, y);
}

export type TemperatureTint = Readonly<{ temperatureK: number; tint: number }>;

/**
 * Nearest point on the Planckian locus (in uv) to a chromaticity, reported as temperature and tint.
 *
 * The search is limited to MIN_TEMPERATURE_K..MAX_TEMPERATURE_K. A chromaticity beyond either end of that
 * range reports the end temperature and a tint measured from that end point, which can lie outside
 * MIN_TINT..MAX_TINT. Callers that drive sliders clamp; temperatureTintToXy saturates on its own.
 */
export function xyToTemperatureTint(x: number, y: number): TemperatureTint {
  if (!Number.isFinite(x) || !(Number.isFinite(y) && y > 0)) {
    throw new RangeError('xy chromaticity needs a finite x and a finite, positive y');
  }
  // The CIE 1960 conversion divides by -2x + 12y + 3; zero or negative values have no uv image.
  if (!(-2 * x + 12 * y + 3 > 0)) {
    throw new RangeError('xy chromaticity is outside the CIE 1960 uv domain');
  }
  const [u, v] = xyToUv(x, y);
  const distanceAtMired = (mired: number): number => {
    const [pu, pv] = planckianUv(1e6 / mired);
    return Math.hypot(u - pu, v - pv);
  };
  const minMired = 1e6 / MAX_TEMPERATURE_K;
  const maxMired = 1e6 / MIN_TEMPERATURE_K;
  const samples = 128;
  let bestIndex = 0;
  let bestDistance = Infinity;
  for (let i = 0; i <= samples; i += 1) {
    const distance = distanceAtMired(minMired + ((maxMired - minMired) * i) / samples);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  let low = minMired + ((maxMired - minMired) * Math.max(0, bestIndex - 1)) / samples;
  let high = minMired + ((maxMired - minMired) * Math.min(samples, bestIndex + 1)) / samples;
  const ratio = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 60; i += 1) {
    const a = high - ratio * (high - low);
    const b = low + ratio * (high - low);
    if (distanceAtMired(a) < distanceAtMired(b)) {
      high = b;
    } else {
      low = a;
    }
  }
  const temperatureK = 1e6 / ((low + high) / 2);
  const [pu, pv] = planckianUv(temperatureK);
  const [nu, nv] = planckianNormalUv(temperatureK);
  const duv = (u - pu) * nu + (v - pv) * nv;
  return { temperatureK, tint: -duv * TINT_SCALE };
}

// ---------------------------------------------------------------------------------------------------
// Dual-illuminant camera profile
// ---------------------------------------------------------------------------------------------------

export type DualIlluminantProfile = Readonly<{
  /** XYZ (relative to illuminant 1) to camera RGB. */
  colorMatrix1: Mat3;
  /** XYZ (relative to illuminant 2) to camera RGB. */
  colorMatrix2: Mat3;
  /** Optional white-balanced camera RGB to XYZ_D50 for illuminant 1. Both forward matrices or neither. */
  forwardMatrix1?: Mat3;
  forwardMatrix2?: Mat3;
  /** Calibration illuminant temperatures; defaults are DNG StdA (2856 K) and D65 (6504 K). */
  calibrationTemperature1?: number;
  calibrationTemperature2?: number;
  /** Optional per-unit CameraCalibration for each illuminant (DNG). Both or neither; identity when absent. */
  cameraCalibration1?: Mat3;
  cameraCalibration2?: Mat3;
  /** Optional DNG AnalogBalance, as a vector of the diagonal. Identity when absent. */
  analogBalance?: Vec3;
}>;

/** Interpolation weight toward illuminant 2, linear in mireds and clamped to [0, 1]. */
export function miredInterpolationWeight(temperatureK: number, temperature1: number, temperature2: number): number {
  if (!(Number.isFinite(temperatureK) && temperatureK > 0)) {
    throw new RangeError('Temperature must be a finite, positive number of kelvin');
  }
  const denominator = 1 / temperature2 - 1 / temperature1;
  if (denominator === 0) {
    return 0;
  }
  return clamp((1 / temperatureK - 1 / temperature1) / denominator, 0, 1);
}

function calibrationTemperatures(profile: DualIlluminantProfile): [number, number] {
  const t1 = profile.calibrationTemperature1 ?? DNG_ILLUMINANT_A_K;
  const t2 = profile.calibrationTemperature2 ?? DNG_ILLUMINANT_D65_K;
  if (!(Number.isFinite(t1) && t1 > 0) || !(Number.isFinite(t2) && t2 > 0)) {
    throw new RangeError('Calibration temperatures must be finite and positive');
  }
  return [t1, t2];
}

export function interpolateColorMatrix(profile: DualIlluminantProfile, temperatureK: number): Mat3 {
  const [t1, t2] = calibrationTemperatures(profile);
  return mixMat3(profile.colorMatrix1, profile.colorMatrix2, miredInterpolationWeight(temperatureK, t1, t2));
}

export function interpolateForwardMatrix(profile: DualIlluminantProfile, temperatureK: number): Mat3 | null {
  if (!profile.forwardMatrix1 || !profile.forwardMatrix2) {
    return null;
  }
  const [t1, t2] = calibrationTemperatures(profile);
  return mixMat3(profile.forwardMatrix1, profile.forwardMatrix2, miredInterpolationWeight(temperatureK, t1, t2));
}

/** AB * CC for the requested temperature: the camera-to-reference-camera calibration product. */
export function interpolateCalibration(profile: DualIlluminantProfile, temperatureK: number): Mat3 {
  let calibration = IDENTITY_MAT3;
  if (profile.cameraCalibration1 || profile.cameraCalibration2) {
    if (!profile.cameraCalibration1 || !profile.cameraCalibration2) {
      throw new RangeError('A profile needs both camera calibration matrices or neither');
    }
    const [t1, t2] = calibrationTemperatures(profile);
    calibration = mixMat3(
      profile.cameraCalibration1,
      profile.cameraCalibration2,
      miredInterpolationWeight(temperatureK, t1, t2)
    );
  }
  return profile.analogBalance ? mat3Multiply(mat3Diagonal(profile.analogBalance), calibration) : calibration;
}

/** DNG XYZtoCamera = AB * CC * CM for the requested temperature. */
export function interpolateXyzToCamera(profile: DualIlluminantProfile, temperatureK: number): Mat3 {
  return mat3Multiply(interpolateCalibration(profile, temperatureK), interpolateColorMatrix(profile, temperatureK));
}

export type CameraToAp1 = Readonly<{
  /** Applies to raw (not white-balanced) linear camera RGB. A neutral at scene white maps to AP1 (1, 1, 1). */
  rawToAp1: Mat3;
  /** Camera response to a scene-white neutral for the requested temperature and tint. */
  cameraNeutral: Vec3;
  /** Per-channel gains with green normalised to 1: gain * cameraNeutral has equal channels. */
  wbGains: Vec3;
  /** Applies to white-balanced camera RGB (raw * wbGains). Equals rawToAp1 * diag(1 / wbGains). */
  wbToAp1: Mat3;
  whiteXy: Vec2;
  usedForwardMatrix: boolean;
}>;

/**
 * Builds the camera to ACEScg transforms for a temperature and tint. Uses the forward matrices when the
 * profile carries both, otherwise the colour matrices with a Bradford step.
 */
export function buildCameraToAp1(profile: DualIlluminantProfile, temperatureK: number, tint: number): CameraToAp1 {
  const whiteXy = temperatureTintToXy(temperatureK, tint);
  const whiteXyz = xyToXyz(whiteXy[0], whiteXy[1]);
  const clampedK = clamp(temperatureK, MIN_TEMPERATURE_K, MAX_TEMPERATURE_K);
  const calibration = interpolateCalibration(profile, clampedK);
  const xyzToCamera = mat3Multiply(calibration, interpolateColorMatrix(profile, clampedK));
  const cameraNeutral = mat3Apply(xyzToCamera, whiteXyz);
  if (cameraNeutral.some((value) => !(value > 0))) {
    throw new RangeError('The camera matrices produce a non-positive neutral for this white point');
  }

  const forwardMatrix = interpolateForwardMatrix(profile, clampedK);
  let rawToXyz: Mat3;
  let destinationAdaptation: Mat3;
  if (forwardMatrix) {
    const inverseCalibration = mat3Inverse(calibration);
    const referenceNeutral = mat3Apply(inverseCalibration, cameraNeutral);
    if (referenceNeutral.some((value) => !(value > 0))) {
      throw new RangeError('The camera calibration produces a non-positive reference neutral');
    }
    rawToXyz = mat3Multiply(
      forwardMatrix,
      mat3Multiply(
        mat3Diagonal([1 / referenceNeutral[0], 1 / referenceNeutral[1], 1 / referenceNeutral[2]]),
        inverseCalibration
      )
    );
    destinationAdaptation = bradfordAdaptation(D50_XYZ, ACES_WHITE_XYZ);
  } else {
    rawToXyz = mat3Inverse(xyzToCamera);
    destinationAdaptation = bradfordAdaptation(whiteXyz, ACES_WHITE_XYZ);
  }
  const rawToAp1 = mat3Multiply(XYZ_D60_TO_AP1, mat3Multiply(destinationAdaptation, rawToXyz));

  const green = cameraNeutral[1];
  const wbGains: Vec3 = [green / cameraNeutral[0], 1, green / cameraNeutral[2]];
  const wbToAp1 = mat3Multiply(rawToAp1, mat3Diagonal([1 / wbGains[0], 1 / wbGains[1], 1 / wbGains[2]]));
  return { rawToAp1, cameraNeutral, wbGains, wbToAp1, whiteXy, usedForwardMatrix: forwardMatrix !== null };
}

/**
 * Finds the scene white point implied by a camera neutral (DNG AsShotNeutral reciprocal convention is the
 * caller's job: pass the camera RGB of a neutral object). Uses fixed-point iteration with a bounded
 * mired-domain search when the iteration does not converge.
 */
export function estimateWhiteFromNeutral(profile: DualIlluminantProfile, cameraNeutral: Vec3): TemperatureTint {
  if (cameraNeutral.some((value) => !(Number.isFinite(value) && value > 0))) {
    throw new RangeError('A camera neutral needs three finite positive components');
  }

  // Validate profile configuration before searching so configuration errors remain actionable.
  interpolateXyzToCamera(profile, 5000);

  const whiteAt = (temperatureK: number): Vec2 => {
    const matrix = interpolateXyzToCamera(profile, temperatureK);
    const xyz = mat3Apply(mat3Inverse(matrix), cameraNeutral);
    if (!(xyz[1] > 0) || !(xyz[0] + xyz[1] + xyz[2] > 0) || !xyz.every(Number.isFinite)) {
      throw new RangeError('This camera neutral corresponds to no physical white under the profile');
    }
    return xyzToXy(xyz);
  };

  let temperatureK = 5000;
  let whiteXy: Vec2 = temperatureTintToXy(temperatureK, 0);
  for (let i = 0; i < 100; i += 1) {
    try {
      const next = whiteAt(temperatureK);
      const converged = Math.hypot(next[0] - whiteXy[0], next[1] - whiteXy[1]) < 1e-10;
      whiteXy = next;
      const result = xyToTemperatureTint(next[0], next[1]);
      temperatureK = result.temperatureK;
      if (converged) return result;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      break;
    }
  }

  // The fixed-point iteration can oscillate for strongly different calibration matrices.
  // Search in mireds, where the interpolation weights are linear. Skip invalid intervals
  // instead of treating a singular matrix or an unphysical white as a root.
  const evaluate = (mired: number): { residual: number; white: TemperatureTint } | null => {
    try {
      const [x, y] = whiteAt(1e6 / mired);
      const white = xyToTemperatureTint(x, y);
      return { residual: 1e6 / white.temperatureK - mired, white };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return null;
    }
  };
  const min = 1e6 / MAX_TEMPERATURE_K;
  const max = 1e6 / MIN_TEMPERATURE_K;
  // The locus search has a finite numerical resolution; a 1e-5 mired
  // residual is below that resolution for ordinary camera whites.
  const acceptable = (value: { residual: number; white: TemperatureTint }) => Math.abs(value.residual) < 1e-5;
  let previous: ReturnType<typeof evaluate> = null;
  let previousMired = min;
  for (let i = 0; i <= 512; i += 1) {
    const mired = min + ((max - min) * i) / 512;
    const value = evaluate(mired);
    if (value && acceptable(value)) return value.white;
    if (value && previous && Math.sign(value.residual) !== Math.sign(previous.residual)) {
      let low = previousMired;
      let high = mired;
      let lowValue = previous;
      for (let step = 0; step < 64; step += 1) {
        const mid = (low + high) / 2;
        const middle = evaluate(mid);
        if (!middle) break;
        if (acceptable(middle)) return middle.white;
        if (Math.sign(middle.residual) === Math.sign(lowValue.residual)) {
          low = mid;
          lowValue = middle;
        } else {
          high = mid;
        }
      }
    }
    previous = value;
    previousMired = mired;
  }
  throw new RangeError(
    'This camera neutral corresponds to no physical white with a converged estimate under the profile'
  );
}

// ---------------------------------------------------------------------------------------------------
// Oklab
// ---------------------------------------------------------------------------------------------------

const OKLAB_XYZ_TO_LMS: Mat3 = [
  0.8189330101, 0.3618667424, -0.1288597137, 0.0329845436, 0.9293118715, 0.0361456387, 0.0482003018, 0.2643662691,
  0.633851707,
];
const OKLAB_LMS_TO_XYZ: Mat3 = mat3Inverse(OKLAB_XYZ_TO_LMS);
const OKLAB_LMS_TO_LAB: Mat3 = [
  0.2104542553, 0.793617785, -0.0040720468, 1.9779984951, -2.428592205, 0.4505937099, 0.0259040371, 0.7827717662,
  -0.808675766,
];
// The published inverse is rounded to ten digits and does not undo the published forward matrix exactly,
// so the inverse is computed from the forward matrix to keep the round trip exact.
const OKLAB_LAB_TO_LMS: Mat3 = mat3Inverse(OKLAB_LMS_TO_LAB);

export type Oklab = Readonly<{ l: number; a: number; b: number }>;

export function xyzD65ToOklab(xyz: Vec3): Oklab {
  const lms = mat3Apply(OKLAB_XYZ_TO_LMS, xyz);
  const lmsPrime: Vec3 = [Math.cbrt(lms[0]), Math.cbrt(lms[1]), Math.cbrt(lms[2])];
  const [l, a, b] = mat3Apply(OKLAB_LMS_TO_LAB, lmsPrime);
  return { l, a, b };
}

export function oklabToXyzD65(lab: Oklab): Vec3 {
  const lmsPrime = mat3Apply(OKLAB_LAB_TO_LMS, [lab.l, lab.a, lab.b]);
  const lms: Vec3 = [lmsPrime[0] ** 3, lmsPrime[1] ** 3, lmsPrime[2] ** 3];
  return mat3Apply(OKLAB_LMS_TO_XYZ, lms);
}

const AP1_TO_XYZ_D65: Mat3 = mat3Multiply(bradfordAdaptation(ACES_WHITE_XYZ, D65_XYZ), AP1_TO_XYZ_D60);
const XYZ_D65_TO_AP1: Mat3 = mat3Inverse(AP1_TO_XYZ_D65);

/** Linear ACEScg to Oklab. AP1 is adapted from D60 to Oklab's D65 with Bradford, so AP1 white is achromatic. */
export function ap1ToOklab(rgb: Vec3): Oklab {
  return xyzD65ToOklab(mat3Apply(AP1_TO_XYZ_D65, rgb));
}

export function oklabToAp1(lab: Oklab): Vec3 {
  return mat3Apply(XYZ_D65_TO_AP1, oklabToXyzD65(lab));
}

export function oklabChroma(lab: Oklab): number {
  return Math.hypot(lab.a, lab.b);
}

/** Oklab chroma of a linear ACEScg colour. */
export function ap1OklabChroma(rgb: Vec3): number {
  return oklabChroma(ap1ToOklab(rgb));
}
