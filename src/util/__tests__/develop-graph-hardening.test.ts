import { describe, expect, it } from 'vitest';

import { xyToTemperatureTint } from '../develop-color.ts';
import { attenuateChromaOklab, blowoutToNeutral, type RgbImage } from '../highlight-recovery.ts';
import { warpLensCorrected, type LensGeometry } from '../lens-geometry.ts';
import { parseCubeLut } from '../lut3d.ts';
import { applyShaperCurve, encodeLog2Shaper } from '../pchip-curve.ts';

describe('xyToTemperatureTint chromaticity domain', () => {
  it('rejects chromaticities whose CIE 1960 denominator is zero or negative', () => {
    expect(() => xyToTemperatureTint(2.1, 0.1)).toThrow(RangeError); // denominator exactly 0
    expect(() => xyToTemperatureTint(3, 0.1)).toThrow(RangeError); // negative denominator
  });

  it('rejects non-finite x or y', () => {
    expect(() => xyToTemperatureTint(Number.NaN, 0.3)).toThrow(RangeError);
    expect(() => xyToTemperatureTint(Infinity, 0.3)).toThrow(RangeError);
    expect(() => xyToTemperatureTint(0.3, Infinity)).toThrow(RangeError);
  });

  it('still converts an ordinary D65-like chromaticity to a finite result', () => {
    const { temperatureK, tint } = xyToTemperatureTint(0.3127, 0.329);
    expect(Number.isFinite(temperatureK)).toBe(true);
    expect(Number.isFinite(tint)).toBe(true);
  });
});

describe('highlight recovery strength validation', () => {
  const image: RgbImage = { width: 1, height: 1, data: new Float32Array([0.5, 0.5, 0.5]) };
  const clip = new Float32Array([1]);
  const bad = [-0.1, 1.1, Number.NaN, Infinity, -Infinity];

  it.each(bad)('blowoutToNeutral rejects strength %s', (strength) => {
    expect(() => blowoutToNeutral(image, clip, strength)).toThrow(RangeError);
  });

  it.each(bad)('attenuateChromaOklab rejects strength %s', (strength) => {
    expect(() => attenuateChromaOklab(image, clip, strength)).toThrow(RangeError);
  });

  it('accepts the inclusive bounds 0 and 1', () => {
    for (const strength of [0, 0.5, 1]) {
      expect(() => blowoutToNeutral(image, clip, strength)).not.toThrow();
      expect(() => attenuateChromaOklab(image, clip, strength)).not.toThrow();
    }
  });
});

describe('warpLensCorrected vignette coefficients', () => {
  const geometry: LensGeometry = {
    width: 4,
    height: 4,
    k1: 0,
    k2: 0,
    k3: 0,
    p1: 0,
    p2: 0,
    tcaRedScale: 1,
    tcaBlueScale: 1,
  };
  const source = { width: 4, height: 4, data: new Float32Array(4 * 4 * 3).fill(0.5) };

  it.each([
    ['v1', { v1: Number.NaN, v2: 0, v3: 0 }],
    ['v2', { v1: 0, v2: Infinity, v3: 0 }],
    ['v3', { v1: 0, v2: 0, v3: -Infinity }],
  ])('rejects a non-finite %s', (_name, vignette) => {
    expect(() => warpLensCorrected(source, geometry, { vignette })).toThrow(RangeError);
  });

  it('keeps finite vignette output finite', () => {
    const { image } = warpLensCorrected(source, geometry, { vignette: { v1: 0.1, v2: 0, v3: 0 } });
    expect(image.data.every(Number.isFinite)).toBe(true);
  });
});

describe('encodeLog2Shaper overflow', () => {
  it('encodes +Infinity to the top of the range, like applyShaperCurve treats it', () => {
    expect(encodeLog2Shaper(Infinity)).toBe(1);
    expect(encodeLog2Shaper(Number.MAX_VALUE)).toBe(1);
    const identity = new Float32Array([0, 0.5, 1]);
    expect(applyShaperCurve(identity, Infinity)).toBeGreaterThan(applyShaperCurve(identity, 1));
  });

  it('keeps NaN and -Infinity at the bottom', () => {
    expect(encodeLog2Shaper(Number.NaN)).toBe(encodeLog2Shaper(0));
    expect(encodeLog2Shaper(-Infinity)).toBe(encodeLog2Shaper(0));
  });
});

describe('parseCubeLut decimal-only numbers', () => {
  const rows = (n: number, first = '0 0 0'): string => {
    const out: string[] = [];
    for (let i = 0; i < n * n * n; i += 1) out.push(i === 0 ? first : '0 0 0');
    return out.join('\n');
  };

  it('rejects a hex, binary or octal LUT_3D_SIZE', () => {
    for (const size of ['0x2', '0b10', '0o2']) {
      expect(() => parseCubeLut(`LUT_3D_SIZE ${size}\n${rows(2)}`)).toThrow();
    }
  });

  it('rejects hex, binary and octal data values and domain values', () => {
    for (const value of ['0x1', '0b1', '0o1']) {
      expect(() => parseCubeLut(`LUT_3D_SIZE 2\n${rows(2, `${value} 0 0`)}`)).toThrow();
      expect(() => parseCubeLut(`LUT_3D_SIZE 2\nDOMAIN_MAX ${value} 1 1\n${rows(2)}`)).toThrow();
    }
  });

  it('still accepts ordinary decimal and exponent forms', () => {
    const lut = parseCubeLut(`LUT_3D_SIZE 2\n1.0 0.5 1e-3\n-0.25 +.5 5.\n${rows(2).split('\n').slice(2).join('\n')}`);
    expect(lut.data[0]).toBeCloseTo(1);
    expect(lut.data[1]).toBeCloseTo(0.5);
    expect(lut.data[2]).toBeCloseTo(1e-3);
    expect(lut.data[3]).toBeCloseTo(-0.25);
    expect(lut.data[4]).toBeCloseTo(0.5);
    expect(lut.data[5]).toBeCloseTo(5);
  });
});
