import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { filter, getLastFilterBackend, validateFilterToolArgs, type FilterToolArgs } from '../filter.ts';
import {
  FilterGpuUnavailableError,
  INVERT_FRAGMENT_SHADER,
  getWebGL2FilterRunner,
  resetWebGL2FilterRunnerForTests,
} from '../../filters/webgl2-filter-runner.ts';
import { oracleWebGL2Runner } from '../../__tests__/fixtures/oracle-webgl2-runner.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import { FilterContractError, replaceByCoverage, type FilterStackV2 } from '../../filters/filter-contract.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';
import { getFilterDefinition } from '../../filters/filter-registry.ts';
import {
  clearPrecomputedFilterResult,
  hasPrecomputedFilterResult,
  offerPrecomputedFilterResult,
} from '../../filters/precomputed-filter-result.ts';
import { studioFilterBytes } from '../../filters/studio-bands.ts';

/**
 * Same read-back canvas as `curves.test.ts`. Its `webgl2` context is null unless a test sets one,
 * and it is reached only by a test that switches to the real runner (`useRealRunner`); every other
 * test runs on the oracle stand-in, since Invert runs on the GPU only (PEWORK-1027).
 */
class PixelOffscreenCanvas {
  static seed = new Uint8ClampedArray();
  static instances: PixelOffscreenCanvas[] = [];
  static webgl2: unknown = null;

  buffer: Uint8ClampedArray;
  readonly ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: this.buffer.slice(), width: this.width, height: this.height })),
    putImageData: vi.fn((imageData: { data: Uint8ClampedArray }) => this.buffer.set(imageData.data)),
  };
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = PixelOffscreenCanvas.seed.slice();
    PixelOffscreenCanvas.instances.push(this);
  }

  getContext(kind: string) {
    if (kind === 'webgl2') {
      // The runner's own canvas is not a pixel canvas: `instances` lists only those.
      PixelOffscreenCanvas.instances.splice(PixelOffscreenCanvas.instances.indexOf(this), 1);
      return PixelOffscreenCanvas.webgl2;
    }
    return PixelOffscreenCanvas.instances[0] === this ? this.ctx : null;
  }
}

/** The selection's coverage, one byte per pixel, as `createSelectionAlphaMask` would build it. */
const selectionMask = vi.hoisted(() => ({ value: null as Uint8Array | null }));
// A wrapper: each test gets the oracle stand-in (`beforeEach`), the real runner where it asks for it
// (`useRealRunner`), or a fake once.
const realRunner = vi.hoisted(() => ({ get: null as null | (() => unknown) }));
vi.mock('../../filters/webgl2-filter-runner.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../filters/webgl2-filter-runner.ts')>();
  realRunner.get = actual.getWebGL2FilterRunner;
  return { ...actual, getWebGL2FilterRunner: vi.fn(actual.getWebGL2FilterRunner) };
});
const useRealRunner = () => vi.mocked(getWebGL2FilterRunner).mockImplementation(realRunner.get as never);
const invertOracle = getFilterDefinition('adjustment.invert').algorithms[1]!;

/**
 * The refusal the processor throws for `args`: typed, no pixels written, the oracle not called. A
 * refusal known before the run (no GPU, a side over the texture limit) comes before staging: no pixel
 * canvas is made at all (review finding 11); one found during the run (`staged`) writes nothing.
 */
const gpuRefusalOf = (run: () => unknown, { staged = false } = {}): FilterGpuUnavailableError => {
  const oracle = vi.spyOn(invertOracle, 'cpu');
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FilterGpuUnavailableError);
    expect(oracle).not.toHaveBeenCalled();
    expect(PixelOffscreenCanvas.instances).toHaveLength(staged ? 1 : 0);
    for (const canvas of PixelOffscreenCanvas.instances) {
      expect(canvas.ctx.putImageData).not.toHaveBeenCalled();
      expect(canvas).toMatchObject({ width: 0, height: 0 });
    }
    return error as FilterGpuUnavailableError;
  } finally {
    oracle.mockRestore();
  }
  throw new Error('expected a FilterGpuUnavailableError, and the processor returned');
};

vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionAlphaMask: () => selectionMask.value,
}));

const invertStack: FilterStack = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] };
const invertV2: FilterStackV2 = {
  version: 2,
  edge: 'clamp',
  filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
};
/** Any selection: the mask above is what the processor reads from it. */
const someSelection = { points: [], featherRadius: 0, antiAlias: false } as unknown as FilterToolArgs['selection'];

describe('filter processor', () => {
  const size = { width: 2, height: 1 };
  const bitmap = createMockImageBitmap(size.width, size.height) as unknown as BitmapSource;
  const bufferOf = (result: unknown) => [...(result as PixelOffscreenCanvas).buffer];

  beforeEach(() => {
    PixelOffscreenCanvas.seed = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0]);
    PixelOffscreenCanvas.instances = [];
    PixelOffscreenCanvas.webgl2 = null;
    resetWebGL2FilterRunnerForTests();
    vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas as unknown as typeof OffscreenCanvas);
    vi.mocked(getWebGL2FilterRunner).mockImplementation(() => oracleWebGL2Runner({ INVERT_FRAGMENT_SHADER }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetWebGL2FilterRunnerForTests();
  });

  it('is synchronous and returns a tuple, as every caller destructures (F01)', () => {
    const result = filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs);
    expect(Array.isArray(result)).toBe(true);
    expect(result).not.toBeInstanceOf(Promise);
  });

  it('inverts colour and keeps alpha, including fully transparent pixels, on the GPU', () => {
    const [result] = filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs);
    expect(result).toMatchObject(size);
    expect(bufferOf(result)).toEqual([245, 155, 55, 255, 255, 0, 127, 0]);
    expect(getLastFilterBackend()).toBe('webgl2');
  });

  // PEWORK-1027: these ran the CPU reference without WebGL2; now they refuse, typed, and write nothing.
  it.each([
    ['version 1', invertStack],
    ['version 2', invertV2],
  ])('without WebGL2 %s Invert is refused as no-webgl2, with no pixels written and no CPU run', (_label, stack) => {
    useRealRunner();
    const refusal = gpuRefusalOf(() =>
      filter({ size, bitmap })({ toolName: 'filter', stack } satisfies FilterToolArgs)
    );
    expect(refusal.reason).toBe('no-webgl2');
  });

  it.each([
    { label: 'version 1', stack: invertStack, reason: 'out-of-memory' },
    { label: 'version 2', stack: invertV2, reason: 'context-lost' },
  ] as const)('drains only the staged $label output after a GPU $reason refusal', ({ stack, reason }) => {
    const input = createMockImageBitmap(size.width, size.height);
    const primary = new FilterGpuUnavailableError(reason, 'forced during execution');
    const fail = vi.fn(() => {
      throw primary;
    });
    const failingRunner = oracleWebGL2Runner({ INVERT_FRAGMENT_SHADER });
    vi.spyOn(failingRunner, 'run').mockImplementation(fail);
    vi.spyOn(failingRunner, 'runFragment').mockImplementation(fail);
    vi.mocked(getWebGL2FilterRunner).mockReturnValue(failingRunner);
    const run = () => filter({ size, bitmap: input as unknown as BitmapSource })({ toolName: 'filter', stack });

    expect(gpuRefusalOf(run, { staged: true })).toBe(primary);
    expect(fail).toHaveBeenCalledOnce();
    expect(input).toMatchObject(size);
    expect(input.close).not.toHaveBeenCalled();

    PixelOffscreenCanvas.instances = [];
    vi.mocked(getWebGL2FilterRunner).mockReturnValue(oracleWebGL2Runner({ INVERT_FRAGMENT_SHADER }));
    const [retried] = run();
    expect(retried).toMatchObject(size);
    expect(bufferOf(retried)).toEqual([245, 155, 55, 255, 255, 0, 127, 0]);
  });

  it('drains the output when the backing cannot supply a 2D context', () => {
    vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockReturnValueOnce(null);

    expect(() => filter({ size, bitmap })({ toolName: 'filter', stack: invertStack })).toThrow();

    expect(PixelOffscreenCanvas.instances).toHaveLength(1);
    expect(PixelOffscreenCanvas.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('preserves a writeback failure and still resets height if resetting width throws', () => {
    const primary = Symbol('writeback failed');
    const getContext = PixelOffscreenCanvas.prototype.getContext;
    const setWidth = vi.fn(() => {
      throw new Error('could not reset width');
    });
    vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(function (
      this: PixelOffscreenCanvas,
      kind
    ) {
      Object.defineProperty(this, 'width', { get: () => size.width, set: setWidth });
      this.ctx.putImageData.mockImplementationOnce(() => {
        throw primary;
      });
      return getContext.call(this, kind);
    });

    let thrown: unknown;
    try {
      filter({ size, bitmap })({ toolName: 'filter', stack: invertStack });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(primary);
    expect(setWidth).toHaveBeenCalledExactlyOnceWith(0);
    expect(PixelOffscreenCanvas.instances[0]).toMatchObject({ width: size.width, height: 0 });
  });

  it('leaves pixels alone for an empty or fully hidden stack', () => {
    // Without a GPU too: a stack that runs nothing needs none (review finding 11, the precheck).
    useRealRunner();
    const [empty] = filter({ size, bitmap })({ toolName: 'filter', stack: { version: 1, filters: [] } });
    expect(bufferOf(empty)).toEqual([10, 100, 200, 255, 0, 255, 128, 0]);

    PixelOffscreenCanvas.instances = [];
    const [hidden] = filter({ size, bitmap })({
      toolName: 'filter',
      stack: { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: false }] },
    });
    expect(bufferOf(hidden)).toEqual([10, 100, 200, 255, 0, 255, 128, 0]);
  });

  it('refuses, rather than ignores, an unavailable filter smuggled into version 1 args (PEWORK-241)', () => {
    // Version 1 used to drop it and return the layer unfiltered, as if the filter had run.
    const run = () =>
      filter({ size, bitmap })({
        toolName: 'filter',
        stack: { version: 1, filters: [{ id: 'b', type: 'blur.gaussian', enabled: true }] },
      } as never);
    expect(run).toThrow(FilterContractError);
    expect(run).toThrow('Filter entry 0 ("b"): Version 1 has no filter "blur.gaussian".');
  });

  it('runs version 2 Invert on the GPU with version 1’s bytes when nothing is selected', () => {
    const [result] = filter({ size, bitmap })({ toolName: 'filter', stack: invertV2 } satisfies FilterToolArgs);
    expect(bufferOf(result)).toEqual([245, 155, 55, 255, 255, 0, 127, 0]);
    expect(getLastFilterBackend()).toBe('webgl2');
  });

  it('applies version 2 through the selection at coverage 0, 128 and 255', () => {
    PixelOffscreenCanvas.seed = new Uint8ClampedArray([0, 255, 0, 0, 10, 100, 200, 255, 0, 255, 0, 0]);
    selectionMask.value = new Uint8Array([0, 128, 255]);
    const [result] = filter({ size: { width: 3, height: 1 }, bitmap })({
      toolName: 'filter',
      stack: invertV2,
      selection: someSelection,
    } satisfies FilterToolArgs);
    // 0: the original bytes, hidden green included; 128: premultiplied replacement, rounded to
    // nearest; 255: the filtered bytes, the inverted hidden colour included.
    expect(bufferOf(result)).toEqual([0, 255, 0, 0, 128, 128, 127, 255, 255, 0, 255, 0]);
    selectionMask.value = null;
  });

  it('keeps version 1’s own selection arithmetic, byte for byte', () => {
    const run = (stack: FilterToolArgs['stack']) => {
      PixelOffscreenCanvas.seed = new Uint8ClampedArray([0, 255, 0, 0, 10, 100, 200, 255, 0, 255, 0, 0]);
      PixelOffscreenCanvas.instances = [];
      selectionMask.value = new Uint8Array([0, 128, 128]);
      const [result] = filter({ size: { width: 3, height: 1 }, bitmap })({
        toolName: 'filter',
        stack,
        selection: someSelection,
      } satisfies FilterToolArgs);
      selectionMask.value = null;
      return bufferOf(result);
    };
    // Version 1 moves straight colour by coverage/255 per channel, hidden colour included:
    // 10 + 235 * 128/255 = 127.96 -> 128, and the transparent green half-way to magenta.
    expect(run(invertStack)).toEqual([0, 255, 0, 0, 128, 128, 127, 255, 128, 127, 128, 0]);
    // Version 2 leaves a transparent pixel's colour alone when nothing visible covers it.
    expect(run(invertV2)).toEqual([0, 255, 0, 0, 128, 128, 127, 255, 0, 255, 0, 0]);
  });

  it.each([
    ['an unknown version', { version: 3, filters: [] }, 'unknown-version'],
    ['an unknown type', { ...invertV2, filters: [{ ...invertV2.filters[0], type: 'blur.motion' }] }, 'unknown-type'],
    ['an unknown algo', { ...invertV2, filters: [{ ...invertV2.filters[0], algo: 2 }] }, 'unknown-algo'],
    [
      'a bad parameter',
      { ...invertV2, filters: [{ id: 'b', type: 'blur.box', algo: 1, enabled: true, params: { radius: 0 } }] },
      'bad-param',
    ],
  ])('refuses %s on the replay path, writing no pixels', (_label, stack, code) => {
    const args = { toolName: 'filter', stack } as never;
    let thrown: unknown;
    try {
      filter({ size, bitmap })(args);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(FilterContractError);
    expect((thrown as FilterContractError).code).toBe(code);
    // Refused before staging: no pixel canvas at all, so nothing is drawn or written.
    expect(PixelOffscreenCanvas.instances).toHaveLength(0);
    // The durable converter's check refuses the same args without running them.
    expect(() => validateFilterToolArgs(args)).toThrow(FilterContractError);
  });

  // PEWORK-1027: a layer past the GPU texture side limit used to go to the CPU reference; now it is
  // refused as texture-limit, before anything compiles or is allocated.
  it.each([
    ['version 1', invertStack],
    ['version 2', invertV2],
  ])('refuses a %s layer past the GPU texture side limit, before any GPU work', (_label, stack) => {
    useRealRunner();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const compiled = vi.fn();
    const createTexture = vi.fn();
    const MAX_TEXTURE_SIZE = 3379;
    // A context that would filter fine, except that its textures are one pixel on a side.
    PixelOffscreenCanvas.webgl2 = new Proxy(
      {
        isContextLost: () => false,
        createVertexArray: () => ({}),
        createShader: () => {
          compiled();
          return {};
        },
        createTexture,
        // Only the texture side limit is small; any other parameter asked for would read as roomy, so
        // the test fails if the code consults a different limit.
        getParameter: (parameter: number) => (parameter === MAX_TEXTURE_SIZE ? 1 : 16384),
      },
      {
        get: (target, key) =>
          key in target
            ? target[key as keyof typeof target]
            : key === 'MAX_TEXTURE_SIZE'
              ? MAX_TEXTURE_SIZE
              : typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)
                ? 2
                : () => {},
      }
    );

    const refusal = gpuRefusalOf(() =>
      filter({ size, bitmap })({ toolName: 'filter', stack } satisfies FilterToolArgs)
    );
    expect(refusal.reason).toBe('texture-limit');
    expect(error).not.toHaveBeenCalled();
    expect(compiled).not.toHaveBeenCalled();
    expect(createTexture).not.toHaveBeenCalled();
  });

  describe('a result computed ahead in slices (PEWORK-248)', () => {
    const wide = { width: 3, height: 1 };
    const wideBitmap = createMockImageBitmap(wide.width, wide.height) as unknown as BitmapSource;
    const seed = () => new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 90, 20, 250, 200]);
    const medianStack = (radius: number): FilterStackV2 => ({
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'm', type: 'noise.median', algo: 1, enabled: true, params: { radius } }],
    });
    const medianAlgorithm = getFilterDefinition('noise.median').algorithms[1];
    const run = (stack: FilterStackV2, selection?: FilterToolArgs['selection']) => {
      PixelOffscreenCanvas.seed = seed();
      PixelOffscreenCanvas.instances = [];
      const [result] = filter({ size: wide, bitmap: wideBitmap })({
        toolName: 'filter',
        stack,
        selection,
      } as FilterToolArgs);
      return bufferOf(result);
    };
    const reference = (radius: number) => [...studioFilterBytes({ ...wide, data: seed() }, { kind: 'median', radius })];
    const offer = (radius: number, output: Uint8ClampedArray, data = seed()) =>
      offerPrecomputedFilterResult({
        algorithm: medianAlgorithm,
        params: { radius },
        input: { ...wide, data },
        output,
      });

    afterEach(() => {
      clearPrecomputedFilterResult();
      selectionMask.value = null;
    });

    it('computes the reference when nothing was offered, and that is what replay and redo run', () => {
      expect(run(medianStack(1))).toEqual(reference(1));
      expect(run(medianStack(1))).not.toEqual([...seed()]);
      expect(getLastFilterBackend()).toBe('cpu');
    });

    it('takes an offered result for the same algorithm, parameters and bytes, instead of computing, once', () => {
      // A marker that is not what the reference would return: only taking the entry can produce it.
      const marker = new Uint8ClampedArray(12).fill(77);
      offer(1, marker);
      expect(run(medianStack(1))).toEqual(Array(12).fill(77));
      expect(hasPrecomputedFilterResult(), 'the hit consumed the entry').toBe(false);
      expect(run(medianStack(1)), 'the next run is the reference again').toEqual(reference(1));
    });

    it('takes the entry only for the exact raster: other pixels, other parameters, other algorithm are misses', () => {
      const marker = new Uint8ClampedArray(12).fill(77);
      const other = seed();
      other[5] = 254;
      offer(1, marker, other);
      expect(run(medianStack(1)), 'the layer changed since the run').toEqual(reference(1));
      expect(hasPrecomputedFilterResult(), 'a miss leaves the entry').toBe(true);

      clearPrecomputedFilterResult();
      offer(2, marker);
      expect(run(medianStack(1)), 'other parameters').toEqual(reference(1));
      expect(hasPrecomputedFilterResult()).toBe(true);

      clearPrecomputedFilterResult();
      offerPrecomputedFilterResult({
        algorithm: getFilterDefinition('blur.surface').algorithms[1],
        params: { radius: 1 },
        input: { ...wide, data: seed() },
        output: marker,
      });
      expect(run(medianStack(1)), 'another filter').toEqual(reference(1));
    });

    it('reports the CPU for a stack with a taken result in it, even beside a step that ran on the GPU', () => {
      const stack: FilterStackV2 = {
        version: 2,
        edge: 'clamp',
        filters: [
          { id: 'i', type: 'adjustment.invert', algo: 1, enabled: true, params: {} },
          { id: 'm', type: 'noise.median', algo: 1, enabled: true, params: { radius: 1 } },
        ],
      };
      // A runner that "runs" the Invert shader by returning its input: the next step sees the seed.
      const fakeRunner = () =>
        ({ maxTextureSize: 16384, runFragment: (data: Uint8ClampedArray) => data.slice() }) as never;

      // Control: the fake alone reports the GPU, so the next assertion has something to lose.
      vi.mocked(getWebGL2FilterRunner).mockImplementation(fakeRunner);
      run({ ...stack, filters: [stack.filters[0]!] });
      expect(getLastFilterBackend()).toBe('webgl2');

      const marker = new Uint8ClampedArray(12).fill(77);
      offer(1, marker);
      expect(run(stack)).toEqual(Array(12).fill(77));
      expect(hasPrecomputedFilterResult()).toBe(false);
      expect(getLastFilterBackend()).toBe('cpu');
    });

    it('blends a selected result into its own readback: no second whole raster, the taken bytes untouched', () => {
      selectionMask.value = new Uint8Array([0, 128, 255]);
      const output = studioFilterBytes({ ...wide, data: seed() }, { kind: 'median', radius: 1 });
      const offered = output.slice();
      offer(1, output);
      const Real = Uint8ClampedArray;
      let whole = 0;
      vi.stubGlobal(
        'Uint8ClampedArray',
        new Proxy(Real, {
          construct(target, args: unknown[], newTarget) {
            if (args[0] === wide.width * wide.height * 4) whole++;
            return Reflect.construct(target, args, newTarget) as object;
          },
        })
      );
      const pixels = run(medianStack(1), someSelection);
      expect(whole).toBe(0);
      // Positive control: the same counter sees the pure blend's one whole raster, which is also the expected bytes.
      const expected = replaceByCoverage(seed(), offered, selectionMask.value);
      expect(whole).toBe(1);
      vi.stubGlobal('Uint8ClampedArray', Real);

      expect(hasPrecomputedFilterResult()).toBe(false);
      expect(pixels).toEqual([...expected]);
      expect(output).toEqual(offered);
    });

    it('applies the selection to a taken result exactly as it does to a computed one', () => {
      selectionMask.value = new Uint8Array([0, 128, 255]);
      const computed = run(medianStack(1), someSelection);
      offer(1, studioFilterBytes({ ...wide, data: seed() }, { kind: 'median', radius: 1 }));
      const taken = run(medianStack(1), someSelection);
      expect(hasPrecomputedFilterResult()).toBe(false);
      expect(taken).toEqual(computed);
      expect(computed).not.toEqual([...seed()]);
    });
  });

  // PEWORK-1027: this fell back to the CPU reference; now a program the driver refuses is a typed
  // `compile` refusal, and nothing is written.
  it('refuses with compile, not the unfiltered input and not the CPU, when the GPU program fails', () => {
    useRealRunner();
    // A context whose shaders never compile.
    PixelOffscreenCanvas.webgl2 = new Proxy(
      {
        isContextLost: () => false,
        createVertexArray: () => ({}),
        createShader: () => ({}),
        getShaderParameter: () => false,
        getShaderInfoLog: () => 'forced failure',
        getParameter: () => 16384,
        getError: () => 0,
      },
      {
        get: (target, key) =>
          key in target
            ? target[key as keyof typeof target]
            : key === 'NO_ERROR'
              ? 0
              : typeof key === 'string' && /^[A-Z_0-9]+$/.test(key)
                ? 1
                : () => {},
      }
    );

    const refusal = gpuRefusalOf(
      () => filter({ size, bitmap })({ toolName: 'filter', stack: invertStack } satisfies FilterToolArgs),
      { staged: true }
    );
    expect(refusal.reason).toBe('compile');
    expect(refusal.message).toContain('forced failure');
  });
});
