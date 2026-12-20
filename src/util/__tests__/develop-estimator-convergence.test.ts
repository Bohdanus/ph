import { describe, expect, it } from 'vitest';
import {
  estimateWhiteFromNeutral,
  interpolateXyzToCamera,
  mat3Apply,
  mat3Diagonal,
  mat3FromArray,
  mat3Inverse,
  temperatureTintToXyz,
  xyToTemperatureTint,
  xyzToXy,
  type DualIlluminantProfile,
  type Vec3,
} from '../develop-color.ts';

const reciprocal = ([x, y, z]: Vec3): Vec3 => [1 / x, 1 / y, 1 / z];

describe('white estimator convergence', () => {
  it('resolves an oscillating dual-illuminant iteration to a consistent white', () => {
    const profile: DualIlluminantProfile = {
      calibrationTemperature1: 3500,
      calibrationTemperature2: 4500,
      colorMatrix1: mat3Diagonal(reciprocal(temperatureTintToXyz(5000, 0))),
      colorMatrix2: mat3Diagonal(reciprocal(temperatureTintToXyz(3000, 0))),
    };
    const neutral: Vec3 = [1, 1, 1];
    const result = estimateWhiteFromNeutral(profile, neutral);
    const xyz = mat3Apply(mat3Inverse(interpolateXyzToCamera(profile, result.temperatureK)), neutral);
    const [x, y] = xyzToXy(xyz);
    const expected = xyToTemperatureTint(x, y);
    expect(result.temperatureK).toBeCloseTo(expected.temperatureK, 3);
    expect(result.tint).toBeCloseTo(expected.tint, 5);
  });
});

describe('seeded dual-illuminant profiles', () => {
  const warm = [0.9, -0.2, -0.1, -0.35, 1.2, 0.08, 0.02, 0.15, 0.55];
  const cool = [1.1, -0.4, -0.15, -0.5, 1.35, 0.1, 0.03, 0.1, 0.8];
  const cases = (count: number, variation: number) => {
    let seed = 1096;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    return Array.from({ length: count }, () => {
      const perturb = (values: number[]) => mat3FromArray(values.map((v) => v * (1 + (2 * random() - 1) * variation)));
      const profile = { colorMatrix1: perturb(warm), colorMatrix2: perturb(cool) };
      const temperatureK = 2500 + random() * 7500;
      const tint = (random() - 0.5) * 60;
      const neutral = mat3Apply(
        interpolateXyzToCamera(profile, temperatureK),
        temperatureTintToXyz(temperatureK, tint)
      );
      return { profile, neutral };
    });
  };
  const error = (profile: DualIlluminantProfile, neutral: Vec3, result: { temperatureK: number; tint: number }) => {
    const predicted = mat3Apply(
      interpolateXyzToCamera(profile, result.temperatureK),
      temperatureTintToXyz(result.temperatureK, result.tint)
    );
    return Math.max(...predicted.map((v, i) => Math.abs(v / predicted[1] - neutral[i] / neutral[1])));
  };
  const legacy = (profile: DualIlluminantProfile, neutral: Vec3) => {
    let result = { temperatureK: 5000, tint: 0 };
    for (let i = 0; i < 100; i += 1) {
      const xyz = mat3Apply(mat3Inverse(interpolateXyzToCamera(profile, result.temperatureK)), neutral);
      result = xyToTemperatureTint(...xyzToXy(xyz));
    }
    return result;
  };

  it('reproduces physical neutrals or rejects invalid ones across 400 varied profiles', () => {
    let legacyFailures = 0;
    for (const { profile, neutral } of cases(400, 0.5)) {
      if (neutral.some((v) => v <= 0)) {
        expect(() => estimateWhiteFromNeutral(profile, neutral)).toThrow(RangeError);
        continue;
      }
      const result = estimateWhiteFromNeutral(profile, neutral);
      // The public estimator reports out-of-slider tints for saturated whites.
      if (Math.abs(result.tint) <= 150 && result.temperatureK > 2000.01 && result.temperatureK < 49999.99)
        expect(error(profile, neutral, result)).toBeLessThan(1e-5);
      else {
        const xyz = mat3Apply(mat3Inverse(interpolateXyzToCamera(profile, result.temperatureK)), neutral);
        const projected = xyToTemperatureTint(...xyzToXy(xyz));
        expect(result.temperatureK / projected.temperatureK).toBeCloseTo(1, 5);
        expect(result.tint).toBeCloseTo(projected.tint, 2);
      }
      try {
        const old = legacy(profile, neutral);
        const xyz = mat3Apply(mat3Inverse(interpolateXyzToCamera(profile, old.temperatureK)), neutral);
        const projected = xyToTemperatureTint(...xyzToXy(xyz));
        if (Math.abs(old.temperatureK / projected.temperatureK - 1) > 1e-5) legacyFailures += 1;
      } catch {
        legacyFailures += 1;
      }
    }
    expect(legacyFailures).toBeGreaterThan(20);
  });

  it('preserves accuracy on 150 near-matching profiles', () => {
    for (const { profile, neutral } of cases(150, 0.05)) {
      if (neutral.some((v) => v <= 0)) continue;
      expect(error(profile, neutral, estimateWhiteFromNeutral(profile, neutral))).toBeLessThan(1e-6);
    }
  });

  it('preserves profile configuration errors', () => {
    const identity = mat3Diagonal([1, 1, 1]);
    expect(() =>
      estimateWhiteFromNeutral(
        { colorMatrix1: identity, colorMatrix2: identity, cameraCalibration1: identity },
        [1, 1, 1]
      )
    ).toThrow(/both camera calibration matrices/);
    expect(() =>
      estimateWhiteFromNeutral(
        { colorMatrix1: identity, colorMatrix2: identity, calibrationTemperature1: NaN },
        [1, 1, 1]
      )
    ).toThrow(/Calibration temperatures/);
  });

  it('rejects non-finite neutrals', () => {
    const profile = { colorMatrix1: mat3Diagonal([1, 1, 1]), colorMatrix2: mat3Diagonal([1, 1, 1]) };
    for (const invalid of [NaN, Infinity, -Infinity, 0]) {
      expect(() => estimateWhiteFromNeutral(profile, [invalid, 1, 1])).toThrow(RangeError);
    }
  });
});
