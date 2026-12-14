import { describe, expect, it } from 'vitest';

import {
  assertColorDescriptor,
  assertTransferMatches,
  ColorContractError,
  isValidWorkingSample,
  LEGACY_CANVAS_COLOR,
  LINEAR_SRGB_WORKING,
  parseColorDescriptor,
  sameColorMeaning,
} from '../color';
import { assertRasterDescriptor, parseRasterDescriptor, RasterContractError, roundTripsExactly } from '../raster';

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

describe('descriptor ownership', () => {
  const rasterInput = () => ({
    version: 1,
    width: 4,
    height: 2,
    format: 'rgba16f',
    color: { ...LINEAR_SRGB_WORKING },
  });

  it('assert functions validate in place and take no copy', () => {
    const color: Record<string, unknown> = { ...LEGACY_CANVAS_COLOR };
    assertColorDescriptor(color);
    // The narrowed reference is still the caller's object, so a later change is visible through it.
    (color as Record<string, unknown>).transfer = 'gamma';
    expect(color.transfer).toBe('gamma');
    expect(() => assertColorDescriptor(color)).toThrow(ColorContractError);
  });

  it('parseColorDescriptor returns a frozen copy the input can no longer change', () => {
    const input: Record<string, unknown> = { ...LINEAR_SRGB_WORKING, extra: 'dropped' };
    const parsed = parseColorDescriptor(input);
    expect(parsed).not.toBe(input);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parsed).toEqual(LINEAR_SRGB_WORKING);
    input.transfer = 'srgb-encoded';
    input.premultiplied = true;
    expect(parsed.transfer).toBe('linear');
    expect(parsed.premultiplied).toBe(false);
    expect(() => {
      (parsed as { transfer: string }).transfer = 'srgb-encoded';
    }).toThrow(TypeError);
  });

  it('parseColorDescriptor reads each field once, so a getter cannot change after validation', () => {
    let reads = 0;
    const input = {
      ...LINEAR_SRGB_WORKING,
      get transfer() {
        reads += 1;
        return reads === 1 ? 'linear' : 'gamma';
      },
    };
    const parsed = parseColorDescriptor(input);
    expect(reads).toBe(1);
    expect(parsed.transfer).toBe('linear');
  });

  it('parseColorDescriptor rejects what assertColorDescriptor rejects', () => {
    expect(() => parseColorDescriptor(null)).toThrow(ColorContractError);
    expect(() => parseColorDescriptor({ ...LEGACY_CANVAS_COLOR, version: 2 })).toThrow(/unsupported/);
    expect(() => parseColorDescriptor({ ...LEGACY_CANVAS_COLOR, zeroAlpha: 'keep' })).toThrow(ColorContractError);
  });

  it('parseRasterDescriptor returns a deep-frozen copy, nested colour included', () => {
    const input = rasterInput();
    const parsed = parseRasterDescriptor(input);
    expect(parsed).not.toBe(input);
    expect(parsed.color).not.toBe(input.color);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.color)).toBe(true);
    input.width = 999;
    input.format = 'rgba8-unorm';
    input.color.transfer = 'srgb-encoded';
    input.color = { ...LEGACY_CANVAS_COLOR };
    expect(parsed.width).toBe(4);
    expect(parsed.format).toBe('rgba16f');
    expect(parsed.color).toEqual(LINEAR_SRGB_WORKING);
    expect(() => {
      (parsed as { width: number }).width = 8;
    }).toThrow(TypeError);
    expect(() => {
      (parsed.color as { transfer: string }).transfer = 'srgb-encoded';
    }).toThrow(TypeError);
  });

  it('parseRasterDescriptor keeps the assert error types and order', () => {
    expect(() => parseRasterDescriptor({ ...rasterInput(), width: -1 })).toThrow(RasterContractError);
    expect(() => parseRasterDescriptor({ ...rasterInput(), color: { version: 2 } })).toThrow(ColorContractError);
    // A raster fault is reported before a colour fault, as in assertRasterDescriptor.
    expect(() => parseRasterDescriptor({ ...rasterInput(), format: 'rgb8', color: null })).toThrow(RasterContractError);
  });

  it('parseRasterDescriptor reads each top-level field once, so a getter cannot change after validation', () => {
    const reads = { version: 0, width: 0, height: 0, format: 0, color: 0 };
    const input = {
      get version() {
        reads.version += 1;
        return reads.version === 1 ? 1 : 2;
      },
      get width() {
        reads.width += 1;
        return reads.width === 1 ? 4 : 999;
      },
      get height() {
        reads.height += 1;
        return reads.height === 1 ? 2 : -1;
      },
      get format() {
        reads.format += 1;
        return reads.format === 1 ? 'rgba16f' : 'rgba8-unorm';
      },
      get color() {
        reads.color += 1;
        return reads.color === 1 ? { ...LINEAR_SRGB_WORKING } : { ...LEGACY_CANVAS_COLOR };
      },
    };
    const parsed = parseRasterDescriptor(input);
    expect(reads).toEqual({ version: 1, width: 1, height: 1, format: 1, color: 1 });
    expect(parsed).toEqual({ version: 1, width: 4, height: 2, format: 'rgba16f', color: LINEAR_SRGB_WORKING });
  });

  it('parseRasterDescriptor validates the nested colour snapshot again, so a changing colour getter is rejected', () => {
    // Count how often one validation pass reads `transfer`, then stay valid for exactly that many reads.
    let reads = 0;
    let validReads = Infinity;
    const color = {
      ...LINEAR_SRGB_WORKING,
      get transfer() {
        reads += 1;
        return reads <= validReads ? 'linear' : 'gamma';
      },
    };
    assertColorDescriptor(color);
    validReads = reads;
    reads = 0;
    // The raster assertion passes on those reads; only the colour snapshot's later read sees 'gamma'.
    expect(() => parseRasterDescriptor({ ...rasterInput(), color })).toThrow(ColorContractError);
    expect(reads).toBeGreaterThan(validReads);
  });

  it('parseRasterDescriptor drops unknown nested colour members and snapshots them', () => {
    const color = { ...LINEAR_SRGB_WORKING, extra: 'dropped' };
    const parsed = parseRasterDescriptor({ ...rasterInput(), color });
    expect(Object.keys(parsed.color).sort()).toEqual(Object.keys(LINEAR_SRGB_WORKING).sort());
    expect(Object.isFrozen(parsed.color)).toBe(true);
  });

  it('holds no typed arrays: unknown members, typed arrays included, are not carried over', () => {
    // A typed array with elements cannot be frozen, which is why a future buffer member would have
    // to be documented as shared rather than frozen.
    expect(() => Object.freeze(new Float32Array(1))).toThrow(TypeError);
    const pixels = new Float32Array(32);
    const parsed = parseRasterDescriptor({ ...rasterInput(), pixels });
    expect(Object.keys(parsed).sort()).toEqual(['color', 'format', 'height', 'version', 'width']);
    expect(Object.values(parsed)).not.toContain(pixels);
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
