/**
 * PEWORK-88 slice 7: the display policy for presented frames (display-encode.ts), and that the
 * GPU present shader states the same constants.
 */
import { describe, expect, it } from 'vitest';

import { linearToSrgb8 } from '../../../util/scene-linear-tonal';
import { displayPremultiplied, encodeForDisplay, srgbEncode } from '../cpu/display-encode';
import { PRESENT_WGSL } from '../webgpu/present-pass';

const px = (...v: number[]) => Float32Array.from(v);

describe('display policy (exact)', () => {
  it('encodes straight in-range colour with the sRGB curve, as the PH-04 helper does', () => {
    for (let i = 0; i <= 1000; i++) {
      const v = i / 1000;
      expect(Math.round(srgbEncode(v) * 255)).toBe(linearToSrgb8(v));
    }
    expect(srgbEncode(0)).toBe(0);
    expect(srgbEncode(1)).toBeCloseTo(1, 12);
    expect(Math.round(srgbEncode(0.5) * 255)).toBe(188);
  });

  it('unpremultiplies, clips to [0, 1], encodes, and premultiplies again in encoded space', () => {
    // Straight (0.5, 0.2, 0) at alpha 0.5.
    const [r, g, b, a] = displayPremultiplied(px(0.25, 0.1, 0, 0.5));
    expect(a).toBe(0.5);
    expect(r).toBeCloseTo(srgbEncode(0.5) * 0.5, 6);
    expect(g).toBeCloseTo(srgbEncode(0.2) * 0.5, 6);
    expect(b).toBe(0);
  });

  it('clips HDR above 1 to 1 and negative colour to 0, per channel, after unpremultiplying', () => {
    // Straight (4, -2, 0.5) at alpha 0.25: premultiplied (1, -0.5, 0.125).
    const [r, g, b, a] = displayPremultiplied(px(1, -0.5, 0.125, 0.25));
    expect(r).toBeCloseTo(0.25, 6);
    expect(g).toBe(0);
    expect(b).toBeCloseTo(srgbEncode(0.5) * 0.25, 6);
    expect(a).toBe(0.25);
  });

  it('clamps alpha to [0, 1], and a pixel with no alpha is transparent black whatever its colour', () => {
    expect(Array.from(displayPremultiplied(px(3, -1, 0.5, 0)))).toEqual([0, 0, 0, 0]);
    expect(Array.from(displayPremultiplied(px(0.5, 0.5, 0.5, -0.25)))).toEqual([0, 0, 0, 0]);
    const over = displayPremultiplied(px(0.5, 0, 0, 1.5));
    expect(over[3]).toBe(1);
    // Unpremultiplied by the clamped alpha: straight red 0.5.
    expect(over[0]).toBeCloseTo(srgbEncode(0.5), 6);
  });
});

describe('display policy, 8-bit for a 2D canvas', () => {
  it('writes straight-alpha bytes: the encoded colour and the alpha', () => {
    expect(Array.from(encodeForDisplay(px(0.25, 0.1, 0, 0.5)))).toEqual([
      Math.round(srgbEncode(0.5) * 255),
      Math.round(srgbEncode(0.2) * 255),
      0,
      128,
    ]);
    expect(Array.from(encodeForDisplay(px(1, -0.5, 0.125, 0.25)))).toEqual([255, 0, 188, 64]);
    expect(Array.from(encodeForDisplay(px(3, -1, 0.5, 0)))).toEqual([0, 0, 0, 0]);
  });

  it('is within one step of the exact policy everywhere, and usually equal', () => {
    let s = 7;
    const rand = () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return s / 2147483648;
    };
    const n = 200_000;
    const input = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const a = i % 50 === 0 ? 1 : rand();
      for (let c = 0; c < 3; c++) input[i * 4 + c] = (rand() * 1.6 - 0.3) * a; // some HDR, some negative
      input[i * 4 + 3] = a;
    }
    const exact = displayPremultiplied(input);
    const bytes = encodeForDisplay(input);
    let worst = 0;
    let differing = 0;
    for (let i = 0; i < n; i++) {
      const a = exact[i * 4 + 3];
      expect(bytes[i * 4 + 3]).toBe(Math.round(a * 255));
      if (a === 0) continue;
      for (let c = 0; c < 3; c++) {
        const want = Math.round((exact[i * 4 + c] / a) * 255);
        const diff = Math.abs(bytes[i * 4 + c] - want);
        worst = Math.max(worst, diff);
        if (diff) differing++;
      }
    }
    expect(worst).toBeLessThanOrEqual(1);
    expect(differing / (n * 3)).toBeLessThan(0.01);
  });

  it('refuses an output of another length', () => {
    expect(() => encodeForDisplay(px(0, 0, 0, 1), new Uint8ClampedArray(8))).toThrow(/length/);
  });
});

describe('the GPU present shader', () => {
  it('states the same policy: alpha clamp, transparent at alpha 0, clip after unpremultiply, sRGB curve', () => {
    const wgsl = PRESENT_WGSL.replace(/\s+/g, ' ');
    expect(wgsl).toContain('clamp(texel.a, 0.0, 1.0)');
    expect(wgsl).toContain('if (a <= 0.0) { return vec4<f32>(0.0); }');
    expect(wgsl).toContain('clamp(texel.rgb / a, vec3<f32>(0.0), vec3<f32>(1.0))');
    expect(wgsl).toContain('vec4<f32>(srgb_encode(straight) * a, a)');
    for (const constant of ['0.0031308', '12.92', '1.055', '1.0 / 2.4', '0.055']) expect(wgsl).toContain(constant);
  });
});
