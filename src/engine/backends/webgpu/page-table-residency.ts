/**
 * Page-table residency contract (PH-39, PEWORK-252). Pure bookkeeping on top of the slice-1 atlas
 * allocator: no GPU objects, so every rule is unit-testable. It settles four things the compositor
 * only implies today.
 *
 * 1. What a tile reads as. A tile is `empty` (no content: logical zero, no slot), `resident` (a slot
 *    holds its pixels) or `swapped` (it has content, but not in the atlas). The table entry for
 *    `empty` and `swapped` tiles is (-1, -1). CONTRACT: a dispatch never reads a `swapped` tile. It
 *    is refused before any GPU work (`dispatch`), and the caller restores the tile first. That is the
 *    guaranteed-resident precondition the compositor already enforces (`planTiles`, 'nonresident'),
 *    so the shader needs no flag branch and a hole never hides a missing tile. A missing-flag branch
 *    stays an unmeasured alternative.
 * 2. Why the shader cannot be the safety net. An entry whose slice is outside its bank does not fail:
 *    on the probed adapter it read the bank's last layer (another tile's pixels), and an adapter may
 *    zero it instead (`resolveEntry` models both). Correctness comes from the update order below and
 *    from `validate` (CPU) and the generation check (debug shader), never from the sample.
 * 3. The update order. Making a tile resident writes the atlas slot FIRST and publishes the entry
 *    second. Evicting clears the entry FIRST and releases the slot second; the allocator keeps a slot
 *    pinned by an unretired submission out of circulation, so an in-flight dispatch keeps reading its
 *    own tile. A dispatch also snapshots the table words it was submitted with. Table updates must
 *    reach the GPU in queue order (`queue.writeBuffer` or a copy in command order), never through a
 *    mapped buffer while a submission is in flight (reasoned; not verified on a real adapter).
 * 4. Whole-layer operations. A layer larger than the cap is processed in batches. `planLayerBatches`
 *    returns, for each batch, the core tiles it writes and the pin set it needs resident: the core
 *    grown by the kernel halo (apron) clipped to the layer, plus optionally one output slot per core
 *    tile. `runLayerBatches` drives batches through a `LayerResidency` under the real allocator.
 *
 * Binding layout and the debug generation check are at the end of the file.
 */
import { type AllocationRefusal, type SlotRef, type AtlasAllocator, isRefusal } from './atlas-allocator';
import { MAX_BANKS } from './composite-gpu';
import {
  type PixelRect,
  type TileCoord,
  TILE_SIZE,
  assertPixelRect,
  growRect,
  intersectRects,
  tileKey,
  tilesCovering,
} from '../../raster/tile-address';

export class ResidencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResidencyError';
  }
}

const positiveInteger = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value < 1) throw new ResidencyError(`${name} must be a positive integer`);
};

/** The most tiles one layer's table may hold in this model. */
export const MAX_TABLE_TILES = 1 << 22;

// ---------------------------------------------------------------------------------------------
// The table and what an entry reads as

export type PageEntry = Readonly<{ bank: number; slice: number }>;

/** The entry of a tile with no slot. It reads as transparent zero. */
export const EMPTY_ENTRY: PageEntry = Object.freeze({ bank: -1, slice: -1 });

/** One layer's table as the compositor binds it: a vec2<i32> (bank, slice) per tile, row-major. */
export class PageTable {
  readonly tilesX: number;
  readonly tilesY: number;
  private readonly words: Int32Array;

  constructor(tilesX: number, tilesY: number) {
    positiveInteger(tilesX, 'tilesX');
    positiveInteger(tilesY, 'tilesY');
    if (tilesX * tilesY > MAX_TABLE_TILES) throw new ResidencyError('the table is larger than the model allows');
    this.tilesX = tilesX;
    this.tilesY = tilesY;
    this.words = new Int32Array(tilesX * tilesY * 2).fill(-1);
  }

  private index(tile: TileCoord): number {
    const { tx, ty } = tile;
    if (!Number.isInteger(tx) || !Number.isInteger(ty) || tx < 0 || ty < 0 || tx >= this.tilesX || ty >= this.tilesY) {
      throw new ResidencyError(`tile ${tileKey(tile)} is outside the ${this.tilesX}x${this.tilesY} grid`);
    }
    return (ty * this.tilesX + tx) * 2;
  }

  entry(tile: TileCoord): PageEntry {
    const i = this.index(tile);
    return { bank: this.words[i], slice: this.words[i + 1] };
  }

  set(tile: TileCoord, bank: number, slice: number): void {
    if (!Number.isSafeInteger(bank) || !Number.isSafeInteger(slice) || bank < 0 || slice < 0) {
      throw new ResidencyError('an entry names a bank and a slice that are not negative');
    }
    const i = this.index(tile);
    this.words[i] = bank;
    this.words[i + 1] = slice;
  }

  clear(tile: TileCoord): void {
    const i = this.index(tile);
    this.words[i] = -1;
    this.words[i + 1] = -1;
  }

  /** A copy of the buffer contents: what a submission made now would read. */
  toWords(): Int32Array {
    return this.words.slice();
  }
}

export type StalePolicy = 'clamp' | 'zero';

export type ResolvedRead =
  Readonly<{ kind: 'hole'; stale: boolean }> | Readonly<{ kind: 'slot'; bank: number; slice: number; stale: boolean }>;

/**
 * What the shader's resolver reads for one entry, on an adapter that clamps (`clamp`, the probed
 * behavior) or returns zero (`zero`) for a slice past its bank. `stale` marks a read the contract
 * forbids: the caller must never rely on either outcome.
 */
export function resolveEntry(entry: PageEntry, bankLayers: readonly number[], policy: StalePolicy): ResolvedRead {
  if (entry.bank === -1 && entry.slice === -1) return { kind: 'hole', stale: false };
  if (entry.bank < 0 || entry.slice < 0 || entry.bank >= bankLayers.length) return { kind: 'hole', stale: true };
  const layers = bankLayers[entry.bank];
  if (entry.slice < layers) return { kind: 'slot', bank: entry.bank, slice: entry.slice, stale: false };
  if (policy === 'zero') return { kind: 'hole', stale: true };
  return { kind: 'slot', bank: entry.bank, slice: layers - 1, stale: true };
}

// ---------------------------------------------------------------------------------------------
// The atlas contents (a stand-in for the GPU textures) and the per-layer residency protocol

/** What the atlas slots hold, by slot. Stands in for texture writes so reads can be checked. */
export class AtlasContents {
  private readonly cells = new Map<string, { generation: number; content: string }>();

  write(slot: SlotRef, content: string): void {
    this.cells.set(`${slot.bank}/${slot.slice}`, { generation: slot.generation, content });
  }

  read(bank: number, slice: number): { generation: number; content: string } | undefined {
    return this.cells.get(`${bank}/${slice}`);
  }

  /** True when the slot's current handout has been written. */
  written(slot: SlotRef): boolean {
    return this.cells.get(`${slot.bank}/${slot.slice}`)?.generation === slot.generation;
  }
}

export type TileState = 'empty' | 'resident' | 'swapped';

export type ResidencyProblem = Readonly<{
  tile: TileCoord;
  problem: 'out-of-range' | 'entry-mismatch' | 'stale-slot' | 'entry-without-slot' | 'slot-without-entry';
}>;

export type DispatchResult =
  | Readonly<{
      status: 'ok';
      epoch: number;
      /** The slot each resident pinned tile is read from, by tile key. Empty tiles are absent. */
      reads: ReadonlyMap<string, SlotRef>;
      /** The table words this submission sees, fixed at submission. */
      table: Int32Array;
    }>
  | Readonly<{ status: 'refused'; reason: 'nonresident'; tile: TileCoord }>;

export type PrepareResult =
  | Readonly<{ status: 'ok'; restored: number; evicted: number; outputs: readonly SlotRef[] }>
  | Readonly<{ status: 'refused'; reason: 'atlas-full' | 'over-budget'; tile: TileCoord | null; retiring: number }>;

export class LayerResidency {
  readonly allocator: AtlasAllocator;
  readonly table: PageTable;
  readonly atlas: AtlasContents;
  private readonly states = new Map<string, TileState>();
  private readonly slots = new Map<string, SlotRef>();
  private readonly lastUse = new Map<string, number>();
  private clock = 0;

  constructor(allocator: AtlasAllocator, tilesX: number, tilesY: number, atlas: AtlasContents = new AtlasContents()) {
    this.allocator = allocator;
    this.table = new PageTable(tilesX, tilesY);
    this.atlas = atlas;
  }

  state(tile: TileCoord): TileState {
    this.table.entry(tile); // validates the coordinate
    return this.states.get(tileKey(tile)) ?? 'empty';
  }

  slotOf(tile: TileCoord): SlotRef | undefined {
    return this.slots.get(tileKey(tile));
  }

  get residentCount(): number {
    return this.slots.size;
  }

  /** Declares that the tile has content that is not in the atlas, so a dispatch must restore it. */
  markSwapped(tile: TileCoord): void {
    const state = this.state(tile);
    if (state === 'resident') throw new ResidencyError(`tile ${tileKey(tile)} is resident: evict it instead`);
    this.states.set(tileKey(tile), 'swapped');
  }

  /**
   * Step two of making a tile resident: point its entry at a slot whose pixels were already
   * written. Refuses a slot that was not written, or that is no longer current.
   */
  publish(tile: TileCoord, slot: SlotRef): void {
    if (this.state(tile) === 'resident') throw new ResidencyError(`tile ${tileKey(tile)} is already resident`);
    if (!this.allocator.isCurrent(slot)) throw new ResidencyError('the slot is stale or released');
    if (!this.atlas.written(slot)) throw new ResidencyError('the slot was not written before its entry was published');
    this.table.set(tile, slot.bank, slot.slice);
    this.states.set(tileKey(tile), 'resident');
    this.slots.set(tileKey(tile), slot);
    this.lastUse.set(tileKey(tile), ++this.clock);
  }

  /** Allocates a slot, writes the tile's pixels into it, then publishes the entry. */
  makeResident(
    tile: TileCoord,
    content: string
  ): Readonly<{ status: 'ok'; slot: SlotRef }> | Readonly<{ status: 'refused'; refusal: AllocationRefusal }> {
    if (this.state(tile) === 'resident') throw new ResidencyError(`tile ${tileKey(tile)} is already resident`);
    const slot = this.allocator.allocate();
    if (isRefusal(slot)) return { status: 'refused', refusal: slot };
    this.atlas.write(slot, content);
    this.publish(tile, slot);
    return { status: 'ok', slot };
  }

  /**
   * Clears the entry first, then releases the slot. A slot an unretired submission still reads
   * stays out of circulation until that submission retires.
   */
  evict(tile: TileCoord): void {
    const key = tileKey(tile);
    const slot = this.slots.get(key);
    if (!slot || this.state(tile) !== 'resident') throw new ResidencyError(`tile ${key} is not resident`);
    this.table.clear(tile);
    this.allocator.release(slot);
    this.slots.delete(key);
    this.lastUse.delete(key);
    this.states.set(key, 'swapped');
  }

  /** The tile's content is gone: it becomes empty (logical zero). */
  discard(tile: TileCoord): void {
    if (this.state(tile) === 'resident') this.evict(tile);
    this.states.set(tileKey(tile), 'empty');
  }

  /**
   * Evicts the least recently used resident tile that is not in `keep`. A tile is used when it is
   * made resident and each time a dispatch reads it, so a tile just restored is not the first victim.
   */
  evictLeastRecentlyUsed(keep: ReadonlySet<string>): TileCoord | null {
    let victim: string | null = null;
    let oldest = Infinity;
    for (const key of this.slots.keys()) {
      if (keep.has(key)) continue;
      const used = this.lastUse.get(key) as number;
      if (used < oldest) {
        oldest = used;
        victim = key;
      }
    }
    if (victim === null) return null;
    const [tx, ty] = victim.split(',').map(Number);
    const tile = { tx, ty };
    this.evict(tile);
    return tile;
  }

  /**
   * Submits work that reads `pins` (and writes `outputs`). Refused before anything is pinned or an
   * epoch is spent when any pinned tile is `swapped`. Empty tiles need nothing.
   */
  dispatch(pins: readonly TileCoord[], outputs: readonly SlotRef[] = []): DispatchResult {
    const reads = new Map<string, SlotRef>();
    for (const tile of pins) {
      const state = this.state(tile);
      if (state === 'swapped') return { status: 'refused', reason: 'nonresident', tile };
      if (state !== 'resident') continue;
      const slot = this.slots.get(tileKey(tile)) as SlotRef;
      const entry = this.table.entry(tile);
      if (!this.allocator.isCurrent(slot) || entry.bank !== slot.bank || entry.slice !== slot.slice) {
        throw new ResidencyError(`tile ${tileKey(tile)} has an inconsistent entry or a stale slot`);
      }
      reads.set(tileKey(tile), slot);
    }
    const epoch = this.allocator.beginSubmission();
    for (const [key, slot] of reads) {
      this.allocator.pin(slot, epoch);
      this.lastUse.set(key, ++this.clock);
    }
    for (const slot of outputs) this.allocator.pin(slot, epoch);
    return { status: 'ok', epoch, reads, table: this.table.toWords() };
  }

  retire(epoch: number): void {
    this.allocator.retire(epoch);
  }

  /**
   * Makes every `swapped` tile of `pins` resident (`restore` returns its pixels) and reserves
   * `outputSlots` further slots, evicting least recently used tiles outside `pins` when the
   * atlas is full. Slots still held by an unretired submission cannot be evicted into use: when
   * nothing can be evicted the result is a refusal that reports how many slots are retiring.
   */
  prepare(pins: readonly TileCoord[], restore: (tile: TileCoord) => string, outputSlots = 0): PrepareResult {
    const keep = new Set(pins.map(tileKey));
    let restored = 0;
    let evicted = 0;
    const refuse = (tile: TileCoord | null, refusal: AllocationRefusal): PrepareResult => ({
      status: 'refused',
      reason: refusal.refused,
      tile,
      retiring: this.allocator.stats().retiring,
    });
    for (const tile of pins) {
      if (this.state(tile) !== 'swapped') continue;
      const content = restore(tile);
      for (;;) {
        const made = this.makeResident(tile, content);
        if (made.status === 'ok') break;
        if (this.evictLeastRecentlyUsed(keep) === null) return refuse(tile, made.refusal);
        evicted++;
      }
      restored++;
    }
    const outputs: SlotRef[] = [];
    for (let i = 0; i < outputSlots; i++) {
      for (;;) {
        const slot = this.allocator.allocate();
        if (!isRefusal(slot)) {
          outputs.push(slot);
          break;
        }
        if (this.evictLeastRecentlyUsed(keep) === null) {
          for (const held of outputs) this.allocator.release(held);
          return refuse(null, slot);
        }
        evicted++;
      }
    }
    return { status: 'ok', restored, evicted, outputs };
  }

  /** Cross-checks the table against the residency state and the allocator. Empty when sound. */
  validate(): ResidencyProblem[] {
    const problems: ResidencyProblem[] = [];
    for (let ty = 0; ty < this.table.tilesY; ty++) {
      for (let tx = 0; tx < this.table.tilesX; tx++) {
        const tile = { tx, ty };
        const entry = this.table.entry(tile);
        const slot = this.slots.get(tileKey(tile));
        const hole = entry.bank === -1 && entry.slice === -1;
        if (!slot) {
          if (!hole) problems.push({ tile, problem: 'entry-without-slot' });
          continue;
        }
        if (hole) {
          problems.push({ tile, problem: 'slot-without-entry' });
          continue;
        }
        if (entry.bank !== slot.bank || entry.slice !== slot.slice) {
          problems.push({ tile, problem: 'entry-mismatch' });
        } else if (!this.allocator.isCurrent(slot)) {
          problems.push({ tile, problem: 'stale-slot' });
        }
      }
    }
    return problems;
  }
}

// ---------------------------------------------------------------------------------------------
// Whole-layer operations: batches, pin sets and a runner

export type BatchPlanOptions = Readonly<{
  /** Slots one batch may hold: its pin set plus its output slots. */
  cap: number;
  /** Pixels sampled around the core (the kernel radius). */
  haloPx: number;
  /** `per-core-tile` also needs one new slot for each tile the batch writes. */
  outputs: 'none' | 'per-core-tile';
}>;

export type LayerBatch = Readonly<{
  /** The tiles this batch writes, row-major. */
  core: readonly TileCoord[];
  /** The tiles that must be resident (core and apron), row-major. */
  pins: readonly TileCoord[];
  outputSlots: number;
  slotsNeeded: number;
}>;

export type BatchPlan =
  | Readonly<{
      status: 'ok';
      batches: readonly LayerBatch[];
      /** The block of core tiles per batch, before clipping at the right and bottom edges. */
      block: Readonly<{ w: number; h: number }>;
      /** No plan can use fewer batches: each batch writes at most `cap` tiles. */
      universalLowerBound: number;
    }>
  | Readonly<{ status: 'cap-too-small'; needed: number; cap: number }>;

const ceilDiv = (a: number, b: number): number => Math.ceil(a / b);

/**
 * Splits a layer of `width` x `height` pixels into batches whose slot need never exceeds `cap`.
 * Batches are rectangular blocks of core tiles; among block shapes it picks the fewest batches,
 * then the largest block, then the narrowest. Edge batches have smaller pin sets than the bound the
 * shape was chosen with, and the plan records each batch's exact pin set.
 */
export function planLayerBatches(
  layer: Readonly<{ width: number; height: number }>,
  options: BatchPlanOptions
): BatchPlan {
  assertPixelRect({ x: 0, y: 0, width: layer.width, height: layer.height }, 'layer');
  positiveInteger(options.cap, 'cap');
  if (!Number.isSafeInteger(options.haloPx) || options.haloPx < 0) {
    throw new ResidencyError('haloPx must be a non-negative integer');
  }
  const tilesX = ceilDiv(layer.width, TILE_SIZE);
  const tilesY = ceilDiv(layer.height, TILE_SIZE);
  if (tilesX * tilesY > MAX_TABLE_TILES) throw new ResidencyError('the layer is larger than the model allows');
  const ring = ceilDiv(options.haloPx, TILE_SIZE);
  const withOutputs = options.outputs === 'per-core-tile';
  // An upper bound on one batch's slots for a w x h block: the grown block clipped to the layer.
  const worst = (w: number, h: number): number =>
    Math.min(w + 2 * ring, tilesX) * Math.min(h + 2 * ring, tilesY) + (withOutputs ? w * h : 0);

  let best: { w: number; h: number; count: number } | null = null;
  for (let w = 1; w <= tilesX; w++) {
    let h = 0;
    while (h < tilesY && worst(w, h + 1) <= options.cap) h++;
    if (h === 0) continue;
    const count = ceilDiv(tilesX, w) * ceilDiv(tilesY, h);
    if (best === null || count < best.count || (count === best.count && w * h > best.w * best.h)) {
      best = { w, h, count };
    }
  }
  if (best === null) return { status: 'cap-too-small', needed: worst(1, 1), cap: options.cap };

  const layerRect: PixelRect = { x: 0, y: 0, width: layer.width, height: layer.height };
  const batches: LayerBatch[] = [];
  for (let y0 = 0; y0 < tilesY; y0 += best.h) {
    for (let x0 = 0; x0 < tilesX; x0 += best.w) {
      const x1 = Math.min(x0 + best.w, tilesX);
      const y1 = Math.min(y0 + best.h, tilesY);
      const core: TileCoord[] = [];
      for (let ty = y0; ty < y1; ty++) for (let tx = x0; tx < x1; tx++) core.push({ tx, ty });
      const coreRect: PixelRect = {
        x: x0 * TILE_SIZE,
        y: y0 * TILE_SIZE,
        width: (x1 - x0) * TILE_SIZE,
        height: (y1 - y0) * TILE_SIZE,
      };
      const grown = intersectRects(growRect(coreRect, options.haloPx), layerRect) as PixelRect;
      const pins = tilesCovering(grown);
      const outputSlots = withOutputs ? core.length : 0;
      const slotsNeeded = pins.length + outputSlots;
      batches.push({ core, pins, outputSlots, slotsNeeded });
    }
  }
  return {
    status: 'ok',
    batches,
    block: { w: best.w, h: best.h },
    universalLowerBound: ceilDiv(tilesX * tilesY, options.cap),
  };
}

export type RunStats = Readonly<{
  batches: number;
  restores: number;
  evictions: number;
  /** The most slots live or retiring at any dispatch. */
  peakSlots: number;
  /** How many batches wrote each tile, by tile key. */
  written: ReadonlyMap<string, number>;
}>;

export type RunResult =
  | Readonly<{ status: 'ok'; stats: RunStats }>
  | Readonly<{
      status: 'refused';
      batch: number;
      reason: 'atlas-full' | 'over-budget' | 'nonresident';
      tile: TileCoord | null;
    }>;

/**
 * Runs `batches` in order against `residency`: restore what the pin set needs, dispatch, let the
 * work finish (`onDispatch` is the GPU work: it may read the atlas), release the batch's output
 * slots and retire. One submission is in flight at a time, so a pipelined plan must halve its cap.
 */
export function runLayerBatches(
  residency: LayerResidency,
  batches: readonly LayerBatch[],
  restore: (tile: TileCoord) => string,
  onDispatch?: (batch: LayerBatch, dispatch: Extract<DispatchResult, { status: 'ok' }>) => void
): RunResult {
  let restores = 0;
  let evictions = 0;
  let peakSlots = 0;
  const written = new Map<string, number>();
  for (let index = 0; index < batches.length; index++) {
    const batch = batches[index];
    const prepared = residency.prepare(batch.pins, restore, batch.outputSlots);
    if (prepared.status === 'refused')
      return { status: 'refused', batch: index, reason: prepared.reason, tile: prepared.tile };
    restores += prepared.restored;
    evictions += prepared.evicted;
    const dispatch = residency.dispatch(batch.pins, prepared.outputs);
    if (dispatch.status === 'refused')
      return { status: 'refused', batch: index, reason: dispatch.reason, tile: dispatch.tile };
    const stats = residency.allocator.stats();
    peakSlots = Math.max(peakSlots, stats.live);
    onDispatch?.(batch, dispatch);
    for (const tile of batch.core) written.set(tileKey(tile), (written.get(tileKey(tile)) ?? 0) + 1);
    for (const slot of prepared.outputs) residency.allocator.release(slot);
    residency.retire(dispatch.epoch);
  }
  return { status: 'ok', stats: { batches: batches.length, restores, evictions, peakSlots, written } };
}

// ---------------------------------------------------------------------------------------------
// Binding layout

export type PageTableLayout = 'texture-array' | 'texture-per-layer' | 'storage-buffer';

export type AtlasBindings = Readonly<{ sampledTextures: number; storageBuffers: number }>;

export type BindingLimits = Readonly<{
  maxSampledTexturesPerShaderStage: number;
  maxStorageBuffersPerShaderStage: number;
}>;

/** The default per-stage limits of a WebGPU device. */
export const DEFAULT_BINDING_LIMITS: BindingLimits = Object.freeze({
  maxSampledTexturesPerShaderStage: 16,
  maxStorageBuffersPerShaderStage: 8,
});

/** Atlas-related bindings the contract allows for an eight-layer composite. */
export const ATLAS_BINDING_TARGET = 6;

/**
 * The bindings the atlas needs for a composite of `layers` layers. `texture-array`: one r32uint
 * texture_2d_array of page tables (one layer per document layer) plus the banks. `texture-per-layer`:
 * one table texture per layer plus the banks. `storage-buffer`: every layer's table in one storage
 * buffer (what the compositor binds today) plus the banks.
 */
export function atlasBindings(layout: PageTableLayout, layers: number, banks: number = MAX_BANKS): AtlasBindings {
  positiveInteger(layers, 'layers');
  positiveInteger(banks, 'banks');
  if (layout === 'texture-array') return { sampledTextures: 1 + banks, storageBuffers: 0 };
  if (layout === 'texture-per-layer') return { sampledTextures: layers + banks, storageBuffers: 0 };
  return { sampledTextures: banks, storageBuffers: 1 };
}

export function withinBindingLimits(bindings: AtlasBindings, limits: BindingLimits = DEFAULT_BINDING_LIMITS): boolean {
  return (
    bindings.sampledTextures <= limits.maxSampledTexturesPerShaderStage &&
    bindings.storageBuffers <= limits.maxStorageBuffersPerShaderStage
  );
}

export type BankBindingSlot = Readonly<{ slot: number; kind: 'bank' | 'dummy' }>;

/**
 * The shader binds all `maxBanks` bank slots even when fewer banks are open; bind-group creation
 * fails for a missing entry. Unused slots bind one shared 1-layer dummy texture of the same format
 * and view dimension.
 */
export function bankBindingSlots(
  openBanks: number,
  maxBanks: number = MAX_BANKS
): {
  slots: readonly BankBindingSlot[];
  dummyTextures: number;
} {
  positiveInteger(maxBanks, 'maxBanks');
  if (!Number.isSafeInteger(openBanks) || openBanks < 0 || openBanks > maxBanks) {
    throw new ResidencyError('openBanks must be between 0 and maxBanks');
  }
  const slots: BankBindingSlot[] = [];
  for (let slot = 0; slot < maxBanks; slot++) slots.push({ slot, kind: slot < openBanks ? 'bank' : 'dummy' });
  return { slots, dummyTextures: openBanks < maxBanks ? 1 : 0 };
}

// ---------------------------------------------------------------------------------------------
// Debug generation check

export const ENTRY_SLICE_BITS = 10;
export const ENTRY_BANK_BITS = 2;
export const ENTRY_FLAG_BITS = 4;
export const ENTRY_GENERATION_BITS = 16;
/** The flag bit that makes an entry a resident slot; a word without it is a hole. */
export const FLAG_RESIDENT = 1;

export type PackedEntry = Readonly<{ slice: number; bank: number; flags: number; generation: number }>;

const bitRange = (value: number, bits: number, name: string): void => {
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** bits)
    throw new ResidencyError(`${name} does not fit ${bits} bits`);
};

/**
 * One u32 per tile for debug builds: slice (10 bits), bank (2), flags (4), then the low 16 bits of
 * the slot's generation. A bank holds up to 1024 slices and the compositor opens up to 4 banks.
 */
export function packEntry(entry: PackedEntry): number {
  bitRange(entry.slice, ENTRY_SLICE_BITS, 'slice');
  bitRange(entry.bank, ENTRY_BANK_BITS, 'bank');
  bitRange(entry.flags, ENTRY_FLAG_BITS, 'flags');
  return (
    (entry.slice |
      (entry.bank << ENTRY_SLICE_BITS) |
      (entry.flags << (ENTRY_SLICE_BITS + ENTRY_BANK_BITS)) |
      // `<< 16` drops every bit of the generation above the low 16.
      (entry.generation << 16)) >>>
    0
  );
}

export function unpackEntry(word: number): PackedEntry {
  const w = word >>> 0;
  return {
    slice: w & 0x3ff,
    bank: (w >>> ENTRY_SLICE_BITS) & 0x3,
    flags: (w >>> (ENTRY_SLICE_BITS + ENTRY_BANK_BITS)) & 0xf,
    generation: w >>> 16,
  };
}

export type GenerationCheck = 'hole' | 'ok' | 'bad-bank' | 'bad-slice' | 'stale-generation';

/**
 * The slot generations a debug shader compares against, one 16-bit word per slot. A stale entry is
 * caught unless the same slot was handed out exactly a multiple of 65536 times since: a debug
 * check, not a proof.
 */
export class GenerationBuffer {
  private readonly slicesPerBank: number;
  private readonly bankCount: number;
  private readonly generations: Uint16Array;

  constructor(slicesPerBank: number, bankCount: number = MAX_BANKS) {
    positiveInteger(slicesPerBank, 'slicesPerBank');
    positiveInteger(bankCount, 'bankCount');
    if (slicesPerBank > 2 ** ENTRY_SLICE_BITS) throw new ResidencyError('slicesPerBank does not fit the entry');
    if (bankCount > 2 ** ENTRY_BANK_BITS) throw new ResidencyError('bankCount does not fit the entry');
    this.slicesPerBank = slicesPerBank;
    this.bankCount = bankCount;
    this.generations = new Uint16Array(slicesPerBank * bankCount);
  }

  /** Records a slot's generation when it is handed out. */
  record(slot: SlotRef): void {
    if (slot.bank >= this.bankCount || slot.slice >= this.slicesPerBank)
      throw new ResidencyError('the slot is outside the buffer');
    // A Uint16Array keeps the low 16 bits of what it is given.
    this.generations[slot.bank * this.slicesPerBank + slot.slice] = slot.generation;
  }

  wordFor(slot: SlotRef): number {
    return packEntry({ slice: slot.slice, bank: slot.bank, flags: FLAG_RESIDENT, generation: slot.generation });
  }

  check(word: number): GenerationCheck {
    const entry = unpackEntry(word);
    if ((entry.flags & FLAG_RESIDENT) === 0) return 'hole';
    if (entry.bank >= this.bankCount) return 'bad-bank';
    if (entry.slice >= this.slicesPerBank) return 'bad-slice';
    return this.generations[entry.bank * this.slicesPerBank + entry.slice] === entry.generation
      ? 'ok'
      : 'stale-generation';
  }
}
