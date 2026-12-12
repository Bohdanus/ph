/**
 * GPU leak auditor (PEWORK-213).
 *
 * Wraps `device.createTexture` and `device.createBuffer`, counts what is allocated and what is
 * destroyed, and compares the live totals before and after N operations. An operation that leaves
 * more live resources or more live bytes than it found has leaked.
 *
 * What a "byte" is here, and what it is not. The count is REQUESTED bytes computed from the
 * descriptor, not what the driver holds:
 *  - buffer: `size`;
 *  - texture: the sum over mip levels `l` of
 *    `max(1, width >> l) * max(1, height >> l) * layers * sampleCount * bytesPerTexel(format)`,
 *    where `layers` is `depthOrArrayLayers` for a 2d texture and, for a 3d texture, the depth is
 *    halved per level like the other two sides (`max(1, depth >> l)`). 1d textures use height 1.
 * Limits, all deliberate:
 *  - formats with no fixed uncompressed size (block-compressed `bc*`, `etc2*`, `astc*`, the
 *    implementation-defined `depth24plus` family, `depth32float-stencil8`, and any name this table
 *    does not know) have `bytes: null`. They still count as live RESOURCES, so a leak of one is
 *    caught by the count, but contribute 0 to the byte total and are tallied in `unknownLiveCount`;
 *  - driver padding, alignment, residency and GPU-side compression are not seen. The auditor
 *    measures whether the code destroys what it creates, not how much memory the driver used;
 *  - only resources created through the wrapped device are seen. A texture from
 *    `context.getCurrentTexture()`, one made before `instrumentDevice`, or one made through a
 *    function reference captured earlier is invisible;
 *  - `device.destroy()` releases everything created through the wrapper (the browser frees it);
 *  - a resource dropped without `destroy()` counts as live until the process ends: JavaScript
 *    garbage collection is not modelled, so the auditor enforces the explicit `destroy()` rule.
 *
 * There is no OPFS slab bitmap in this repository, so none is audited; see the harness document.
 *
 * The ledger itself (`AllocationLedger`) holds no GPU object, so every rule is unit-testable.
 */

export type ResourceKind = 'texture' | 'buffer';

/** Bytes per texel for the uncompressed colour formats the harness can size. */
const TEXEL_BYTES: Readonly<Record<string, number>> = {
  r8unorm: 1,
  r8snorm: 1,
  r8uint: 1,
  r8sint: 1,
  rg8unorm: 2,
  rg8snorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  r16unorm: 2,
  r16snorm: 2,
  r16uint: 2,
  r16sint: 2,
  r16float: 2,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  rgba8snorm: 4,
  rgba8uint: 4,
  rgba8sint: 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rgb9e5ufloat: 4,
  rgb10a2uint: 4,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
  r32uint: 4,
  r32sint: 4,
  r32float: 4,
  rg16unorm: 4,
  rg16snorm: 4,
  rg16uint: 4,
  rg16sint: 4,
  rg16float: 4,
  rg32uint: 8,
  rg32sint: 8,
  rg32float: 8,
  rgba16unorm: 8,
  rgba16snorm: 8,
  rgba16uint: 8,
  rgba16sint: 8,
  rgba16float: 8,
  rgba32uint: 16,
  rgba32sint: 16,
  rgba32float: 16,
  stencil8: 1,
  depth16unorm: 2,
  depth32float: 4,
};

/** The subset of a `GPUTextureDescriptor` the byte formula reads. */
export type TextureShape = {
  size: unknown;
  format: string;
  mipLevelCount?: number;
  sampleCount?: number;
  dimension?: string;
};

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** `size` as `[width, height, depthOrLayers]`, or null when it is not a valid texture size. */
function extent(size: unknown): [number, number, number] | null {
  if (Array.isArray(size)) {
    if (!isCount(size[0])) return null;
    const height = size[1] === undefined ? 1 : size[1];
    const depth = size[2] === undefined ? 1 : size[2];
    return isCount(height) && isCount(depth) ? [size[0], height, depth] : null;
  }
  if (size !== null && typeof size === 'object') {
    const s = size as { width?: unknown; height?: unknown; depthOrArrayLayers?: unknown };
    const height = s.height === undefined ? 1 : s.height;
    const depth = s.depthOrArrayLayers === undefined ? 1 : s.depthOrArrayLayers;
    return isCount(s.width) && isCount(height) && isCount(depth) ? [s.width, height, depth] : null;
  }
  return null;
}

/** Requested bytes of a texture, or null when its size cannot be computed (see the file comment). */
export function textureBytes(shape: TextureShape): number | null {
  const perTexel = TEXEL_BYTES[shape.format];
  const dims = extent(shape.size);
  if (perTexel === undefined || dims === null) return null;
  const mips = shape.mipLevelCount === undefined ? 1 : shape.mipLevelCount;
  const samples = shape.sampleCount === undefined ? 1 : shape.sampleCount;
  if (!isCount(mips) || !isCount(samples)) return null;
  const dimension = shape.dimension ?? '2d';
  if (dimension !== '1d' && dimension !== '2d' && dimension !== '3d') return null;
  const [width, height0, depth0] = dims;
  const height = dimension === '1d' ? 1 : height0;
  const depth = dimension === '1d' ? 1 : depth0;
  let total = 0;
  for (let level = 0; level < mips; level++) {
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    const d = dimension === '3d' ? Math.max(1, depth >> level) : depth;
    total += w * h * d * samples * perTexel;
  }
  return total;
}

/** Requested bytes of a buffer, or null when `size` is not a non-negative integer. */
export function bufferBytes(descriptor: { size: unknown }): number | null {
  const size = descriptor.size;
  return typeof size === 'number' && Number.isInteger(size) && size >= 0 ? size : null;
}

export type LedgerEntry = {
  id: number;
  kind: ResourceKind;
  /** Requested bytes, or null when they cannot be computed. */
  bytes: number | null;
  label: string | null;
};

export type KindTotals = { liveCount: number; liveBytes: number };

export type LedgerSnapshot = {
  createdCount: number;
  destroyedCount: number;
  liveCount: number;
  liveBytes: number;
  /** Live resources whose bytes are null: counted in `liveCount`, absent from `liveBytes`. */
  unknownLiveCount: number;
  /** The largest `liveBytes` seen since the ledger was made or its peak last reset (`auditOperations` resets it). */
  peakLiveBytes: number;
  byKind: Record<ResourceKind, KindTotals>;
};

export class AllocationLedger {
  /** Live resources only: a released entry is removed, so a second release finds nothing. */
  private readonly live = new Map<number, LedgerEntry>();
  private nextId = 1;
  private created = 0;
  private destroyed = 0;
  private peak = 0;
  private readonly totals: Record<ResourceKind, KindTotals> = {
    texture: { liveCount: 0, liveBytes: 0 },
    buffer: { liveCount: 0, liveBytes: 0 },
  };
  private unknownLive = 0;

  /** Records an allocation and returns its id. */
  allocate(kind: ResourceKind, bytes: number | null, label: string | null = null): number {
    const id = this.nextId++;
    this.live.set(id, { id, kind, bytes, label });
    this.created += 1;
    this.totals[kind].liveCount += 1;
    if (bytes === null) this.unknownLive += 1;
    else this.totals[kind].liveBytes += bytes;
    const liveBytes = this.totals.texture.liveBytes + this.totals.buffer.liveBytes;
    if (liveBytes > this.peak) this.peak = liveBytes;
    return id;
  }

  /** Marks one resource destroyed. Destroying an id twice, or an unknown id, changes nothing; returns whether it did. */
  release(id: number): boolean {
    const entry = this.live.get(id);
    if (!entry) return false;
    this.live.delete(id);
    this.destroyed += 1;
    this.totals[entry.kind].liveCount -= 1;
    if (entry.bytes === null) this.unknownLive -= 1;
    else this.totals[entry.kind].liveBytes -= entry.bytes;
    return true;
  }

  /** Marks every live resource destroyed, as `device.destroy()` does. Returns how many. */
  releaseAll(): number {
    let n = 0;
    for (const id of [...this.live.keys()]) if (this.release(id)) n += 1;
    return n;
  }

  /**
   * Starts a new peak window: the peak becomes the bytes live right now. `auditOperations` calls it
   * so the peak it reports belongs to the audited run, not to everything the ledger has ever held.
   */
  resetPeak(): void {
    this.peak = this.totals.texture.liveBytes + this.totals.buffer.liveBytes;
  }

  /** The live resources, in allocation order. */
  liveEntries(): LedgerEntry[] {
    return [...this.live.values()];
  }

  snapshot(): LedgerSnapshot {
    const { texture, buffer } = this.totals;
    return {
      createdCount: this.created,
      destroyedCount: this.destroyed,
      liveCount: texture.liveCount + buffer.liveCount,
      liveBytes: texture.liveBytes + buffer.liveBytes,
      unknownLiveCount: this.unknownLive,
      peakLiveBytes: this.peak,
      byKind: { texture: { ...texture }, buffer: { ...buffer } },
    };
  }
}

export type LeakAllowance = {
  /** Live resources the run may leave beyond what it found. Default 0. */
  count?: number;
  /** Live bytes the run may leave beyond what it found. Default 0. */
  bytes?: number;
};

export type LeakVerdict = {
  leaked: boolean;
  /** `after - before`, live resources. */
  deltaCount: number;
  /** `after - before`, live bytes. */
  deltaBytes: number;
  deltaTextures: number;
  deltaBuffers: number;
  /** One line naming what grew, empty when nothing leaked. */
  message: string;
};

/** Compares two snapshots. A run leaked when live resources OR live bytes grew by more than the allowance. */
export function compareSnapshots(
  before: LedgerSnapshot,
  after: LedgerSnapshot,
  allow: LeakAllowance = {}
): LeakVerdict {
  const allowCount = allow.count ?? 0;
  const allowBytes = allow.bytes ?? 0;
  const deltaCount = after.liveCount - before.liveCount;
  const deltaBytes = after.liveBytes - before.liveBytes;
  const deltaTextures = after.byKind.texture.liveCount - before.byKind.texture.liveCount;
  const deltaBuffers = after.byKind.buffer.liveCount - before.byKind.buffer.liveCount;
  const leaked = deltaCount > allowCount || deltaBytes > allowBytes;
  return {
    leaked,
    deltaCount,
    deltaBytes,
    deltaTextures,
    deltaBuffers,
    message: leaked
      ? `leaked ${deltaCount} live resource(s) (${deltaTextures} texture(s), ${deltaBuffers} buffer(s)) and ${deltaBytes} byte(s)`
      : '',
  };
}

export type AuditResult = LeakVerdict & {
  iterations: number;
  before: LedgerSnapshot;
  after: LedgerSnapshot;
  /** Peak live bytes reached during THIS run, counting what was already live (informational: a high peak is not a leak). */
  peakLiveBytes: number;
};

/**
 * Runs `operation` `iterations` times (each call gets its index) and compares the ledger before and
 * after. An operation that throws rejects the audit and produces no verdict, so a failing operation
 * cannot masquerade as a clean one.
 */
export async function auditOperations(
  ledger: AllocationLedger,
  operation: (iteration: number) => void | Promise<void>,
  iterations: number,
  allow: LeakAllowance = {}
): Promise<AuditResult> {
  const before = ledger.snapshot();
  ledger.resetPeak();
  for (let i = 0; i < iterations; i++) await operation(i);
  const after = ledger.snapshot();
  return { ...compareSnapshots(before, after, allow), iterations, before, after, peakLiveBytes: after.peakLiveBytes };
}

type Destroyable = { destroy(): void };

/** What `instrumentDevice` needs from a device. */
export type InstrumentableDevice = {
  createTexture(descriptor: never): unknown;
  createBuffer(descriptor: never): unknown;
  destroy(): void;
};

export type Instrumentation = {
  ledger: AllocationLedger;
  /** Puts the device's own methods back. Resources already created keep their wrapped `destroy`. */
  restore(): void;
};

/**
 * Wraps `device.createTexture`, `device.createBuffer` and `device.destroy` with versions that record
 * into a ledger, then call the real method. The wrapped `destroy` of each returned resource marks it
 * released and then calls the real `destroy`. Instrument a device once, before anything allocates.
 */
export function instrumentDevice(device: InstrumentableDevice, ledger = new AllocationLedger()): Instrumentation {
  const original = {
    createTexture: device.createTexture,
    createBuffer: device.createBuffer,
    destroy: device.destroy,
  };
  const labelOf = (descriptor: unknown): string | null => {
    const label = (descriptor as { label?: unknown } | null)?.label;
    return typeof label === 'string' && label !== '' ? label : null;
  };
  const track = (resource: unknown, kind: ResourceKind, bytes: number | null, descriptor: unknown): unknown => {
    const id = ledger.allocate(kind, bytes, labelOf(descriptor));
    const target = resource as Destroyable;
    const realDestroy = target.destroy;
    target.destroy = function destroy(this: unknown) {
      ledger.release(id);
      return realDestroy.call(this);
    };
    return resource;
  };
  device.createTexture = function createTexture(this: unknown, descriptor: never) {
    const resource = original.createTexture.call(device, descriptor);
    return track(resource, 'texture', textureBytes(descriptor as TextureShape), descriptor);
  } as typeof device.createTexture;
  device.createBuffer = function createBuffer(this: unknown, descriptor: never) {
    const resource = original.createBuffer.call(device, descriptor);
    return track(resource, 'buffer', bufferBytes(descriptor as { size: unknown }), descriptor);
  } as typeof device.createBuffer;
  device.destroy = function destroy(this: unknown) {
    ledger.releaseAll();
    return original.destroy.call(device);
  };
  return {
    ledger,
    restore() {
      device.createTexture = original.createTexture;
      device.createBuffer = original.createBuffer;
      device.destroy = original.destroy;
    },
  };
}
