import { describe, expect, it } from 'vitest';
import {
  LAB_METRIC,
  LEGACY_METRIC,
  classify,
  colorDistance,
  coverageAt,
  quantizeCoverage,
  rgbToLab,
  selectColorRange,
  toleranceDistance,
  type Metric,
  type RgbaColor,
} from '../color-range.ts';

function referenceLab(r: number, g: number, b: number): number[] {
  const linear = (value: number) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const [lr, lg, lb] = [linear(r), linear(g), linear(b)];
  const f = (t: number) => (t > Math.pow(6 / 29, 3) ? Math.cbrt(t) : t / (3 * (6 / 29) * (6 / 29)) + 4 / 29);
  const x = f((0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047);
  const y = f(0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb);
  const z = f((0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

describe('Color Range saturation optimization', () => {
  it('keeps the original Lab arithmetic for byte, fractional and signed-zero channels', () => {
    for (const value of [...Array.from({ length: 256 }, (_, i) => i), -0, 0.5, 1.25, 255.5, -1]) {
      expect(rgbToLab(value, 128, 255 - value)).toEqual(referenceLab(value, 128, 255 - value));
    }
  });

  it('matches an exhaustive nearest-sample oracle on fuzzy and hard edges', () => {
    const data = new Uint8ClampedArray([10, 20, 30, 0, 10, 20, 30, 128, 11, 20, 30, 255, 90, 60, 30, 255]);
    const samples: RgbaColor[] = [
      { r: 10, g: 20, b: 30, a: 128 },
      { r: 11.5, g: 20, b: 30, a: 255 },
      { r: 90, g: 60, b: 30, a: 255 },
    ];
    for (const metric of [LEGACY_METRIC, LAB_METRIC] as Metric[]) {
      for (const tolerance of [0, 0.5, 25, 100]) {
        for (const fuzziness of [0, 0.5, 1]) {
          const threshold = toleranceDistance(metric, tolerance);
          const expected = new Float32Array(4);
          for (let i = 0; i < 4; i += 1) {
            const pixel = { r: data[i * 4], g: data[i * 4 + 1], b: data[i * 4 + 2], a: data[i * 4 + 3] };
            const nearest = Math.min(...samples.map((sample) => colorDistance(metric, pixel, sample)));
            expected[i] = coverageAt(nearest, threshold, fuzziness);
          }
          const actual = classify({ data, width: 4, height: 1 }, samples, { metric, tolerance, fuzziness });
          expect(actual).toEqual(expected);
          expect(quantizeCoverage(actual)).toEqual(quantizeCoverage(expected));
          expect(
            classify({ data, width: 4, height: 1 }, [...samples].reverse(), { metric, tolerance, fuzziness })
          ).toEqual(expected);
        }
      }
    }
  });

  it('stops legacy distance reads after a full match, but not inside the fuzzy ramp', () => {
    let reads = 0;
    const later = {
      get r() {
        reads += 1;
        return 100;
      },
      g: 0,
      b: 0,
      a: 255,
    };
    const img = { data: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 };
    const exact = { r: 0, g: 0, b: 0, a: 255 };
    classify(img, [exact, later], { metric: LEGACY_METRIC, tolerance: 10, fuzziness: 0.5 });
    expect(reads).toBe(1); // Upfront sample validation still reads every sample.
    reads = 0;
    classify(img, [{ ...exact, r: 30 }, later], { metric: LEGACY_METRIC, tolerance: 10, fuzziness: 0.5 });
    expect(reads).toBe(2); // 30 is in the ramp, so the second sample must be evaluated.
  });

  it('retains the connected component, bounds and quantized coverage', () => {
    const red = { r: 200, g: 0, b: 0, a: 255 };
    const data = new Uint8ClampedArray([200, 0, 0, 255, 0, 0, 200, 255, 200, 0, 0, 255]);
    const result = selectColorRange({ data, width: 3, height: 1 }, [red], {
      metric: LEGACY_METRIC,
      tolerance: 0,
      fuzziness: 0,
      contiguous: true,
      seed: { x: 2, y: 0 },
    });
    expect(result.selectedPixelCount).toBe(1);
    expect(result.bounds).toEqual({ x: 2, y: 0, width: 1, height: 1 });
    expect(quantizeCoverage(result.coverage)).toEqual(new Uint8Array([0, 0, 255]));
  });
});
