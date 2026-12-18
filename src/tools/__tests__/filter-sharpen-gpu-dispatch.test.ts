import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  FilterShaderError,
  type WebGL2FilterRunner,
} from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { highPassFromBlur, unsharpMaskFromBlur } from '../../filters/unsharp-mask.ts';
import { runFilterAlgorithm } from '../../filters/gpu-filter-dispatch.ts';

/**
 * PEWORK-246: Unsharp Mask and High Pass through the GPU form of the dispatch, against the CPU
 * function as the oracle. The blur is the GPU's, the combine is JavaScript over the bytes. The stub
 * runner's blur is the CPU reference, which the real runner equals byte for byte
 * (`e2e/filter-gaussian-webgl2.spec.ts`), so what is tested here is the wiring and that the GPU form
 * gives the card's vectors and the oracle's bytes. PEWORK-1027 removed the CPU fallback: the tests
 * that asserted it now assert the typed refusal, and that the oracle is never called; `e2e/filter-sharpen-dialog.spec.ts` runs the real GPU. jsdom has no
 * WebGL2, so the runner is a stub. The dispatch for the older filters is in `filter-gpu-dispatch.test.ts`.
 */

const runnerState: { runner: Partial<WebGL2FilterRunner> | null } = { runner: null };
/** A real runner reports the largest texture side it can take; the dispatch reads it. */
const MAX_TEXTURE_SIZE = 16_384;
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

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  runnerState.runner = null;
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

describe('Unsharp Mask and High Pass through the GPU form', () => {
  const unsharp = getFilterDefinition('sharpen.unsharp-mask').algorithms[1]!;
  const highPass = getFilterDefinition('other.high-pass').algorithms[1]!;
  /** The refusal `run` throws, with the oracles watched: neither may run. */
  const refusalOf = (run: () => unknown): FilterGpuUnavailableError => {
    const oracles = [vi.spyOn(unsharp, 'cpu'), vi.spyOn(highPass, 'cpu')];
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterGpuUnavailableError);
      return error as FilterGpuUnavailableError;
    } finally {
      for (const oracle of oracles) {
        expect(oracle).not.toHaveBeenCalled();
        oracle.mockRestore();
      }
    }
    throw new Error('expected a FilterGpuUnavailableError, and the run returned');
  };

  const SPIKE = [128, 128, 128, 160, 128, 128, 128];
  const spike = () => ({
    width: 7,
    height: 1,
    data: Uint8ClampedArray.from(SPIKE.flatMap((value) => [value, value, value, 255])),
  });
  const reds = (pixels: Uint8ClampedArray) => Array.from({ length: pixels.length / 4 }, (_, i) => pixels[i * 4]);

  const VECTORS = [
    [
      'Unsharp Mask 100 % threshold 0',
      unsharp,
      { amount: 100, radius: 1, threshold: 0 },
      [128, 126, 120, 179, 120, 126, 128],
    ],
    [
      'Unsharp Mask 100 % threshold 5',
      unsharp,
      { amount: 100, radius: 1, threshold: 5 },
      [128, 128, 120, 179, 120, 128, 128],
    ],
    [
      'Unsharp Mask 250 % threshold 0',
      unsharp,
      { amount: 250, radius: 1, threshold: 0 },
      [128, 123, 108, 208, 108, 123, 128],
    ],
    ['High Pass', highPass, { radius: 1 }, [128, 126, 120, 147, 120, 126, 128]],
  ] as const;

  it.each(VECTORS)(
    '%s: the card’s vector from the GPU form, equal to the CPU oracle; with no runner, a refusal',
    (_name, algorithm, params, expected) => {
      // The GPU form: the runner's blur, then the combine.
      const gaussianBlur = vi.fn((...blurArgs: Parameters<typeof gaussianBlurRgba8>) => gaussianBlurRgba8(...blurArgs));
      runnerState.runner = stubRunner({ gaussianBlur });
      const onGpu = runFilterAlgorithm(algorithm, spike(), params, 'clamp');
      expect(onGpu.backend).toBe('webgl2');
      expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(spike().data, 7, 1, 1);
      expect(reds(onGpu.pixels)).toEqual(expected);

      // The oracle, called directly, as only a test may.
      const oracle = algorithm.cpu(spike(), params, 'clamp');
      expect(reds(oracle)).toEqual(expected);
      expect(onGpu.pixels).toEqual(oracle);

      // No runner: refused, never the CPU.
      runnerState.runner = null;
      expect(refusalOf(() => runFilterAlgorithm(algorithm, spike(), params, 'clamp')).reason).toBe('no-webgl2');
    }
  );

  it('the GPU form combines the source with the runner’s blur, not with a blur of its own', () => {
    // A blur that is not the Gaussian of the source: the result must be the combine over exactly it.
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    const fakeBlur = source().map((value) => 255 - value);
    const gaussianBlur = vi.fn(() => fakeBlur.slice());
    runnerState.runner = stubRunner({ gaussianBlur });

    expect(runFilterAlgorithm(unsharp, raster, { amount: 170, radius: 2, threshold: 3 }, 'clamp').pixels).toEqual(
      unsharpMaskFromBlur(source(), fakeBlur, 170, 3)
    );
    expect(gaussianBlur).toHaveBeenLastCalledWith(source(), WIDTH, HEIGHT, 2);
    expect(runFilterAlgorithm(highPass, raster, { radius: 3.5 }, 'clamp').pixels).toEqual(
      highPassFromBlur(source(), fakeBlur)
    );
    expect(gaussianBlur).toHaveBeenLastCalledWith(source(), WIDTH, HEIGHT, 3.5);
    expect(raster.data, 'the input is not changed').toEqual(source());
  });

  it.each([
    ['Unsharp Mask', unsharp, { amount: 100, radius: 2.5, threshold: 0 }],
    ['High Pass', highPass, { radius: 2.5 }],
  ] as const)(
    '%s is refused, from the untouched input, on a GPU failure; the oracle never runs',
    (_name, algorithm, params) => {
      runnerState.runner = stubRunner({
        gaussianBlur: vi.fn(() => {
          throw new FilterShaderError('context lost');
        }),
      });
      const raster = { data: source(), width: WIDTH, height: HEIGHT };
      expect(refusalOf(() => runFilterAlgorithm(algorithm, raster, params, 'clamp')).reason).toBe('gl-error');
      runnerState.runner = stubRunner({
        gaussianBlur: vi.fn(() => {
          throw new FilterGpuUnavailableError('out-of-memory', 'OUT_OF_MEMORY');
        }),
      });
      expect(refusalOf(() => runFilterAlgorithm(algorithm, raster, params, 'clamp')).reason).toBe('out-of-memory');
      expect(raster.data).toEqual(source());
      expect(errors).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['Unsharp Mask', unsharp, { amount: 100, radius: 2.5, threshold: 0 }],
    ['High Pass', highPass, { radius: 2.5 }],
  ] as const)(
    '%s on a raster wider than the texture limit is refused as texture-limit, before any GPU call',
    (_name, algorithm, params) => {
      const gaussianBlur = vi.fn(() => marker());
      runnerState.runner = stubRunner({ gaussianBlur, maxTextureSize: WIDTH - 1 });
      const refusal = refusalOf(() =>
        runFilterAlgorithm(algorithm, { data: source(), width: WIDTH, height: HEIGHT }, params, 'clamp')
      );
      expect(refusal.reason).toBe('texture-limit');
      expect(gaussianBlur).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    }
  );

  it('does not catch an error that is not the GPU’s', () => {
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterAlgorithm(unsharp, raster, { amount: 100, radius: 2.5, threshold: 0 }, 'clamp')).toThrow(
      RangeError
    );
    expect(() => runFilterAlgorithm(highPass, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});
