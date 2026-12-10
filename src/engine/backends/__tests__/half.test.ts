import { describe, expect, it } from 'vitest';

import { floatToHalfBits, halfBitsToFloat, quantizeToHalf } from '../webgpu/half';

describe('binary16 rounding', () => {
  it('every half value round-trips exactly, including subnormals and signed zero', () => {
    for (let bits = 0; bits < 0x10000; bits++) {
      const exponent = (bits >> 10) & 0x1f;
      if (exponent === 31 && bits & 0x3ff) continue; // NaN payloads are not preserved bit for bit
      expect(floatToHalfBits(halfBitsToFloat(bits))).toBe(bits);
    }
  });

  it('rounds to nearest with ties to even at every exponent', () => {
    for (let bits = 0x0400; bits < 0x7bff; bits += 97) {
      const lo = halfBitsToFloat(bits);
      const hi = halfBitsToFloat(bits + 1);
      const mid = (lo + hi) / 2;
      const even = bits & 1 ? bits + 1 : bits;
      expect(floatToHalfBits(mid)).toBe(even);
      expect(floatToHalfBits(lo + (hi - lo) * 0.25)).toBe(bits);
      expect(floatToHalfBits(lo + (hi - lo) * 0.75)).toBe(bits + 1);
    }
  });

  it('handles overflow, underflow, infinity and NaN', () => {
    expect(floatToHalfBits(65504)).toBe(0x7bff);
    expect(floatToHalfBits(65520)).toBe(0x7c00); // the midpoint to the next would-be value ties to Inf
    expect(floatToHalfBits(-1e9)).toBe(0xfc00);
    expect(floatToHalfBits(2 ** -26)).toBe(0); // below half the smallest subnormal
    expect(floatToHalfBits(2 ** -25 * 1.5)).toBe(1);
    expect(floatToHalfBits(Infinity)).toBe(0x7c00);
    expect(Number.isNaN(halfBitsToFloat(floatToHalfBits(Number.NaN)))).toBe(true);
    expect(quantizeToHalf(0.1)).toBe(0.0999755859375);
  });
});
