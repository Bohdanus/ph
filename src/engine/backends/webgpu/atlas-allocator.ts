/**
 * Tile atlas slot allocator (PH-08, PEWORK-88, slice 1). Pure bookkeeping: no GPU objects, so
 * every rule is unit-testable. A later slice backs each bank with a 2D-array texture.
 *
 * Model:
 *  - A bank is one texture array of `slicesPerBank` square tiles of one format. Banks open lazily,
 *    up to `maxBanks`, and only while the whole tracked footprint fits `budgetBytes`.
 *  - A slot is (bank, slice). Each time a slot is handed out its generation increases, so a
 *    `SlotRef` held past a release can never address the slot's next contents (`isCurrent`).
 *  - GPU work is counted in epochs. `beginSubmission()` returns the epoch of the next queue
 *    submission; slots and reservations that submission reads or writes are pinned to it. When
 *    the queue reports that work done, `retire(epoch)` is called. WebGPU completes submissions in
 *    order, so retirement is monotonic.
 *  - Releasing a pinned slot does not free it: it waits ("retiring") until its last pinned epoch
 *    retires. Only then can it be handed out again. The same holds for scratch and readback
 *    reservations. This is what prevents use-after-retire when an operation is cancelled while an
 *    earlier submission can still read its inputs.
 *  - `planFootprint` answers, without changing anything, whether a dispatch's new slots, scratch
 *    and readback fit; callers refuse before dispatch instead of failing part way.
 *
 * Limits are the legal sizes the device accepts, not free memory. The budget is the prototype's
 * own declared ceiling and the only thing this allocator promises to respect.
 */

export type AtlasFormat = 'rgba8unorm' | 'rgba16float' | 'rgba32float';

export const BYTES_PER_TEXEL: Readonly<Record<AtlasFormat, number>> = Object.freeze({
  rgba8unorm: 4,
  rgba16float: 8,
  rgba32float: 16,
});

export type AtlasConfig = Readonly<{
  format: AtlasFormat;
  /** Tile side in texels. */
  tileSize: number;
  /** Array layers per bank texture. */
  slicesPerBank: number;
  maxBanks: number;
  /** Ceiling for banks plus scratch and readback reservations, in bytes. */
  budgetBytes: number;
  /** Mip levels per bank, including level 0. Defaults to 1. */
  mipLevelCount?: number;
}>;

/** The device limits the configuration must respect (from `GPUDevice.limits`). */
export type AtlasDeviceLimits = Readonly<{
  maxTextureDimension2D: number;
  maxTextureArrayLayers: number;
}>;

export type SlotRef = Readonly<{ bank: number; slice: number; generation: number }>;

export type AllocationRefusal = { refused: 'atlas-full' | 'over-budget'; neededBytes: number; availableBytes: number };

export type ReservationKind = 'scratch' | 'readback';

export type ReservationRef = Readonly<{ id: number; kind: ReservationKind; bytes: number }>;

export class AtlasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AtlasError';
  }
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new AtlasError(`${name} must be a positive integer`);
}

/** Bytes one bank occupies, summing every mip level of every slice. */
export function bankBytes(config: AtlasConfig): number {
  const mips = config.mipLevelCount ?? 1;
  let perSlice = 0;
  for (let level = 0; level < mips; level++) {
    const side = Math.max(1, config.tileSize >> level);
    perSlice += side * side * BYTES_PER_TEXEL[config.format];
  }
  return perSlice * config.slicesPerBank;
}

/** Throws unless the configuration is internally consistent and legal for `limits`. */
export function assertAtlasConfig(config: AtlasConfig, limits?: AtlasDeviceLimits): void {
  if (!(config.format in BYTES_PER_TEXEL)) throw new AtlasError(`unsupported atlas format ${String(config.format)}`);
  positiveInteger(config.tileSize, 'tileSize');
  positiveInteger(config.slicesPerBank, 'slicesPerBank');
  positiveInteger(config.maxBanks, 'maxBanks');
  positiveInteger(config.budgetBytes, 'budgetBytes');
  const mips = config.mipLevelCount ?? 1;
  positiveInteger(mips, 'mipLevelCount');
  if (mips > Math.floor(Math.log2(config.tileSize)) + 1) {
    throw new AtlasError(`mipLevelCount ${mips} exceeds the full chain for a ${config.tileSize}-texel tile`);
  }
  if (limits) {
    if (config.tileSize > limits.maxTextureDimension2D) {
      throw new AtlasError(`tileSize ${config.tileSize} exceeds maxTextureDimension2D ${limits.maxTextureDimension2D}`);
    }
    if (config.slicesPerBank > limits.maxTextureArrayLayers) {
      throw new AtlasError(
        `slicesPerBank ${config.slicesPerBank} exceeds maxTextureArrayLayers ${limits.maxTextureArrayLayers}`
      );
    }
  }
  if (bankBytes(config) > config.budgetBytes) {
    throw new AtlasError(`one bank (${bankBytes(config)} bytes) does not fit the budget (${config.budgetBytes})`);
  }
}

type SlotState = { generation: number; state: 'free' | 'live' | 'retiring'; pinnedUntil: number };

type Reservation = { ref: ReservationRef; released: boolean; pinnedUntil: number };

export class AtlasAllocator {
  readonly config: AtlasConfig;
  private readonly banks: SlotState[][] = [];
  private readonly reservations = new Map<number, Reservation>();
  private reservedBytes = 0;
  private nextReservationId = 1;
  private submittedEpoch = 0;
  private retiredEpoch = 0;

  constructor(config: AtlasConfig, limits?: AtlasDeviceLimits) {
    assertAtlasConfig(config, limits);
    this.config = Object.freeze({ ...config });
  }

  /** Bytes currently tracked: open banks plus reservations not yet freed. */
  usedBytes(): number {
    return this.banks.length * bankBytes(this.config) + this.reservedBytes;
  }

  availableBytes(): number {
    return this.config.budgetBytes - this.usedBytes();
  }

  private freeSlotCount(): number {
    let n = 0;
    for (const bank of this.banks) for (const s of bank) if (s.state === 'free') n++;
    return n;
  }

  /**
   * Whether `newSlots` more tiles plus the given scratch and readback bytes fit right now,
   * counting banks that would have to open. Changes nothing.
   */
  planFootprint(request: { newSlots: number; scratchBytes?: number; readbackBytes?: number }): {
    fits: boolean;
    reason?: 'atlas-full' | 'over-budget';
    neededBytes: number;
    availableBytes: number;
    banksToOpen: number;
  } {
    const extra = (request.scratchBytes ?? 0) + (request.readbackBytes ?? 0);
    if (!Number.isSafeInteger(request.newSlots) || request.newSlots < 0 || !Number.isSafeInteger(extra) || extra < 0) {
      throw new AtlasError('footprint request must use non-negative integers');
    }
    const shortfall = Math.max(0, request.newSlots - this.freeSlotCount());
    const banksToOpen = Math.ceil(shortfall / this.config.slicesPerBank);
    const neededBytes = banksToOpen * bankBytes(this.config) + extra;
    const availableBytes = this.availableBytes();
    if (this.banks.length + banksToOpen > this.config.maxBanks) {
      return { fits: false, reason: 'atlas-full', neededBytes, availableBytes, banksToOpen };
    }
    if (neededBytes > availableBytes)
      return { fits: false, reason: 'over-budget', neededBytes, availableBytes, banksToOpen };
    return { fits: true, neededBytes, availableBytes, banksToOpen };
  }

  /** Hands out a free slot, opening a bank if needed and allowed. Lowest bank and slice first. */
  allocate(): SlotRef | AllocationRefusal {
    for (let bank = 0; bank < this.banks.length; bank++) {
      const slice = this.banks[bank].findIndex((s) => s.state === 'free');
      if (slice >= 0) return this.take(bank, slice);
    }
    const neededBytes = bankBytes(this.config);
    const availableBytes = this.availableBytes();
    if (this.banks.length >= this.config.maxBanks) return { refused: 'atlas-full', neededBytes, availableBytes };
    if (neededBytes > availableBytes) return { refused: 'over-budget', neededBytes, availableBytes };
    this.banks.push(
      Array.from({ length: this.config.slicesPerBank }, () => ({
        generation: 0,
        state: 'free' as const,
        pinnedUntil: 0,
      }))
    );
    return this.take(this.banks.length - 1, 0);
  }

  private take(bank: number, slice: number): SlotRef {
    const s = this.banks[bank][slice];
    s.generation += 1;
    s.state = 'live';
    s.pinnedUntil = 0;
    return Object.freeze({ bank, slice, generation: s.generation });
  }

  /** True only for the most recent handout of a slot that has not been released. */
  isCurrent(ref: SlotRef): boolean {
    const s = this.banks[ref.bank]?.[ref.slice];
    return s !== undefined && s.state === 'live' && s.generation === ref.generation;
  }

  private live(ref: SlotRef): SlotState {
    if (!this.isCurrent(ref)) {
      throw new AtlasError(`stale or released slot ${ref.bank}/${ref.slice}@${ref.generation}`);
    }
    return this.banks[ref.bank][ref.slice];
  }

  /** The epoch the next queue submission will carry. Pin everything it touches to it. */
  beginSubmission(): number {
    this.submittedEpoch += 1;
    return this.submittedEpoch;
  }

  private checkEpoch(epoch: number): void {
    if (!Number.isSafeInteger(epoch) || epoch <= this.retiredEpoch || epoch > this.submittedEpoch) {
      throw new AtlasError(
        `epoch ${epoch} is not in flight (retired up to ${this.retiredEpoch}, submitted up to ${this.submittedEpoch})`
      );
    }
  }

  /** Keeps `ref` from being reused until `epoch` retires. Throws for a stale ref. */
  pin(ref: SlotRef, epoch: number): void {
    const s = this.live(ref);
    this.checkEpoch(epoch);
    s.pinnedUntil = Math.max(s.pinnedUntil, epoch);
  }

  /**
   * Gives `ref` back. If a submission that has not retired still uses it, it becomes reusable only
   * after that epoch retires. Releasing a stale ref throws: it would free someone else's tile.
   */
  release(ref: SlotRef): void {
    const s = this.live(ref);
    s.state = s.pinnedUntil > this.retiredEpoch ? 'retiring' : 'free';
  }

  /** Records that every submission up to and including `epoch` has finished on the GPU. */
  retire(epoch: number): void {
    this.checkEpoch(epoch);
    this.retiredEpoch = epoch;
    for (const bank of this.banks) {
      for (const s of bank) if (s.state === 'retiring' && s.pinnedUntil <= epoch) s.state = 'free';
    }
    for (const [id, r] of this.reservations) {
      if (r.released && r.pinnedUntil <= epoch) this.dropReservation(id, r);
    }
  }

  /** Reserves scratch or readback memory under the same budget. */
  reserve(kind: ReservationKind, bytes: number): ReservationRef | AllocationRefusal {
    positiveInteger(bytes, 'reservation bytes');
    const availableBytes = this.availableBytes();
    if (bytes > availableBytes) return { refused: 'over-budget', neededBytes: bytes, availableBytes };
    const ref = Object.freeze({ id: this.nextReservationId++, kind, bytes });
    this.reservations.set(ref.id, { ref, released: false, pinnedUntil: 0 });
    this.reservedBytes += bytes;
    return ref;
  }

  pinReservation(ref: ReservationRef, epoch: number): void {
    const r = this.reservations.get(ref.id);
    if (!r || r.released) throw new AtlasError(`reservation ${ref.id} is not held`);
    this.checkEpoch(epoch);
    r.pinnedUntil = Math.max(r.pinnedUntil, epoch);
  }

  /** Returns a reservation's bytes to the budget once no unretired submission uses it. */
  releaseReservation(ref: ReservationRef): void {
    const r = this.reservations.get(ref.id);
    if (!r || r.released) throw new AtlasError(`reservation ${ref.id} is not held`);
    r.released = true;
    if (r.pinnedUntil <= this.retiredEpoch) this.dropReservation(ref.id, r);
  }

  private dropReservation(id: number, r: Reservation): void {
    this.reservations.delete(id);
    this.reservedBytes -= r.ref.bytes;
  }

  stats() {
    let live = 0;
    let retiring = 0;
    let free = 0;
    for (const bank of this.banks) {
      for (const s of bank) {
        if (s.state === 'live') live++;
        else if (s.state === 'retiring') retiring++;
        else free++;
      }
    }
    return {
      banks: this.banks.length,
      live,
      retiring,
      free,
      reservations: this.reservations.size,
      usedBytes: this.usedBytes(),
      submittedEpoch: this.submittedEpoch,
      retiredEpoch: this.retiredEpoch,
    };
  }
}

export function isRefusal(value: SlotRef | ReservationRef | AllocationRefusal): value is AllocationRefusal {
  return 'refused' in value;
}
