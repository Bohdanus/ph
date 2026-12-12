/**
 * Seam torture on the GPU: a WGSL tiled blur with the same halo rule as the CPU reference
 * (PEWORK-213, pass 2).
 *
 * `chart-seam-torture.ts` builds the canvas, the monolithic reference and the CPU tiled operation.
 * This module runs the tiled operation as two compute passes on a real adapter, with the rule
 * `tiledOperation` uses, so the e2e can ask the same question of the GPU: does tiling leave a seam?
 *
 * The rule, per tile (256 x 256 on a 1024 x 768 canvas, so 4 by 3 tiles, 12 in all):
 *  - the working buffer is the tile plus `HALO` = 8 pixels on every side, 272 x 272, with corners;
 *  - a working-buffer pixel holds the source pixel at the same canvas position, except that a
 *    position more than `halo` pixels outside the tile reads the pixel `halo` pixels outside it (the
 *    edge of what the tile was given is replicated), and a position outside the canvas reads the
 *    nearest canvas pixel. `halo` = 8 is the correct tiling; a smaller `halo` is the negative control;
 *  - PASS 1 (rows): every working-buffer pixel becomes the 17-tap binomial blur (order 16, weights
 *    C(16, k) / 65536, exact in float32) of its row, taps outside the working buffer clamped to its
 *    nearest column; one invocation per working-buffer pixel per tile, written to a float32 buffer;
 *  - PASS 2 (columns): every canvas pixel inside the selection (773 x 519 at (61, 53)) becomes the
 *    17-tap blur of the pass-1 values in its tile's column; every other pixel copies the source.
 * Tiles that miss the selection are computed and not used, which keeps the dispatch uniform.
 *
 * Float32 storage buffers, not the rgba16float texture of the micro-ramp: half precision would put a
 * quantisation error of up to 3.7e-4 (half a step of 2^-11 on values near 0.75) under a gate of
 * 5e-4 and make the result about the texture format rather than about the tiling.
 *
 * Differences from the CPU, honestly: the CPU accumulates each sum in float64 and rounds the row
 * pass to float32 once; the GPU accumulates in float32 throughout and may fuse a multiply and an
 * add. The result is therefore not bit-identical to `tiledOperation`; the bound is 34 additions of at
 * most one float32 rounding each, 34 * 2^-24 = 2.0e-6, which is why the e2e's tier for these checks
 * is TOLERANT. Only the `halo` rule is built here: the CPU's `no-corner-halo` variant is not.
 */
import {
  HALO,
  SEAM_CANVAS_HEIGHT,
  SEAM_CANVAS_WIDTH,
  SEAM_KERNEL_ORDER,
  SEAM_SELECTION,
  TILE_SIZE,
} from './chart-seam-torture.ts';
import { binomialKernel } from './kernels.ts';
import { BUFFER_COPY_DST, BUFFER_COPY_SRC, BUFFER_STORAGE, BUFFER_UNIFORM, readBuffer } from './gpu-common.ts';

const TILES_X = SEAM_CANVAS_WIDTH / TILE_SIZE;
const TILES_Y = SEAM_CANVAS_HEIGHT / TILE_SIZE;
/** Tiles on the canvas: the z extent of the pass-1 dispatch. */
export const SEAM_TILE_COUNT = TILES_X * TILES_Y;
/** The working buffer's side: the tile and its halo on both sides. */
export const SEAM_WORKING_SIZE = TILE_SIZE + 2 * HALO;
const KERNEL_RADIUS = SEAM_KERNEL_ORDER / 2;
const KERNEL_TAPS = SEAM_KERNEL_ORDER + 1;

export const SEAM_WGSL = /* wgsl */ `
const W: i32 = ${SEAM_CANVAS_WIDTH};
const H: i32 = ${SEAM_CANVAS_HEIGHT};
const TILE: i32 = ${TILE_SIZE};
const TILES_X: i32 = ${TILES_X};
const PAD: i32 = ${HALO};
const PW: i32 = ${SEAM_WORKING_SIZE};
const KR: i32 = ${KERNEL_RADIUS};
const KN: i32 = ${KERNEL_TAPS};
const SEL_X0: i32 = ${SEAM_SELECTION.x};
const SEL_X1: i32 = ${SEAM_SELECTION.x + SEAM_SELECTION.width};
const SEL_Y0: i32 = ${SEAM_SELECTION.y};
const SEL_Y1: i32 = ${SEAM_SELECTION.y + SEAM_SELECTION.height};

struct Params {
  halo: i32,
  pad0: i32,
  pad1: i32,
  pad2: i32,
};
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read> weights: array<f32>;
@group(0) @binding(2) var<storage, read_write> rows: array<f32>;
@group(0) @binding(3) var<uniform> params: Params;
@group(0) @binding(4) var<storage, read_write> out: array<f32>;

// The source pixel the working buffer holds at working position (wi, wj) of the tile at (tx0, ty0).
fn work(tx0: i32, ty0: i32, wi: i32, wj: i32) -> f32 {
  let h = params.halo;
  let cx = clamp(tx0 - PAD + wi, tx0 - h, tx0 + TILE - 1 + h);
  let cy = clamp(ty0 - PAD + wj, ty0 - h, ty0 + TILE - 1 + h);
  return src[clamp(cy, 0, H - 1) * W + clamp(cx, 0, W - 1)];
}

@compute @workgroup_size(16, 16, 1)
fn rows_pass(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u32(PW) || id.y >= u32(PW)) {
    return;
  }
  let tile = i32(id.z);
  let tx0 = (tile % TILES_X) * TILE;
  let ty0 = (tile / TILES_X) * TILE;
  let i = i32(id.x);
  let j = i32(id.y);
  var sum = 0.0;
  for (var k = 0; k < KN; k++) {
    sum += weights[k] * work(tx0, ty0, clamp(i + k - KR, 0, PW - 1), j);
  }
  rows[(tile * PW + j) * PW + i] = sum;
}

@compute @workgroup_size(16, 16, 1)
fn cols_pass(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= u32(W) || id.y >= u32(H)) {
    return;
  }
  let x = i32(id.x);
  let y = i32(id.y);
  let index = y * W + x;
  if (x < SEL_X0 || x >= SEL_X1 || y < SEL_Y0 || y >= SEL_Y1) {
    out[index] = src[index];
    return;
  }
  let tile = (y / TILE) * TILES_X + (x / TILE);
  let i = x % TILE + PAD;
  let j = y % TILE + PAD;
  var sum = 0.0;
  for (var k = 0; k < KN; k++) {
    sum += weights[k] * rows[(tile * PW + clamp(j + k - KR, 0, PW - 1)) * PW + i];
  }
  out[index] = sum;
}`;

export type GpuSeamRunner = {
  /** Number of error-level messages the shader module's `getCompilationInfo()` reported. */
  compilationErrors: number;
  /**
   * The tiled blur of `source` (the seam canvas, 1024 x 768 float32) with a halo of `halo` pixels,
   * 0 to `HALO`. Rejects a source of the wrong size and a halo that is not such an integer.
   */
  run(source: Float32Array, halo: number): Promise<Float32Array>;
};

/** Builds the runner on `device`. Throws if the device rejects the shader (the e2e treats that as a failure). */
export async function createGpuSeamRunner(device: GPUDevice): Promise<GpuSeamRunner> {
  const module = device.createShaderModule({ code: SEAM_WGSL });
  const info = await module.getCompilationInfo();
  const compilationErrors = info.messages.filter((m) => m.type === 'error').length;
  const [rowsPipeline, colsPipeline] = await Promise.all([
    device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'rows_pass' } }),
    device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'cols_pass' } }),
  ]);
  const weights = Float32Array.from(binomialKernel(SEAM_KERNEL_ORDER));

  return {
    compilationErrors,
    async run(source, halo) {
      if (source.length !== SEAM_CANVAS_WIDTH * SEAM_CANVAS_HEIGHT) {
        throw new Error(`${source.length} samples are not a ${SEAM_CANVAS_WIDTH} x ${SEAM_CANVAS_HEIGHT} canvas`);
      }
      if (!Number.isInteger(halo) || halo < 0 || halo > HALO) {
        throw new Error(`a halo of ${halo} is not an integer from 0 to ${HALO}`);
      }
      const canvasBytes = source.byteLength;
      const rowsBytes = SEAM_TILE_COUNT * SEAM_WORKING_SIZE * SEAM_WORKING_SIZE * 4;

      const src = device.createBuffer({ size: canvasBytes, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
      device.queue.writeBuffer(src, 0, source);
      const kernel = device.createBuffer({ size: weights.byteLength, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
      device.queue.writeBuffer(kernel, 0, weights);
      const params = device.createBuffer({ size: 16, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
      device.queue.writeBuffer(params, 0, Int32Array.of(halo, 0, 0, 0));
      const rows = device.createBuffer({ size: rowsBytes, usage: BUFFER_STORAGE });
      const out = device.createBuffer({ size: canvasBytes, usage: BUFFER_STORAGE | BUFFER_COPY_SRC });

      // Each pipeline's automatic layout holds only the bindings its entry point uses.
      const rowsGroup = device.createBindGroup({
        layout: rowsPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: src } },
          { binding: 1, resource: { buffer: kernel } },
          { binding: 2, resource: { buffer: rows } },
          { binding: 3, resource: { buffer: params } },
        ],
      });
      const colsGroup = device.createBindGroup({
        layout: colsPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: src } },
          { binding: 1, resource: { buffer: kernel } },
          { binding: 2, resource: { buffer: rows } },
          { binding: 4, resource: { buffer: out } },
        ],
      });
      const encoder = device.createCommandEncoder();
      const first = encoder.beginComputePass();
      first.setPipeline(rowsPipeline);
      first.setBindGroup(0, rowsGroup);
      first.dispatchWorkgroups(Math.ceil(SEAM_WORKING_SIZE / 16), Math.ceil(SEAM_WORKING_SIZE / 16), SEAM_TILE_COUNT);
      first.end();
      const second = encoder.beginComputePass();
      second.setPipeline(colsPipeline);
      second.setBindGroup(0, colsGroup);
      second.dispatchWorkgroups(Math.ceil(SEAM_CANVAS_WIDTH / 16), Math.ceil(SEAM_CANVAS_HEIGHT / 16));
      second.end();
      device.queue.submit([encoder.finish()]);

      const result = new Float32Array(await readBuffer(device, out, canvasBytes));
      out.destroy();
      rows.destroy();
      params.destroy();
      kernel.destroy();
      src.destroy();
      return result;
    },
  };
}
