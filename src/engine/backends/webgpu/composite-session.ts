/**
 * PH-08 prototype, slice 3 (PEWORK-88): revision-tagged frame publication and the device-loss
 * path around the composition kernels. Isolated: only tests call it.
 *
 * Rules:
 *  - Every render carries a document revision. Revisions submitted to a session must strictly
 *    increase. A frame is published only if its revision is newer than the last published one,
 *    so a slow older render can never overwrite a newer frame; it is reported as `stale`.
 *  - Each device gets a generation number. When `device.lost` resolves, that generation is
 *    marked lost. A result produced by a lost generation is never published (its readback may
 *    come from a device the browser has already torn down); the render is retried.
 *  - After a loss the session requests a new device from the provider, at most
 *    `maxDeviceRecreations` times in its lifetime. After that, or when the provider has no
 *    device, renders run on the CPU reference (same refusal rules), and frames say so.
 *  - Refusals (nonresident tile, atlas full, over budget) are returned, never published.
 *  - A loss reported only after a run has already read back its result does not discard it:
 *    the mapped readback completed, so its bytes are the kernel's output.
 */
import { assembleTiles, compositeNormalTiled, type TileGrid, translateCloneTiled } from '../cpu/composite-reference';
import { runGpuCompositeCached } from './composite-cache';
import type { GpuCompositeRequest, GpuRunOptions, GpuRunResult, runGpuComposite } from './composite-gpu';

export type Frame = {
  revision: number;
  pixels: Float32Array;
  path: 'gpu' | 'cpu';
  /** Device generation that produced a GPU frame; 0 for CPU frames. */
  generation: number;
};

export type RenderOutcome =
  | { status: 'published'; frame: Frame }
  | { status: 'stale'; revision: number; latestPublished: number }
  | Extract<GpuRunResult, { status: 'refused' }>;

export type DeviceProvider = () => Promise<GPUDevice | null>;

export type SessionOptions = GpuRunOptions & {
  maxDeviceRecreations?: number;
  /** How long a runner error waits for `device.lost` before it is treated as a real failure. */
  lossGraceMs?: number;
  /** Injection point for tests; defaults to the caching runner (one compositor per device). */
  runner?: typeof runGpuComposite;
};

export type SessionStats = {
  /** Calls to the provider, including ones that returned no device. */
  deviceRequests: number;
  devicesLost: number;
  gpuFrames: number;
  cpuFrames: number;
  staleDropped: number;
  lostResultsDiscarded: number;
};

type Live = { device: GPUDevice; generation: number };

export class CompositeSession {
  private live: Live | null = null;
  private pendingDevice: Promise<Live | null> | null = null;
  private generation = 0;
  private readonly lostGenerations = new Set<number>();
  private lastSubmitted = Number.NEGATIVE_INFINITY;
  private lastPublished = Number.NEGATIVE_INFINITY;
  private disposed = false;
  private readonly stats_: SessionStats = {
    deviceRequests: 0,
    devicesLost: 0,
    gpuFrames: 0,
    cpuFrames: 0,
    staleDropped: 0,
    lostResultsDiscarded: 0,
  };

  private readonly provider: DeviceProvider;
  private readonly grid: TileGrid;
  private readonly options: SessionOptions;
  private readonly onFrame: (frame: Frame) => void;

  constructor(provider: DeviceProvider, grid: TileGrid, options: SessionOptions, onFrame: (frame: Frame) => void) {
    this.provider = provider;
    this.grid = grid;
    this.options = options;
    this.onFrame = onFrame;
  }

  get stats(): Readonly<SessionStats> {
    return { ...this.stats_ };
  }

  get latestPublished(): number {
    return this.lastPublished;
  }

  async render(revision: number, request: GpuCompositeRequest): Promise<RenderOutcome> {
    if (this.disposed) throw new Error('session disposed');
    if (!Number.isSafeInteger(revision) || revision <= this.lastSubmitted) {
      throw new Error(`revision ${revision} must be an integer greater than ${this.lastSubmitted}`);
    }
    this.lastSubmitted = revision;

    let produced: { pixels: Float32Array; path: 'gpu' | 'cpu'; generation: number } | undefined;
    // Each pass either produces a result, refuses, or observes a new loss; losses are bounded
    // by maxDeviceRecreations, after which ensureDevice returns null and the CPU path ends it.
    while (!produced) {
      // A render in flight when dispose() runs must not request a new device.
      if (this.disposed) throw new Error('session disposed');
      const live = await this.ensureDevice();
      if (this.disposed) throw new Error('session disposed');
      if (!live) {
        const cpu = this.renderCpu(request);
        if (cpu.status === 'refused') return cpu;
        produced = { pixels: cpu.pixels, path: 'cpu', generation: 0 };
        break;
      }
      let result: GpuRunResult;
      try {
        result = await (this.options.runner ?? runGpuCompositeCached)(live.device, this.grid, request, this.options);
      } catch (error) {
        // The runner can fail on a lost device before `device.lost` has resolved, so give the
        // loss a bounded grace period to arrive before treating the error as a real failure.
        if (await this.lostWithin(live, this.options.lossGraceMs ?? 100)) {
          if (!this.disposed) this.stats_.lostResultsDiscarded++;
          continue;
        }
        throw error;
      }
      if (this.lostGenerations.has(live.generation)) {
        if (!this.disposed) this.stats_.lostResultsDiscarded++;
        continue;
      }
      if (result.status === 'refused') return result;
      produced = { pixels: result.pixels, path: 'gpu', generation: live.generation };
    }

    if (revision <= this.lastPublished) {
      this.stats_.staleDropped++;
      return { status: 'stale', revision, latestPublished: this.lastPublished };
    }
    this.lastPublished = revision;
    const frame: Frame = { revision, ...produced };
    if (frame.path === 'gpu') this.stats_.gpuFrames++;
    else this.stats_.cpuFrames++;
    this.onFrame(frame);
    return { status: 'published', frame };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const live = this.live;
    this.live = null;
    if (live) {
      this.lostGenerations.add(live.generation); // our own destroy is not a loss to recover from
      live.device.destroy();
    }
  }

  private async lostWithin(live: Live, ms: number): Promise<boolean> {
    if (this.lostGenerations.has(live.generation)) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lost = await Promise.race([
      live.device.lost.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
    clearTimeout(timer);
    if (lost) this.markLost(live);
    return lost;
  }

  private markLost(live: Live): void {
    if (this.lostGenerations.has(live.generation)) return;
    this.lostGenerations.add(live.generation);
    this.stats_.devicesLost++;
    if (this.live === live) this.live = null;
  }

  private ensureDevice(): Promise<Live | null> {
    if (this.live && !this.lostGenerations.has(this.live.generation)) return Promise.resolve(this.live);
    if (this.pendingDevice) return this.pendingDevice;
    const maxRecreations = this.options.maxDeviceRecreations ?? 2;
    // The first device is not a recreation.
    if (this.stats_.deviceRequests > maxRecreations) return Promise.resolve(null);
    this.pendingDevice = this.provider()
      .catch(() => null)
      .then((device) => {
        this.pendingDevice = null;
        this.stats_.deviceRequests++;
        if (!device) {
          // No device now: count the attempt so a provider that keeps failing ends on the CPU.
          return null;
        }
        if (this.disposed) {
          device.destroy();
          return null;
        }
        const live: Live = { device, generation: ++this.generation };
        this.live = live;
        void device.lost.then(() => this.markLost(live));
        return live;
      });
    return this.pendingDevice;
  }

  private renderCpu(
    request: GpuCompositeRequest
  ): { status: 'done'; pixels: Float32Array } | Extract<GpuRunResult, { status: 'refused' }> {
    const result =
      request.mode === 'normal'
        ? compositeNormalTiled(this.grid, request.layers)
        : translateCloneTiled(this.grid, request.source, request.dx, request.dy);
    if (result.status === 'refused') return { status: 'refused', reason: 'nonresident', tile: result.tile };
    return { status: 'done', pixels: assembleTiles(this.grid, result.tiles).pixels };
  }
}
