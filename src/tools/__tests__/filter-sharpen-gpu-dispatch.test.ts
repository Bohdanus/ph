import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilterShaderError, type WebGL2FilterRunner } from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { highPassFromBlur, unsharpMaskFromBlur } from '../../filters/unsharp-mask.ts';
import { runFilterOnGpuOrCpu } from '../filter.ts';

/**
 * PEWORK-246: Unsharp Mask and High Pass through the GPU and the CPU forms of the dispatch. The blur
 * is the GPU's, the combine is the same JavaScript over the bytes on both paths. The stub runner's
 * blur is the CPU reference, which the real runner equals byte for byte
 * (`e2e/filter-gaussian-webgl2.spec.ts`), so what is tested here is the wiring and that both paths
 * give the card's vectors; `e2e/filter-sharpen-dialog.spec.ts` runs the real GPU. jsdom has no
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

describe('Unsharp Mask and High Pass through the GPU and CPU forms', () => {
  const unsharp = getFilterDefinition('sharpen.unsharp-mask').algorithms[1]!;
  const highPass = getFilterDefinition('other.high-pass').algorithms[1]!;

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
    '%s: the card’s vector, from the GPU form and from the CPU form, the same bytes',
    (_name, algorithm, params, expected) => {
      // The GPU form: the runner's blur, then the combine.
      const gaussianBlur = vi.fn((...blurArgs: Parameters<typeof gaussianBlurRgba8>) => gaussianBlurRgba8(...blurArgs));
      runnerState.runner = stubRunner({ gaussianBlur });
      const onGpu = runFilterOnGpuOrCpu(algorithm, spike(), params, 'clamp');
      expect(onGpu.backend).toBe('webgl2');
      expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(spike().data, 7, 1, 1);
      expect(reds(onGpu.pixels)).toEqual(expected);

      // The CPU form, with no runner.
      runnerState.runner = null;
      const onCpu = runFilterOnGpuOrCpu(algorithm, spike(), params, 'clamp');
      expect(onCpu.backend).toBe('cpu');
      expect(reds(onCpu.pixels)).toEqual(expected);
      expect(onGpu.pixels).toEqual(onCpu.pixels);
    }
  );

  it('the GPU form combines the source with the runner’s blur, not with a blur of its own', () => {
    // A blur that is not the Gaussian of the source: the result must be the combine over exactly it.
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    const fakeBlur = source().map((value) => 255 - value);
    const gaussianBlur = vi.fn(() => fakeBlur.slice());
    runnerState.runner = stubRunner({ gaussianBlur });

    expect(runFilterOnGpuOrCpu(unsharp, raster, { amount: 170, radius: 2, threshold: 3 }, 'clamp').pixels).toEqual(
      unsharpMaskFromBlur(source(), fakeBlur, 170, 3)
    );
    expect(gaussianBlur).toHaveBeenLastCalledWith(source(), WIDTH, HEIGHT, 2);
    expect(runFilterOnGpuOrCpu(highPass, raster, { radius: 3.5 }, 'clamp').pixels).toEqual(
      highPassFromBlur(source(), fakeBlur)
    );
    expect(gaussianBlur).toHaveBeenLastCalledWith(source(), WIDTH, HEIGHT, 3.5);
    expect(raster.data, 'the input is not changed').toEqual(source());
  });

  it.each([
    ['Unsharp Mask', unsharp, { amount: 100, radius: 2.5, threshold: 0 }],
    ['High Pass', highPass, { radius: 2.5 }],
  ] as const)(
    '%s falls back to the CPU reference, from the untouched input, on a FilterShaderError',
    (_name, algorithm, params) => {
      runnerState.runner = stubRunner({
        gaussianBlur: vi.fn(() => {
          throw new FilterShaderError('context lost');
        }),
      });
      const raster = { data: source(), width: WIDTH, height: HEIGHT };
      const { pixels, backend } = runFilterOnGpuOrCpu(algorithm, raster, params, 'clamp');
      expect(backend).toBe('cpu');
      expect(pixels).toEqual(algorithm.cpu({ data: source(), width: WIDTH, height: HEIGHT }, params, 'clamp'));
      expect(raster.data).toEqual(source());
      expect(errors).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    ['Unsharp Mask', unsharp, { amount: 100, radius: 2.5, threshold: 0 }],
    ['High Pass', highPass, { radius: 2.5 }],
  ] as const)(
    '%s on a raster wider than the texture limit goes to the CPU reference, quietly',
    (_name, algorithm, params) => {
      const gaussianBlur = vi.fn(() => marker());
      runnerState.runner = stubRunner({ gaussianBlur, maxTextureSize: WIDTH - 1 });
      const { pixels, backend } = runFilterOnGpuOrCpu(
        algorithm,
        { data: source(), width: WIDTH, height: HEIGHT },
        params,
        'clamp'
      );
      expect(backend).toBe('cpu');
      expect(gaussianBlur).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
      expect(pixels).toEqual(algorithm.cpu({ data: source(), width: WIDTH, height: HEIGHT }, params, 'clamp'));
    }
  );

  it('does not catch an error that is not the GPU’s', () => {
    runnerState.runner = stubRunner({
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    });
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterOnGpuOrCpu(unsharp, raster, { amount: 100, radius: 2.5, threshold: 0 }, 'clamp')).toThrow(
      RangeError
    );
    expect(() => runFilterOnGpuOrCpu(highPass, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});
