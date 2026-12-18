import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilterGpuUnavailableError,
  FilterShaderError,
  type WebGL2FilterRunner,
} from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import { reduceColorFringingInt } from '../../filters/defringe-int.ts';
import { filterStackNeedsGpu, runFilterAlgorithm } from '../../filters/gpu-filter-dispatch.ts';
import { blobRimScene } from '../../util/__tests__/defringe-quality-fixtures.ts';

/**
 * PEWORK-1039 (DF-4, DF-5): Reduce Color Fringing through the GPU form of the dispatch. The runner is a stub (jsdom
 * has no WebGL2); that the real `defringe` equals `reduceColorFringingInt` byte for byte is `webgl2-defringe.test.ts`
 * (the shader translated and run on a software context) and the Browser pane run on an Apple M3 Pro. What is tested
 * here: the form calls `runner.defringe` once, with the raster and the four stored integers, and returns its bytes;
 * every GPU refusal reaches the caller typed, from an untouched input, and the CPU oracle never runs.
 */

const runnerState: { runner: Partial<WebGL2FilterRunner> | null } = { runner: null };
const stubRunner = (runner: Partial<WebGL2FilterRunner>): Partial<WebGL2FilterRunner> => ({
  maxTextureSize: 16_384,
  ...runner,
});
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  return { ...actual, getWebGL2FilterRunner: () => runnerState.runner };
});

const fringe = getFilterDefinition('other.fringe-reduction').algorithms[1]!;
const DEFAULTS = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };
const image = () => blobRimScene(20, 16, 4);

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  runnerState.runner = null;
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

/** The refusal `run` throws, with the oracle watched: it may not run. */
const refusalOf = (run: () => unknown): FilterGpuUnavailableError => {
  const oracle = vi.spyOn(fringe, 'cpu');
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    return error as FilterGpuUnavailableError;
  } finally {
    expect(oracle, 'the CPU oracle is never called').not.toHaveBeenCalled();
    oracle.mockRestore();
  }
  throw new Error('expected a FilterGpuUnavailableError, and the run returned');
};

describe('Reduce Color Fringing through the GPU form', () => {
  it('runs runner.defringe once with the raster and the stored integers, and returns its bytes', () => {
    const raster = image();
    const before = raster.data.slice();
    const params = { purpleAmount: 63, greenAmount: 0, fringeWidth: 2, reach: 6 };
    const defringe = vi.fn((data: Uint8ClampedArray, width: number, height: number, p: typeof params) =>
      reduceColorFringingInt({ width, height, data }, p)
    );
    const gaussianBlur = vi.fn();
    runnerState.runner = stubRunner({ defringe: defringe as never, gaussianBlur });
    const oracle = vi.spyOn(fringe, 'cpu');
    const { pixels, backend } = runFilterAlgorithm(fringe, raster, params, 'clamp');
    expect(backend).toBe('webgl2');
    expect(defringe).toHaveBeenCalledOnce();
    const [data, width, height, passed] = defringe.mock.calls[0]!;
    expect(data).toBe(raster.data);
    expect([width, height]).toEqual([20, 16]);
    expect(passed).toEqual(params);
    expect(gaussianBlur).not.toHaveBeenCalled();
    expect(oracle).not.toHaveBeenCalled();
    oracle.mockRestore();
    // The runner's bytes are the result; here the runner is the oracle, so they are the oracle's.
    expect(pixels).toEqual(reduceColorFringingInt(image(), params));
    expect(raster.data).toEqual(before);
  });

  it('returns exactly what the runner returns, not bytes of its own', () => {
    const marker = new Uint8ClampedArray(20 * 16 * 4).fill(9);
    runnerState.runner = stubRunner({ defringe: vi.fn(() => marker) });
    expect(runFilterAlgorithm(fringe, image(), DEFAULTS, 'clamp').pixels).toBe(marker);
  });

  it('a stack holding it needs the GPU; disabled, it does not', () => {
    const stack = (enabled: boolean) => ({
      version: 2 as const,
      edge: 'clamp' as const,
      filters: [{ id: 'f', type: 'other.fringe-reduction' as const, algo: 1, enabled, params: DEFAULTS }],
    });
    expect(filterStackNeedsGpu(stack(true))).toBe(true);
    expect(filterStackNeedsGpu(stack(false))).toBe(false);
  });

  it('with no runner it is no-webgl2, never the CPU', () => {
    const raster = image();
    const before = raster.data.slice();
    const refusal = refusalOf(() => runFilterAlgorithm(fringe, raster, DEFAULTS, 'clamp'));
    expect(refusal.reason).toBe('no-webgl2');
    expect(raster.data).toEqual(before);
  });

  it.each([
    ['a bare FilterShaderError', new FilterShaderError('Framebuffer incomplete 0x8cd6'), 'gl-error'],
    ['out of memory', new FilterGpuUnavailableError('out-of-memory', 'OUT_OF_MEMORY'), 'out-of-memory'],
    ['a lost context', new FilterGpuUnavailableError('context-lost', 'lost'), 'context-lost'],
    ['a program that does not compile', new FilterGpuUnavailableError('compile', 'log'), 'compile'],
  ] as const)('%s from runner.defringe is refused typed (%s), the input untouched', (_label, thrown, reason) => {
    runnerState.runner = stubRunner({
      defringe: vi.fn(() => {
        throw thrown;
      }),
    });
    const raster = image();
    const before = raster.data.slice();
    expect(refusalOf(() => runFilterAlgorithm(fringe, raster, DEFAULTS, 'clamp')).reason).toBe(reason);
    expect(raster.data).toEqual(before);
    expect(errors).not.toHaveBeenCalled();
  });

  it('a raster over the texture limit is texture-limit before any GPU call; a lost runner is context-lost', () => {
    const defringe = vi.fn();
    runnerState.runner = stubRunner({ defringe, maxTextureSize: 19 });
    expect(refusalOf(() => runFilterAlgorithm(fringe, image(), DEFAULTS, 'clamp')).reason).toBe('texture-limit');
    runnerState.runner = stubRunner({ defringe, contextLost: true } as never);
    expect(refusalOf(() => runFilterAlgorithm(fringe, image(), DEFAULTS, 'clamp')).reason).toBe('context-lost');
    expect(defringe).not.toHaveBeenCalled();
  });

  it('an invalid parameter is the oracle’s RangeError from the runner, passed through untyped', () => {
    runnerState.runner = stubRunner({
      defringe: vi.fn(() => {
        throw new RangeError('reach must be an integer in 1..8, got 9');
      }),
    });
    expect(() => runFilterAlgorithm(fringe, image(), { ...DEFAULTS, reach: 9 }, 'clamp')).toThrow(RangeError);
  });
});
