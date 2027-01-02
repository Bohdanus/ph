import { describe, expect, it } from 'vitest';

import { boxBlur } from '../box-blur.ts';
import { applyFilterStackV2, readStoredFilterStack, runFilterCpu } from '../filter-contract.ts';
import {
  BOX_BLUR_GPU_INTEGER_BOUNDS,
  BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER,
  BOX_BLUR_VERTICAL_FRAGMENT_SHADER,
  estimateBoxBlurGpu,
} from './webgl2-box-blur-proof-shaders.ts';
import { boxBlurProofCases, emulateBoxBlurShaders, literalBoxBlur } from './box-blur-gpu-proof-fixtures.ts';

describe('dormant Box Blur GPU form (PEWORK-2203)', () => {
  it('pins the exact unsigned arithmetic, distinct edge multiplicities and final division', () => {
    for (const shader of [BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER, BOX_BLUR_VERTICAL_FRAGMENT_SHADER]) {
      expect(shader).toContain('precision highp int;');
      expect(shader).toContain('precision highp usampler2D;');
      expect(shader).toContain('if (coord == 0) count += max(0, radius - center);');
      expect(shader).toContain('if (coord == last) count += max(0, center + radius - last);');
      expect(shader).toContain('uvec4 sum = uvec4(0u);');
    }
    expect(BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER).toContain('sum += uvec4(s.rgb * s.a, s.a) * weight;');
    expect(BOX_BLUR_HORIZONTAL_FRAGMENT_SHADER).toContain('outValue = sum;');
    expect(BOX_BLUR_VERTICAL_FRAGMENT_SHADER).toContain('sum += t * weight;');
    expect(BOX_BLUR_VERTICAL_FRAGMENT_SHADER).toContain('if (sum.a == 0u)');
    expect(BOX_BLUR_VERTICAL_FRAGMENT_SHADER).toContain('colour = texelFetch(u_source, pixel, 0).rgb;');
    expect(BOX_BLUR_VERTICAL_FRAGMENT_SHADER).toContain('colour = (sum.rgb + uvec3(sum.a / 2u)) / sum.a;');
    expect(BOX_BLUR_VERTICAL_FRAGMENT_SHADER).toContain('outColor = uvec4(colour, (sum.a + area / 2u) / area);');
    expect(BOX_BLUR_GPU_INTEGER_BOUNDS).toEqual({
      horizontalAlpha: 51_255,
      horizontalColourAlpha: 13_070_025,
      alpha: 10_302_255,
      colourAlpha: 2_627_075_025,
      alphaNumerator: 10_322_455,
      colourNumerator: 2_632_226_152,
    });
    expect(BOX_BLUR_GPU_INTEGER_BOUNDS.horizontalColourAlpha).toBeGreaterThan(0xffff);
    expect(BOX_BLUR_GPU_INTEGER_BOUNDS.colourNumerator).toBeGreaterThan(0x7fffffff);
    expect(BOX_BLUR_GPU_INTEGER_BOUNDS.colourNumerator).toBeLessThan(2 ** 32);
  });

  it.each(boxBlurProofCases())('$name equals the CPU and independent literal 2D references', ({ image, radius }) => {
    const before = image.data.slice();
    const emulated = emulateBoxBlurShaders(image, radius);
    expect(emulated).toEqual(boxBlur(image, radius).data);
    expect(emulated).toEqual(literalBoxBlur(image, radius));
    expect(image.data).toEqual(before);
    expect(emulated.buffer).not.toBe(image.data.buffer);
  });

  it('exercises every legal radius and both multiplicity tails on narrow asymmetric rasters', () => {
    const cases = boxBlurProofCases().filter(({ image }) => image.width * image.height <= 4);
    for (let radius = 1; radius <= 100; ++radius) {
      for (const { image, name } of cases) {
        const emulated = emulateBoxBlurShaders(image, radius);
        expect(emulated, `${name} r=${radius}`).toEqual(boxBlur(image, radius).data);
        expect(emulated, `${name} r=${radius}`).toEqual(literalBoxBlur(image, radius));
      }
    }
  });

  it('applies V2 selection once after the whole unmasked Box Blur, not the standalone straight blend', () => {
    const fixture = boxBlurProofCases().find(({ name }) => name === 'selection endpoints and partial alpha')!;
    const { image, radius } = fixture;
    const mask = Uint8Array.from([0, 128, 255]);
    const stack = readStoredFilterStack({
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'box', type: 'blur.box', algo: 1, enabled: true, params: { radius } }],
    });
    if (stack.version !== 2) throw new Error('expected V2 stack');
    const before = image.data.slice();
    let invocations = 0;
    const actual = applyFilterStackV2(image.data, image.width, image.height, stack, mask, (_algorithm, raster) => {
      ++invocations;
      expect(raster.data).toBe(image.data);
      return emulateBoxBlurShaders(raster, radius);
    });
    const cpu = applyFilterStackV2(image.data, image.width, image.height, stack, mask, runFilterCpu);
    expect(invocations).toBe(1);
    expect(actual).toEqual(cpu);
    expect(actual.slice(0, 4)).toEqual(before.slice(0, 4));
    expect(actual.slice(8)).toEqual(literalBoxBlur(image, radius).slice(8));
    expect(actual).not.toEqual(boxBlur(image, radius, mask).data);
    expect(image.data).toEqual(before);
    expect(mask).toEqual(Uint8Array.from([0, 128, 255]));
  });

  it('accounts for all four overlapping textures and readback, not just the intermediate', () => {
    expect(estimateBoxBlurGpu(4000, 3000, 100)).toEqual({
      gpuTextureBytes: 336_000_000,
      readbackBytes: 48_000_000,
      incrementalBytes: 384_000_000,
      texelReadsUpperBound: 4_848_000_000,
    });
    expect(estimateBoxBlurGpu(1, 1, 100)).toEqual({
      gpuTextureBytes: 28,
      readbackBytes: 4,
      incrementalBytes: 32,
      texelReadsUpperBound: 4,
    });
    expect(estimateBoxBlurGpu(3, 2, 100).texelReadsUpperBound).toBe(42);
    expect(estimateBoxBlurGpu(4000, 3000, 1).texelReadsUpperBound).toBe(96_000_000);
    for (const [width, height, radius] of [
      [0, 1, 1],
      [1, 0, 1],
      [-1, 1, 1],
      [1.5, 1, 1],
      [1, 1, 0],
      [1, 1, 101],
      [1, 1, 1.5],
      [NaN, 1, 1],
      [1, Infinity, 1],
      [0x7fffffff, 1, 100],
      [100_000_000, 100_000_000, 100],
    ]) {
      expect(() => estimateBoxBlurGpu(width, height, radius)).toThrow(RangeError);
    }
  });
});
