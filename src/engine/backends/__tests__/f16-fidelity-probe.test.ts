import { describe, expect, it } from 'vitest';
import {
  PROBE_CHANNELS,
  PROBE_TEXELS,
  classifyHalf,
  comparePath,
  probePattern,
  probeTextureBytes,
  probeWidenedBits,
  summarizeAdapter,
  uniformTextureBytes,
  widenHalfBits,
} from '../webgpu/f16-fidelity-probe.ts';
import { halfBitsToFloat } from '../webgpu/half.ts';

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
const floatBits = (value: number) => {
  f32[0] = value;
  return u32[0]!;
};

describe('f16 fidelity probe: the pure parts (PEWORK-258)', () => {
  it('fills each channel with every half pattern exactly once', () => {
    const bytes = probeTextureBytes();
    expect(bytes.length).toBe(PROBE_TEXELS * PROBE_CHANNELS);
    for (let c = 0; c < PROBE_CHANNELS; c++) {
      const seen = new Set<number>();
      for (let texel = 0; texel < PROBE_TEXELS; texel++) seen.add(bytes[texel * PROBE_CHANNELS + c]!);
      expect(seen.size, `channel ${c}`).toBe(65536);
    }
    // Neighbouring channels of one texel hold different patterns, so a channel swap would show.
    expect(new Set([0, 1, 2, 3].map((c) => probePattern(7, c))).size).toBe(4);
  });

  it('classifies the half patterns into the IEEE classes with the right counts', () => {
    const counts: Record<string, number> = {};
    for (let bits = 0; bits < 65536; bits++) {
      const cls = classifyHalf(bits);
      counts[cls] = (counts[cls] ?? 0) + 1;
    }
    expect(counts).toEqual({ zero: 2, subnormal: 2046, normal: 61440, infinity: 2, nan: 2046 });
  });

  it('widens every non-NaN half exactly, keeping -0', () => {
    for (let bits = 0; bits < 65536; bits++) {
      if (classifyHalf(bits) === 'nan') continue;
      expect(widenHalfBits(bits), `0x${bits.toString(16)}`).toBe(floatBits(halfBitsToFloat(bits)));
    }
    expect(widenHalfBits(0x8000)).toBe(0x80000000);
    expect(widenHalfBits(0x0001)).toBe(floatBits(2 ** -24));
    expect(widenHalfBits(0xfc00)).toBe(0xff800000);
  });

  it('widens NaN keeping its sign and payload', () => {
    expect(widenHalfBits(0x7e00)).toBe(0x7fc00000);
    expect(widenHalfBits(0x7c01)).toBe(0x7f802000);
    expect(widenHalfBits(0xfdff)).toBe(0xffbfe000);
    // Every NaN widens to a distinct f32 NaN, so a payload change is visible in the comparison.
    const nans = new Set<number>();
    for (let bits = 0; bits < 65536; bits++) if (classifyHalf(bits) === 'nan') nans.add(widenHalfBits(bits));
    expect(nans.size).toBe(2046);
  });

  it('the uniform texture repeats each pattern in all four channels, every pattern once', () => {
    const bytes = uniformTextureBytes();
    expect(bytes.length).toBe(PROBE_TEXELS * PROBE_CHANNELS);
    for (const texel of [0, 0x7c00, 0xbc00, 0xffff]) {
      expect([...bytes.subarray(texel * 4, texel * 4 + 4)]).toEqual([texel, texel, texel, texel]);
    }
    expect(probeWidenedBits(bytes)[0xbc00 * 4 + 3]).toBe(widenHalfBits(0xbc00));
  });

  it('widened bits follow texture order', () => {
    const halves = probeTextureBytes();
    const widened = probeWidenedBits();
    for (const i of [0, 1, 4095, 131071, halves.length - 1]) expect(widened[i]).toBe(widenHalfBits(halves[i]!));
  });

  it('counts mismatches per input class and keeps non-NaN samples', () => {
    const inputs = Uint16Array.from([0x0000, 0x0001, 0x3c00, 0x7c00, 0x7e01, 0x3c01]);
    const actual = Uint16Array.from([0x0000, 0x0003, 0x3c00, 0x7fff, 0x7e00, 0x3c01]);
    const result = comparePath('compute-store', inputs, inputs, actual, 4);
    expect(result).toMatchObject({
      path: 'compute-store',
      values: 6,
      mismatches: 3,
      nonNaNMismatches: 2,
      byClass: { zero: 0, subnormal: 1, normal: 0, infinity: 1, nan: 1 },
    });
    expect(result.samples).toEqual(['0x0001: 0x0001 -> 0x0003', '0x7c00: 0x7c00 -> 0x7fff']);
  });

  it('samples at most two distinct inputs per class, so one class cannot hide another', () => {
    const inputs = Uint16Array.from([0x7c00, 0x7c00, 0xfc00, 0x7c00, 0x7bff, 0x7bfe, 0x7bfd]);
    const actual = Uint16Array.from([0x7fff, 0x7fff, 0xffff, 0x7fff, 0x7c00, 0x7c00, 0x7c00]);
    const result = comparePath('compute-store', inputs, inputs, actual, 4);
    expect(result.mismatches).toBe(7);
    expect(result.samples).toEqual([
      '0x7c00: 0x7c00 -> 0x7fff',
      '0xfc00: 0xfc00 -> 0xffff',
      '0x7bff: 0x7bff -> 0x7c00',
      '0x7bfe: 0x7bfe -> 0x7c00',
    ]);
  });

  it('refuses a result of the wrong length rather than counting part of it', () => {
    const inputs = new Uint16Array(4);
    expect(() => comparePath('copy-buffer', inputs, inputs, new Uint16Array(3), 4)).toThrow(/expected 4 values/);
  });

  it('marks fallback adapters and known CPU rasterizers as software', () => {
    expect(summarizeAdapter({ vendor: 'apple', architecture: 'metal-3' }).kind).toBe('hardware');
    expect(summarizeAdapter({ vendor: 'google', architecture: 'swiftshader' }).kind).toBe('software');
    expect(summarizeAdapter({ vendor: 'mesa', device: 'llvmpipe (LLVM 17)' }).kind).toBe('software');
    expect(summarizeAdapter({ vendor: 'x', isFallbackAdapter: true }).kind).toBe('software');
    expect(summarizeAdapter({ vendor: 'x' }, true)).toMatchObject({ kind: 'software', isFallbackAdapter: true });
    expect(summarizeAdapter({ vendor: 'nvidia' }).isFallbackAdapter).toBeNull();
  });

  // The doc promises each of these is classed software; each name is also the only match in its adapter.
  it.each([
    ['SwiftShader', 'Google SwiftShader Device (Subzero)'],
    ['llvmpipe', 'llvmpipe (LLVM 17.0.6, 256 bits)'],
    ['lavapipe', 'Mesa lavapipe'],
    ['softpipe', 'softpipe'],
    ['WARP', 'WARP'],
    ['Microsoft Basic Render', 'Microsoft Basic Render Driver'],
    ['the bare word software', 'Some Software Rasterizer'],
  ])('classes a %s adapter as software, whichever field names it', (_name, text) => {
    for (const field of ['vendor', 'architecture', 'device', 'description'] as const) {
      const summary = summarizeAdapter({ [field]: text });
      expect(summary.kind, field).toBe('software');
      expect(summary.isFallbackAdapter).toBeNull();
    }
  });

  it('classes real hardware names as hardware', () => {
    for (const info of [
      { vendor: 'apple', architecture: 'metal-3', device: '', description: '' },
      { vendor: 'nvidia', architecture: 'ampere', device: '', description: 'NVIDIA GeForce RTX 3080' },
      { vendor: 'amd', architecture: 'rdna-3', device: '', description: 'AMD Radeon RX 7900 XTX' },
      { vendor: 'intel', architecture: 'xe-lpg', device: '', description: 'Intel(R) Arc(TM) Graphics' },
    ]) {
      expect(summarizeAdapter(info).kind, info.vendor).toBe('hardware');
    }
  });

  it('lets the adapter info own isFallbackAdapter and uses the legacy argument only when the info has none', () => {
    expect(summarizeAdapter({ vendor: 'x', isFallbackAdapter: true }, false)).toMatchObject({
      kind: 'software',
      isFallbackAdapter: true,
    });
    expect(summarizeAdapter({ vendor: 'x', isFallbackAdapter: false }, true)).toMatchObject({
      kind: 'hardware',
      isFallbackAdapter: false,
    });
    expect(summarizeAdapter({ vendor: 'x' }, false)).toMatchObject({ kind: 'hardware', isFallbackAdapter: false });
    // A reported non-fallback adapter that still names a rasterizer is software: the name wins over `false`.
    expect(summarizeAdapter({ architecture: 'swiftshader', isFallbackAdapter: false }).kind).toBe('software');
  });
});
