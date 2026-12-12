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
/** A real runner reports the largest texture side it can take; the dispatch reads it. */
const MAX_TEXTURE_SIZE = 16384;
const stubRunner = (runner: Partial<WebGL2FilterRunner>): Partial<WebGL2FilterRunner> => ({
  maxTextureSize: MAX_TEXTURE_SIZE,
  ...runner,
});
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
    runnerState.runner = stubRunner({ gaussianBlur });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('webgl2');
    expect(pixels).toEqual(marker());
    expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, 2.5);
  });

  it('runs a single fragment-shader form through runFragment', () => {
    const runFragment = vi.fn(() => marker());
    runnerState.runner = stubRunner({ runFragment });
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
    runnerState.runner = stubRunner({ gaussianBlur, runFragment });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(box.gpu).toBeUndefined();
    const { backend } = runFilterOnGpuOrCpu(box, raster, { radius: 1 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(runFragment).not.toHaveBeenCalled();
  });

  it('falls back to the CPU reference, from the untouched input, on a FilterShaderError', () => {
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw new FilterShaderError('context lost');
      }),
    });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(pixels).toEqual(gaussianBlurRgba8(source(), WIDTH, HEIGHT, 2.5));
    expect(raster.data).toEqual(source());
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wider', MAX_TEXTURE_SIZE + 1, 1],
    ['taller', 1, MAX_TEXTURE_SIZE + 1],
  ])(
    'a raster %s than the GPU texture limit goes straight to the CPU reference: no GPU call, no error logged',
    (_, width, height) => {
      const gaussianBlur = vi.fn(() => marker());
      runnerState.runner = stubRunner({ gaussianBlur });
      const raster = { data: new Uint8ClampedArray(width * height * 4).fill(9), width, height };

      const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 1 }, 'clamp');

      expect(backend).toBe('cpu');
      expect(pixels).toEqual(gaussianBlurRgba8(raster.data, width, height, 1));
      expect(gaussianBlur).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    }
  );

  it('a raster exactly at the GPU texture limit still runs on the GPU', () => {
    const runFragment = vi.fn(() => new Uint8ClampedArray(MAX_TEXTURE_SIZE * 4));
    runnerState.runner = stubRunner({ runFragment });
    const raster = { data: new Uint8ClampedArray(MAX_TEXTURE_SIZE * 4), width: MAX_TEXTURE_SIZE, height: 1 };

    expect(runFilterOnGpuOrCpu(invert, raster, {}, 'clamp').backend).toBe('webgl2');
    expect(runFragment).toHaveBeenCalledTimes(1);
  });

  it('does not catch any other error', () => {
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});
