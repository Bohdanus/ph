/**
 * PH-08 prototype, slice 5 (PEWORK-88): a per-device compositor that keeps its pipeline, bank
 * textures, output texture and resident tiles between renders, so a warm render uploads only
 * tiles it has not seen. Same kernel and same results as `runGpuComposite`.
 *
 * Residency is keyed by the identity of the tile's Float32Array. **Contract:** an array handed
 * to the compositor is treated as immutable; new tile content must arrive as a new array (the
 * copy-on-write rule the document model already follows for tiles). A tile mutated in place
 * would keep showing its old content.
 *
 * Slots come from the slice-1 allocator. When a render needs more slots than are free, the
 * least recently used resident tiles that this render does not need are released. A slot
 * still pinned by an in-flight submission is only reused after that submission retires (the
 * allocator enforces this), so an eviction can never overwrite a tile a running pass reads.
 * If the render still does not fit, it is refused `atlas-full` before any dispatch; tiles it
 * placed but never wrote are released, and tiles it evicted stay evicted.
 *
 * Presenting (slice 7). A run may be given a `present` target. Once the composite has finished
 * on the GPU, the run calls `acquire` synchronously (the present point). The target decides
 * there whether the frame may still reach the canvas, and returns the canvas texture or null.
 * The run then draws the output into it with the present pass (present-pass.ts) and submits,
 * with no readback of the frame. The same submission clears a 4-byte probe buffer, and the run
 * maps it: that waits until the present's GPU work is done, and fails if the device was lost,
 * so the session retries on a new device rather than calling a lost present a success. (A lost
 * device reports no errors. The session also discards a run whose device it saw lost; the probe
 * makes the outcome not depend on when `device.lost` resolves.) The readback buffer is created
 * only for runs that read back (`readback`, default true).
 */
import { tileExtent, tilesAcross, type TileGrid } from '../cpu/composite-reference';
import { AtlasAllocator, isRefusal, type ReservationRef, type SlotRef } from './atlas-allocator';
import {
  COMPOSITE_WGSL,
  type GpuBankFormat,
  type GpuCompositeRequest,
  type GpuRunOptions,
  type GpuRunResult,
  MAX_BANKS,
  planTiles,
} from './composite-gpu';
import { floatToHalfBits } from './half';
import { encodePresent, presentPipeline } from './present-pass';

const TEX_COPY_SRC = 0x01;
const TEX_COPY_DST = 0x02;
const TEX_BINDING = 0x04;
const TEX_STORAGE = 0x08;
const BUF_MAP_READ = 0x0001;
const BUF_COPY_DST = 0x0008;
const BUF_UNIFORM = 0x0040;
const BUF_STORAGE = 0x0080;

export type CompositorConfig = {
  format: GpuBankFormat;
  tileSize: number;
  slicesPerBank: number;
  budgetBytes: number;
};

export type CachedRunStats = { uploaded: number; reused: number; evicted: number };

/** Where a run may present its output. See the file comment for when `acquire` is called. */
export type PresentTarget = {
  /** The canvas texture format the present pass writes. */
  format: GPUTextureFormat;
  /**
   * The canvas texture for this device at this size, configured for it, or null to skip the
   * present. Called once per run attempt, without awaiting, right before the present submission.
   */
  acquire(device: GPUDevice, width: number, height: number): GPUTexture | null;
};

export type RenderOptions = {
  /** Copy the output back to `pixels`. Defaults to true; false leaves `pixels` empty. */
  readback?: boolean;
  present?: PresentTarget;
};

export type CachedRunOptions = GpuRunOptions & RenderOptions;

export type CachedRunResult =
  | (Extract<GpuRunResult, { status: 'done' }> & CachedRunStats & { presented: boolean })
  | Extract<GpuRunResult, { status: 'refused' }>;

type Output = {
  width: number;
  height: number;
  texture: GPUTexture;
  /** Created by the first run that reads back. */
  readback: { buffer: GPUBuffer; row: number; reservation: ReservationRef } | null;
  reservation: ReservationRef;
};

export class GpuCompositor {
  readonly config: CompositorConfig;
  private readonly device: GPUDevice;
  private readonly allocator: AtlasAllocator;
  private readonly banks: (GPUTexture | null)[] = Array.from({ length: MAX_BANKS }, () => null);
  private dummyBank: GPUTexture | null = null;
  private pipeline: Promise<GPUComputePipeline> | null = null;
  /** Insertion order is recency order: the first entry is the least recently used. */
  private readonly resident = new Map<Float32Array, SlotRef>();
  private output: Output | null = null;
  /** Mapped after each present to wait for it and to learn of a device loss. Not budgeted (4 bytes). */
  private presentProbe: GPUBuffer | null = null;
  private destroyed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(device: GPUDevice, config: CompositorConfig) {
    this.device = device;
    this.config = config;
    this.allocator = new AtlasAllocator(
      {
        format: config.format,
        tileSize: config.tileSize,
        slicesPerBank: config.slicesPerBank,
        maxBanks: MAX_BANKS,
        budgetBytes: config.budgetBytes,
      },
      device.limits
    );
  }

  get residentTiles(): number {
    return this.resident.size;
  }

  /**
   * Runs are serialized: between placing tiles and pinning them for its submission a run
   * awaits the pipeline, and a concurrent run could otherwise evict and overwrite a slot the
   * first one has placed but not yet pinned.
   */
  run(grid: TileGrid, request: GpuCompositeRequest, options: RenderOptions = {}): Promise<CachedRunResult> {
    const next = this.queue.then(() => this.runNow(grid, request, options));
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async runNow(grid: TileGrid, request: GpuCompositeRequest, options: RenderOptions): Promise<CachedRunResult> {
    if (this.destroyed) throw new Error('compositor destroyed');
    if (grid.tileSize !== this.config.tileSize)
      throw new Error('grid tile size differs from the compositor configuration');
    const plan = planTiles(grid, request);
    if (plan.status === 'refused') return { status: 'refused', reason: 'nonresident', tile: plan.tile };

    const across = tilesAcross(grid);
    const tileCount = across.x * across.y;
    const readback = options.readback !== false;
    const outputFits = this.ensureOutput(grid.width, grid.height, readback);
    if (outputFits !== true) return { status: 'refused', reason: outputFits };

    // Which arrays this render reads, and where each is placed.
    const neededArrays = new Set<Float32Array>();
    for (const row of plan.entries) for (const e of row) if (e instanceof Float32Array) neededArrays.add(e);
    const placement = new Map<Float32Array, SlotRef>();
    const uploads: { data: Float32Array; slot: SlotRef; w: number; h: number }[] = [];
    let reused = 0;
    let evicted = 0;
    const extentOf = new Map<Float32Array, { w: number; h: number }>();
    plan.entries.forEach((row) =>
      row.forEach((e, i) => {
        if (e instanceof Float32Array && !extentOf.has(e))
          extentOf.set(e, tileExtent(grid, i % across.x, Math.floor(i / across.x)));
      })
    );
    for (const data of neededArrays) {
      const known = this.resident.get(data);
      if (known && this.allocator.isCurrent(known)) {
        this.resident.delete(data);
        this.resident.set(data, known); // most recently used
        placement.set(data, known);
        reused++;
        continue;
      }
      if (known) this.resident.delete(data);
      let slot = this.allocator.allocate();
      while (isRefusal(slot)) {
        const victim = this.leastRecentlyUsedNotIn(neededArrays);
        if (!victim) {
          // Undo this run's new placements: they were never written, so they must not stay
          // resident (a later render would read whatever the slot held before).
          for (const u of uploads) {
            this.resident.delete(u.data);
            this.allocator.release(u.slot);
          }
          return { status: 'refused', reason: slot.refused };
        }
        this.allocator.release(this.resident.get(victim) as SlotRef);
        this.resident.delete(victim);
        evicted++;
        slot = this.allocator.allocate();
      }
      this.resident.set(data, slot);
      placement.set(data, slot);
      const { w, h } = extentOf.get(data) as { w: number; h: number };
      uploads.push({ data, slot, w, h });
    }

    const device = this.device;
    const perRun: { destroy(): void }[] = [];
    device.pushErrorScope('internal');
    device.pushErrorScope('validation');
    let result: CachedRunResult | undefined;
    let thrown: unknown;
    let epoch: number | undefined;
    try {
      const bytesPerTexel = this.config.format === 'rgba32float' ? 16 : 8;
      for (const u of uploads) {
        device.queue.writeTexture(
          { texture: this.bank(u.slot.bank), origin: [0, 0, u.slot.slice] },
          encode(this.config.format, u.data),
          { bytesPerRow: u.w * bytesPerTexel, rowsPerImage: u.h },
          [u.w, u.h, 1]
        );
      }
      const pageTable = new Int32Array(plan.layerCount * tileCount * 2).fill(-1);
      plan.entries.forEach((row, layer) =>
        row.forEach((e, i) => {
          if (!(e instanceof Float32Array)) return;
          const slot = placement.get(e) as SlotRef;
          pageTable[(layer * tileCount + i) * 2] = slot.bank;
          pageTable[(layer * tileCount + i) * 2 + 1] = slot.slice;
        })
      );
      const pageBuffer = device.createBuffer({
        size: Math.max(16, pageTable.byteLength),
        usage: BUF_STORAGE | BUF_COPY_DST,
      });
      perRun.push(pageBuffer);
      device.queue.writeBuffer(pageBuffer, 0, pageTable);
      const opacities = new Float32Array(Math.max(4, plan.layerCount));
      opacities.set(plan.opacities);
      const opacityBuffer = device.createBuffer({ size: opacities.byteLength, usage: BUF_STORAGE | BUF_COPY_DST });
      perRun.push(opacityBuffer);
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
      perRun.push(paramBuffer);
      device.queue.writeBuffer(paramBuffer, 0, params);

      const pipeline = await this.getPipeline();
      const output = this.output as Output;
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramBuffer } },
          { binding: 1, resource: { buffer: pageBuffer } },
          { binding: 2, resource: { buffer: opacityBuffer } },
          ...this.banks.map((t, b) => ({
            binding: 3 + b,
            resource: (t ?? this.dummy()).createView({ dimension: '2d-array' }),
          })),
          { binding: 7, resource: output.texture.createView() },
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(grid.width / 8), Math.ceil(grid.height / 8));
      pass.end();
      const back = readback ? output.readback : null;
      if (back) {
        encoder.copyTextureToBuffer(
          { texture: output.texture },
          { buffer: back.buffer, bytesPerRow: back.row, rowsPerImage: grid.height },
          [grid.width, grid.height]
        );
      }
      epoch = this.allocator.beginSubmission();
      for (const slot of placement.values()) this.allocator.pin(slot, epoch);
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      this.allocator.retire(epoch);
      epoch = undefined;

      let presented = false;
      if (options.present) {
        const presentWith = await presentPipeline(device, options.present.format);
        // The present point: from here to the submit nothing awaits.
        const target = options.present.acquire(device, grid.width, grid.height);
        if (target) {
          this.presentProbe ??= device.createBuffer({ size: 4, usage: BUF_MAP_READ | BUF_COPY_DST });
          const probe = this.presentProbe;
          const presentEncoder = device.createCommandEncoder();
          encodePresent(device, presentEncoder, presentWith, output.texture, target);
          presentEncoder.clearBuffer(probe, 0, 4);
          device.queue.submit([presentEncoder.finish()]);
          presented = true;
          // Rejects on a lost device; the session then decides between a retry and a failure.
          await probe.mapAsync(BUF_MAP_READ);
          probe.unmap();
        }
      }

      let pixels = new Float32Array(0);
      if (back) {
        await back.buffer.mapAsync(BUF_MAP_READ);
        const raw = new Float32Array(back.buffer.getMappedRange(0, back.row * grid.height).slice(0));
        back.buffer.unmap();
        pixels = new Float32Array(grid.width * grid.height * 4);
        const rowFloats = back.row / 4;
        for (let y = 0; y < grid.height; y++) {
          pixels.set(raw.subarray(y * rowFloats, y * rowFloats + grid.width * 4), y * grid.width * 4);
        }
      }
      const banksUsed = this.banks.filter(Boolean).length;
      result = {
        status: 'done',
        pixels,
        banksUsed,
        tilesUploaded: uploads.length,
        uploaded: uploads.length,
        reused,
        evicted,
        presented,
      };
    } catch (error) {
      thrown = error;
    }
    const validation = await device.popErrorScope();
    const internal = await device.popErrorScope();
    for (const d of perRun) d.destroy();
    if (epoch !== undefined) this.allocator.retire(epoch);
    if (validation || internal || thrown !== undefined) {
      // The uploads of a failed render may not have happened: forget them.
      for (const u of uploads) {
        if (this.resident.get(u.data) === u.slot) this.resident.delete(u.data);
        if (this.allocator.isCurrent(u.slot)) this.allocator.release(u.slot);
      }
    }
    if (validation) throw new Error(`WebGPU validation error: ${validation.message}`);
    if (internal) throw new Error(`WebGPU internal error: ${internal.message}`);
    if (thrown !== undefined) throw thrown;
    return result as CachedRunResult;
  }

  /** Stops new runs at once and frees GPU resources after the run in progress (if any) ends. */
  destroy(): Promise<void> {
    if (this.destroyed) return this.queue;
    this.destroyed = true;
    this.queue = this.queue.then(() => {
      for (const t of this.banks) t?.destroy();
      this.dummyBank?.destroy();
      this.output?.texture.destroy();
      this.output?.readback?.buffer.destroy();
      this.presentProbe?.destroy();
      this.resident.clear();
    });
    return this.queue;
  }

  private leastRecentlyUsedNotIn(keep: Set<Float32Array>): Float32Array | undefined {
    for (const data of this.resident.keys()) if (!keep.has(data)) return data;
    return undefined;
  }

  private ensureOutput(width: number, height: number, readback: boolean): true | 'atlas-full' | 'over-budget' {
    if (!this.output || this.output.width !== width || this.output.height !== height) {
      if (this.output) {
        this.output.texture.destroy();
        this.allocator.releaseReservation(this.output.reservation);
        if (this.output.readback) {
          this.output.readback.buffer.destroy();
          this.allocator.releaseReservation(this.output.readback.reservation);
        }
        this.output = null;
      }
      if (width > this.device.limits.maxTextureDimension2D || height > this.device.limits.maxTextureDimension2D) {
        return 'over-budget';
      }
      const scratch = this.allocator.reserve('scratch', width * height * 16);
      if (isRefusal(scratch)) return scratch.refused;
      const texture = this.device.createTexture({
        size: [width, height],
        format: 'rgba32float',
        // Bound as a texture by the present pass.
        usage: TEX_STORAGE | TEX_COPY_SRC | TEX_BINDING,
      });
      this.output = { width, height, texture, readback: null, reservation: scratch };
    }
    if (readback && !this.output.readback) {
      const row = Math.ceil((width * 16) / 256) * 256;
      const reservation = this.allocator.reserve('readback', row * height);
      if (isRefusal(reservation)) return reservation.refused;
      const buffer = this.device.createBuffer({ size: row * height, usage: BUF_MAP_READ | BUF_COPY_DST });
      this.output.readback = { buffer, row, reservation };
    }
    return true;
  }

  private bank(index: number): GPUTexture {
    let t = this.banks[index];
    if (!t) {
      t = this.device.createTexture({
        size: [this.config.tileSize, this.config.tileSize, this.config.slicesPerBank],
        format: this.config.format,
        usage: TEX_BINDING | TEX_COPY_DST,
        dimension: '2d',
      });
      this.banks[index] = t;
    }
    return t;
  }

  private dummy(): GPUTexture {
    this.dummyBank ??= this.device.createTexture({
      size: [1, 1, 1],
      format: this.config.format,
      usage: TEX_BINDING,
      dimension: '2d',
    });
    return this.dummyBank;
  }

  private getPipeline(): Promise<GPUComputePipeline> {
    this.pipeline ??= this.device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: this.device.createShaderModule({ code: COMPOSITE_WGSL }), entryPoint: 'main' },
    });
    return this.pipeline;
  }
}

function encode(format: GpuBankFormat, data: Float32Array): ArrayBufferView<ArrayBuffer> {
  if (format === 'rgba32float') return new Float32Array(data);
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = floatToHalfBits(data[i]);
  return out;
}

const compositors = new WeakMap<GPUDevice, Map<string, GpuCompositor>>();

/**
 * Drop-in replacement for `runGpuComposite` that reuses one compositor per device and
 * configuration. Destroying the device makes its compositors unreachable.
 */
export async function runGpuCompositeCached(
  device: GPUDevice,
  grid: TileGrid,
  request: GpuCompositeRequest,
  options: CachedRunOptions
): Promise<CachedRunResult> {
  const config: CompositorConfig = {
    format: options.format,
    tileSize: grid.tileSize,
    slicesPerBank: options.slicesPerBank,
    budgetBytes: options.budgetBytes ?? 64 * 1024 * 1024,
  };
  const key = `${config.format}/${config.tileSize}/${config.slicesPerBank}/${config.budgetBytes}`;
  let perDevice = compositors.get(device);
  if (!perDevice) {
    perDevice = new Map();
    compositors.set(device, perDevice);
  }
  let compositor = perDevice.get(key);
  if (!compositor) {
    compositor = new GpuCompositor(device, config);
    perDevice.set(key, compositor);
  }
  return compositor.run(grid, request, { readback: options.readback, present: options.present });
}
