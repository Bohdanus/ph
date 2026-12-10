import { describe, expect, it } from 'vitest';
import {
  ALPHA_EPSILON,
  decodeSrgb8ToLinearPremul,
  encodeLinearPremulToSrgb8Pixel,
  linearRgbToOklab,
  linearToSrgb,
  oklabToGamutLinearRgb,
  oklabToLinearRgb,
  parseHexColorBytes,
  srgb8ToLinearPremulColor,
  srgbToLinear,
} from '../smudge-linear-color.ts';

describe('sRGB transfer', () => {
  it('is its own inverse across the range and hits the anchors exactly', () => {
    expect(srgbToLinear(0)).toBe(0);
    expect(srgbToLinear(1)).toBeCloseTo(1, 12);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.21404114, 7);
    for (let value = 0; value <= 1; value += 1 / 97) {
      expect(linearToSrgb(srgbToLinear(value))).toBeCloseTo(value, 9);
    }
  });

  it('clamps out-of-range and non-finite linear input instead of returning NaN', () => {
    expect(linearToSrgb(-0.2)).toBe(0);
    expect(linearToSrgb(7)).toBe(1);
    expect(linearToSrgb(Number.NaN)).toBe(0);
  });
});

describe('sRGB8 <-> linear premultiplied codec', () => {
  it('round-trips EVERY 8-bit channel value at every 8-bit alpha that carries colour exactly', () => {
    const encoded = new Uint8ClampedArray(4);
    const decoded = new Float32Array(4);
    for (let alpha = 1; alpha <= 255; alpha += 1) {
      for (let value = 0; value <= 255; value += 1) {
        const bytes = new Uint8ClampedArray([value, 255 - value, (value * 7) % 256, alpha]);
        decodeSrgb8ToLinearPremul(bytes, decoded, 1);
        encodeLinearPremulToSrgb8Pixel(decoded, 0, encoded, 0);
        expect(Array.from(encoded)).toEqual(Array.from(bytes));
      }
    }
  });

  it('decodes to the premultiplication invariant 0 <= rgb <= alpha <= 1', () => {
    const bytes = new Uint8ClampedArray([255, 128, 0, 77, 0, 0, 0, 0, 10, 20, 30, 255]);
    const out = new Float32Array(12);
    decodeSrgb8ToLinearPremul(bytes, out, 3);
    for (let pixel = 0; pixel < 3; pixel += 1) {
      const a = out[pixel * 4 + 3];
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
      for (let channel = 0; channel < 3; channel += 1) {
        expect(out[pixel * 4 + channel]).toBeGreaterThanOrEqual(0);
        expect(out[pixel * 4 + channel]).toBeLessThanOrEqual(a + 1e-7);
      }
    }
  });

  it('encodes a vanishing alpha as a clean transparent pixel and never divides by it', () => {
    const encoded = new Uint8ClampedArray([9, 9, 9, 9]);
    encodeLinearPremulToSrgb8Pixel(new Float32Array([0.3, 0.2, 0.1, ALPHA_EPSILON / 2]), 0, encoded, 0);
    expect(Array.from(encoded)).toEqual([0, 0, 0, 0]);
    encodeLinearPremulToSrgb8Pixel(new Float32Array([1e9, 1e9, 1e9, 0]), 0, encoded, 0);
    expect(Array.from(encoded)).toEqual([0, 0, 0, 0]);
  });

  it('writes clean transparent bytes when the alpha byte would round to 0, and keeps colour from the first alpha byte up', () => {
    const encoded = new Uint8ClampedArray(4);
    // 0.4/255 rounds to alpha byte 0: colour under alpha 0 would be meaningless bytes.
    encodeLinearPremulToSrgb8Pixel(new Float32Array([0.0012, 0.0008, 0.0004, 0.4 / 255]), 0, encoded, 0);
    expect(Array.from(encoded)).toEqual([0, 0, 0, 0]);
    // 0.6/255 rounds to alpha byte 1 and keeps its colour.
    encodeLinearPremulToSrgb8Pixel(new Float32Array([0.0016, 0.001, 0.0005, 0.6 / 255]), 0, encoded, 0);
    expect(encoded[3]).toBe(1);
    expect(encoded[0] + encoded[1] + encoded[2]).toBeGreaterThan(0);
    // Across the whole faint range no pixel is left with colour under alpha 0.
    for (let alpha = ALPHA_EPSILON * 1.5; alpha < 0.5 / 255; alpha += 0.0001) {
      encodeLinearPremulToSrgb8Pixel(new Float32Array([alpha, alpha, alpha, alpha]), 0, encoded, 0);
      expect(Array.from(encoded)).toEqual([0, 0, 0, 0]);
    }
  });

  it('clamps an over-range premultiplied pixel instead of wrapping', () => {
    const encoded = new Uint8ClampedArray(4);
    encodeLinearPremulToSrgb8Pixel(new Float32Array([2, 2, -1, 1.5]), 0, encoded, 0);
    expect(Array.from(encoded)).toEqual([255, 255, 0, 255]);
  });
});

describe('hex colour parsing', () => {
  it('accepts #rgb, #rrggbb and bare forms, and falls back to black on junk', () => {
    expect(parseHexColorBytes('#ff8000')).toEqual([255, 128, 0]);
    expect(parseHexColorBytes('f80')).toEqual([255, 136, 0]);
    expect(parseHexColorBytes(' #0A0b0C ')).toEqual([10, 11, 12]);
    expect(parseHexColorBytes('not a colour')).toEqual([0, 0, 0]);
    expect(parseHexColorBytes('#12345')).toEqual([0, 0, 0]);
  });

  it('turns a byte colour into an opaque linear premultiplied quadruple', () => {
    expect(srgb8ToLinearPremulColor(255, 0, 0)).toEqual([1, 0, 0, 1]);
    const grey = srgb8ToLinearPremulColor(128, 128, 128);
    expect(grey[0]).toBeCloseTo(0.2158605, 6);
    expect(grey[3]).toBe(1);
  });
});

describe('Oklab', () => {
  const lab = new Float64Array(3);
  const rgb = new Float64Array(3);

  it('maps white to L=1 with no chroma and black to L=0', () => {
    linearRgbToOklab(1, 1, 1, lab);
    expect(lab[0]).toBeCloseTo(1, 4);
    expect(Math.hypot(lab[1], lab[2])).toBeLessThan(1e-4);
    linearRgbToOklab(0, 0, 0, lab);
    expect(lab[0]).toBe(0);
  });

  it('round-trips in-gamut colours', () => {
    for (const [r, g, b] of [
      [0.8, 0.2, 0.1],
      [0.02, 0.5, 0.9],
      [0.4, 0.4, 0.4],
    ]) {
      linearRgbToOklab(r, g, b, lab);
      oklabToLinearRgb(lab[0], lab[1], lab[2], rgb);
      expect(rgb[0]).toBeCloseTo(r, 5);
      expect(rgb[1]).toBeCloseTo(g, 5);
      expect(rgb[2]).toBeCloseTo(b, 5);
    }
  });

  it('does not flip lightness for a slightly negative (wide-gamut) input', () => {
    linearRgbToOklab(-0.05, 0.4, 0.4, lab);
    expect(lab[0]).toBeGreaterThan(0);
  });

  it('leaves an in-gamut colour untouched', () => {
    linearRgbToOklab(0.3, 0.5, 0.2, lab);
    oklabToGamutLinearRgb(lab[0], lab[1], lab[2], false, rgb);
    expect(rgb[0]).toBeCloseTo(0.3, 5);
    expect(rgb[1]).toBeCloseTo(0.5, 5);
    expect(rgb[2]).toBeCloseTo(0.2, 5);
  });

  it('clips an out-of-gamut colour along constant hue and lightness, into 0-1', () => {
    // Very high chroma at mid lightness: not representable in sRGB.
    const lightness = 0.6;
    const a = 0.35;
    const b = -0.25;
    oklabToGamutLinearRgb(lightness, a, b, false, rgb);
    for (let channel = 0; channel < 3; channel += 1) {
      expect(rgb[channel]).toBeGreaterThanOrEqual(0);
      expect(rgb[channel]).toBeLessThanOrEqual(1);
    }
    linearRgbToOklab(rgb[0], rgb[1], rgb[2], lab);
    expect(lab[0]).toBeCloseTo(lightness, 3);
    // Same hue angle as requested.
    expect(Math.atan2(lab[2], lab[1])).toBeCloseTo(Math.atan2(b, a), 2);
    // And it stayed as saturated as the gamut allows: more than half the requested chroma.
    expect(Math.hypot(lab[1], lab[2])).toBeGreaterThan(0.1);
  });

  it('clamps an out-of-range lightness and lets scene-referred colours exceed 1', () => {
    oklabToGamutLinearRgb(1.4, 0, 0, false, rgb);
    expect(rgb[0]).toBeLessThanOrEqual(1);
    oklabToGamutLinearRgb(1.4, 0, 0, true, rgb);
    expect(rgb[0]).toBeGreaterThan(1);
  });
});
