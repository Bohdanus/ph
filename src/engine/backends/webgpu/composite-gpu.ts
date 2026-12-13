/**
 * WebGPU kernels for the PH-08 prototype (PEWORK-88, slice 2b): normal composition and
 * translation-only clone over tiles held in atlas banks. Isolated: only tests call it.
 *
 * Data path:
 *  1. On the CPU, before any GPU work, resolve every tile the operation needs. A nonresident tile
 *     refuses the whole operation (same rule as the CPU references). Layers at opacity 0 and
 *     source tiles outside the translated footprint are not needed.
 *  2. Ask the slot allocator (atlas-allocator.ts) whether the footprint fits, then place every
 *     needed tile in a slot. Banks are 2D-array textures, up to `MAX_BANKS` of them; small
 *     `slicesPerBank` values force tiles across banks.
 *  3. A page table (layer-major, one `vec2<i32>` per tile: bank and slice, or -1 for empty)
 *     tells the kernel where each tile lives. Banks are read with `textureLoad`, never sampled,
 *     so there is no filtering across tile seams.
 *  4. The kernel writes an rgba32float document-sized output, which is copied back.
 *  5. The submission is pinned in the allocator and retired when the queue reports it done; only
 *     then are slots released and textures destroyed.
 *
 * Arithmetic is the same `over` as the CPU reference, in f32 on the GPU. Banks may be
 * rgba16float (inputs quantized to half on upload, round-to-nearest-even) or rgba32float.
 */
import {
  type TileContent,
  type TileGrid,
  type TileStore,
  tileExtent,
  tileKey,
  tilesAcross,
} from '../cpu/composite-reference';
import { AtlasAllocator, isRefusal, type SlotRef } from './atlas-allocator';
import { floatToHalfBits } from './half';

export const MAX_BANKS = 4;

export type GpuBankFormat = 'rgba16float' | 'rgba32float';

export type GpuCompositeRequest =
  | { mode: 'normal'; layers: readonly { store: TileStore; opacity: number }[] }
  | { mode: 'translate'; source: TileStore; dx: number; dy: number };

export type GpuRunOptions = {
  format: GpuBankFormat;
  slicesPerBank: number;
  /** Prototype ceiling for banks plus readback. Defaults to 64 MiB. */
  budgetBytes?: number;
};

export type GpuRunResult =
  | { status: 'done'; pixels: Float32Array; banksUsed: number; tilesUploaded: number }
  | { status: 'refused'; reason: 'nonresident'; tile: { tx: number; ty: number } }
  | { status: 'refused'; reason: 'atlas-full' | 'over-budget' };

type Needed = { layer: number; tx: number; ty: number; data: Float32Array };

/** Pure planning step: which tiles each layer needs, or the nonresident tile that refuses. */
export function planTiles(
  grid: TileGrid,
  request: GpuCompositeRequest
):
  | { status: 'ok'; layerCount: number; opacities: number[]; entries: (Float32Array | 'empty' | 'unused')[][] }
  | { status: 'refused'; tile: { tx: number; ty: number } } {
  const across = tilesAcross(grid);
  const layers = request.mode === 'normal' ? request.layers : [{ store: request.source, opacity: 1 }];
  const entries: (Float32Array | 'empty' | 'unused')[][] = [];
  // For translation only the source tiles under the shifted document are read.
  let rx0 = 0;
  let ry0 = 0;
  let rx1 = grid.width;
  let ry1 = grid.height;
  if (request.mode === 'translate') {
    if (!Number.isSafeInteger(request.dx) || !Number.isSafeInteger(request.dy))
      throw new Error('offsets must be integers');
    rx0 = Math.max(0, -request.dx);
    ry0 = Math.max(0, -request.dy);
    rx1 = Math.min(grid.width, grid.width - request.dx);
    ry1 = Math.min(grid.height, grid.height - request.dy);
  }
  const ts = grid.tileSize;
  for (const layer of layers) {
    const row: (Float32Array | 'empty' | 'unused')[] = [];
    for (let ty = 0; ty < across.y; ty++) {
      for (let tx = 0; tx < across.x; tx++) {
        const inFootprint =
          rx0 < rx1 && ry0 < ry1 && tx * ts < rx1 && (tx + 1) * ts > rx0 && ty * ts < ry1 && (ty + 1) * ts > ry0;
        if (layer.opacity === 0 || !inFootprint) {
          row.push('unused');
          continue;
        }
        const content: TileContent = layer.store(tx, ty);
        if (content === 'nonresident') return { status: 'refused', tile: { tx, ty } };
        if (content !== 'empty') {
          const { w, h } = tileExtent(grid, tx, ty);
          if (content.length !== w * h * 4) throw new Error(`tile ${tileKey(tx, ty)} has the wrong size`);
        }
        row.push(content);
      }
    }
    entries.push(row);
  }
  return { status: 'ok', layerCount: layers.length, opacities: layers.map((l) => l.opacity), entries };
}

export const COMPOSITE_WGSL = /* wgsl */ `
struct Params {
  width: u32, height: u32, tileSize: u32, tilesX: u32,
  tileCount: u32, layerCount: u32, dx: i32, dy: i32,
  mode: u32, pad0: u32, pad1: u32, pad2: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> pageTable: array<vec2<i32>>;
@group(0) @binding(2) var<storage, read> opacity: array<f32>;
@group(0) @binding(3) var bank0: texture_2d_array<f32>;
@group(0) @binding(4) var bank1: texture_2d_array<f32>;
@group(0) @binding(5) var bank2: texture_2d_array<f32>;
@group(0) @binding(6) var bank3: texture_2d_array<f32>;
@group(0) @binding(7) var outTex: texture_storage_2d<rgba32float, write>;

fn loadTexel(bank: i32, slice: i32, p: vec2i) -> vec4f {
  switch bank {
    case 0: { return textureLoad(bank0, p, slice, 0); }
    case 1: { return textureLoad(bank1, p, slice, 0); }
    case 2: { return textureLoad(bank2, p, slice, 0); }
    case 3: { return textureLoad(bank3, p, slice, 0); }
    default: { return vec4f(0.0); }
  }
}

// x and y are inside the document, so they are non-negative.
fn sampleLayer(layer: u32, x: i32, y: i32) -> vec4f {
  let ts = i32(params.tileSize);
  let tx = x / ts;
  let ty = y / ts;
  let entry = pageTable[layer * params.tileCount + u32(ty) * params.tilesX + u32(tx)];
  if (entry.x < 0) { return vec4f(0.0); }
  return loadTexel(entry.x, entry.y, vec2i(x - tx * ts, y - ty * ts));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  var acc = vec4f(0.0);
  if (params.mode == 0u) {
    for (var l = 0u; l < params.layerCount; l++) {
      let s = sampleLayer(l, x, y);
      let o = opacity[l];
      acc = s * o + acc * (1.0 - s.a * o);
    }
  } else {
    let sx = x - params.dx;
    let sy = y - params.dy;
    if (sx >= 0 && sy >= 0 && sx < i32(params.width) && sy < i32(params.height)) {
      acc = sampleLayer(0u, sx, sy);
    }
  }
  textureStore(outTex, vec2i(x, y), acc);
}
`;

// Usage flags as numbers: the GPU* globals are absent where WebGPU is.
const TEX_COPY_SRC = 0x01;
const TEX_COPY_DST = 0x02;
const TEX_BINDING = 0x04;
const TEX_STORAGE = 0x08;
const BUF_MAP_READ = 0x0001;
const BUF_COPY_DST = 0x0008;
const BUF_UNIFORM = 0x0040;
const BUF_STORAGE = 0x0080;

function encodeTile(format: GpuBankFormat, data: Float32Array): ArrayBufferView<ArrayBuffer> {
  if (format === 'rgba32float') return new Float32Array(data);
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = floatToHalfBits(data[i]);
  return out;
}

/**
 * Runs the request on `device`. Refusals happen before any GPU resource is created. Throws if
 * WebGPU reports a validation or internal error.
 */
export async function runGpuComposite(
  device: GPUDevice,
  grid: TileGrid,
  request: GpuCompositeRequest,
  options: GpuRunOptions
): Promise<GpuRunResult> {
  const plan = planTiles(grid, request);
  if (plan.status === 'refused') return { status: 'refused', reason: 'nonresident', tile: plan.tile };

  const across = tilesAcross(grid);
  const tileCount = across.x * across.y;
  const needed: Needed[] = [];
  plan.entries.forEach((row, layer) =>
    row.forEach((e, i) => {
      if (e instanceof Float32Array) needed.push({ layer, tx: i % across.x, ty: Math.floor(i / across.x), data: e });
    })
  );
  const readbackRow = Math.ceil((grid.width * 16) / 256) * 256;
  const readbackBytes = readbackRow * grid.height;
  const allocator = new AtlasAllocator(
    {
      format: options.format,
      tileSize: grid.tileSize,
      slicesPerBank: options.slicesPerBank,
      maxBanks: MAX_BANKS,
      budgetBytes: options.budgetBytes ?? 64 * 1024 * 1024,
    },
    device.limits
  );
  const footprint = allocator.planFootprint({ newSlots: needed.length, readbackBytes });
  if (!footprint.fits) return { status: 'refused', reason: footprint.reason ?? 'over-budget' };
  const readbackReservation = allocator.reserve('readback', readbackBytes);
  if (isRefusal(readbackReservation)) return { status: 'refused', reason: readbackReservation.refused };
  const slots: SlotRef[] = needed.map(() => {
    const s = allocator.allocate();
    if (isRefusal(s)) throw new Error(`allocator refused after a fitting plan: ${s.refused}`); // planFootprint guarantees
    return s;
  });
  const banksUsed = slots.reduce((m, s) => Math.max(m, s.bank + 1), 0);

  const destroyable: { destroy(): void }[] = [];
  device.pushErrorScope('internal');
  device.pushErrorScope('validation');
  let result: GpuRunResult | undefined;
  let thrown: unknown;
  try {
    const banks: GPUTexture[] = [];
    for (let b = 0; b < MAX_BANKS; b++) {
      const used = b < banksUsed;
      const tex = device.createTexture({
        size: used ? [grid.tileSize, grid.tileSize, options.slicesPerBank] : [1, 1, 1],
        format: options.format,
        usage: TEX_BINDING | TEX_COPY_DST,
        dimension: '2d',
      });
      destroyable.push(tex);
      banks.push(tex);
    }
    const bytesPerTexel = options.format === 'rgba32float' ? 16 : 8;
    const pageTable = new Int32Array(plan.layerCount * tileCount * 2).fill(-1);
    needed.forEach((n, i) => {
      const slot = slots[i];
      const { w, h } = tileExtent(grid, n.tx, n.ty);
      device.queue.writeTexture(
        { texture: banks[slot.bank], origin: [0, 0, slot.slice] },
        encodeTile(options.format, n.data),
        { bytesPerRow: w * bytesPerTexel, rowsPerImage: h },
        [w, h, 1]
      );
      const at = (n.layer * tileCount + n.ty * across.x + n.tx) * 2;
      pageTable[at] = slot.bank;
      pageTable[at + 1] = slot.slice;
    });

    const pageBuffer = device.createBuffer({
      size: Math.max(16, pageTable.byteLength),
      usage: BUF_STORAGE | BUF_COPY_DST,
    });
    destroyable.push(pageBuffer);
    device.queue.writeBuffer(pageBuffer, 0, pageTable);
    const opacities = new Float32Array(Math.max(4, plan.layerCount));
    opacities.set(plan.opacities);
    const opacityBuffer = device.createBuffer({ size: opacities.byteLength, usage: BUF_STORAGE | BUF_COPY_DST });
    destroyable.push(opacityBuffer);
    device.queue.writeBuffer(opacityBuffer, 0, opacities);
    const params = new Int32Array(12);
    params.set([
      grid.width,
      grid.height,
      grid.tileSize,
      across.x,
      tileCount,
      plan.layerCount,
      request.mode === 'translate' ? request.dx : 0,
      request.mode === 'translate' ? request.dy : 0,
      request.mode === 'translate' ? 1 : 0,
    ]);
    const paramBuffer = device.createBuffer({ size: params.byteLength, usage: BUF_UNIFORM | BUF_COPY_DST });
    destroyable.push(paramBuffer);
    device.queue.writeBuffer(paramBuffer, 0, params);

    const output = device.createTexture({
      size: [grid.width, grid.height],
      format: 'rgba32float',
      usage: TEX_STORAGE | TEX_COPY_SRC,
    });
    destroyable.push(output);
    const readback = device.createBuffer({ size: readbackBytes, usage: BUF_MAP_READ | BUF_COPY_DST });
    destroyable.push(readback);

    const module = device.createShaderModule({ code: COMPOSITE_WGSL });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramBuffer } },
        { binding: 1, resource: { buffer: pageBuffer } },
        { binding: 2, resource: { buffer: opacityBuffer } },
        ...banks.map((t, b) => ({ binding: 3 + b, resource: t.createView({ dimension: '2d-array' }) })),
        { binding: 7, resource: output.createView() },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(grid.width / 8), Math.ceil(grid.height / 8));
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: output },
      { buffer: readback, bytesPerRow: readbackRow, rowsPerImage: grid.height },
      [grid.width, grid.height]
    );

    const epoch = allocator.beginSubmission();
    for (const s of slots) allocator.pin(s, epoch);
    allocator.pinReservation(readbackReservation, epoch);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    allocator.retire(epoch);

    await readback.mapAsync(0x0001);
    const raw = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    const pixels = new Float32Array(grid.width * grid.height * 4);
    for (let y = 0; y < grid.height; y++) {
      pixels.set(raw.subarray((y * readbackRow) / 4, (y * readbackRow) / 4 + grid.width * 4), y * grid.width * 4);
    }
    result = { status: 'done', pixels, banksUsed, tilesUploaded: needed.length };
  } catch (error) {
    thrown = error;
  }
  const validation = await device.popErrorScope();
  const internal = await device.popErrorScope();
  for (const s of slots) if (allocator.isCurrent(s)) allocator.release(s);
  for (const d of destroyable) d.destroy();
  if (validation) throw new Error(`WebGPU validation error: ${validation.message}`);
  if (internal) throw new Error(`WebGPU internal error: ${internal.message}`);
  if (thrown !== undefined) throw thrown;
  return result as GpuRunResult;
}
