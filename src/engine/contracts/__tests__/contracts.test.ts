import { describe, expect, it } from 'vitest';

import {
  assertColorDescriptor,
  assertTransferMatches,
  ColorContractError,
  isValidWorkingSample,
  LEGACY_CANVAS_COLOR,
  LINEAR_SRGB_WORKING,
  sameColorMeaning,
} from '../color';
import { assertRasterDescriptor, RasterContractError, roundTripsExactly } from '../raster';

/** Round to nearest-even IEEE half precision, returned as a double. Reference for the exhaustive checks. */
function roundToHalf(x: number): number {
  if (x === 0 || !Number.isFinite(x)) return x;
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  if (a >= 65520) return sign * Infinity;
  const exp = Math.max(Math.floor(Math.log2(a)), -14);
  const ulp = 2 ** (exp - 10);
  const q = a / ulp;
  const f = Math.floor(q);
  const diff = q - f;
  const r = diff > 0.5 || (diff === 0.5 && f % 2 === 1) ? f + 1 : f;
  return sign * r * ulp;
}

describe('colour descriptor', () => {
  it('accepts the two shipped descriptors', () => {
    expect(() => assertColorDescriptor(LEGACY_CANVAS_COLOR)).not.toThrow();
    expect(() => assertColorDescriptor(LINEAR_SRGB_WORKING)).not.toThrow();
  });

  it.each([
    [null],
    [{ ...LEGACY_CANVAS_COLOR, version: 2 }],
    [{ ...LEGACY_CANVAS_COLOR, primaries: 'p3' }],
    [{ ...LEGACY_CANVAS_COLOR, transfer: 'gamma' }],
    [{ ...LEGACY_CANVAS_COLOR, premultiplied: 'no' }],
    [{ ...LEGACY_CANVAS_COLOR, zeroAlpha: 'keep' }],
  ])('rejects a malformed descriptor %#', (bad) => {
    expect(() => assertColorDescriptor(bad)).toThrow(ColorContractError);
  });

  it('refuses to treat legacy encoded bytes as linear light', () => {
    expect(() => assertTransferMatches(LEGACY_CANVAS_COLOR, 'linear', 'blur')).toThrow(/requires linear/);
    expect(() => assertTransferMatches(LINEAR_SRGB_WORKING, 'linear', 'blur')).not.toThrow();
  });

  it('compares meaning, ignoring identity', () => {
    expect(sameColorMeaning(LEGACY_CANVAS_COLOR, { ...LEGACY_CANVAS_COLOR })).toBe(true);
    expect(sameColorMeaning(LEGACY_CANVAS_COLOR, LINEAR_SRGB_WORKING)).toBe(false);
  });

  it('treats every meaning field as significant', () => {
    expect(
      sameColorMeaning(LINEAR_SRGB_WORKING, {
        ...LINEAR_SRGB_WORKING,
        premultiplied: !LINEAR_SRGB_WORKING.premultiplied,
      })
    ).toBe(false);
    expect(
      sameColorMeaning(LINEAR_SRGB_WORKING, {
        ...LINEAR_SRGB_WORKING,
        zeroAlpha: LINEAR_SRGB_WORKING.zeroAlpha === 'clear-rgb' ? 'preserve-rgb' : 'clear-rgb',
      })
    ).toBe(false);
    expect(sameColorMeaning(LINEAR_SRGB_WORKING, { ...LINEAR_SRGB_WORKING, transfer: 'srgb-encoded' })).toBe(false);
  });

  it('allows negative and above-one RGB but not bad alpha or non-finite values', () => {
    expect(isValidWorkingSample(-0.5, 4, 1e6, 1)).toBe(true);
    expect(isValidWorkingSample(0, 0, 0, 1.0001)).toBe(false);
    expect(isValidWorkingSample(0, 0, 0, -0.1)).toBe(false);
    expect(isValidWorkingSample(Number.NaN, 0, 0, 1)).toBe(false);
    expect(isValidWorkingSample(Infinity, 0, 0, 1)).toBe(false);
  });
});

describe('raster descriptor', () => {
  const ok = { version: 1, width: 4, height: 2, format: 'rgba16f', color: LINEAR_SRGB_WORKING };

  it('accepts a well-formed descriptor', () => {
    expect(() => assertRasterDescriptor(ok)).not.toThrow();
  });

  it.each([
    [{ ...ok, version: 2 }],
    [{ ...ok, width: 0 }],
    [{ ...ok, height: 1.5 }],
    [{ ...ok, format: 'rgb8' }],
    [{ ...ok, color: { ...LINEAR_SRGB_WORKING, transfer: 'x' } }],
  ])('rejects %#', (bad) => {
    expect(() => assertRasterDescriptor(bad)).toThrow();
  });

  it('uses its own error type for raster faults', () => {
    expect(() => assertRasterDescriptor({ ...ok, width: -1 })).toThrow(RasterContractError);
  });

  it('reports a bad colour with the colour contract error', () => {
    expect(() => assertRasterDescriptor({ ...ok, color: { ...ok.color, version: 2 } })).toThrow(ColorContractError);
  });

  it('refuses dimensions whose pixel count is not a safe integer', () => {
    expect(() => assertRasterDescriptor({ ...ok, width: 2 ** 30, height: 2 ** 30 })).toThrow(/safe integer/);
    expect(() => assertRasterDescriptor({ ...ok, width: 2 ** 40, height: 2 ** 40 })).toThrow(RasterContractError);
    expect(() => assertRasterDescriptor({ ...ok, width: 4096, height: 4096 })).not.toThrow();
  });
});

describe('roundTripsExactly agrees with exhaustive checking', () => {
  it('8-bit codes survive half precision', () => {
    for (let k = 0; k <= 255; k += 1) expect(Math.round(roundToHalf(k / 255) * 255)).toBe(k);
    expect(roundTripsExactly('rgba8-unorm', 'rgba16f')).toBe(true);
  });

  it('16-bit codes do not survive half precision', () => {
    let lost = 0;
    for (let k = 0; k <= 65535; k += 1) if (Math.round(roundToHalf(k / 65535) * 65535) !== k) lost += 1;
    expect(lost).toBeGreaterThan(0);
    expect(roundTripsExactly('rgba16-unorm', 'rgba16f')).toBe(false);
  });

  it('16-bit codes survive single precision', () => {
    for (let k = 0; k <= 65535; k += 1) expect(Math.round(Math.fround(k / 65535) * 65535)).toBe(k);
    expect(roundTripsExactly('rgba16-unorm', 'rgba32f')).toBe(true);
  });

  it('8-bit codes survive 16-bit UNORM and 16-bit codes do not survive 8-bit UNORM', () => {
    for (let k = 0; k <= 255; k += 1) {
      const wide = Math.round((k / 255) * 65535);
      expect(Math.round((wide / 65535) * 255)).toBe(k);
    }
    expect(roundTripsExactly('rgba8-unorm', 'rgba16-unorm')).toBe(true);
    let lost = 0;
    for (let k = 0; k <= 65535; k += 1) if (Math.round((Math.round((k / 65535) * 255) / 255) * 65535) !== k) lost += 1;
    expect(lost).toBeGreaterThan(0);
    expect(roundTripsExactly('rgba16-unorm', 'rgba8-unorm')).toBe(false);
  });

  it('floats never round-trip through an integer format', () => {
    expect(roundTripsExactly('rgba16f', 'rgba16-unorm')).toBe(false);
    expect(roundTripsExactly('rgba32f', 'rgba8-unorm')).toBe(false);
  });

  it('is reflexive and does not narrow floats', () => {
    expect(roundTripsExactly('rgba16f', 'rgba16f')).toBe(true);
    expect(roundTripsExactly('rgba32f', 'rgba16f')).toBe(false);
    expect(roundTripsExactly('rgba16f', 'rgba32f')).toBe(true);
  });
});
