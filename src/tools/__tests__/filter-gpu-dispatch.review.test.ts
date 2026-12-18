import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilterGpuUnavailableError, type WebGL2FilterRunner } from '../../filters/webgl2-filter-runner.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import {
  filterStackNeedsGpu,
  requireGpuForRaster,
  runCpuOnlyFilter,
  runFilterAlgorithm,
  withGpuRunScope,
} from '../../filters/gpu-filter-dispatch.ts';

/** Review of PEWORK-1027 (non-author): the dispatch seams filter-gpu-dispatch.test.ts leaves unpinned. */

const runnerState: { runner: Partial<WebGL2FilterRunner> | null } = { runner: null };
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
const source = () => new Uint8ClampedArray(WIDTH * HEIGHT * 4).map((_, i) => (i * 37 + 11) % 256);
const gaussian = getFilterDefinition('blur.gaussian').algorithms[1]!;
const invert = getFilterDefinition('adjustment.invert').algorithms[1]!;
const boxDefinition = getFilterDefinition('blur.box');

const refusalOf = (run: () => unknown): FilterGpuUnavailableError => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    return error as FilterGpuUnavailableError;
  }
  throw new Error('expected a FilterGpuUnavailableError, and the run returned');
};

let oracles: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  runnerState.runner = null;
  oracles = [vi.spyOn(gaussian, 'cpu'), vi.spyOn(invert, 'cpu')];
});
afterEach(() => {
  for (const oracle of oracles) {
    expect(oracle).not.toHaveBeenCalled();
    oracle.mockRestore();
  }
});

describe('review: a texture limit the runner cannot honestly report', () => {
  it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'a limit of %s is a lost context, before any GPU call',
    (limit) => {
      const runFragment = vi.fn(() => source());
      runnerState.runner = stubRunner({ maxTextureSize: limit, runFragment });
      expect(
        refusalOf(() => runFilterAlgorithm(invert, { data: source(), width: WIDTH, height: HEIGHT }, {}, 'clamp'))
          .reason
      ).toBe('context-lost');
      expect(runFragment).not.toHaveBeenCalled();
    }
  );
});

describe('review: runCpuOnlyFilter is the one CPU door, and it is shut for a GPU form', () => {
  it('refuses an algorithm that has a GPU form without calling its cpu', () => {
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    const refusal = refusalOf(() => runCpuOnlyFilter(gaussian as never, raster, { radius: 1 }, 'clamp'));
    expect(refusal.reason).toBe('gl-error');
    expect(() => runCpuOnlyFilter(invert as never, raster, {}, 'clamp')).toThrow(FilterGpuUnavailableError);
  });

  it('runs one that has none', () => {
    const box = boxDefinition.algorithms[boxDefinition.algo]!;
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    expect(runCpuOnlyFilter(box as never, raster, { radius: 1 }, 'clamp')).toHaveLength(WIDTH * HEIGHT * 4);
  });
});

describe('review: withGpuRunScope', () => {
  it('nests: each scope sees its own failure, and the outer one still sees one after the inner closed', () => {
    const raster = { data: source(), width: WIDTH, height: HEIGHT };
    const outer = withGpuRunScope(() => {
      const inner = withGpuRunScope(() =>
        refusalOf(() => runFilterAlgorithm(gaussian, raster, { radius: 1 }, 'clamp'))
      );
      expect(inner.gpuFailure).toBe('no-webgl2');
      runnerState.runner = stubRunner({ contextLost: true });
      refusalOf(() => requireGpuForRaster(WIDTH, HEIGHT));
    });
    expect(outer.gpuFailure).toBe('context-lost');
    // Nothing is left open: a later run's failure is nobody's.
    expect(withGpuRunScope(() => 1)).toEqual({ value: 1, gpuFailure: null });
  });
});

describe('review: filterStackNeedsGpu', () => {
  const v2 = (type: string, algo: number, enabled: boolean, params = {}) =>
    ({ version: 2, edge: 'clamp', filters: [{ id: 'a', type, algo, enabled, params }] }) as never;

  it('version 2: only an enabled filter with a GPU form needs it', () => {
    expect(filterStackNeedsGpu(v2('blur.gaussian', 1, true, { radius: 1 }))).toBe(true);
    expect(filterStackNeedsGpu(v2('blur.gaussian', 1, false, { radius: 1 }))).toBe(false);
    expect(filterStackNeedsGpu(v2('blur.box', boxDefinition.algo, true, { radius: 1 }))).toBe(false);
  });

  it('version 1: any enabled entry needs it', () => {
    const v1 = (enabled: boolean) =>
      ({ version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled }] }) as never;
    expect(filterStackNeedsGpu(v1(true))).toBe(true);
    expect(filterStackNeedsGpu(v1(false))).toBe(false);
  });
});
