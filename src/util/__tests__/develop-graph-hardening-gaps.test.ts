import { describe, expect, it } from 'vitest';

import { xyToTemperatureTint } from '../develop-color.ts';
import { attenuateChromaOklab, blowoutToNeutral, type RgbImage } from '../highlight-recovery.ts';
import { CubeLutParseError, parseCubeLut } from '../lut3d.ts';

// Review additions for PEWORK-263 (e93bd2a08). Each case below pins a mutant of the landed fix that the
// original develop-graph-hardening tests did not kill.

describe('xyToTemperatureTint domain boundary', () => {
  it('converts chromaticities just inside the CIE 1960 domain and rejects those just outside', () => {
    // The domain edge is x = 6y + 1.5 (denominator -2x + 12y + 3 = 0). These points sit on either side of it,
    // so a shifted constant in the guard fails here even though the far-away points of the other test still throw.
    expect(Number.isFinite(xyToTemperatureTint(1.49, 0.001).tint)).toBe(true); // denominator 0.032
    expect(Number.isFinite(xyToTemperatureTint(1.58, 0.0141).tint)).toBe(true); // denominator 0.0092
    expect(() => xyToTemperatureTint(1.59, 0.0141)).toThrow(RangeError); // denominator -0.0108
    expect(() => xyToTemperatureTint(3, 0.25)).toThrow(RangeError); // denominator exactly 0, no rounding involved
  });

  it('rejects finite inputs whose denominator overflows to NaN instead of returning a NaN tint', () => {
    // -2x = -Infinity and 12y = +Infinity, so the denominator is NaN; `!(den > 0)` throws, `den <= 0` would not.
    expect(() => xyToTemperatureTint(1e308, 1e308)).toThrow(RangeError);
  });
});

describe('highlight recovery strength bounds are exact', () => {
  const image: RgbImage = { width: 1, height: 1, data: new Float32Array([0.5, 0.5, 0.5]) };
  const clip = new Float32Array([1]);

  it.each([1 + Number.EPSILON, -Number.MIN_VALUE])('rejects %s, the nearest value outside [0, 1]', (strength) => {
    expect(() => blowoutToNeutral(image, clip, strength)).toThrow(RangeError);
    expect(() => attenuateChromaOklab(image, clip, strength)).toThrow(RangeError);
  });

  it('accepts negative zero, which compares equal to 0', () => {
    expect(() => blowoutToNeutral(image, clip, -0)).not.toThrow();
    expect(() => attenuateChromaOklab(image, clip, -0)).not.toThrow();
  });
});

describe('parseCubeLut decimal grammar', () => {
  const body = (head: string[]): string =>
    [...head, ...Array.from({ length: 8 - head.length }, () => '0 0 0')].join('\n');

  it('rejects hex, binary and octal numbers in LUT_3D_INPUT_RANGE, which has its own number parsing', () => {
    for (const range of ['0x0 1', '0 0x1', '0b0 1', '0 0b1', '0o0 1', '0 0o1']) {
      expect(() => parseCubeLut(`LUT_3D_SIZE 2\nLUT_3D_INPUT_RANGE ${range}\n${body([])}`)).toThrow(CubeLutParseError);
    }
  });

  it('accepts the exponent spellings real exporters write: printf e+00, uppercase E and padded exponents', () => {
    const lut = parseCubeLut(
      `LUT_3D_SIZE 2\n1.000000e+00 1E+0 2.5E-1\n1.5e-003 7e+00 0.0e000\n${body([]).split('\n').slice(2).join('\n')}`
    );
    expect(Array.from(lut.data.slice(0, 6))).toEqual([1, 1, 0.25, Math.fround(1.5e-3), 7, 0]);
  });

  it('accepts leading zeros, which Number() read as decimal', () => {
    const lut = parseCubeLut(`LUT_3D_SIZE 02\n007 00.5 -000.25\n${body([]).split('\n').slice(1).join('\n')}`);
    expect(lut.size).toBe(2);
    expect(Array.from(lut.data.slice(0, 3))).toEqual([7, 0.5, -0.25]);
  });
});
