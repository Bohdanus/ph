import { afterEach, describe, expect, it, vi } from 'vitest';

import { getFilterDefinition, registeredFilterTypes, type FilterParams } from '../filter-registry';
import { planFilterPeak, planFilterStackPeak } from '../filter-memory-plan';
import { studioUnitSize, type StudioFilterSpec } from '../studio-bands';
import { getWebGL2FilterRunner, resetWebGL2FilterRunnerForTests } from '../webgl2-filter-runner';

/*
 * Review of PEWORK-1028 (filter-memory-plan.ts). Gaps the shipped suite leaves:
 *  1. the checked SUMS (sumOf, gpuChurnBytes, the final cpuBytes add) are never driven past 2^53 by a raster whose
 *     single terms are safe; only 2^30 x 2^30, which trips the first checkedMul;
 *  2. a version-1 stack with no enabled entry (the processor returns the canvas) is never planned;
 *  3. the sliced studio scratch figure (pad and mask) is only checked for `% 5`;
 *  4. isSide's isSafeInteger (2^53 is invalid-request, not overflow) and a v2 request without `params`;
 *  5. the recording GL ignores every allocating GL call it does not model, so a NEW allocation site (texStorage2D,
 *     a renderbuffer, a buffer) added to the runner would not move the high-water mark and not fail the pin.
 */

const invert = (width: number, height: number, stackLength = 1) =>
  planFilterPeak({ type: 'adjustment.invert', params: {}, width, height, hasSelection: false, stackLength });

describe('checked byte sums (not only checked products)', () => {
  it('2^24 x 2^24 Invert is representable and exact: 12N on the GPU, 16N on the CPU', () => {
    const N = 2 ** 48;
    expect(invert(2 ** 24, 2 ** 24)).toMatchObject({ ok: true, gpuBytes: 12 * N, cpuBytes: 16 * N });
  });

  it('every 4N term is safe but the processor sum 12N is not: overflow, never an imprecise number', () => {
    // N = 2^50: 4N = 2^52 is safe, 2 x 4N = 2^53 is not (sumOf over the processor items).
    expect(invert(2 ** 25, 2 ** 25)).toMatchObject({ ok: false, reason: 'overflow' });
  });

  it('the processor 12N and the largest run 4N are safe alone; their final sum 16N = 2^53 is not', () => {
    expect(invert(2 ** 24, 2 ** 25)).toMatchObject({ ok: false, reason: 'overflow' });
  });

  it('the churn sum of sixteen runs overflows although every single run is safe', () => {
    const side = 2 ** 23; // N = 2^46: one run 12N = 8.4e14, sixteen runs 1.35e16 > 2^53
    expect(invert(side, side, 1)).toMatchObject({ ok: true });
    expect(invert(side, side, 16)).toMatchObject({ ok: false, reason: 'overflow' });
  });
});

describe('a version-1 stack with nothing enabled', () => {
  it('plans only the processor canvas: no GPU run, no readback, whatever the selection', () => {
    const stack = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: false }] };
    for (const hasSelection of [false, true]) {
      expect(planFilterStackPeak({ stack, width: 10, height: 10, hasSelection })).toMatchObject({
        ok: true,
        requiresGpu: false,
        gpuBytes: 0,
        gpuChurnBytes: 0,
        cpuBytes: 400,
        paths: [],
      });
    }
  });
});

describe('the sliced studio scratch is the pad and mask of the job, 5 bytes a pixel', () => {
  const kinds = {
    'noise.median': 'median',
    'blur.surface': 'surface-blur',
    'noise.dust-and-scratches': 'dust-and-scratches',
  } as const;
  // padWidthMax = min(unitWidth, width) + 2 apron, padHeightMax likewise, apron = radius (studio-bands.ts 279-298).
  it.each([
    ['noise.median', { radius: 3 }, 100, 100],
    ['noise.median', { radius: 3 }, 10, 10],
    ['noise.median', { radius: 100 }, 5, 4000],
    ['blur.surface', { radius: 5, threshold: 30 }, 4000, 3000],
    ['noise.dust-and-scratches', { radius: 16, threshold: 0 }, 7, 2000],
  ] as const)('%s %j at %i x %i', (type, params, width, height) => {
    const p = params as FilterParams;
    const spec = (
      type === 'noise.median'
        ? { kind: kinds[type], radius: p.radius }
        : { kind: kinds[type], radius: p.radius, threshold: p.threshold }
    ) as StudioFilterSpec;
    const unit = studioUnitSize(spec, width, height);
    const expected =
      (Math.min(unit.unitWidth, width) + 2 * p.radius) * (Math.min(unit.unitHeight, height) + 2 * p.radius) * 5;
    const plan = planFilterPeak({ type, params, width, height, hasSelection: false, stackLength: 1 });
    if (!plan.ok) throw new Error(plan.detail);
    expect(plan.items.find((item) => item.label.includes('scratch'))!.bytes).toBe(expected);
  });

  it('a 10 x 10 Median r = 3 clamps the unit to the raster: (10 + 6)^2 x 5 = 1280 bytes', () => {
    const plan = planFilterPeak({
      type: 'noise.median',
      params: { radius: 3 },
      width: 10,
      height: 10,
      hasSelection: false,
      stackLength: 1,
    });
    if (!plan.ok) throw new Error(plan.detail);
    expect(plan.items.find((item) => item.label.includes('scratch'))!.bytes).toBe(1280);
  });
});

describe('request hygiene', () => {
  const good = { type: 'adjustment.invert', params: {}, width: 4, height: 4, hasSelection: false, stackLength: 1 };
  it.each([2 ** 53, Number.POSITIVE_INFINITY, Number.NaN, -1, 0, 1.5, '4'])(
    'a side of %s is invalid-request, never overflow',
    (side) => {
      expect(planFilterPeak({ ...good, width: side })).toMatchObject({ ok: false, reason: 'invalid-request' });
      expect(planFilterPeak({ ...good, height: side })).toMatchObject({ ok: false, reason: 'invalid-request' });
    }
  );

  it('a version-2 request with no params is invalid-request (only version 1 may omit them)', () => {
    const { params: _drop, ...without } = good;
    expect(planFilterPeak(without)).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(planFilterPeak({ ...without, version: 1 })).toMatchObject({ ok: true });
  });
});

/*
 * Drift guard for the recording fake: any allocating GL entry point the real runner calls that the fake does not
 * MODEL is recorded here, and the run must call none. Without this a new `texStorage2D`, renderbuffer or buffer in
 * `webgl2-filter-runner.ts` is silently swallowed by the fake's catch-all, and the plan's exact pin keeps passing
 * while the real allocation grows.
 */
describe('the runner allocates only through createTexture + texImage2D', () => {
  const UNMODELLED = [
    'texStorage2D',
    'texStorage3D',
    'texImage3D',
    'copyTexImage2D',
    'compressedTexImage2D',
    'renderbufferStorage',
    'renderbufferStorageMultisample',
    'createRenderbuffer',
    'createBuffer',
    'bufferData',
    'createTransformFeedback',
    'generateMipmap',
  ];
  afterEach(() => {
    resetWebGL2FilterRunnerForTests();
    vi.unstubAllGlobals();
  });

  it('every registry GPU filter and the v1 stack call none of the unmodelled allocating functions', () => {
    const seen: string[] = [];
    const known = new Map<string, number>([
      ['RGBA8UI', 4],
      ['RGBA16UI', 8],
      ['RGBA8', 4],
      ['R8UI', 1],
      ['R32UI', 4],
      ['R32I', 4],
      ['RG32I', 8],
      ['RGBA32I', 16],
    ]);
    const enumValue = (name: string) => `GL_${name}`;
    const byEnum = new Map([...known].map(([name, bytes]) => [enumValue(name), bytes]));
    let bound: object | null = null;
    const live = new Map<object, number>();
    const base: Record<string, unknown> = {
      isContextLost: () => false,
      getParameter: () => 16384,
      createVertexArray: () => ({}),
      createShader: () => ({}),
      createProgram: () => ({}),
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getUniformLocation: () => ({}),
      createFramebuffer: () => ({}),
      checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
      FRAMEBUFFER_COMPLETE: 'FRAMEBUFFER_COMPLETE',
      NO_ERROR: 0,
      getError: () => 0,
      createTexture: () => ({}),
      bindTexture: (_t: unknown, texture: object | null) => {
        bound = texture;
      },
      texImage2D: (_t: unknown, _l: unknown, internalFormat: string, width: number, height: number) => {
        if (!byEnum.has(internalFormat)) throw new Error(`unmodelled texture format ${internalFormat}`);
        live.set(bound!, width * height * byEnum.get(internalFormat)!);
      },
      deleteTexture: (texture: object) => live.delete(texture),
    };
    for (const name of known.keys()) base[name] = enumValue(name);
    const gl = new Proxy(base, {
      get: (target, key) => {
        if (typeof key === 'string' && UNMODELLED.includes(key)) {
          return () => {
            seen.push(key);
          };
        }
        return key in target ? target[key as string] : () => undefined;
      },
    });
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext(kind: string) {
          return kind === 'webgl2' ? gl : null;
        }
      }
    );
    resetWebGL2FilterRunnerForTests();
    const runner = getWebGL2FilterRunner()!;
    const data = new Uint8ClampedArray(6 * 5 * 4);
    for (const type of registeredFilterTypes()) {
      const definition = getFilterDefinition(type);
      const gpu = definition.algorithms[definition.algo]?.gpu;
      if (!gpu) continue;
      const params = Object.fromEntries(definition.params.map((schema) => [schema.key, schema.default]));
      if ('fragmentShader' in gpu) runner.runFragment(data, 6, 5, gpu.fragmentShader);
      else gpu.run(runner, { width: 6, height: 5, data }, params);
    }
    runner.run(
      data,
      6,
      5,
      { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] },
      new Uint8Array(30)
    );
    expect(seen).toEqual([]);
  });
});
