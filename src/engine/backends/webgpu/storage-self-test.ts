/**
 * Storage-texture self-test (PEWORK-212 step C).
 *
 * `capabilities.ts` only checks that a bind-group layout naming a storage format validates. That
 * is not proof the format works. This self-test goes all the way: for each format and access it
 * creates a 4×4 texture, runs a real compute pipeline, copies the texture back and compares every
 * sample with values computed on the CPU.
 *  - write-only: the shader copies known values from a storage buffer into the texture.
 *  - read-write: the texture is pre-filled with known values; the shader loads, transforms and
 *    stores in place.
 *
 * It runs twice: on a baseline device with no optional features (what every adapter must give)
 * and, when offered, on a device with the texture-format tiers enabled. A format that works only
 * with a tier must therefore show up as failing on the baseline run, so the caller takes the
 * fallback instead of silently losing a map.
 *
 * Test values are chosen to be exact in the format, so comparison is exact, never approximate:
 * floats are multiples of 1/8 in [-2, 2] (exact in half and single), UNORM8 values are compared
 * as integer codes, and r32uint values are 16,777,216 + k for texel k with the high bit (flags) set on
 * odd texels. 16,777,217 itself is not a value; the odd high-bit ones (0x81000001, 0x81000003, ...) need
 * 32 significant bits and so collapse in f32, which is what would expose a uint path routed through float.
 */

export const SELF_TEST_FORMATS = [
  'rgba8unorm',
  'rgba16float',
  'rgba32float',
  'r32float',
  'r32uint',
  'r16float',
  'rg16float',
  'r8unorm',
] as const;

export type SelfTestFormat = (typeof SELF_TEST_FORMATS)[number];

export type SelfTestAccess = 'write-only' | 'read-write';

type Kind = 'unorm8' | 'half' | 'float' | 'uint';

const FORMAT_INFO: Readonly<Record<SelfTestFormat, { kind: Kind; channels: number }>> = {
  rgba8unorm: { kind: 'unorm8', channels: 4 },
  rgba16float: { kind: 'half', channels: 4 },
  rgba32float: { kind: 'float', channels: 4 },
  r32float: { kind: 'float', channels: 1 },
  r32uint: { kind: 'uint', channels: 1 },
  r16float: { kind: 'half', channels: 1 },
  rg16float: { kind: 'half', channels: 2 },
  r8unorm: { kind: 'unorm8', channels: 1 },
};

export const SIDE = 4;
const TEXELS = SIDE * SIDE;
/** copyTextureToBuffer needs bytesPerRow to be a multiple of 256. */
const BYTES_PER_ROW = 256;

export function formatInfo(format: SelfTestFormat) {
  return FORMAT_INFO[format];
}

function bytesPerSample(kind: Kind): number {
  if (kind === 'unorm8') return 1;
  if (kind === 'half') return 2;
  return 4;
}

/** Decodes an IEEE 754 binary16 bit pattern. Exact for every pattern. */
export function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? Number.NaN : sign * Infinity;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/**
 * Encodes a number that binary16 holds EXACTLY (normal range only). Throws otherwise, so the test
 * can never be fed a value that would round and turn an exact comparison into a guess.
 */
export function floatToHalfExact(value: number): number {
  if (value === 0) return Object.is(value, -0) ? 0x8000 : 0;
  const sign = value < 0 ? 0x8000 : 0;
  const abs = Math.abs(value);
  const exponent = Math.floor(Math.log2(abs));
  if (exponent < -14 || exponent > 15) throw new RangeError(`${value} is outside the normal half range`);
  const mantissa = (abs / 2 ** exponent - 1) * 1024;
  if (!Number.isInteger(mantissa)) throw new RangeError(`${value} is not exact in half precision`);
  const bits = sign | ((exponent + 15) << 10) | mantissa;
  if (halfToFloat(bits) !== value) throw new RangeError(`${value} did not round-trip through half`);
  return bits;
}

/**
 * The values written for `format`: one array of `TEXELS * channels` samples, texel-major. UNORM8
 * samples are integer codes 0..255; uint samples are u32; float and half samples are numbers.
 */
export function testValues(format: SelfTestFormat): number[] {
  const { kind, channels } = FORMAT_INFO[format];
  const out: number[] = [];
  for (let texel = 0; texel < TEXELS; texel++) {
    for (let c = 0; c < channels; c++) {
      const k = texel * channels + c;
      if (kind === 'unorm8') out.push((k * 37 + 11) % 256);
      else if (kind === 'uint') out.push(((texel % 2 ? 0x80000000 : 0) + 16777216 + k) >>> 0);
      else out.push(((k % 33) - 16) / 8);
    }
  }
  return out;
}

/** What the read-write shader computes from each loaded sample. Must match `transformWgsl`. */
export function readWriteTransform(kind: Kind, sample: number): number {
  if (kind === 'unorm8') return 255 - sample;
  if (kind === 'uint') return (sample ^ 0x80000000) >>> 0;
  return sample * 2 + 0.5;
}

/** The values expected back from the texture after the test ran. */
export function expectedValues(format: SelfTestFormat, access: SelfTestAccess): number[] {
  const { kind } = FORMAT_INFO[format];
  const values = testValues(format);
  return access === 'write-only' ? values : values.map((v) => readWriteTransform(kind, v));
}

/** Packs samples into the texture's byte layout (tightly, for writeTexture with bytesPerRow 256). */
export function encodeTexels(format: SelfTestFormat, samples: number[]): Uint8Array {
  const { kind, channels } = FORMAT_INFO[format];
  const sampleBytes = bytesPerSample(kind);
  const bytes = new Uint8Array(BYTES_PER_ROW * SIDE);
  const view = new DataView(bytes.buffer);
  samples.forEach((v, i) => {
    const texel = Math.floor(i / channels);
    const offset =
      Math.floor(texel / SIDE) * BYTES_PER_ROW + ((texel % SIDE) * channels + (i % channels)) * sampleBytes;
    if (kind === 'unorm8') view.setUint8(offset, v);
    else if (kind === 'half') view.setUint16(offset, floatToHalfExact(v), true);
    else if (kind === 'uint') view.setUint32(offset, v, true);
    else view.setFloat32(offset, v, true);
  });
  return bytes;
}

/** Reads samples back out of a buffer laid out with bytesPerRow 256. */
export function decodeTexels(format: SelfTestFormat, bytes: Uint8Array): number[] {
  const { kind, channels } = FORMAT_INFO[format];
  const sampleBytes = bytesPerSample(kind);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let texel = 0; texel < TEXELS; texel++) {
    for (let c = 0; c < channels; c++) {
      const offset = Math.floor(texel / SIDE) * BYTES_PER_ROW + ((texel % SIDE) * channels + c) * sampleBytes;
      if (kind === 'unorm8') out.push(view.getUint8(offset));
      else if (kind === 'half') out.push(halfToFloat(view.getUint16(offset, true)));
      else if (kind === 'uint') out.push(view.getUint32(offset, true));
      else out.push(view.getFloat32(offset, true));
    }
  }
  return out;
}

function transformWgsl(kind: Kind): string {
  if (kind === 'unorm8') return 'vec4f(1.0) - v';
  if (kind === 'uint') return 'v ^ vec4u(0x80000000u)';
  return 'v * 2.0 + vec4f(0.5)';
}

/** The compute shader for one format and access. Exported so the tests can pin its text. */
export function shaderSource(format: SelfTestFormat, access: SelfTestAccess): string {
  const { kind, channels } = FORMAT_INFO[format];
  const scalar = kind === 'uint' ? 'u32' : 'f32';
  const vec = kind === 'uint' ? 'vec4u' : 'vec4f';
  if (access === 'write-only') {
    // UNORM8 inputs arrive as integer codes and are scaled here, so the stored code is exact.
    const scale = kind === 'unorm8' ? ' / 255.0' : '';
    const parts = [0, 1, 2, 3].map((c) =>
      c < channels ? `src[base + ${c}u]${scale}` : kind === 'uint' ? '0u' : '0.0'
    );
    return `@group(0) @binding(0) var dst: texture_storage_2d<${format}, write>;
@group(0) @binding(1) var<storage, read> src: array<${scalar}>;
@compute @workgroup_size(${SIDE}, ${SIDE})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let base = (id.y * ${SIDE}u + id.x) * ${channels}u;
  textureStore(dst, vec2i(id.xy), ${vec}(${parts.join(', ')}));
}
`;
  }
  return `@group(0) @binding(0) var tex: texture_storage_2d<${format}, read_write>;
@compute @workgroup_size(${SIDE}, ${SIDE})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let v = textureLoad(tex, p);
  textureStore(tex, p, ${transformWgsl(kind)});
}
`;
}

export type SelfTestStage = 'texture' | 'shader' | 'pipeline' | 'execute' | 'readback';

export type SelfTestCaseResult =
  | { status: 'pass' }
  /** The values came back different: the format "works" but loses data. */
  | { status: 'mismatch'; firstIndex: number; expected: number; actual: number }
  | { status: 'fail'; stage: SelfTestStage; message: string };

export type SelfTestMatrix = Record<SelfTestFormat, Record<SelfTestAccess, SelfTestCaseResult>>;

export type StorageSelfTestReport = {
  version: 1;
  baseline: SelfTestMatrix;
  /** Null when the adapter offers none of the texture-format tiers. */
  withTiers: { features: string[]; matrix: SelfTestMatrix } | null;
};

/** Compares exactly; returns the first difference. */
export function compareSamples(expected: number[], actual: number[]): SelfTestCaseResult {
  for (let i = 0; i < expected.length; i++) {
    if (!Object.is(expected[i], actual[i])) {
      return { status: 'mismatch', firstIndex: i, expected: expected[i], actual: actual[i] };
    }
  }
  return { status: 'pass' };
}

function message(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message);
  return String(error);
}

/** Runs `fn` inside validation and internal error scopes; returns the first error, if any. */
async function scoped<T>(device: GPUDevice, fn: () => T | Promise<T>): Promise<{ value?: T; error?: string }> {
  device.pushErrorScope('internal');
  device.pushErrorScope('validation');
  let value: T | undefined;
  let thrown: string | undefined;
  try {
    value = await fn();
  } catch (error) {
    thrown = message(error);
  }
  const validation = await device.popErrorScope();
  const internal = await device.popErrorScope();
  const error = thrown ?? (validation ? validation.message : undefined) ?? (internal ? internal.message : undefined);
  return error === undefined ? { value } : { error };
}

// WebGPU usage flags as numbers: the GPU* globals are absent where WebGPU is.
const TEXTURE_COPY_SRC = 0x01;
const TEXTURE_COPY_DST = 0x02;
const TEXTURE_STORAGE = 0x08;
const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_STORAGE = 0x0080;
const MAP_READ = 0x0001;

async function runCase(device: GPUDevice, format: SelfTestFormat, access: SelfTestAccess): Promise<SelfTestCaseResult> {
  const { kind } = FORMAT_INFO[format];
  const created: { destroy(): void }[] = [];
  try {
    const texture = await scoped(device, () =>
      device.createTexture({
        size: [SIDE, SIDE],
        format: format as GPUTextureFormat,
        usage: TEXTURE_STORAGE | TEXTURE_COPY_SRC | TEXTURE_COPY_DST,
      })
    );
    if (texture.error || !texture.value) return { status: 'fail', stage: 'texture', message: texture.error ?? 'none' };
    created.push(texture.value);

    const module = await scoped(device, async () => {
      const m = device.createShaderModule({ code: shaderSource(format, access) });
      const info = await m.getCompilationInfo();
      const firstError = info.messages.find((x) => x.type === 'error');
      if (firstError) throw new Error(firstError.message);
      return m;
    });
    if (module.error || !module.value) return { status: 'fail', stage: 'shader', message: module.error ?? 'none' };

    const pipeline = await scoped(device, () =>
      device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: module.value as GPUShaderModule, entryPoint: 'main' },
      })
    );
    if (pipeline.error || !pipeline.value)
      return { status: 'fail', stage: 'pipeline', message: pipeline.error ?? 'none' };

    const values = testValues(format);
    const readback = device.createBuffer({ size: BYTES_PER_ROW * SIDE, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
    created.push(readback);

    const executed = await scoped(device, () => {
      const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: (texture.value as GPUTexture).createView() }];
      if (access === 'write-only') {
        const src = device.createBuffer({ size: values.length * 4, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
        created.push(src);
        const data = kind === 'uint' ? new Uint32Array(values) : new Float32Array(values);
        device.queue.writeBuffer(src, 0, data);
        entries.push({ binding: 1, resource: { buffer: src } });
      } else {
        device.queue.writeTexture(
          { texture: texture.value as GPUTexture },
          encodeTexels(format, values),
          { bytesPerRow: BYTES_PER_ROW, rowsPerImage: SIDE },
          [SIDE, SIDE]
        );
      }
      const p = pipeline.value as GPUComputePipeline;
      const bindGroup = device.createBindGroup({ layout: p.getBindGroupLayout(0), entries });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(p);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: texture.value as GPUTexture },
        { buffer: readback, bytesPerRow: BYTES_PER_ROW, rowsPerImage: SIDE },
        [SIDE, SIDE]
      );
      device.queue.submit([encoder.finish()]);
    });
    if (executed.error) return { status: 'fail', stage: 'execute', message: executed.error };

    try {
      await readback.mapAsync(MAP_READ);
    } catch (error) {
      return { status: 'fail', stage: 'readback', message: message(error) };
    }
    const bytes = new Uint8Array(readback.getMappedRange().slice(0));
    readback.unmap();
    return compareSamples(expectedValues(format, access), decodeTexels(format, bytes));
  } finally {
    for (const r of created) r.destroy();
  }
}

async function runMatrix(device: GPUDevice): Promise<SelfTestMatrix> {
  const matrix = {} as SelfTestMatrix;
  for (const format of SELF_TEST_FORMATS) {
    matrix[format] = {
      'write-only': await runCase(device, format, 'write-only'),
      'read-write': await runCase(device, format, 'read-write'),
    };
  }
  return matrix;
}

const TIER_FEATURES = ['texture-formats-tier1', 'texture-formats-tier2'] as const;

/**
 * Runs the self-test: once on a device with no optional features, and once with the
 * texture-format tiers the adapter offers. WebGPU lets an adapter create only one device, so each
 * run requests its own adapter with the same `options`. Devices are destroyed afterwards. Throws
 * only if an adapter or device cannot be obtained at all.
 */
export async function runStorageSelfTest(
  gpu: GPU,
  options: GPURequestAdapterOptions = {}
): Promise<StorageSelfTestReport> {
  const adapterFor = async () => {
    const adapter = await gpu.requestAdapter(options);
    if (!adapter) throw new Error('no adapter for the storage self-test');
    return adapter;
  };
  const baselineDevice = await (await adapterFor()).requestDevice();
  let baseline: SelfTestMatrix;
  try {
    baseline = await runMatrix(baselineDevice);
  } finally {
    baselineDevice.destroy();
  }
  const tieredAdapter = await adapterFor();
  // tier2 depends on tier1, so only what is offered is requested.
  const offered = TIER_FEATURES.filter((f) => tieredAdapter.features.has(f));
  if (offered.length === 0) return { version: 1, baseline, withTiers: null };
  const tieredDevice = await tieredAdapter.requestDevice({ requiredFeatures: offered as unknown as GPUFeatureName[] });
  try {
    return {
      version: 1,
      baseline,
      withTiers: { features: [...tieredDevice.features].map(String).sort(), matrix: await runMatrix(tieredDevice) },
    };
  } finally {
    tieredDevice.destroy();
  }
}
