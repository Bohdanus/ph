import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FILTER_REGISTRY,
  getFilterDefinition,
  registeredFilterTypes,
  type FilterParams,
  type RegisteredFilterType,
} from '../filter-registry';
import {
  isFilterMemoryPlan,
  livePathOf,
  planFilterPeak,
  planFilterStackPeak,
  type FilterMemoryPlan,
  type FilterPlanOutcome,
} from '../filter-memory-plan';
import { filter } from '../../tools/filter';
import {
  decodedMaskCacheHoldings,
  encodeRasterSelectionMask,
  readRasterSelectionMask,
} from '../../util/selection-mask';
import { getWebGL2FilterRunner, resetWebGL2FilterRunnerForTests } from '../webgl2-filter-runner';

/*
 * The oracle for GPU bytes is a recording fake WebGL2 context: it sums width x height x bytes-per-texel of every
 * LIVE texture (specified by texImage2D, not yet deleted) and keeps the high-water mark. Bytes per texel come from
 * the GL ES 3.0 sized-format table, written here independently of the plan. The real runner runs on it.
 */
const GL = {
  TEXTURE_2D: 0x0de1,
  RGBA8UI: 0x8d7c,
  RGBA16UI: 0x8d76,
  RGBA8: 0x8058,
  R8UI: 0x8232,
  R32UI: 0x8236,
  // Reduce Color Fringing's integer targets and table (PEWORK-1039).
  R32I: 0x8235,
  RG32I: 0x823b,
  RGBA32I: 0x8d82,
  RED_INTEGER: 0x8d94,
  RG_INTEGER: 0x8228,
  RGBA_INTEGER: 0x8d99,
  INT: 0x1404,
  FRAMEBUFFER: 0x8d40,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  NO_ERROR: 0,
  MAX_TEXTURE_SIZE: 0x0d33,
} as const;
const TEXEL_BYTES: Record<number, number> = {
  [GL.RGBA8UI]: 4,
  [GL.RGBA16UI]: 8,
  [GL.RGBA8]: 4,
  [GL.R8UI]: 1,
  [GL.R32UI]: 4,
  [GL.R32I]: 4,
  [GL.RG32I]: 8,
  [GL.RGBA32I]: 16,
};

function installRecordingGl(twoD: object | null = null) {
  const live = new Map<object, number>();
  let bound: object | null = null;
  let current = 0;
  let highWater = 0;
  let created = 0;
  const base: Record<string, unknown> = {
    ...GL,
    isContextLost: () => false,
    getParameter: (name: number) => (name === GL.MAX_TEXTURE_SIZE ? 16384 : 0),
    createVertexArray: () => ({ kind: 'vao' }),
    createShader: () => ({ kind: 'shader' }),
    createProgram: () => ({ kind: 'program' }),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: () => ({ kind: 'uniform' }),
    createFramebuffer: () => ({ kind: 'framebuffer' }),
    checkFramebufferStatus: () => GL.FRAMEBUFFER_COMPLETE,
    getError: () => GL.NO_ERROR,
    createTexture: () => {
      created += 1;
      return { kind: 'texture', id: created };
    },
    bindTexture: (_target: number, texture: object | null) => {
      bound = texture;
    },
    texImage2D: (_t: number, _l: number, internalFormat: number, width: number, height: number) => {
      const texel = TEXEL_BYTES[internalFormat];
      if (texel === undefined) throw new Error(`the recorder does not know format 0x${internalFormat.toString(16)}`);
      if (!bound) throw new Error('texImage2D with no texture bound');
      current -= live.get(bound) ?? 0;
      live.set(bound, width * height * texel);
      current += width * height * texel;
      highWater = Math.max(highWater, current);
    },
    deleteTexture: (texture: object) => {
      current -= live.get(texture) ?? 0;
      live.delete(texture);
    },
  };
  const gl = new Proxy(base, { get: (target, key) => (key in target ? target[key as string] : () => undefined) });
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext(kind: string) {
        return kind === 'webgl2' ? gl : twoD;
      }
    }
  );
  resetWebGL2FilterRunnerForTests();
  const runner = getWebGL2FilterRunner()!;
  return {
    runner,
    reset: () => {
      highWater = current;
    },
    highWater: () => highWater,
    liveBytes: () => current,
  };
}

/** Counts every Uint8ClampedArray allocated while `work` runs (its byteLength), by replacing the global. */
function recordClampedAllocations<T>(work: () => T): { result: T; bytes: number[] } {
  const Original = Uint8ClampedArray;
  const bytes: number[] = [];
  class Recording extends Original {
    constructor(...args: unknown[]) {
      super(...(args as [number]));
      bytes.push(this.byteLength);
    }
  }
  vi.stubGlobal('Uint8ClampedArray', Recording);
  try {
    return { result: work(), bytes };
  } finally {
    vi.stubGlobal('Uint8ClampedArray', Original);
  }
}

afterEach(() => {
  resetWebGL2FilterRunnerForTests();
  vi.unstubAllGlobals();
});

const ok = (plan: FilterPlanOutcome): FilterMemoryPlan => {
  if (!plan.ok) throw new Error(`refused: ${plan.reason} ${plan.detail}`);
  return plan;
};
const sum = (plan: FilterMemoryPlan, pick: (item: FilterMemoryPlan['items'][number]) => boolean) =>
  plan.items.filter(pick).reduce((total, item) => total + item.bytes, 0);

/** Every registry filter with a GPU form, with parameter sets that span its radius range. */
const GPU_FIXTURES: Record<string, readonly FilterParams[]> = {
  'adjustment.invert': [{}],
  'blur.gaussian': [{ radius: 0.1 }, { radius: 1 }, { radius: 2.5 }, { radius: 64 }],
  'sharpen.unsharp-mask': [
    { amount: 100, radius: 1, threshold: 0 },
    { amount: 500, radius: 64, threshold: 255 },
  ],
  'other.high-pass': [{ radius: 0.1 }, { radius: 13.7 }],
  'other.fringe-reduction': [
    { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 },
    { purpleAmount: 40, greenAmount: 70, fringeWidth: 3, reach: 8 },
  ],
};
const SIZES = [
  [1, 1],
  [7, 3],
  [3, 7],
  [64, 33],
  [5, 200],
] as const;

/** Independent oracle: ceil(3 sigma) half-width, 2h + 1 taps (gaussian.ts's documented kernel). */
const taps = (radius: number) => 2 * Math.ceil(3 * radius) + 1;

describe('planFilterPeak against the real runner on a recording GL', () => {
  it('covers exactly the registry entries that have a GPU form', () => {
    const gpuTypes = registeredFilterTypes().filter((type) => {
      const definition = getFilterDefinition(type);
      return definition.algorithms[definition.algo]?.gpu !== undefined;
    });
    expect(Object.keys(GPU_FIXTURES).sort()).toEqual([...gpuTypes].sort());
  });

  for (const [type, paramSets] of Object.entries(GPU_FIXTURES)) {
    for (const params of paramSets) {
      for (const [width, height] of SIZES) {
        it(`${type} ${JSON.stringify(params)} at ${width}x${height}: GPU high-water and Uint8ClampedArray bytes are the plan's`, () => {
          const recorder = installRecordingGl();
          const definition = getFilterDefinition(type as RegisteredFilterType);
          const gpu = definition.algorithms[definition.algo]!.gpu!;
          const data = new Uint8ClampedArray(width * height * 4).fill(77);
          recorder.reset();
          const { bytes } = recordClampedAllocations(() =>
            'fragmentShader' in gpu
              ? recorder.runner.runFragment(data, width, height, gpu.fragmentShader)
              : gpu.run(recorder.runner, { width, height, data }, params)
          );
          const plan = ok(planFilterPeak({ type, params, width, height, hasSelection: false, stackLength: 1 }));
          expect(recorder.highWater()).toBe(plan.gpuBytes);
          expect(recorder.liveBytes()).toBe(0); // everything deleted again
          const recordedRun = sum(
            plan,
            (item) => item.domain === 'cpu' && item.basis === 'recorded' && item.scope === 'run'
          );
          expect(bytes.reduce((a, b) => a + b, 0)).toBe(recordedRun);
        });
      }
    }
  }

  it.each([
    [1, false],
    [2, false],
    [3, true],
    [16, true],
  ])('the version-1 Invert stack of %i (selection %s) holds what the plan says', (count, hasSelection) => {
    const recorder = installRecordingGl();
    const [width, height] = [9, 4];
    const data = new Uint8ClampedArray(width * height * 4);
    const mask = hasSelection ? new Uint8Array(width * height).fill(128) : null;
    const stack = {
      version: 1 as const,
      filters: Array.from({ length: count }, (_, i) => ({
        id: `i${i}`,
        type: 'adjustment.invert' as const,
        enabled: true,
      })),
    };
    recorder.reset();
    const { bytes } = recordClampedAllocations(() => recorder.runner.run(data, width, height, stack, mask));
    const plan = ok(
      planFilterPeak({ type: 'adjustment.invert', version: 1, width, height, hasSelection, stackLength: count })
    );
    expect(recorder.highWater()).toBe(plan.gpuBytes);
    expect(bytes.reduce((a, b) => a + b, 0)).toBe(
      sum(plan, (item) => item.domain === 'cpu' && item.basis === 'recorded' && item.scope === 'run')
    );
  });
});

describe('planFilterPeak: exact hand-computed coefficients', () => {
  const N = 6000 * 4000;
  it('Gaussian at 24 MP holds 20N + 4 taps on the GPU (ADR 0005 counted 16N: it omitted the pack target)', () => {
    const plan = ok(
      planFilterPeak({
        type: 'blur.gaussian',
        params: { radius: 64 },
        width: 6000,
        height: 4000,
        hasSelection: false,
        stackLength: 1,
      })
    );
    expect(plan.gpuBytes).toBe(20 * N + 4 * taps(64));
    expect(plan.gpuBytes).toBe(480_001_540);
    expect(plan.gpuBytes - 16 * N).toBe(4 * N + 4 * 385); // the pack target and the weights
    // CPU: processor canvas + ImageData + browser staging 12N, then the run: readback 4N, weights upload 4 taps.
    expect(plan.cpuBytes).toBe(16 * N + 4 * taps(64));
    expect(plan.paths).toEqual(['gpu-gaussian']);
    expect(plan.requiresGpu).toBe(true);
  });

  it('Reduce Color Fringing (PEWORK-1039) takes the gpu-defringe path: 44N + 64 KiB of tables on the GPU at 25 MP', () => {
    expect(livePathOf('other.fringe-reduction')).toBe('gpu-defringe');
    const n = 5000 * 5000;
    const plan = ok(
      planFilterPeak({
        type: 'other.fringe-reduction',
        params: { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 },
        width: 5000,
        height: 5000,
        hasSelection: false,
        stackLength: 1,
      })
    );
    expect(plan.paths).toEqual(['gpu-defringe']);
    expect(plan.requiresGpu).toBe(true);
    // source 4 + Oklab RGBA32I 16 + two RG32I 8 + 8 + result 4 + pack 4 = 44 bytes a pixel, tables 1024 x 16 x 4.
    expect(plan.gpuBytes).toBe(44 * n + 65_536);
    expect(plan.gpuBytes).toBe(1_100_065_536);
    // CPU: processor canvas + ImageData + staging 12N, then the run: readback 4N and the 64 KiB table upload.
    expect(plan.cpuBytes).toBe(16 * n + 65_536);
  });

  it('Invert v2 holds 12N; with a selection the CPU adds the mask N and building it 9N', () => {
    const plan = ok(
      planFilterPeak({
        type: 'adjustment.invert',
        params: {},
        width: 100,
        height: 10,
        hasSelection: true,
        stackLength: 1,
      })
    );
    expect(plan.gpuBytes).toBe(12 * 1000);
    // processor 12N + mask N, then the largest of: building the mask (9N), the run (readback 4N) and the end (result
    // 4N + coverage 4N).
    expect(plan.cpuBytes).toBe(12 * 1000 + 1000 + 9 * 1000);
  });

  it('Unsharp Mask adds the combine output 4N to the Gaussian', () => {
    const plan = ok(
      planFilterPeak({
        type: 'sharpen.unsharp-mask',
        params: { amount: 100, radius: 1, threshold: 0 },
        width: 10,
        height: 10,
        hasSelection: false,
        stackLength: 1,
      })
    );
    expect(plan.gpuBytes).toBe(20 * 100 + 4 * 7);
    expect(plan.cpuBytes).toBe(12 * 100 + 4 * 100 + 4 * 100 + 4 * 7);
  });

  it('a stack of k GPU runs: GPU peak is one run, churn is k runs, CPU is the largest run plus the result it reads', () => {
    const one = ok(
      planFilterPeak({
        type: 'blur.gaussian',
        params: { radius: 2 },
        width: 50,
        height: 20,
        hasSelection: false,
        stackLength: 1,
      })
    );
    const four = ok(
      planFilterPeak({
        type: 'blur.gaussian',
        params: { radius: 2 },
        width: 50,
        height: 20,
        hasSelection: false,
        stackLength: 4,
      })
    );
    expect(four.gpuBytes).toBe(one.gpuBytes);
    expect(four.gpuChurnBytes).toBe(4 * one.gpuBytes);
    expect(one.cpuBytes).toBe(12 * 1000 + 4 * 1000 + 4 * taps(2));
    expect(four.cpuBytes).toBe(12 * 1000 + 4 * 1000 + (4 * 1000 + 4 * taps(2)));
  });

  it('16 Gaussians at 4 MP are one carried result heavier than one, not 16 readbacks', () => {
    const plan = (stackLength: number) =>
      ok(
        planFilterPeak({
          type: 'blur.gaussian',
          params: { radius: 64 },
          width: 2048,
          height: 2048,
          hasSelection: false,
          stackLength,
        })
      );
    const N4 = 2048 * 2048;
    // processor 12N; run i >= 1: carried 4N + readback 4N + weights. Summing all 16 readbacks would be 76N.
    expect(plan(16).cpuBytes).toBe(12 * N4 + 8 * N4 + 4 * taps(64));
    expect(plan(16).cpuBytes - plan(1).cpuBytes).toBe(4 * N4);
  });

  it('refuses an entry whose algo is not the one the plan models', () => {
    const algorithms = FILTER_REGISTRY['blur.gaussian'].algorithms as Record<number, unknown>;
    algorithms[2] = algorithms[1];
    try {
      const stack = {
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'a', type: 'blur.gaussian', algo: 2, enabled: true, params: { radius: 1 } }],
      };
      expect(planFilterStackPeak({ stack, width: 4, height: 4, hasSelection: false })).toMatchObject({
        ok: false,
        reason: 'unplanned-algo',
      });
    } finally {
      delete algorithms[2];
    }
  });

  it('the version-1 stack pools at most two targets', () => {
    const plan = (k: number, hasSelection: boolean) =>
      ok(planFilterPeak({ type: 'adjustment.invert', version: 1, width: 10, height: 10, hasSelection, stackLength: k }))
        .gpuBytes;
    expect(plan(1, false)).toBe(4 * 100 + 4 * 100 + 4 * 100);
    expect(plan(2, false)).toBe(4 * 100 + 8 * 100 + 4 * 100);
    expect(plan(16, true)).toBe(4 * 100 + 100 + 8 * 100 + 4 * 100);
  });

  it('a sliced studio filter needs no GPU and counts the dialog commit', () => {
    const plan = ok(
      planFilterPeak({
        type: 'noise.median',
        params: { radius: 3 },
        width: 100,
        height: 100,
        hasSelection: false,
        stackLength: 1,
      })
    );
    expect(plan.requiresGpu).toBe(false);
    expect(plan.gpuBytes).toBe(0);
    const N10k = 10_000;
    // read canvas, banded raster, job output 12N, processor canvas, ImageData and staging 12N, the kernel scratch and
    // one byte for each unit of the job.
    const scratch = plan.items.find((item) => item.label.includes('scratch'))!.bytes;
    expect(scratch).toBe(4 * 256 * 4 + 7 * 4);
    const units = plan.items.find((item) => item.label.includes('unit tracking'))!.bytes;
    expect(plan.cpuBytes).toBe(24 * N10k + scratch + units);
  });

  it('every registered filter gets a path or a typed no-live-path refusal', () => {
    for (const type of registeredFilterTypes()) {
      const definition = FILTER_REGISTRY[type];
      const params = Object.fromEntries(definition.params.map((schema) => [schema.key, schema.default]));
      const plan = planFilterPeak({ type, params, width: 4, height: 4, hasSelection: false, stackLength: 1 });
      if (livePathOf(type) === null) expect(plan).toMatchObject({ ok: false, reason: 'no-live-path' });
      else expect(plan.ok).toBe(true);
    }
    expect(livePathOf('blur.box')).toBeNull();
  });
});

describe('planFilterPeak: hostile input', () => {
  const good = {
    type: 'blur.gaussian',
    params: { radius: 1 },
    width: 4,
    height: 4,
    hasSelection: false,
    stackLength: 1,
  };
  it.each([
    ['not an object', 7, 'invalid-request'],
    ['unknown type', { ...good, type: 'blur.lens' }, 'unknown-filter'],
    ['zero width', { ...good, width: 0 }, 'invalid-request'],
    ['fractional height', { ...good, height: 2.5 }, 'invalid-request'],
    ['NaN radius', { ...good, params: { radius: Number.NaN } }, 'invalid-request'],
    ['radius off the grid', { ...good, params: { radius: 1.25 } }, 'invalid-request'],
    ['radius out of range', { ...good, params: { radius: 65 } }, 'invalid-request'],
    ['extra parameter', { ...good, params: { radius: 1, sigma: 2 } }, 'invalid-request'],
    ['stack of 17', { ...good, stackLength: 17 }, 'invalid-request'],
    ['stack of 0', { ...good, stackLength: 0 }, 'invalid-request'],
    ['selection not boolean', { ...good, hasSelection: 1 }, 'invalid-request'],
    ['bad version', { ...good, version: 3 }, 'invalid-request'],
    ['bytes overflow', { ...good, width: 2 ** 30, height: 2 ** 30 }, 'overflow'],
    [
      'studio filter in a stack',
      { type: 'noise.median', params: { radius: 1 }, width: 4, height: 4, hasSelection: false, stackLength: 2 },
      'no-live-path',
    ],
  ])('%s is a typed refusal', (_name, input, reason) => {
    expect(planFilterPeak(input)).toMatchObject({ ok: false, reason });
  });

  it('a getter, a throwing Proxy and a symbol key are refused without running them', () => {
    const getter = vi.fn(() => 4);
    const withGetter = { ...good };
    Object.defineProperty(withGetter, 'width', { get: getter, enumerable: true });
    expect(planFilterPeak(withGetter)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(getter).not.toHaveBeenCalled();
    const proxy = new Proxy(good, {
      getOwnPropertyDescriptor: () => {
        throw new Error('trap');
      },
    });
    expect(planFilterPeak(proxy)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(planFilterPeak({ ...good, params: { radius: 1, [Symbol('x')]: 1 } })).toMatchObject({ ok: false });
  });

  it('reads the caller once: a later mutation does not change the frozen plan', () => {
    const params = { radius: 2 };
    const input = { ...good, params };
    const plan = ok(planFilterPeak(input));
    params.radius = 64;
    expect(plan.request.params.radius).toBe(2);
    expect(Object.isFrozen(plan) && Object.isFrozen(plan.items) && Object.isFrozen(plan.request.params)).toBe(true);
    expect(isFilterMemoryPlan(plan)).toBe(true);
    expect(isFilterMemoryPlan({ ...plan })).toBe(false);
  });
});

describe('planFilterStackPeak', () => {
  it('a mixed v2 stack: GPU peak is the largest run, CPU the largest run with what it reads', () => {
    const stack = {
      version: 2,
      edge: 'clamp',
      filters: [
        { id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} },
        { id: 'b', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 1 } },
        { id: 'c', type: 'other.high-pass', algo: 1, enabled: false, params: { radius: 1 } },
      ],
    };
    const plan = ok(planFilterStackPeak({ stack, width: 10, height: 10, hasSelection: false }));
    expect(plan.paths).toEqual(['gpu-fragment', 'gpu-gaussian']);
    expect(plan.gpuBytes).toBe(20 * 100 + 4 * 7);
    expect(plan.gpuChurnBytes).toBe(12 * 100 + 20 * 100 + 4 * 7);
    // processor 12N; the Gaussian (run 2) reads Invert's 4N result and allocates its readback 4N + weights.
    expect(plan.cpuBytes).toBe(12 * 100 + 4 * 100 + 4 * 100 + 4 * 7);
    expect(Object.isFrozen(plan.stack) && Object.isFrozen((plan.stack as { filters: object }).filters)).toBe(true);
  });

  it('an empty stack holds only the processor canvas; a malformed one is refused', () => {
    expect(
      ok(
        planFilterStackPeak({
          stack: { version: 2, edge: 'clamp', filters: [] },
          width: 3,
          height: 3,
          hasSelection: true,
        })
      ).cpuBytes
    ).toBe(36);
    expect(planFilterStackPeak({ stack: { version: 9 }, width: 3, height: 3, hasSelection: false })).toMatchObject({
      ok: false,
      reason: 'invalid-request',
    });
    expect(planFilterStackPeak(null)).toMatchObject({ ok: false, reason: 'invalid-request' });
  });
});

/** A 2D context that reads back every other pixel as covered, so a feather finds both sides of an edge. */
const HALF_COVERED_2D = new Proxy(
  {
    getImageData: (_x: number, _y: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let alpha = 3; alpha < data.length; alpha += 8) data[alpha] = 255;
      return { data, width, height };
    },
  } as Record<string, unknown>,
  { get: (target, key) => (key in target ? target[key as string] : () => undefined), set: () => true }
);

/** The bytes of every NEW `Uint8Array` and `Float32Array` made while `work` runs; a view of a buffer is not one. */
function recordMaskArrays(work: () => void): { coverage: number[]; planes: number[] } {
  const coverage: number[] = [];
  const planes: number[] = [];
  const recording = (Original: Uint8ArrayConstructor | Float32ArrayConstructor, bytes: number[]) =>
    class extends (Original as Uint8ArrayConstructor) {
      constructor(...args: unknown[]) {
        super(...(args as [number]));
        if (typeof args[0] === 'number' || Array.isArray(args[0]) || ArrayBuffer.isView(args[0]))
          bytes.push(this.byteLength);
      }
    };
  const originals = { Uint8Array, Float32Array };
  vi.stubGlobal('Uint8Array', recording(originals.Uint8Array, coverage));
  vi.stubGlobal('Float32Array', recording(originals.Float32Array, planes));
  try {
    work();
    return { coverage, planes };
  } finally {
    vi.stubGlobal('Uint8Array', originals.Uint8Array);
    vi.stubGlobal('Float32Array', originals.Float32Array);
  }
}

// PEWORK-2114: the selection terms are what the real processor's feather allocates, not a figure read once from the code.
describe('planFilterPeak against the arrays a feathered filter run allocates', () => {
  const [width, height] = [24, 16];
  const N = width * height;
  /** Not a whole-pixel rectangle, so version 2 builds the mask of the whole raster. */
  const triangle = [
    { x: 1, y: 1 },
    { x: 20, y: 2 },
    { x: 3, y: 14 },
  ];
  const rectangle = [
    { x: 6, y: 5 },
    { x: 12, y: 5 },
    { x: 12, y: 9 },
    { x: 6, y: 9 },
  ];

  function run(version: 1 | 2, points: readonly { x: number; y: number }[]) {
    installRecordingGl(HALF_COVERED_2D);
    const stack =
      version === 1
        ? { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] }
        : {
            version: 2,
            edge: 'clamp',
            filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
          };
    const recorded = recordMaskArrays(() => {
      filter({ bitmap: {} as ImageBitmap, size: { width, height } } as never)({
        toolName: 'filter',
        stack,
        selection: { points, featherRadius: 2, antiAlias: true },
      } as never);
    });
    const plan = ok(planFilterStackPeak({ stack, width, height, hasSelection: true }));
    return { ...recorded, plan };
  }
  const item = (plan: FilterMemoryPlan, label: string) => plan.items.find((entry) => entry.label === label)!.bytes;
  const total = (bytes: readonly number[]) => bytes.reduce((a, b) => a + b, 0);

  it.each([1, 2] as const)('of the whole raster: exactly the mask items (version %i)', (version) => {
    const { coverage, planes, plan } = run(version, triangle);
    expect(coverage).toEqual([item(plan, 'selection rasterized coverage')]);
    expect(planes).toEqual([4 * N, 4 * N]);
    expect(total(planes)).toBe(item(plan, 'selection feather distance planes'));
    expect(total(coverage) + total(planes)).toBe(sum(plan, (entry) => entry.scope === 'mask'));
  });

  it('of a region: the same three arrays over fewer pixels, within the mask items', () => {
    const { coverage, planes, plan } = run(2, rectangle);
    // The rectangle and its 2 px halo.
    const region = (6 + 4) * (4 + 4);
    expect(coverage).toEqual([region]);
    expect(planes).toEqual([4 * region, 4 * region]);
    expect(total(coverage) + total(planes)).toBeLessThan(sum(plan, (entry) => entry.scope === 'mask'));
  });
});

// PEWORK-2114: a packed selection is read through its decoded bytes, which are sized by the MASK, not by the layer, and
// stay cached for the whole call. A 2048 x 2048 mask on a 512 x 512 layer holds two bytes a layer pixel of them.
describe('planFilterPeak with a packed raster selection', () => {
  const [side, maskSide] = [512, 2048];
  const N = side * side;
  const stack = {
    version: 2,
    edge: 'clamp',
    filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
  };
  const halfSelected = Uint8Array.from({ length: maskSide * maskSide }, (_, index) => index & 1);
  const rasterMask = encodeRasterSelectionMask(halfSelected, maskSide, maskSide, {
    x: 0,
    y: 0,
    width: maskSide,
    height: maskSide,
  })!;

  it('reserves no less than the real filter processor holds, decoded mask bytes included', () => {
    installRecordingGl(HALF_COVERED_2D);
    // Decoded before recording, so the count does not depend on how the engine converts Base64.
    expect(readRasterSelectionMask(rasterMask)).not.toBeNull();
    const packed = decodedMaskCacheHoldings().find(
      (held): held is Uint8Array => held instanceof Uint8Array && held.length === (maskSide * maskSide) / 8
    )!;
    const { coverage, planes } = recordMaskArrays(() => {
      filter({ bitmap: {} as ImageBitmap, size: { width: side, height: side } } as never)({
        toolName: 'filter',
        stack,
        selection: { points: [], rasterMask: { ...rasterMask, x: 0, y: 0 }, featherRadius: 2, antiAlias: true },
      } as never);
    });
    expect(coverage).toEqual([N]);
    expect(planes).toEqual([4 * N, 4 * N]);
    // Canvas, ImageData and browser staging, then every array the mask holds at once.
    const held = 12 * N + N + 8 * N + packed.byteLength;
    expect(held).toBe(6_029_312);

    const plan = ok(planFilterStackPeak({ stack, width: side, height: side, hasSelection: true, rasterMask }));
    expect(plan.cpuBytes).toBeGreaterThanOrEqual(held);
    expect(item(plan, 'selection packed mask bytes')).toBe(packed.byteLength);
  });

  const request = {
    type: 'sharpen.unsharp-mask',
    params: { amount: 100, radius: 1, threshold: 0 },
    width: 10,
    height: 10,
    hasSelection: true,
    stackLength: 2,
  };
  const item = (plan: FilterMemoryPlan, label: string) => plan.items.find((entry) => entry.label === label)?.bytes;

  it('adds the decoded bytes to every phase, a run that outweighs the mask phase included', () => {
    const vector = ok(planFilterPeak(request));
    const raster = ok(planFilterPeak({ ...request, rasterMask: { width: 41, height: 3 } }));
    // Run 2 holds more than building the mask does, and the bytes are cached while it runs.
    expect(raster.cpuBytes).toBe(vector.cpuBytes + 16);
    expect(raster.gpuBytes).toBe(vector.gpuBytes);
    expect(raster.request.rasterMask).toEqual({ width: 41, height: 3 });
    expect(Object.isFrozen(raster.request.rasterMask)).toBe(true);
    expect('rasterMask' in vector.request).toBe(false);
  });

  it('adds nothing without a selection, or with no entry to run', () => {
    const mask = { width: 41, height: 3 };
    expect(ok(planFilterPeak({ ...request, hasSelection: false, rasterMask: mask })).cpuBytes).toBe(
      ok(planFilterPeak({ ...request, hasSelection: false })).cpuBytes
    );
    const empty = { version: 2, edge: 'clamp', filters: [] };
    const plan = ok(planFilterStackPeak({ stack: empty, width: 10, height: 10, hasSelection: true, rasterMask: mask }));
    expect(plan.cpuBytes).toBe(400);
  });

  it.each([null, 7, {}, { width: 0, height: 1 }, { width: 1, height: 1.5 }])('refuses %j as a mask', (bad) => {
    const refused = { ok: false, reason: 'invalid-request' };
    expect(planFilterPeak({ ...request, rasterMask: bad })).toMatchObject(refused);
    expect(
      planFilterStackPeak({
        stack: { version: 2, edge: 'clamp', filters: [] },
        width: 10,
        height: 10,
        hasSelection: true,
        rasterMask: bad,
      })
    ).toMatchObject(refused);
  });
});
