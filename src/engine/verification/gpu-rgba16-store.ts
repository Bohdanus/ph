/**
 * A float32 RGBA image through an rgba16float storage texture, on a real adapter (PEWORK-213, pass 2).
 *
 * The same STORE route the micro-ramp uses (`gpu-roundtrip.ts`): the image sits in a storage buffer of
 * float32, a compute shader `textureStore`s each texel into an rgba16float storage texture, so the GPU
 * performs the float32 to binary16 conversion, and the texture is copied back and returned as binary16
 * bit patterns. The micro-ramp's runner is fixed to a 1311 x 16 ramp; this one takes any size, which is
 * what the colour fixtures (the Macbeth chart, the skin ramp, the night chart, the hair composite) need.
 *
 * `shader-f16` is not needed: an rgba16float storage texture takes `vec4<f32>` in WGSL. The pipeline
 * is created once; every `run()` creates and destroys its own buffers and texture.
 *
 * What the result means. The WebGPU specification lets the conversion return either of the two nearest
 * binary16 values (the micro-ramp measured Apple's Metal one half step away from round-to-nearest-even
 * on part of its ramp), so a comparison against the CPU's `quantizeToHalf` carries a tolerance of one
 * half-precision step, written beside each check in `e2e/gpu-verification-harness.spec.ts`.
 */
import {
  BUFFER_COPY_DST,
  BUFFER_COPY_SRC,
  BUFFER_STORAGE,
  BUFFER_UNIFORM,
  paddedBytesPerRow,
  readBuffer,
  TEXTURE_COPY_SRC,
  TEXTURE_STORAGE,
} from './gpu-common.ts';

const TEXEL_BYTES = 8;

export const RGBA16_STORE_WGSL = /* wgsl */ `
struct Dims {
  width: u32,
  height: u32,
  pad0: u32,
  pad1: u32,
};
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<uniform> dims: Dims;
@group(0) @binding(2) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= dims.width || id.y >= dims.height) {
    return;
  }
  let i = (id.y * dims.width + id.x) * 4u;
  textureStore(dst, vec2<i32>(id.xy), vec4<f32>(src[i], src[i + 1u], src[i + 2u], src[i + 3u]));
}`;

export type Rgba16StoreRunner = {
  /** Number of error-level messages the shader module's `getCompilationInfo()` reported. */
  compilationErrors: number;
  /**
   * Stores `rgba` (`width * height * 4` float32, row-major) and returns the binary16 bit patterns read
   * back, `width * height * 4` of them in the same order. Rejects a size that does not match.
   */
  run(rgba: Float32Array, width: number, height: number): Promise<Uint16Array>;
};

/** Builds the runner on `device`. Throws if the device rejects the shader (the e2e treats that as a failure). */
export async function createRgba16StoreRunner(device: GPUDevice): Promise<Rgba16StoreRunner> {
  const module = device.createShaderModule({ code: RGBA16_STORE_WGSL });
  const info = await module.getCompilationInfo();
  const compilationErrors = info.messages.filter((m) => m.type === 'error').length;
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module, entryPoint: 'main' },
  });

  return {
    compilationErrors,
    async run(rgba, width, height) {
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new Error(`the size ${width} x ${height} is not a positive integer size`);
      }
      if (rgba.length !== width * height * 4) {
        throw new Error(`${rgba.length} samples do not fill ${width} x ${height} RGBA texels`);
      }
      const rowBytes = width * TEXEL_BYTES;
      const paddedRowBytes = paddedBytesPerRow(width, TEXEL_BYTES);

      const input = device.createBuffer({ size: rgba.byteLength, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
      device.queue.writeBuffer(input, 0, rgba);
      const dims = device.createBuffer({ size: 16, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
      device.queue.writeBuffer(dims, 0, Uint32Array.of(width, height, 0, 0));
      const texture = device.createTexture({
        size: { width, height },
        format: 'rgba16float',
        usage: TEXTURE_STORAGE | TEXTURE_COPY_SRC,
      });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input } },
          { binding: 1, resource: { buffer: dims } },
          { binding: 2, resource: texture.createView() },
        ],
      });
      const readback = device.createBuffer({
        size: paddedRowBytes * height,
        usage: BUFFER_COPY_SRC | BUFFER_COPY_DST,
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16));
      pass.end();
      encoder.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow: paddedRowBytes }, { width, height });
      device.queue.submit([encoder.finish()]);

      const padded = new Uint16Array(await readBuffer(device, readback, paddedRowBytes * height));
      const out = new Uint16Array(width * height * 4);
      const paddedRowHalves = paddedRowBytes / 2;
      for (let y = 0; y < height; y++) {
        out.set(padded.subarray(y * paddedRowHalves, y * paddedRowHalves + rowBytes / 2), y * width * 4);
      }
      readback.destroy();
      texture.destroy();
      dims.destroy();
      input.destroy();
      return out;
    },
  };
}
