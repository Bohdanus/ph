import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilterShaderError, type WebGL2FilterRunner } from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { gaussianBlurRgba8 } from '../../filters/gaussian.ts';
import { highPassFromBlur, unsharpMaskFromBlur } from '../../filters/unsharp-mask.ts';
import { runFilterOnGpuOrCpu } from '../filter.ts';

/**
 * PEWORK-245, PEWORK-246: a version 2 filter runs its registered GPU form when a runner exists and its CPU
 * reference otherwise. Only a `FilterShaderError` falls back; the fallback runs from the same input.
 * jsdom has no WebGL2, so the runner is a stub that records how it was reached.
 */

const runnerState: { runner: Partial<WebGL2FilterRunner> | null } = { runner: null };
/** The texture side limit of the stub runner: far above every raster here, as on a real GPU. */
const MAX_TEXTURE_SIZE = 16_384;
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return {
    ...actual,
    getWebGL2FilterRunner: () =>
      runnerState.runner ? { maxTextureSize: MAX_TEXTURE_SIZE, ...runnerState.runner } : null,
  };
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
    runnerState.runner = { gaussianBlur };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    const { pixels, backend } = runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp');

    expect(backend).toBe('webgl2');
    expect(pixels).toEqual(marker());
    expect(gaussianBlur).toHaveBeenCalledExactlyOnceWith(raster.data, WIDTH, HEIGHT, 2.5);
  });

  it('runs a single fragment-shader form through runFragment', () => {
    const runFragment = vi.fn(() => marker());
    runnerState.runner = { runFragment };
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
    runnerState.runner = { gaussianBlur, runFragment };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };

    expect(box.gpu).toBeUndefined();
    const { backend } = runFilterOnGpuOrCpu(box, raster, { radius: 1 }, 'clamp');

    expect(backend).toBe('cpu');
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(runFragment).not.toHaveBeenCalled();
  });

  it('falls back to the CPU reference, from the untouched input, on a FilterShaderError', () => {
    runnerState.runner = {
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

  it('does not catch any other error', () => {
    runnerState.runner = {
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterOnGpuOrCpu(gaussian, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});

/**
 * Unsharp Mask and High Pass: the blur is the GPU's, the combine is the same JavaScript over the
 * bytes on both paths. The stub runner's blur is the CPU reference, which the real runner equals
 * byte for byte (`e2e/filter-gaussian-webgl2.spec.ts`), so what is tested here is the wiring and
 * that both paths give the card's vectors; `e2e/filter-sharpen-dialog.spec.ts` runs the real GPU.
 */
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
      runnerState.runner = { gaussianBlur };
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
    runnerState.runner = { gaussianBlur: vi.fn(() => fakeBlur.slice()) };

    expect(runFilterOnGpuOrCpu(unsharp, raster, { amount: 170, radius: 2, threshold: 3 }, 'clamp').pixels).toEqual(
      unsharpMaskFromBlur(source(), fakeBlur, 170, 3)
    );
    expect(runFilterOnGpuOrCpu(highPass, raster, { radius: 2 }, 'clamp').pixels).toEqual(
      highPassFromBlur(source(), fakeBlur)
    );
    expect(raster.data, 'the input is not changed').toEqual(source());
  });

  it.each([
    ['Unsharp Mask', unsharp, { amount: 100, radius: 2.5, threshold: 0 }],
    ['High Pass', highPass, { radius: 2.5 }],
  ] as const)(
    '%s falls back to the CPU reference, from the untouched input, on a FilterShaderError',
    (_name, algorithm, params) => {
      runnerState.runner = {
        gaussianBlur: vi.fn(() => {
          throw new FilterShaderError('context lost');
        }),
      };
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
      runnerState.runner = { gaussianBlur, maxTextureSize: WIDTH - 1 };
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
    runnerState.runner = {
      gaussianBlur: vi.fn(() => {
        throw new RangeError('radius');
      }),
    };
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(() => runFilterOnGpuOrCpu(unsharp, raster, { amount: 100, radius: 2.5, threshold: 0 }, 'clamp')).toThrow(
      RangeError
    );
    expect(() => runFilterOnGpuOrCpu(highPass, raster, { radius: 2.5 }, 'clamp')).toThrow(RangeError);
  });
});
