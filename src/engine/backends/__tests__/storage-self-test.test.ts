import { describe, expect, it } from 'vitest';

import {
  compareSamples,
  decodeTexels,
  encodeTexels,
  expectedValues,
  floatToHalfExact,
  formatInfo,
  halfToFloat,
  readWriteTransform,
  runStorageSelfTest,
  SELF_TEST_FORMATS,
  shaderSource,
  SIDE,
  testValues,
  type SelfTestAccess,
  type SelfTestFormat,
  type SelfTestStage,
} from '../webgpu/storage-self-test';

describe('half precision codec', () => {
  it('decodes reference bit patterns', () => {
    expect(halfToFloat(0x3c00)).toBe(1);
    expect(halfToFloat(0xc000)).toBe(-2);
    expect(halfToFloat(0x7bff)).toBe(65504);
    expect(halfToFloat(0x0001)).toBe(2 ** -24);
    expect(halfToFloat(0x7c00)).toBe(Infinity);
    expect(halfToFloat(0x7e00)).toBeNaN();
    expect(Object.is(halfToFloat(0x8000), -0)).toBe(true);
  });

  it('every normal half value round-trips through floatToHalfExact', () => {
    for (let bits = 0; bits < 0x10000; bits++) {
      const exponent = (bits >> 10) & 0x1f;
      if (exponent === 0 || exponent === 31) continue;
      expect(floatToHalfExact(halfToFloat(bits))).toBe(bits);
    }
  });

  it('refuses values half cannot hold exactly', () => {
    expect(() => floatToHalfExact(0.1)).toThrow(/not exact/);
    expect(() => floatToHalfExact(1 + 2 ** -11)).toThrow(/not exact/);
    expect(() => floatToHalfExact(70000)).toThrow(/range/);
    expect(() => floatToHalfExact(2 ** -20)).toThrow(/range/);
  });
});

describe('self-test values', () => {
  it.each(SELF_TEST_FORMATS)('%s values and their read-write transform are exact in the format', (format) => {
    const { kind, channels } = formatInfo(format);
    const values = testValues(format);
    expect(values).toHaveLength(SIDE * SIDE * channels);
    for (const access of ['write-only', 'read-write'] as const) {
      const expected = expectedValues(format, access);
      // Encode then decode must give back the same samples: no value relies on rounding.
      expect(decodeTexels(format, encodeTexels(format, expected))).toEqual(expected);
      if (kind === 'unorm8') for (const v of expected) expect(Number.isInteger(v) && v >= 0 && v <= 255).toBe(true);
      if (kind === 'float' || kind === 'half') for (const v of expected) expect(Math.fround(v)).toBe(v);
    }
  });

  it('r32uint values: 2^24 + k, with the high bit added on odd texels; exactly the odd high-bit ones collapse in f32', () => {
    const values = testValues('r32uint');
    expect(values).toContain(16777216);
    // 16,777,217 itself is NOT a test value. Odd texels carry k odd, so their values are 0x81000001, 0x81000003, ...
    expect(values).not.toContain(16777217);
    expect(values).toContain(16777217 + 0x80000000);
    expect(values.slice(0, 4)).toEqual([0x01000000, 0x81000001, 0x01000002, 0x81000003]);
    // Everything below 2^31 is even, so an f32 holds it; the eight odd high-bit values need 32 significant bits.
    expect(values.filter((v) => v < 0x80000000).every((v) => v % 2 === 0)).toBe(true);
    expect(values.filter((v) => Math.fround(v) !== v)).toEqual(values.filter((v) => v >= 0x80000000));
    expect(values.filter((v) => v >= 0x80000000)).toHaveLength(8);
    expect(Math.fround(16777217)).toBe(16777216); // why an odd value above 2^24 matters at all
    expect(expectedValues('r32uint', 'read-write')[0]).toBe((values[0] ^ 0x80000000) >>> 0);
  });

  it('values are distinct within a texture, so a swapped texel is caught', () => {
    for (const format of SELF_TEST_FORMATS) {
      const values = testValues(format);
      const { channels } = formatInfo(format);
      const texels = new Set<string>();
      for (let t = 0; t < SIDE * SIDE; t++) texels.add(values.slice(t * channels, (t + 1) * channels).join(','));
      expect(texels.size, format).toBeGreaterThan(SIDE * SIDE - 2);
    }
  });
});

describe('comparison and shaders', () => {
  it('compareSamples is exact, including -0 and NaN', () => {
    expect(compareSamples([1, 2], [1, 2])).toEqual({ status: 'pass' });
    expect(compareSamples([1, 2], [1, 2.0001])).toEqual({
      status: 'mismatch',
      firstIndex: 1,
      expected: 2,
      actual: 2.0001,
    });
    expect(compareSamples([0], [-0]).status).toBe('mismatch');
    expect(compareSamples([Number.NaN], [Number.NaN]).status).toBe('pass');
  });

  it('shaders name the format and access they test', () => {
    expect(shaderSource('r16float', 'read-write')).toContain('texture_storage_2d<r16float, read_write>');
    expect(shaderSource('r32uint', 'write-only')).toContain('array<u32>');
    expect(shaderSource('r32uint', 'read-write')).toContain('v ^ vec4u(0x80000000u)');
    expect(shaderSource('rgba8unorm', 'write-only')).toContain('/ 255.0');
    expect(shaderSource('rg16float', 'write-only')).toContain('src[base + 1u], 0.0, 0.0');
  });

  // The CPU expectation and the WGSL below describe ONE formula per kind. Each side is pinned to the same literal
  // numbers, so changing only one of them (the shader the GPU runs, or the values it is compared with) fails here
  // and not only on a machine with a WebGPU adapter.
  it.each([
    [
      'float',
      'r32float',
      'v * 2.0 + vec4f(0.5)',
      [
        [-2, -3.5],
        [0, 0.5],
        [0.125, 0.75],
        [1.5, 3.5],
      ],
    ],
    [
      'unorm8',
      'r8unorm',
      'vec4f(1.0) - v',
      [
        [0, 255],
        [11, 244],
        [128, 127],
        [255, 0],
      ],
    ],
    [
      'uint',
      'r32uint',
      'v ^ vec4u(0x80000000u)',
      [
        [0, 0x80000000],
        [0x81000001, 0x01000001],
        [0x80000000, 0],
      ],
    ],
  ] as const)(
    'the read-write transform of %s: the WGSL text and the CPU values are one formula',
    (kind, format, wgsl, pairs) => {
      expect(shaderSource(format, 'read-write')).toContain(`textureStore(tex, p, ${wgsl});`);
      for (const [sample, expected] of pairs)
        expect(readWriteTransform(kind, sample), `${kind} ${sample}`).toBe(expected);
    }
  );

  it('half and float formats share the float transform; only uint and unorm8 differ', () => {
    for (const format of ['rgba16float', 'rgba32float', 'r16float', 'rg16float'] as const) {
      expect(shaderSource(format, 'read-write')).toContain('textureStore(tex, p, v * 2.0 + vec4f(0.5));');
    }
    expect(shaderSource('rgba8unorm', 'read-write')).toContain('textureStore(tex, p, vec4f(1.0) - v);');
  });

  it.each([
    ['rgba32float', 'vec4f(src[base + 0u], src[base + 1u], src[base + 2u], src[base + 3u])', 'array<f32>'],
    ['r32float', 'vec4f(src[base + 0u], 0.0, 0.0, 0.0)', 'array<f32>'],
    ['rg16float', 'vec4f(src[base + 0u], src[base + 1u], 0.0, 0.0)', 'array<f32>'],
    ['r8unorm', 'vec4f(src[base + 0u] / 255.0, 0.0, 0.0, 0.0)', 'array<f32>'],
    [
      'rgba8unorm',
      'vec4f(src[base + 0u] / 255.0, src[base + 1u] / 255.0, src[base + 2u] / 255.0, src[base + 3u] / 255.0)',
      'array<f32>',
    ],
    ['r32uint', 'vec4u(src[base + 0u], 0u, 0u, 0u)', 'array<u32>'],
  ] as const)(
    'the write-only %s shader stores exactly %s, padding unused channels in the right type',
    (format, store, elements) => {
      const source = shaderSource(format, 'write-only');
      expect(source).toContain(`textureStore(dst, vec2i(id.xy), ${store});`);
      expect(source).toContain(`var<storage, read> src: ${elements};`);
      expect(source).toContain(`let base = (id.y * ${SIDE}u + id.x) * ${formatInfo(format).channels}u;`);
    }
  );
});

// ---------------------------------------------------------------------------------------------------------------
// runStorageSelfTest against a fake device. No GPU: the fake is a "perfect" one (it hands back exactly the bytes the
// CPU expects) that fails or corrupts only where a test says so, so what is under test is the stage labelling, the
// error scopes, the cleanup and the two-device flow, not WebGPU.

type Fault = 'throw' | 'validation' | 'internal' | 'reject';
type FaultPlan = (
  stage: SelfTestStage,
  format: SelfTestFormat,
  access: SelfTestAccess
) => Fault | 'compile-error' | 'compile-warning' | undefined;

function fakeDevice(options: {
  fault?: FaultPlan;
  corrupt?: (format: SelfTestFormat, access: SelfTestAccess, bytes: Uint8Array) => void;
  features?: Iterable<string>;
  createBufferThrows?: boolean;
  destroyed: string[];
  uploads: string[];
}) {
  const scopes: { filter: string; error: { message: string } | null }[] = [];
  const current = { format: 'r32float' as SelfTestFormat, access: 'write-only' as SelfTestAccess };
  let cases = 0;
  const report = (fault: ReturnType<FaultPlan>, message: string) => {
    if (fault === 'validation' || fault === 'internal') {
      const scope = [...scopes].reverse().find((s) => s.filter === fault && !s.error);
      if (scope) scope.error = { message };
    }
  };
  const planFor = (stage: SelfTestStage) => options.fault?.(stage, current.format, current.access);
  const destroyable = (kind: string) => ({ destroy: () => void options.destroyed.push(kind) });
  return {
    features: new Set(options.features ?? []),
    destroy: () => void options.destroyed.push('device'),
    pushErrorScope: (filter: string) => void scopes.push({ filter, error: null }),
    popErrorScope: async () => scopes.pop()?.error ?? null,
    createTexture: (descriptor: { format: string; usage: number; size: number[] }) => {
      // STORAGE_BINDING | COPY_SRC | COPY_DST: bound as storage, read back by copy, pre-filled by writeTexture.
      expect(descriptor.usage).toBe(0x08 | 0x01 | 0x02);
      expect(descriptor.size).toEqual([SIDE, SIDE]);
      // Each case starts here, and the matrix runs write-only then read-write for every format.
      current.access = cases++ % 2 === 0 ? 'write-only' : 'read-write';
      current.format = descriptor.format as SelfTestFormat;
      const fault = planFor('texture');
      if (fault === 'throw') throw new Error('texture exploded');
      report(fault, `${descriptor.format} is not a storage format`);
      return { ...destroyable('texture'), createView: () => ({}) };
    },
    createShaderModule: ({ code }: { code: string }) => {
      // The access the runner chose and the access the shader text names must agree.
      expect(code.includes('read_write') ? 'read-write' : 'write-only').toBe(current.access);
      const plan = planFor('shader');
      return {
        getCompilationInfo: async () => ({
          messages:
            plan === 'compile-error'
              ? [
                  { type: 'warning', message: 'a warning first' },
                  { type: 'error', message: 'bad texel format' },
                ]
              : plan === 'compile-warning'
                ? [{ type: 'warning', message: 'only a warning' }]
                : [],
        }),
      };
    },
    createComputePipelineAsync: async () => {
      const fault = planFor('pipeline');
      if (fault === 'reject') throw new Error('pipeline rejected');
      report(fault, 'read_write storage is not allowed');
      return { getBindGroupLayout: () => ({}) };
    },
    createBuffer: ({ size, usage }: { size: number; usage: number }) => {
      if (options.createBufferThrows) throw new Error('out of memory');
      // The readback buffer is MAP_READ | COPY_DST with a 256-byte row per texel row; the source is STORAGE | COPY_DST.
      if (usage & 0x0001) {
        expect([usage, size]).toEqual([0x0001 | 0x0008, 256 * SIDE]);
      } else {
        expect(usage).toBe(0x0080 | 0x0008);
        expect(size).toBe(testValues(current.format).length * 4);
      }
      return {
        ...destroyable(usage & 0x0001 ? 'readback' : 'source'),
        mapAsync: async () => {
          if (planFor('readback') === 'reject') throw new Error('map failed');
        },
        getMappedRange: () => {
          const bytes = encodeTexels(current.format, expectedValues(current.format, current.access));
          options.corrupt?.(current.format, current.access, bytes);
          return bytes.buffer;
        },
        unmap: () => undefined,
      };
    },
    queue: {
      writeBuffer: () => void options.uploads.push(`buffer ${current.access}`),
      writeTexture: () => void options.uploads.push(`texture ${current.access}`),
      submit: () => {
        const fault = planFor('execute');
        if (fault === 'throw') throw new Error('submit failed');
        report(fault, 'dispatch refused');
      },
    },
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => undefined,
        setBindGroup: () => undefined,
        dispatchWorkgroups: () => undefined,
        end: () => undefined,
      }),
      copyTextureToBuffer: () => undefined,
      finish: () => ({}),
    }),
  };
}

function fakeGpu(opts: {
  adapterFeatures?: string[];
  noAdapter?: boolean;
  fault?: FaultPlan;
  corrupt?: Parameters<typeof fakeDevice>[0]['corrupt'];
  createBufferThrows?: boolean;
}) {
  const log = {
    adapterRequests: [] as unknown[],
    deviceRequests: [] as unknown[],
    destroyed: [] as string[],
    uploads: [] as string[],
  };
  const gpu = {
    requestAdapter: async (options: unknown) => {
      log.adapterRequests.push(options);
      if (opts.noAdapter) return null;
      return {
        features: new Set(opts.adapterFeatures ?? []),
        requestDevice: async (descriptor?: { requiredFeatures?: string[] }) => {
          log.deviceRequests.push(descriptor);
          return fakeDevice({
            fault: opts.fault,
            corrupt: opts.corrupt,
            createBufferThrows: opts.createBufferThrows,
            // A device lists its features in no promised order; reversed here so a missing sort is visible.
            features: [...(descriptor?.requiredFeatures ?? [])].reverse(),
            destroyed: log.destroyed,
            uploads: log.uploads,
          });
        },
      };
    },
  };
  return { gpu: gpu as unknown as GPU, log };
}

const TIER1 = 'texture-formats-tier1';
const TIER2 = 'texture-formats-tier2';

describe('runStorageSelfTest on a fake device: the flow', () => {
  it('a perfect device passes every format and access on the baseline and the tiered run', async () => {
    const { gpu, log } = fakeGpu({ adapterFeatures: [TIER2, TIER1, 'shader-f16'] });
    const report = await runStorageSelfTest(gpu);
    expect(report.version).toBe(1);
    for (const matrix of [report.baseline, report.withTiers!.matrix]) {
      for (const format of SELF_TEST_FORMATS) {
        expect(matrix[format], format).toEqual({ 'write-only': { status: 'pass' }, 'read-write': { status: 'pass' } });
      }
    }
    expect(report.withTiers!.features).toEqual([TIER1, TIER2]); // sorted, and no shader-f16
    // Write-only cases fill a storage buffer; read-write cases pre-fill the texture: never the other way round.
    expect(log.uploads).toHaveLength(2 * SELF_TEST_FORMATS.length * 2);
    expect(new Set(log.uploads)).toEqual(new Set(['buffer write-only', 'texture read-write']));
    // Every texture, buffer and device the run created was destroyed: 2 devices, and no leak per case.
    expect(log.destroyed.filter((d) => d === 'device')).toHaveLength(2);
    expect(log.destroyed.filter((d) => d === 'texture')).toHaveLength(2 * SELF_TEST_FORMATS.length * 2);
    expect(log.destroyed.filter((d) => d === 'readback')).toHaveLength(2 * SELF_TEST_FORMATS.length * 2);
  });

  it.each([
    ['both tiers', [TIER1, TIER2, 'shader-f16'], [TIER1, TIER2]],
    ['tier1 only', [TIER1, 'shader-f16'], [TIER1]],
    ['tier2 alone is requested as offered (the adapter, not this code, decides it cannot work)', [TIER2], [TIER2]],
  ])(
    'the baseline device asks for nothing and the tiered one asks for exactly the offered tiers: %s',
    async (_name, offered, expected) => {
      const { gpu, log } = fakeGpu({ adapterFeatures: offered });
      await runStorageSelfTest(gpu);
      expect(log.deviceRequests).toHaveLength(2);
      expect(log.deviceRequests[0]).toBeUndefined();
      expect(log.deviceRequests[1]).toEqual({ requiredFeatures: expected });
    }
  );

  it('an adapter that offers neither tier gets one device and withTiers null', async () => {
    const { gpu, log } = fakeGpu({ adapterFeatures: ['shader-f16'] });
    const report = await runStorageSelfTest(gpu);
    expect(report.version).toBe(1);
    expect(report.withTiers).toBeNull();
    expect(log.deviceRequests).toHaveLength(1);
    expect(log.destroyed.filter((d) => d === 'device')).toHaveLength(1);
    expect(log.adapterRequests).toHaveLength(2); // one adapter per device: an adapter creates only one
  });

  it('each run requests its adapter with the caller options, and no adapter is a throw, not a report', async () => {
    const { gpu, log } = fakeGpu({ adapterFeatures: [TIER1] });
    await runStorageSelfTest(gpu, { forceFallbackAdapter: true });
    expect(log.adapterRequests).toEqual([{ forceFallbackAdapter: true }, { forceFallbackAdapter: true }]);
    await expect(runStorageSelfTest(fakeGpu({ noAdapter: true }).gpu)).rejects.toThrow(/no adapter/);
  });

  it('a failure outside a case still destroys the device and the resources made so far', async () => {
    const { gpu, log } = fakeGpu({ createBufferThrows: true });
    await expect(runStorageSelfTest(gpu)).rejects.toThrow('out of memory');
    expect(log.destroyed.filter((d) => d === 'device')).toHaveLength(1);
    expect(log.destroyed).toContain('texture');
  });
});

describe('runStorageSelfTest on a fake device: each stage that refuses is named, and only that case fails', () => {
  const target = { format: 'r8unorm' as SelfTestFormat, access: 'read-write' as SelfTestAccess };
  const failing =
    (stage: SelfTestStage, fault: Fault | 'compile-error'): FaultPlan =>
    (at, format, access) =>
      at === stage && format === target.format && access === target.access ? fault : undefined;

  it.each([
    ['texture', 'throw', 'texture exploded'],
    ['texture', 'validation', 'r8unorm is not a storage format'],
    ['texture', 'internal', 'r8unorm is not a storage format'],
    ['shader', 'compile-error', 'bad texel format'],
    ['pipeline', 'reject', 'pipeline rejected'],
    ['pipeline', 'validation', 'read_write storage is not allowed'],
    ['execute', 'throw', 'submit failed'],
    ['execute', 'validation', 'dispatch refused'],
    ['readback', 'reject', 'map failed'],
  ] as const)('%s refused by %s: stage "%s" with the message', async (stage, fault, message) => {
    const { gpu, log } = fakeGpu({ fault: failing(stage, fault) });
    const { baseline } = await runStorageSelfTest(gpu);
    expect(baseline[target.format][target.access]).toEqual({ status: 'fail', stage, message });
    // Nothing else is affected, including the other access of the same format.
    for (const format of SELF_TEST_FORMATS) {
      for (const access of ['write-only', 'read-write'] as const) {
        if (format === target.format && access === target.access) continue;
        expect(baseline[format][access], `${format} ${access}`).toEqual({ status: 'pass' });
      }
    }
    // A refusal must not leak what the case created: the texture (once a valid one was returned) and the readback
    // buffer (once the pipeline existed).
    const cases = SELF_TEST_FORMATS.length * 2;
    const noTexture = stage === 'texture' ? 1 : 0;
    const noReadback = stage === 'texture' || stage === 'shader' || stage === 'pipeline' ? 1 : 0;
    expect(log.destroyed.filter((d) => d === 'texture')).toHaveLength(cases - noTexture);
    expect(log.destroyed.filter((d) => d === 'readback')).toHaveLength(cases - noReadback);
  });

  it('a compiler warning is not a failure, only an error message is', async () => {
    const { gpu } = fakeGpu({ fault: (stage) => (stage === 'shader' ? 'compile-warning' : undefined) });
    const { baseline } = await runStorageSelfTest(gpu);
    expect(baseline.r32float['write-only']).toEqual({ status: 'pass' });
  });

  it('wrong bytes are a mismatch naming the first wrong sample, not a refusal', async () => {
    const { gpu } = fakeGpu({
      corrupt: (format, access, bytes) => {
        if (format === 'r32float' && access === 'write-only')
          new DataView(bytes.buffer).setFloat32(256 + 4, 1.25, true);
      },
    });
    const { baseline } = await runStorageSelfTest(gpu);
    // Sample 5 is row 1, texel 1; the CPU expects the value of that texel.
    expect(baseline.r32float['write-only']).toEqual({
      status: 'mismatch',
      firstIndex: 5,
      expected: expectedValues('r32float', 'write-only')[5],
      actual: 1.25,
    });
    expect(baseline.r32float['read-write']).toEqual({ status: 'pass' });
  });
});
