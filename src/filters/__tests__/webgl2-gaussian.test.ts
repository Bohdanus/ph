import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gaussianBlurRgba8, gaussianWeights } from '../gaussian.ts';
import {
  GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER,
  GAUSSIAN_VERTICAL_FRAGMENT_SHADER,
  PACK_FRAGMENT_SHADER,
  FilterGpuUnavailableError,
  gaussianBlurRgba8Accelerated,
  resetWebGL2FilterRunnerForTests,
} from '../webgl2-filter-runner.ts';

/**
 * PEWORK-244 (FLT-05b), the parts a Node test can reach: the shader text, its arithmetic
 * transcribed to JavaScript and compared with the CPU reference, and (since PEWORK-1027) the typed
 * refusal where the GPU cannot run: there is no CPU fallback. Byte equality on a real GPU is
 * `e2e/filter-gaussian-webgl2.spec.ts`; the full fake-GL failure matrix is
 * `webgl2-filter-runner-lifecycle.test.ts`.
 */

/** Deterministic PRNG so failures reproduce. */
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const randomImage = (width: number, height: number, seed: number) => {
  const random = mulberry32(seed);
  // A third of the alphas are 0 and a third small, so the D = 0 and alpha-rounds-to-0 paths run.
  return Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => {
    const value = Math.floor(random() * 256);
    if (i % 4 !== 3) return value;
    const kind = Math.floor(random() * 3);
    return kind === 0 ? 0 : kind === 1 ? value & 3 : value;
  });
};

/**
 * The two fragment shaders, line for line, in 32-bit unsigned JavaScript arithmetic. `clamp`,
 * `>>` and integer `/` are written as GLSL defines them for `uint`.
 */
const shaderGaussian = (src: Uint8ClampedArray, width: number, height: number, radius: number) => {
  const weights = Uint32Array.from(gaussianWeights(radius));
  const half = (weights.length - 1) >> 1;
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const pass1 = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let i = -half; i <= half; i++) {
        const s = (y * width + clamp(x + i, 0, width - 1)) * 4;
        const weightAlpha = (weights[i + half] * src[s + 3]) >>> 0;
        r = (r + weightAlpha * src[s]) >>> 0;
        g = (g + weightAlpha * src[s + 1]) >>> 0;
        b = (b + weightAlpha * src[s + 2]) >>> 0;
        a = (a + weightAlpha) >>> 0;
      }
      const o = (y * width + x) * 4;
      pass1[o] = (r + 8192) >>> 14;
      pass1[o + 1] = (g + 8192) >>> 14;
      pass1[o + 2] = (b + 8192) >>> 14;
      pass1[o + 3] = (a + 32) >>> 6;
    }
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let i = -half; i <= half; i++) {
        const t = (clamp(y + i, 0, height - 1) * width + x) * 4;
        const weight = weights[i + half];
        r = (r + weight * pass1[t]) >>> 0;
        g = (g + weight * pass1[t + 1]) >>> 0;
        b = (b + weight * pass1[t + 2]) >>> 0;
        a = (a + weight * pass1[t + 3]) >>> 0;
      }
      const o = (y * width + x) * 4;
      const d = (a + 128) >>> 8;
      if (d > 0) {
        const halfD = d >>> 1;
        out[o] = Math.min(255, Math.trunc((r + halfD) / d));
        out[o + 1] = Math.min(255, Math.trunc((g + halfD) / d));
        out[o + 2] = Math.min(255, Math.trunc((b + halfD) / d));
      } else {
        out[o] = src[o];
        out[o + 1] = src[o + 1];
        out[o + 2] = src[o + 2];
      }
      out[o + 3] = (a + 2097152) >>> 22;
    }
  }
  return out;
};

/** The pack pass: (v + 0.25) / 255 stored to UNORM8, rounded to nearest or truncated. */
const packed = (value: number, store: (f: number) => number) =>
  store(Math.min(1, Math.max(0, Math.fround(Math.fround(value + 0.25) / 255))) * 255);

describe('WebGL2 Gaussian shader text', () => {
  it('is the transcription tested below', () => {
    for (const line of [
      'uint weightAlpha = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r * s.a;',
      'ivec2(clamp(pixel.x + i, 0, lastX), pixel.y)',
      'outValue = uvec4((sumR + 8192u) >> 14, (sumG + 8192u) >> 14, (sumB + 8192u) >> 14, (sumA + 32u) >> 6);',
    ]) {
      expect(GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER).toContain(line);
    }
    for (const line of [
      'ivec2(pixel.x, clamp(pixel.y + i, 0, lastY))',
      'uint weight = texelFetch(u_weights, ivec2(i + u_half, 0), 0).r;',
      'uint d = (sumA + 128u) >> 8;',
      'if (d > 0u) {',
      'uint halfD = d >> 1;',
      'colour = min(uvec3(255u), uvec3((sumR + halfD) / d, (sumG + halfD) / d, (sumB + halfD) / d));',
      'colour = texelFetch(u_source, pixel, 0).rgb;',
      'outColor = uvec4(colour, (sumA + 2097152u) >> 22);',
    ]) {
      expect(GAUSSIAN_VERTICAL_FRAGMENT_SHADER).toContain(line);
    }
    // 32-bit unsigned accumulation, as the card asks, and an RGBA16UI-sized intermediate.
    expect(GAUSSIAN_HORIZONTAL_FRAGMENT_SHADER).toContain('uint sumR = 0u;');
    expect(GAUSSIAN_VERTICAL_FRAGMENT_SHADER).toContain('uint sumR = 0u;');
    expect(PACK_FRAGMENT_SHADER).toContain('(vec4(texelFetch(u_source, ivec2(gl_FragCoord.xy), 0)) + 0.25) / 255.0');
  });

  it('never overflows 32 bits: the largest sums at r = 64 stay below 2^31', () => {
    const weights = Array.from(gaussianWeights(64));
    const total = weights.reduce((sum, w) => sum + w, 0);
    expect(total * 255 * 255).toBeLessThan(2 ** 31);
    expect(total * 65280 + 2097152).toBeLessThan(2 ** 31);
    expect(Math.max(...weights) * 255).toBeLessThan(2 ** 31);
  });

  it('packs every byte exactly, whether the driver rounds or truncates', () => {
    for (let value = 0; value < 256; value++) {
      expect(packed(value, Math.round)).toBe(value);
      expect(packed(value, Math.trunc)).toBe(value);
    }
  });
});

describe('WebGL2 Gaussian arithmetic against the CPU reference', () => {
  it('V1: 7x1 opaque black with white at x=3, r=1', () => {
    const src = Uint8ClampedArray.from(
      Array.from({ length: 7 }, (_, x) => (x === 3 ? [255, 255, 255, 255] : [0, 0, 0, 255])).flat()
    );
    expect(Array.from(shaderGaussian(src, 7, 1, 1))).toEqual(Array.from(gaussianBlurRgba8(src, 7, 1, 1)));
  });

  it('pins the zero-alpha rule: colour is computed while D > 0, even when alpha rounds to 0', () => {
    const src = Uint8ClampedArray.from([0, 255, 0, 0, 255, 0, 0, 1]);
    expect(Array.from(gaussianBlurRgba8(src, 2, 1, 1))).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
    expect(Array.from(shaderGaussian(src, 2, 1, 1))).toEqual([255, 0, 0, 0, 255, 0, 0, 1]);
  });

  it('pins the zero-alpha control: D = 0 keeps the source colour', () => {
    const src = Uint8ClampedArray.from([9, 8, 7, 0, 9, 8, 7, 0]);
    expect(Array.from(gaussianBlurRgba8(src, 2, 1, 1))).toEqual([9, 8, 7, 0, 9, 8, 7, 0]);
    expect(Array.from(shaderGaussian(src, 2, 1, 1))).toEqual([9, 8, 7, 0, 9, 8, 7, 0]);
  });

  it.each([
    [1, 1, 3],
    [1, 37, 2.5],
    [53, 1, 10],
    [17, 13, 1],
    [31, 7, 0.5],
    [9, 5, 64],
    [6, 11, 20],
  ])('random %ix%i at r = %d is byte-identical', (width, height, radius) => {
    for (let trial = 0; trial < 3; trial++) {
      const src = randomImage(width, height, width * 1000 + height * 10 + trial);
      expect(Array.from(shaderGaussian(src, width, height, radius))).toEqual(
        Array.from(gaussianBlurRgba8(src, width, height, radius))
      );
    }
  });
});

// PEWORK-1027: these four tests asserted the CPU fallback (backend 'cpu', the reference's bytes);
// they now assert the typed refusal, on purpose.
describe('gaussianBlurRgba8Accelerated without a usable GPU', () => {
  beforeEach(() => resetWebGL2FilterRunnerForTests());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetWebGL2FilterRunnerForTests();
  });

  const fakeContext = (overrides: Record<string, unknown>) =>
    new Proxy(
      {
        isContextLost: () => false,
        createVertexArray: () => ({}),
        getParameter: () => 16384,
        getError: () => 0,
        NO_ERROR: 0,
        ...overrides,
      },
      {
        get: (target, key) =>
          key in target
            ? target[key as keyof typeof target]
            : typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)
              ? 1
              : () => {},
      }
    );
  const stubCanvas = (context: unknown) =>
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(kind: string) {
          return kind === 'webgl2' ? context : null;
        }
      }
    );
  const refusalOf = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterGpuUnavailableError);
      return error as FilterGpuUnavailableError;
    }
    throw new Error('expected a FilterGpuUnavailableError, and the run returned');
  };

  it('refuses where WebGL2 is missing, leaving the input untouched', () => {
    stubCanvas(null);
    const src = randomImage(5, 4, 1);
    const before = Array.from(src);
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(src, 5, 4, 2)).reason).toBe('no-webgl2');
    expect(Array.from(src)).toEqual(before);
  });

  it('refuses a raster over MAX_TEXTURE_SIZE, before any GPU work', () => {
    const createTexture = vi.fn();
    stubCanvas(fakeContext({ getParameter: () => 4, createTexture }));
    const refusal = refusalOf(() => gaussianBlurRgba8Accelerated(randomImage(5, 1, 2), 5, 1, 1));
    expect(refusal.reason).toBe('texture-limit');
    expect(refusal.message).toContain("exceeds this GPU's texture size (4)");
    expect(createTexture).not.toHaveBeenCalled();
  });

  it('refuses when the driver refuses the program, with its log', () => {
    stubCanvas(
      fakeContext({
        createShader: () => ({}),
        getShaderParameter: () => false,
        getShaderInfoLog: () => 'forced failure',
      })
    );
    const refusal = refusalOf(() => gaussianBlurRgba8Accelerated(randomImage(4, 3, 3), 4, 3, 1));
    expect(refusal.reason).toBe('compile');
    expect(refusal.message).toContain('forced failure');
  });

  it('refuses when the context is already lost', () => {
    stubCanvas(fakeContext({ isContextLost: () => true }));
    expect(refusalOf(() => gaussianBlurRgba8Accelerated(randomImage(3, 3, 4), 3, 3, 1)).reason).toBe('context-lost');
  });

  it('does not hide an invalid radius or raster behind the refusal', () => {
    stubCanvas(null);
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(16), 2, 2, 65)).toThrow(RangeError);
    expect(() => gaussianBlurRgba8Accelerated(new Uint8ClampedArray(15), 2, 2, 1)).toThrow(RangeError);
  });
});
