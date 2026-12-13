import { describe, expect, it } from 'vitest';

import {
  compareSamples,
  decodeTexels,
  encodeTexels,
  expectedValues,
  floatToHalfExact,
  formatInfo,
  halfToFloat,
  SELF_TEST_FORMATS,
  shaderSource,
  SIDE,
  testValues,
} from '../webgpu/storage-self-test';

describe('half precision codec', () => {
  it('decodes reference bit patterns', () => {
    expect(halfToFloat(0x3c00)).toBe(1);
    expect(halfToFloat(0xc000)).toBe(-2);
    expect(halfToFloat(0x7bff)).toBe(65504);
    expect(halfToFloat(0x0001)).toBe(2 ** -24);
    expect(halfToFloat(0x7c00)).toBe(Infinity);
    expect(halfToFloat(0x7e00)).toBeNaN();
    expect(Object.is(halfToFloat(0x8000), -0)).toBe(true);
  });

  it('every normal half value round-trips through floatToHalfExact', () => {
    for (let bits = 0; bits < 0x10000; bits++) {
      const exponent = (bits >> 10) & 0x1f;
      if (exponent === 0 || exponent === 31) continue;
      expect(floatToHalfExact(halfToFloat(bits))).toBe(bits);
    }
  });

  it('refuses values half cannot hold exactly', () => {
    expect(() => floatToHalfExact(0.1)).toThrow(/not exact/);
    expect(() => floatToHalfExact(1 + 2 ** -11)).toThrow(/not exact/);
    expect(() => floatToHalfExact(70000)).toThrow(/range/);
    expect(() => floatToHalfExact(2 ** -20)).toThrow(/range/);
  });
});

describe('self-test values', () => {
  it.each(SELF_TEST_FORMATS)('%s values and their read-write transform are exact in the format', (format) => {
    const { kind, channels } = formatInfo(format);
    const values = testValues(format);
    expect(values).toHaveLength(SIDE * SIDE * channels);
    for (const access of ['write-only', 'read-write'] as const) {
      const expected = expectedValues(format, access);
      // Encode then decode must give back the same samples: no value relies on rounding.
      expect(decodeTexels(format, encodeTexels(format, expected))).toEqual(expected);
      if (kind === 'unorm8') for (const v of expected) expect(Number.isInteger(v) && v >= 0 && v <= 255).toBe(true);
      if (kind === 'float' || kind === 'half') for (const v of expected) expect(Math.fround(v)).toBe(v);
    }
  });

  it('r32uint values include the ids that collapse in f32 and the high bit', () => {
    const values = testValues('r32uint');
    expect(values).toContain(16777216);
    expect(values).toContain(16777217 + 0x80000000);
    expect(Math.fround(16777217)).toBe(16777216); // why the ids matter
    expect(values.some((v) => v >= 0x80000000)).toBe(true);
    expect(expectedValues('r32uint', 'read-write')[0]).toBe((values[0] ^ 0x80000000) >>> 0);
  });

  it('values are distinct within a texture, so a swapped texel is caught', () => {
    for (const format of SELF_TEST_FORMATS) {
      const values = testValues(format);
      const { channels } = formatInfo(format);
      const texels = new Set<string>();
      for (let t = 0; t < SIDE * SIDE; t++) texels.add(values.slice(t * channels, (t + 1) * channels).join(','));
      expect(texels.size, format).toBeGreaterThan(SIDE * SIDE - 2);
    }
  });
});

describe('comparison and shaders', () => {
  it('compareSamples is exact, including -0 and NaN', () => {
    expect(compareSamples([1, 2], [1, 2])).toEqual({ status: 'pass' });
    expect(compareSamples([1, 2], [1, 2.0001])).toEqual({
      status: 'mismatch',
      firstIndex: 1,
      expected: 2,
      actual: 2.0001,
    });
    expect(compareSamples([0], [-0]).status).toBe('mismatch');
    expect(compareSamples([Number.NaN], [Number.NaN]).status).toBe('pass');
  });

  it('shaders name the format and access they test', () => {
    expect(shaderSource('r16float', 'read-write')).toContain('texture_storage_2d<r16float, read_write>');
    expect(shaderSource('r32uint', 'write-only')).toContain('array<u32>');
    expect(shaderSource('r32uint', 'read-write')).toContain('v ^ vec4u(0x80000000u)');
    expect(shaderSource('rgba8unorm', 'write-only')).toContain('/ 255.0');
    expect(shaderSource('rg16float', 'write-only')).toContain('src[base + 1u], 0.0, 0.0');
  });
});
