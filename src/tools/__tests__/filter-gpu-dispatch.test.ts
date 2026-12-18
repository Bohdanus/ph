import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  FilterShaderError,
  type WebGL2FilterRunner,
} from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { boxBlur } from '../../filters/box-blur.ts';
import { runFilterAlgorithm } from '../../filters/gpu-filter-dispatch.ts';

/**
 * PEWORK-245, rewritten for PEWORK-1027: a version 2 filter with a GPU form runs its registered GPU
 * form, and ONLY that. Without a runner, over the texture limit, or on any GPU failure it throws a
 * `FilterGpuUnavailableError` naming the reason, and its CPU function (the test oracle) is never
 * called: these tests used to assert the CPU fallback and now assert the refusal, on purpose.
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
const boxBlurDefinition = getFilterDefinition('blur.box');
const box = boxBlurDefinition.algorithms[boxBlurDefinition.algo]!;

/** The refusal `run` throws; fails the test when it returns. */
const refusalOf = (run: () => unknown): FilterGpuUnavailableError => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    return error as FilterGpuUnavailableError;
  }
  throw new Error('expected a FilterGpuUnavailableError, and the run returned');
};

let errors: ReturnType<typeof vi.spyOn>;
let oracles: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  runnerState.runner = null;
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  // The CPU functions of the GPU-form filters: none may run outside the oracle tests.
  oracles = [vi.spyOn(gaussian, 'cpu'), vi.spyOn(invert, 'cpu')];
});
afterEach(() => {
  for (const oracle of oracles) {
    expect(oracle).not.toHaveBeenCalled();
    oracle.mockRestore();
  }
  errors.mockRestore();
});

describe('runFilterAlgorithm', () => {
  it('runs a multi-pass GPU form through its runner method with the raster and params', () => {
    const gaussianBlur = vi.fn(() => marker());
    runnerState.runner = stubRunner({ gaussianBlur });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterAlgorithm(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('webgl2');
    expect(pixels).toEqual(marker());
    expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, 2.5);
  });

  it('runs a single fragment-shader form through runFragment', () => {
    const runFragment = vi.fn(() => marker());
    runnerState.runner = stubRunner({ runFragment });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { backend } = runFilterAlgorithm(invert, raster, {}, 'clamp');

    expect(backend).toBe('webgl2');
    const gpu = invert.gpu as { fragmentShader: string };
    expect(runFragment).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, gpu.fragmentShader);
  });

  it('refuses without a runner, naming no-webgl2; the oracle is not called', () => {
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(refusalOf(() => runFilterAlgorithm(gaussian, raster, { radius: 2.5 }, 'clamp')).reason).toBe('no-webgl2');
    expect(refusalOf(() => runFilterAlgorithm(invert, raster, {}, 'clamp')).reason).toBe('no-webgl2');
    expect(raster.data).toEqual(source());
  });

  it('runs a filter with no GPU form on its CPU function, without asking for a runner', () => {
    const gaussianBlur = vi.fn(() => marker());
    const runFragment = vi.fn(() => marker());
    runnerState.runner = stubRunner({ gaussianBlur, runFragment });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(box.gpu).toBeUndefined();
    const { pixels, backend } = runFilterAlgorithm(box, raster, { radius: 1 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(pixels).toEqual(boxBlur(raster, 1).data);
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(runFragment).not.toHaveBeenCalled();
  });

  it.each(['context-lost', 'out-of-memory', 'compile', 'gl-error'] as const)(
    'passes a %s refusal from the runner through, from the untouched input, with no CPU run',
    (reason) => {
      runnerState.runner = stubRunner({
        gaussianBlur: vi.fn(() => {
          throw new FilterGpuUnavailableError(reason, reason);
        }),
      });
      const raster = { data: source(), width: WIDTH, height: HEIGHT };

      expect(refusalOf(() => runFilterAlgorithm(gaussian, raster, { radius: 2.5 }, 'clamp')).reason).toBe(reason);
      expect(raster.data).toEqual(source());
      expect(errors).not.toHaveBeenCalled();
    }
  );

  it('types a bare FilterShaderError from a GPU form as gl-error, keeping its message', () => {
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw new FilterShaderError('driver said no');
      }),
    });
    const refusal = refusalOf(() =>
      runFilterAlgorithm(gaussian, { data: source(), width: WIDTH, height: HEIGHT }, { radius: 2.5 }, 'clamp')
    );
    expect(refusal.reason).toBe('gl-error');
    expect(refusal.message).toBe('driver said no');
  });

  it.each([
    ['wider', MAX_TEXTURE_SIZE + 1, 1],
    ['taller', 1, MAX_TEXTURE_SIZE + 1],
  ])('a raster %s than the GPU texture limit is refused as texture-limit, before any GPU call', (_, width, height) => {
    const gaussianBlur = vi.fn(() => marker());
    runnerState.runner = stubRunner({ gaussianBlur });
    const raster = { data: new Uint8ClampedArray(width * height * 4).fill(9), width, height };

    expect(refusalOf(() => runFilterAlgorithm(gaussian, raster, { radius: 1 }, 'clamp')).reason).toBe('texture-limit');
    expect(gaussianBlur).not.toHaveBeenCalled();
  });

  it('a runner whose context was lost since it was handed out is refused as context-lost, before any GPU call', () => {
    const runFragment = vi.fn(() => marker());
    runnerState.runner = stubRunner({ contextLost: true, runFragment });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(refusalOf(() => runFilterAlgorithm(invert, raster, {}, 'clamp')).reason).toBe('context-lost');
    expect(runFragment).not.toHaveBeenCalled();
  });

  it('a raster exactly at the GPU texture limit still runs on the GPU', () => {
    const runFragment = vi.fn(() => new Uint8ClampedArray(MAX_TEXTURE_SIZE * 4));
    runnerState.runner = stubRunner({ runFragment });
    const raster = { data: new Uint8ClampedArray(MAX_TEXTURE_SIZE * 4), width: MAX_TEXTURE_SIZE, height: 1 };

    expect(runFilterAlgorithm(invert, raster, {}, 'clamp').backend).toBe('webgl2');
    expect(runFragment).toHaveBeenCalledTimes(1);
  });

  it('does not catch or retype any other error', () => {
    const radius = new RangeError('radius');
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw radius;
      }),
    });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterAlgorithm(gaussian, raster, { radius: 2.5 }, 'clamp')).toThrow(radius);
  });
});
