/**
 * The micro-ramp through an rgba16float texture, on a real adapter (PEWORK-213).
 *
 * Two routes into half precision, because they test different things:
 *  - COPY: the ramp's binary16 bit patterns (computed on the CPU) go in with `writeTexture` and come
 *    out with `copyTextureToBuffer`. No arithmetic touches them, so what comes back must be what
 *    went in.
 *  - STORE: the ramp's float32 values sit in a storage buffer and a compute shader `textureStore`s
 *    them into an rgba16float storage texture. The GPU does the float32 to binary16 conversion, so
 *    this is the route where a pipeline that stored 0.1 to 0.12 as half can lose steps.
 *
 * `shader-f16` is NOT needed and NOT used: an rgba16float storage texture takes `vec4<f32>` in WGSL.
 * The existing f16 probe found the software adapter exact for finite lanes (every lane here is
 * finite), so both routes are expected exact there; the tolerance the e2e applies is stated in
 * `e2e/gpu-verification-harness.spec.ts`.
 *
 * The runner creates its pipeline once and creates and destroys every texture and buffer on each
 * `run()`, which is what lets the leak auditor count 200 runs without 200 shader compilations.
 */
import { MICRO_RAMP_HEIGHT, MICRO_RAMP_WIDTH, microRampHalfRgba, microRampValues } from './chart-micro-ramp.ts';

// WebGPU usage flags as numbers: the GPU* constant objects are not declared in the type environment.
const TEXTURE_COPY_SRC = 0x01;
const TEXTURE_COPY_DST = 0x02;
const TEXTURE_STORAGE = 0x08;
const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_SRC = 0x0004;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_STORAGE = 0x0080;
const MAP_READ = 0x0001;

const TEXEL_BYTES = 8;
const ROW_BYTES = MICRO_RAMP_WIDTH * TEXEL_BYTES;
/** `copyTextureToBuffer` needs a `bytesPerRow` that is a multiple of 256. */
const PADDED_ROW_BYTES = Math.ceil(ROW_BYTES / 256) * 256;
const SIZE = { width: MICRO_RAMP_WIDTH, height: MICRO_RAMP_HEIGHT };

const STORE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> ramp: array<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= ${MICRO_RAMP_WIDTH}u || id.y >= ${MICRO_RAMP_HEIGHT}u) {
    return;
  }
  let v = ramp[id.x];
  textureStore(dst, vec2<i32>(id.xy), vec4<f32>(v, v, v, 1.0));
}`;

export type RampRoundTrip = {
  /** Row 0, red channel, as binary16 bits, after the copy route. */
  copyBits: Uint16Array;
  /** Row 0, red channel, as binary16 bits, after the compute-store route. */
  storeBits: Uint16Array;
  /** The last row of the store route, to show every row of the texture was written alike. */
  storeLastRowBits: Uint16Array;
};

export type MicroRampRunner = {
  /** Number of error-level messages the shader module's `getCompilationInfo()` reported. */
  compilationErrors: number;
  run(): Promise<RampRoundTrip>;
};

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

function column(padded: Uint16Array, row: number): Uint16Array {
  const out = new Uint16Array(MICRO_RAMP_WIDTH);
  const rowOffset = (row * PADDED_ROW_BYTES) / 2;
  for (let x = 0; x < MICRO_RAMP_WIDTH; x++) out[x] = padded[rowOffset + x * 4]!;
  return out;
}

/** Builds the runner on `device`. Throws if the device rejects the shader (the e2e treats that as a failure). */
export async function createMicroRampRunner(device: GPUDevice): Promise<MicroRampRunner> {
  const module = device.createShaderModule({ code: STORE_WGSL });
  const info = await module.getCompilationInfo();
  const compilationErrors = info.messages.filter((m) => m.type === 'error').length;
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module, entryPoint: 'main' },
  });
  const halves = microRampHalfRgba();
  const values = microRampValues();
  const readbackBytes = PADDED_ROW_BYTES * MICRO_RAMP_HEIGHT;

  const readTexture = async (texture: GPUTexture): Promise<Uint16Array> => {
    const buffer = device.createBuffer({ size: readbackBytes, usage: BUFFER_COPY_SRC | BUFFER_COPY_DST });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: PADDED_ROW_BYTES }, SIZE);
    device.queue.submit([encoder.finish()]);
    const data = new Uint16Array(await readBuffer(device, buffer, readbackBytes));
    buffer.destroy();
    return data;
  };

  return {
    compilationErrors,
    async run() {
      // COPY route.
      const copied = device.createTexture({
        size: SIZE,
        format: 'rgba16float',
        usage: TEXTURE_COPY_DST | TEXTURE_COPY_SRC,
      });
      device.queue.writeTexture({ texture: copied }, halves, { bytesPerRow: ROW_BYTES }, SIZE);
      const copiedBack = await readTexture(copied);
      copied.destroy();

      // STORE route.
      const input = device.createBuffer({ size: values.byteLength, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
      device.queue.writeBuffer(input, 0, values);
      const stored = device.createTexture({
        size: SIZE,
        format: 'rgba16float',
        usage: TEXTURE_STORAGE | TEXTURE_COPY_SRC,
      });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input } },
          { binding: 1, resource: stored.createView() },
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(MICRO_RAMP_WIDTH / 16), 1);
      pass.end();
      device.queue.submit([encoder.finish()]);
      const storedBack = await readTexture(stored);
      stored.destroy();
      input.destroy();

      return {
        copyBits: column(copiedBack, 0),
        storeBits: column(storedBack, 0),
        storeLastRowBits: column(storedBack, MICRO_RAMP_HEIGHT - 1),
      };
    },
  };
}
