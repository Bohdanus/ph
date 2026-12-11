/**
 * rgba16float bit-fidelity probe (PEWORK-258, text_11 gate runnability).
 *
 * Pushes every one of the 65,536 binary16 bit patterns, in each of four channels (262,144 values),
 * through each way the engine moves half data on the GPU, and counts the patterns that come back
 * changed. It measures; it does not pass or fail. The result is data about the adapter: on the
 * SwiftShader software adapter the planner found that a compute `textureStore` into rgba16float
 * changes 1,032 non-NaN patterns and turns infinities into NaN, while the copy paths are exact
 * (King document 32, item 9). A test that compares GPU-written half values with a CPU reference
 * bit for bit is only meaningful on an adapter whose `compute-store` row is clean.
 *
 * Paths:
 *  - `copy-buffer`: `writeTexture` then `copyTextureToBuffer`. No shader.
 *  - `copy-texture`: `writeTexture`, `copyTextureToTexture`, then read back.
 *  - `compute-load`: a shader `textureLoad`s each texel and writes the f32 bits to a buffer;
 *    compared with the exact widening of each half pattern (NaN payloads kept).
 *  - `compute-store`: a shader reads exact f32 values (the widened patterns) from a buffer and
 *    `textureStore`s them; read back as half bits. Every input is exactly representable, so any
 *    change is the store's.
 *  - `compute-load-store`: `textureLoad` then `textureStore`, the combination the planner ran.
 *  - `compute-store-uniform`: as `compute-store`, but every texel holds ONE pattern in all four
 *    channels. In the other paths a texel mixes four different patterns, so a finite value can
 *    share a vec4 with an infinity or a NaN; this path tells a per-value change from one caused by
 *    another lane of the same store.
 */

export const PROBE_SIDE = 256;
export const PROBE_CHANNELS = 4;
/** 65,536 texels, each channel holds every half pattern once. */
export const PROBE_TEXELS = PROBE_SIDE * PROBE_SIDE;
const ROW_BYTES = PROBE_SIDE * PROBE_CHANNELS * 2; // 2048, a multiple of 256 as copies require

export const PROBE_PATHS = [
  'copy-buffer',
  'copy-texture',
  'compute-load',
  'compute-store',
  'compute-load-store',
  'compute-store-uniform',
] as const;
export type ProbePath = (typeof PROBE_PATHS)[number];

/** What kind of half value a pattern is; mismatches are counted per class. */
export type HalfClass = 'zero' | 'subnormal' | 'normal' | 'infinity' | 'nan';
export const HALF_CLASSES: readonly HalfClass[] = ['zero', 'subnormal', 'normal', 'infinity', 'nan'];

export type PathResult = {
  path: ProbePath;
  values: number;
  mismatches: number;
  /** Mismatches whose input was not NaN: these change a real value. */
  nonNaNMismatches: number;
  byClass: Record<HalfClass, number>;
  /** Up to two non-NaN mismatches per class, distinct inputs, as `input: expected -> actual` in hex. */
  samples: string[];
};

export type ProbeReport = {
  version: 1;
  adapter: AdapterSummary;
  paths: PathResult[];
};

export type AdapterSummary = {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
  isFallbackAdapter: boolean | null;
  /** `software` when the adapter says it is a fallback or names a known CPU rasterizer. */
  kind: 'software' | 'hardware';
};

/** The half pattern stored in channel `channel` of texel `texel`: every channel holds every pattern. */
export function probePattern(texel: number, channel: number): number {
  return (texel + channel * 0x4000) & 0xffff;
}

export function classifyHalf(bits: number): HalfClass {
  const exponent = (bits >> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0x1f) return mantissa ? 'nan' : 'infinity';
  if (exponent === 0) return mantissa ? 'subnormal' : 'zero';
  return 'normal';
}

/**
 * The exact float32 bit pattern a half pattern widens to. NaN keeps its sign and payload (the
 * half mantissa in the top bits), which is what a lossless widening does.
 */
export function widenHalfBits(bits: number): number {
  const sign = (bits & 0x8000) << 16;
  const exponent = (bits >> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0x1f) return (sign | 0x7f800000 | (mantissa << 13)) >>> 0;
  if (exponent !== 0) return (sign | ((exponent - 15 + 127) << 23) | (mantissa << 13)) >>> 0;
  if (mantissa === 0) return sign >>> 0;
  // Subnormal half: normalize into a float32 normal.
  let e = -14;
  let m = mantissa;
  while ((m & 0x400) === 0) {
    m <<= 1;
    e -= 1;
  }
  return (sign | ((e + 127) << 23) | ((m & 0x3ff) << 13)) >>> 0;
}

/** The probe texture's bytes: `PROBE_TEXELS` texels of four little-endian half patterns. */
export function probeTextureBytes(): Uint16Array {
  const out = new Uint16Array(PROBE_TEXELS * PROBE_CHANNELS);
  for (let texel = 0; texel < PROBE_TEXELS; texel++) {
    for (let c = 0; c < PROBE_CHANNELS; c++) out[texel * PROBE_CHANNELS + c] = probePattern(texel, c);
  }
  return out;
}

/** The uniform path's texture: texel `t` holds pattern `t` in all four channels. */
export function uniformTextureBytes(): Uint16Array {
  const out = new Uint16Array(PROBE_TEXELS * PROBE_CHANNELS);
  for (let texel = 0; texel < PROBE_TEXELS; texel++)
    out.fill(texel, texel * PROBE_CHANNELS, (texel + 1) * PROBE_CHANNELS);
  return out;
}

/** The widened f32 bits of every probe value, in texture order. */
export function probeWidenedBits(halves: Uint16Array = probeTextureBytes()): Uint32Array {
  const out = new Uint32Array(halves.length);
  for (let i = 0; i < halves.length; i++) out[i] = widenHalfBits(halves[i]!);
  return out;
}

const SAMPLES_PER_CLASS = 2;

const hex = (value: number, digits: number) => `0x${value.toString(16).padStart(digits, '0')}`;

/**
 * Compares a path's output with what it should be. `expected` and `actual` are in texture order;
 * `inputs` are the half patterns that went in (for the class of each value). `width` is the hex
 * width of the compared values (4 for half bits, 8 for f32 bits).
 */
export function comparePath(
  path: ProbePath,
  inputs: Uint16Array,
  expected: ArrayLike<number>,
  actual: ArrayLike<number>,
  width: 4 | 8
): PathResult {
  if (expected.length !== inputs.length || actual.length !== inputs.length) {
    throw new Error(`${path}: expected ${inputs.length} values, got ${expected.length} and ${actual.length}`);
  }
  const byClass = Object.fromEntries(HALF_CLASSES.map((c) => [c, 0])) as Record<HalfClass, number>;
  const samples: string[] = [];
  const sampled: Partial<Record<HalfClass, Set<number>>> = {};
  let mismatches = 0;
  let nonNaNMismatches = 0;
  for (let i = 0; i < inputs.length; i++) {
    if (expected[i] === actual[i]) continue;
    const input = inputs[i]!;
    const cls = classifyHalf(input);
    mismatches += 1;
    byClass[cls] += 1;
    if (cls !== 'nan') {
      nonNaNMismatches += 1;
      const ofClass = (sampled[cls] ??= new Set());
      if (ofClass.size < SAMPLES_PER_CLASS && !ofClass.has(input)) {
        ofClass.add(input);
        samples.push(`${hex(input, 4)}: ${hex(expected[i]!, width)} -> ${hex(actual[i]!, width)}`);
      }
    }
  }
  return { path, values: inputs.length, mismatches, nonNaNMismatches, byClass, samples };
}

const SOFTWARE_NAMES = /swiftshader|llvmpipe|lavapipe|softpipe|warp|microsoft basic render|software/i;

/** Summarizes `info` and says whether it is a software adapter. */
export function summarizeAdapter(
  info: Partial<Pick<GPUAdapterInfo, 'vendor' | 'architecture' | 'device' | 'description'>> & {
    isFallbackAdapter?: boolean;
  },
  legacyIsFallback?: boolean
): AdapterSummary {
  const vendor = info.vendor ?? '';
  const architecture = info.architecture ?? '';
  const device = info.device ?? '';
  const description = info.description ?? '';
  const isFallbackAdapter = info.isFallbackAdapter ?? legacyIsFallback ?? null;
  const named = SOFTWARE_NAMES.test([vendor, architecture, device, description].join(' '));
  return {
    vendor,
    architecture,
    device,
    description,
    isFallbackAdapter,
    kind: isFallbackAdapter === true || named ? 'software' : 'hardware',
  };
}

const LOAD_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let v = textureLoad(src, vec2<i32>(id.xy), 0);
  let base = (id.y * ${PROBE_SIDE}u + id.x) * 4u;
  out[base] = bitcast<u32>(v.x);
  out[base + 1u] = bitcast<u32>(v.y);
  out[base + 2u] = bitcast<u32>(v.z);
  out[base + 3u] = bitcast<u32>(v.w);
}`;

const STORE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> values: array<u32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let base = (id.y * ${PROBE_SIDE}u + id.x) * 4u;
  let v = vec4<f32>(
    bitcast<f32>(values[base]),
    bitcast<f32>(values[base + 1u]),
    bitcast<f32>(values[base + 2u]),
    bitcast<f32>(values[base + 3u]));
  textureStore(dst, vec2<i32>(id.xy), v);
}`;

const LOAD_STORE_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  textureStore(dst, vec2<i32>(id.xy), textureLoad(src, vec2<i32>(id.xy), 0));
}`;

// WebGPU usage flags as numbers: the GPU* globals are absent where WebGPU is (as in storage-self-test.ts).
const TEXTURE_COPY_SRC = 0x01;
const TEXTURE_COPY_DST = 0x02;
const TEXTURE_BINDING = 0x04;
const TEXTURE_STORAGE = 0x08;
const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_SRC = 0x0004;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_STORAGE = 0x0080;
const MAP_READ = 0x0001;

const SIZE = { width: PROBE_SIDE, height: PROBE_SIDE };
const WORKGROUPS = PROBE_SIDE / 16;

async function readBuffer(device: GPUDevice, source: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
  const staging = device.createBuffer({ size: bytes, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(source, 0, staging, 0, bytes);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(MAP_READ);
  const copy = staging.getMappedRange().slice(0);
  staging.unmap();
  staging.destroy();
  return copy;
}

async function readHalfTexture(device: GPUDevice, texture: GPUTexture): Promise<Uint16Array> {
  const bytes = ROW_BYTES * PROBE_SIDE;
  const buffer = device.createBuffer({ size: bytes, usage: BUFFER_COPY_SRC | BUFFER_COPY_DST });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: ROW_BYTES }, SIZE);
  device.queue.submit([encoder.finish()]);
  const data = new Uint16Array(await readBuffer(device, buffer, bytes));
  buffer.destroy();
  return data;
}

function halfTexture(device: GPUDevice, usage: number): GPUTexture {
  return device.createTexture({ size: SIZE, format: 'rgba16float', usage });
}

function dispatch(device: GPUDevice, code: string, entries: GPUBindGroupEntry[]) {
  const pipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: device.createShaderModule({ code }), entryPoint: 'main' },
  });
  const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.dispatchWorkgroups(WORKGROUPS, WORKGROUPS);
  pass.end();
  device.queue.submit([encoder.finish()]);
}

/** Runs every path on `device` and returns one result per path. Destroys what it creates. */
export async function runF16FidelityProbe(device: GPUDevice, adapter: AdapterSummary): Promise<ProbeReport> {
  const inputs = probeTextureBytes();
  const widened = probeWidenedBits();
  const sampled = TEXTURE_BINDING | TEXTURE_COPY_DST | TEXTURE_COPY_SRC;
  const storage = TEXTURE_STORAGE | TEXTURE_COPY_SRC;
  const created: { destroy(): void }[] = [];
  const track = <T extends { destroy(): void }>(resource: T) => (created.push(resource), resource);

  device.pushErrorScope('validation');
  let scopeOpen = true;
  try {
    const source = track(halfTexture(device, sampled));
    device.queue.writeTexture({ texture: source }, inputs, { bytesPerRow: ROW_BYTES }, SIZE);
    const paths: PathResult[] = [];

    paths.push(comparePath('copy-buffer', inputs, inputs, await readHalfTexture(device, source), 4));

    const copied = track(halfTexture(device, sampled));
    const copyEncoder = device.createCommandEncoder();
    copyEncoder.copyTextureToTexture({ texture: source }, { texture: copied }, SIZE);
    device.queue.submit([copyEncoder.finish()]);
    paths.push(comparePath('copy-texture', inputs, inputs, await readHalfTexture(device, copied), 4));

    const loadBytes = widened.byteLength;
    const loadOut = track(device.createBuffer({ size: loadBytes, usage: BUFFER_STORAGE | BUFFER_COPY_SRC }));
    dispatch(device, LOAD_WGSL, [
      { binding: 0, resource: source.createView() },
      { binding: 1, resource: { buffer: loadOut } },
    ]);
    const loaded = new Uint32Array(await readBuffer(device, loadOut, loadBytes));
    paths.push(comparePath('compute-load', inputs, widened, loaded, 8));

    const storeIn = track(device.createBuffer({ size: loadBytes, usage: BUFFER_STORAGE | BUFFER_COPY_DST }));
    device.queue.writeBuffer(storeIn, 0, widened);
    const stored = track(halfTexture(device, storage));
    dispatch(device, STORE_WGSL, [
      { binding: 0, resource: { buffer: storeIn } },
      { binding: 1, resource: stored.createView() },
    ]);
    paths.push(comparePath('compute-store', inputs, inputs, await readHalfTexture(device, stored), 4));

    const roundTrip = track(halfTexture(device, storage));
    dispatch(device, LOAD_STORE_WGSL, [
      { binding: 0, resource: source.createView() },
      { binding: 1, resource: roundTrip.createView() },
    ]);
    paths.push(comparePath('compute-load-store', inputs, inputs, await readHalfTexture(device, roundTrip), 4));

    const uniform = uniformTextureBytes();
    const uniformIn = track(device.createBuffer({ size: loadBytes, usage: BUFFER_STORAGE | BUFFER_COPY_DST }));
    device.queue.writeBuffer(uniformIn, 0, probeWidenedBits(uniform));
    const uniformOut = track(halfTexture(device, storage));
    dispatch(device, STORE_WGSL, [
      { binding: 0, resource: { buffer: uniformIn } },
      { binding: 1, resource: uniformOut.createView() },
    ]);
    paths.push(comparePath('compute-store-uniform', uniform, uniform, await readHalfTexture(device, uniformOut), 4));

    scopeOpen = false;
    const error = await device.popErrorScope();
    if (error) throw new Error(`f16 fidelity probe: ${error.message}`);
    return { version: 1, adapter, paths };
  } finally {
    if (scopeOpen) await device.popErrorScope().catch(() => null);
    for (const resource of created) resource.destroy();
  }
}
