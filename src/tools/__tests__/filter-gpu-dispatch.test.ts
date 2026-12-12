import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilterShaderError, type WebGL2FilterRunner } from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { runFilterOnGpuOrCpu } from '../filter.ts';

/**
 * PEWORK-245: a version 2 filter runs its registered GPU form when a runner exists and its CPU
 * reference otherwise. Only a `FilterShaderError` falls back; the fallback runs from the same input.
 * jsdom has no WebGL2, so the runner is a stub that records how it was reached.
 */

const runnerState: { runner: Partial<WebGL2FilterRunner> | null } = { runner: null };
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return { ...actual, getWebGL2FilterRunner: () => runnerState.runner };
});

const WIDTH = 5;
const HEIGHT = 4;
const source = () => {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 37 + 11) % 256;
  return data;
};
const marker = () => new Uint8ClampedArray(WIDTH * HEIGHT * 4).fill(7);

const gaussian = getFilterDefinition('blur.gaussian').algorithms[1]!;
const invert = getFilterDefinition('adjustment.invert').algorithms[1]!;
const boxBlur = getFilterDefinition('blur.box');
const box = boxBlur.algorithms[boxBlur.algo]!;

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  runnerState.runner = null;
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

describe('runFilterOnGpuOrCpu', () => {
  it('runs a multi-pass GPU form through its runner method with the raster and params', () => {
    const gaussianBlur = vi.fn(() => marker());
    runnerState.runner = { maxTextureSize: 16_384, gaussianBlur };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('webgl2');
    expect(pixels).toEqual(marker());
    expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, 2.5);
  });

  it('runs a single fragment-shader form through runFragment', () => {
    const runFragment = vi.fn(() => marker());
    runnerState.runner = { maxTextureSize: 16_384, runFragment };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { backend } = runFilterOnGpuOrCpu(invert, raster, {}, 'clamp');

    expect(backend).toBe('webgl2');
    const gpu = invert.gpu as { fragmentShader: string };
    expect(runFragment).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, gpu.fragmentShader);
  });

  it('runs the CPU reference without a runner', () => {
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');
    expect(backend).toBe('cpu');
    expect(pixels).toEqual(gaussianBlurRgba8(source(), WIDTH, HEIGHT, 2.5));
  });

  it('runs the CPU reference for a filter with no GPU form, without asking for a runner', () => {
    const gaussianBlur = vi.fn(() => marker());
    const runFragment = vi.fn(() => marker());
    runnerState.runner = { maxTextureSize: 16_384, gaussianBlur, runFragment };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(box.gpu).toBeUndefined();
    const { backend } = runFilterOnGpuOrCpu(box, raster, { radius: 1 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(runFragment).not.toHaveBeenCalled();
  });

  it('falls back to the CPU reference, from the untouched input, on a FilterShaderError', () => {
    runnerState.runner = {
      maxTextureSize: 16_384,
      gaussianBlur: vi.fn(() => {
        throw new FilterShaderError('context lost');
      }),
    };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(pixels).toEqual(gaussianBlurRgba8(source(), WIDTH, HEIGHT, 2.5));
    expect(raster.data).toEqual(source());
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('sends a raster wider or taller than the texture limit straight to the CPU, without an error report', () => {
    const gaussianBlur = vi.fn(() => marker());
    for (const limit of [WIDTH - 1, HEIGHT - 1]) {
      runnerState.runner = { maxTextureSize: limit, gaussianBlur };
      const raster = { data: source(), width: WIDTH, height: HEIGHT };

      const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

      expect(backend).toBe('cpu');
      expect(pixels).toEqual(gaussianBlurRgba8(source(), WIDTH, HEIGHT, 2.5));
    }
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('uses the GPU for a raster exactly at the texture limit', () => {
    const gaussianBlur = vi.fn(() => marker());
    runnerState.runner = { maxTextureSize: WIDTH, gaussianBlur };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp').backend).toBe('webgl2');
    expect(gaussianBlur).toHaveBeenCalledTimes(1);
  });

  it('does not catch any other error', () => {
    runnerState.runner = {
      maxTextureSize: 16_384,
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});
