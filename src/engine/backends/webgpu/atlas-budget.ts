/**
 * Atlas bank sizing and the GPU budget table (PEWORK-251, PH-39-S02). Pure arithmetic over the
 * allocator's own types; no GPU objects, nothing imports this yet. It gives PEWORK-88 and PEWORK-90
 * numbers to check, not a competing design.
 *
 * THE FINDINGS IT ENCODES (every figure is pinned in the tests, recomputed independently):
 *
 *  1. Bank size follows the cap. The spec's S = min(256, maxTextureArrayLayers) makes a bank 128 MiB
 *     of 256-texel RGBA16F tiles, which is already 32 MiB over the mobile cap of 192 tiles = 96 MiB,
 *     and a bank is one whole texture, so eviction inside it cannot honour the cap. The rule is
 *     S_bank = min(maxSlicesPerBank (256), maxTextureArrayLayers, allocated slices).
 *  2. The reserved zero tile. The cap COUNTS it by default (`inside-cap`): the cap is a byte
 *     commitment and the zero slice is a real slice of a real texture, so 192 slices hold 191 usable
 *     tiles. `outside-cap` allocates one more slice and keeps the full cap usable. The allocator
 *     needs no change for either: the zero tile is simply its first allocation, held for good.
 *  3. The tail bank. When the slice count is not a multiple of S_bank the LAST bank holds the
 *     remainder, so the plan never allocates more than the cap. The allocator today takes one
 *     `slicesPerBank` for all banks, so `toAtlasConfig` refuses a plan with a tail bank rather than
 *     silently allocating more than the cap.
 *  4. Lowering the cap frees whole banks. The atlas is a cache of tile content (dirty tiles go back
 *     through the download ring first), so a bank can be freed before its replacement is opened and
 *     the transition never holds old plus new. What it costs is eviction: the banks after the first
 *     difference between the old and the new plan are freed. A single 192-slice mobile bank evicts
 *     EVERYTHING to lower the cap by 15 percent; three 64-slice banks evict a third. That is the
 *     reason `maxSlicesPerBank` is a parameter and not fixed at 256.
 *  5. The table. Sizes and their sum against a gate, with the largest remainder a resource may have.
 *
 * NOT HERE: whether a real iPad or iPhone grants an allocation this size, how Safari's Jetsam
 * counts it, what an out-of-memory error scope reports on a 2d-array texture, or whether the 160 MiB
 * gate includes browser-internal copies. Also not here: a desktop gate (neither the card nor the
 * repository states one), readback staging and canvas back-buffer figures (the card lists them in
 * scope without numbers), and the choice of the pool size, which is derived from the gate, not
 * measured.
 */

import {
  AtlasError,
  BYTES_PER_TEXEL,
  bankBytes,
  type AtlasConfig,
  type AtlasDeviceLimits,
  type AtlasFormat,
} from './atlas-allocator';

/** The spec's ceiling on slices per bank (section 3.1). */
export const SPEC_MAX_SLICES_PER_BANK = 256;

/** The tile side in texels. */
export const ATLAS_TILE_SIZE = 256;

const MIB = 1024 * 1024;

/** The mobile gate (spec gate 5): 160 MiB of tracked GPU allocations. */
export const MOBILE_GATE_BYTES = 160 * MIB;

/** Active Write Scratch Array: 256 x 256 x 32 layers of rgba16float. */
export const ACTIVE_WRITE_SCRATCH_BYTES = 256 * 256 * 32 * BYTES_PER_TEXEL.rgba16float;

/** DownloadRing: eight half-MiB slots (one rgba16float tile each). */
export const DOWNLOAD_RING_BYTES = 8 * 256 * 256 * BYTES_PER_TEXEL.rgba16float;

/** One page-table entry (a u32). */
export const PAGE_TABLE_ENTRY_BYTES = 4;

export type ZeroSlicePolicy = 'inside-cap' | 'outside-cap';

const mul = (a: number, b: number, label: string): number => {
  const product = a * b;
  if (!Number.isSafeInteger(product)) throw new AtlasError(`${label} overflows a safe integer`);
  return product;
};

const add = (a: number, b: number, label: string): number => {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new AtlasError(`${label} overflows a safe integer`);
  return sum;
};

const positive = (value: unknown, name: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new AtlasError(`${name} must be a positive integer`);
  }
  return value;
};

const nonNegative = (value: unknown, name: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AtlasError(`${name} must be a non-negative integer`);
  }
  return value;
};

export type AtlasPlanInput = Readonly<{
  /** Tiles the atlas may hold, counting the zero tile under the default policy. */
  capTiles: number;
  /** From the device limits. */
  maxTextureArrayLayers: number;
  format?: AtlasFormat;
  tileSize?: number;
  /** Mip levels per bank including level 0. */
  mipLevelCount?: number;
  zeroSlice?: ZeroSlicePolicy;
  /** The caller's own ceiling below the spec's 256, to make lowering the cap cheaper. */
  maxSlicesPerBank?: number;
}>;

export type AtlasBankPlan = Readonly<{
  /** The resolved inputs, so a later plan for another cap uses the same rules. */
  params: Readonly<Required<AtlasPlanInput>>;
  /** S_bank = min(ceiling, layers, allocated slices): the size of every bank but a tail. */
  slicesPerBank: number;
  /** Slices per bank in the order banks open: full banks first, then the tail. */
  bankSlices: readonly number[];
  /** Slices allocated across all banks, including the zero slice. */
  allocatedSlices: number;
  /** Slices left for tiles once the zero slice is taken: allocated - 1. */
  usableSlices: number;
  /** Bytes of one slice, summing every mip level. */
  sliceBytes: number;
  bankBytes: readonly number[];
  allocatedBytes: number;
  largestBankBytes: number;
}>;

/** The bank layout for a tile cap, from the rule above. */
export function planAtlasBanks(input: AtlasPlanInput): AtlasBankPlan {
  const capTiles = positive(input.capTiles, 'capTiles');
  const layers = positive(input.maxTextureArrayLayers, 'maxTextureArrayLayers');
  const format = input.format ?? 'rgba16float';
  if (typeof format !== 'string' || !Object.hasOwn(BYTES_PER_TEXEL, format)) {
    throw new AtlasError(`unsupported atlas format ${String(format)}`);
  }
  const tileSize = positive(input.tileSize ?? ATLAS_TILE_SIZE, 'tileSize');
  const mipLevelCount = positive(input.mipLevelCount ?? 1, 'mipLevelCount');
  if (mipLevelCount > Math.floor(Math.log2(tileSize)) + 1) {
    throw new AtlasError(`mipLevelCount ${mipLevelCount} exceeds the full chain for a ${tileSize}-texel tile`);
  }
  const zeroSlice = input.zeroSlice ?? 'inside-cap';
  if (zeroSlice !== 'inside-cap' && zeroSlice !== 'outside-cap') {
    throw new AtlasError(`unknown zeroSlice policy ${String(zeroSlice)}`);
  }
  const maxSlicesPerBank = positive(input.maxSlicesPerBank ?? SPEC_MAX_SLICES_PER_BANK, 'maxSlicesPerBank');
  if (zeroSlice === 'inside-cap' && capTiles < 2) {
    throw new AtlasError('a cap of 1 tile leaves nothing once the zero tile is counted inside it');
  }

  const allocatedSlices = zeroSlice === 'inside-cap' ? capTiles : add(capTiles, 1, 'allocated slices');
  const perBank = Math.min(maxSlicesPerBank, layers, allocatedSlices);
  const full = Math.floor(allocatedSlices / perBank);
  const tail = allocatedSlices % perBank;
  const bankSlices = Object.freeze([...Array<number>(full).fill(perBank), ...(tail > 0 ? [tail] : [])]);

  const sliceBytes = bankBytes({ format, tileSize, slicesPerBank: 1, maxBanks: 1, budgetBytes: 1, mipLevelCount });
  const bytes = Object.freeze(bankSlices.map((slices) => mul(slices, sliceBytes, 'bank bytes')));
  return Object.freeze({
    params: Object.freeze({
      capTiles,
      maxTextureArrayLayers: layers,
      format,
      tileSize,
      mipLevelCount,
      zeroSlice,
      maxSlicesPerBank,
    }),
    slicesPerBank: perBank,
    bankSlices,
    allocatedSlices,
    usableSlices: allocatedSlices - 1,
    sliceBytes,
    bankBytes: bytes,
    allocatedBytes: mul(allocatedSlices, sliceBytes, 'allocated bytes'),
    largestBankBytes: Math.max(...bytes),
  });
}

/**
 * The tile cap that fits a byte budget in a format: rgba32float tiles are twice as large, so the
 * same bytes hold half as many (the tier table's note). The zero tile is NOT subtracted: the cap
 * counts it, under the default policy.
 */
export function tilesWithinBytes(
  budgetBytes: number,
  format: AtlasFormat = 'rgba16float',
  tileSize: number = ATLAS_TILE_SIZE,
  mipLevelCount = 1
): number {
  const budget = nonNegative(budgetBytes, 'budgetBytes');
  const sliceBytes = bankBytes({
    format,
    tileSize: positive(tileSize, 'tileSize'),
    slicesPerBank: 1,
    maxBanks: 1,
    budgetBytes: 1,
    mipLevelCount: positive(mipLevelCount, 'mipLevelCount'),
  });
  return Math.floor(budget / sliceBytes);
}

/**
 * An `AtlasConfig` for the allocator that allocates exactly this plan, or a refusal when the plan
 * has a tail bank of a different size (the allocator takes one `slicesPerBank`), or when the budget
 * could not open every bank.
 */
export function toAtlasConfig(plan: AtlasBankPlan, budgetBytes: number, limits?: AtlasDeviceLimits): AtlasConfig {
  const budget = positive(budgetBytes, 'budgetBytes');
  const first = plan.bankSlices[0]!;
  if (plan.bankSlices.some((slices) => slices !== first)) {
    throw new AtlasError(
      `a ${plan.allocatedSlices}-slice plan has a tail bank of ${plan.bankSlices[plan.bankSlices.length - 1]} slices, which the allocator cannot represent`
    );
  }
  if (budget < plan.allocatedBytes) {
    throw new AtlasError(`the budget ${budget} cannot open every bank (${plan.allocatedBytes} bytes)`);
  }
  const config: AtlasConfig = {
    format: plan.params.format,
    tileSize: plan.params.tileSize,
    slicesPerBank: first,
    maxBanks: plan.bankSlices.length,
    budgetBytes: budget,
    mipLevelCount: plan.params.mipLevelCount,
  };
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
  return config;
}

/** The cap an out-of-memory response lowers to: the factor (spec 7.4: 0.85) of the current cap, floored. */
export function oomLoweredCap(capTiles: number, factor = 0.85): number {
  const cap = positive(capTiles, 'capTiles');
  if (!(factor > 0 && factor < 1)) throw new AtlasError('factor must be strictly between 0 and 1');
  return Math.floor(cap * factor);
}

export type CapLoweringPlan = Readonly<{
  /** The layout after lowering. */
  next: AtlasBankPlan;
  /** Indices of existing banks that stay exactly as they are. */
  kept: readonly number[];
  /** Indices of existing banks to flush, retire and destroy. */
  freed: readonly number[];
  /** Slice counts of banks to open once the freed ones are gone, in order. */
  opened: readonly number[];
  /** Slices in freed banks: the tile slots whose contents are evicted. */
  evictedSlices: number;
  /** evictedSlices over the old allocation, 0 to 1. */
  evictedFraction: number;
  /** The most memory the transition holds at once: freeing first means this never exceeds the old plan. */
  peakBytes: number;
}>;

/**
 * What lowering the cap costs. The kept banks are the longest prefix of the old plan that the new
 * one repeats exactly; everything after it is freed, then the new plan's remaining banks are
 * opened. Order of work, which `peakBytes` assumes: stop admitting tiles, flush dirty tiles in the
 * freed banks through the download ring, retire the submissions that reference them, destroy
 * them, then open the replacements.
 */
export function planCapLowering(current: AtlasBankPlan, newCapTiles: number): CapLoweringPlan {
  const cap = positive(newCapTiles, 'newCapTiles');
  if (cap >= current.params.capTiles) throw new AtlasError('lowering needs a cap below the current one');
  const next = planAtlasBanks({ ...current.params, capTiles: cap });
  let keep = 0;
  while (
    keep < current.bankSlices.length &&
    keep < next.bankSlices.length &&
    current.bankSlices[keep] === next.bankSlices[keep]
  ) {
    keep++;
  }
  const kept = Object.freeze(Array.from({ length: keep }, (_, i) => i));
  const freed = Object.freeze(Array.from({ length: current.bankSlices.length - keep }, (_, i) => keep + i));
  const opened = Object.freeze(next.bankSlices.slice(keep));
  const evictedSlices = freed.reduce((sum, i) => sum + current.bankSlices[i]!, 0);
  return Object.freeze({
    next,
    kept,
    freed,
    opened,
    evictedSlices,
    evictedFraction: evictedSlices / current.allocatedSlices,
    peakBytes: Math.max(current.allocatedBytes, next.allocatedBytes),
  });
}

/** Tiles in one layer of a document, 256 square, edges rounded up. */
export function tilesPerLayer(widthPx: number, heightPx: number, tileSize: number = ATLAS_TILE_SIZE): number {
  const side = positive(tileSize, 'tileSize');
  return mul(
    Math.ceil(positive(widthPx, 'widthPx') / side),
    Math.ceil(positive(heightPx, 'heightPx') / side),
    'tiles per layer'
  );
}

/** Bytes of the page tables for `layers` layers of `tilesInLayer` tiles. */
export function pageTableBytes(layers: number, tilesInLayer: number): number {
  return mul(
    mul(positive(layers, 'layers'), positive(tilesInLayer, 'tilesInLayer'), 'page entries'),
    PAGE_TABLE_ENTRY_BYTES,
    'page table bytes'
  );
}

export type BudgetEntry = Readonly<{
  name: string;
  bytes: number;
  /** True when the allocator counts it (banks and reservations), false for buffers it does not see. */
  tracked: boolean;
}>;

export type BudgetTable = Readonly<{
  entries: readonly BudgetEntry[];
  totalBytes: number;
  trackedBytes: number;
  gateBytes: number;
  /** gate - total: negative by exactly the overshoot. */
  headroomBytes: number;
  withinGate: boolean;
}>;

/** The table's sum against a gate. Entry names are unique and bytes are non-negative integers. */
export function buildBudgetTable(entries: readonly BudgetEntry[], gateBytes: number): BudgetTable {
  const gate = positive(gateBytes, 'gateBytes');
  const seen = new Set<string>();
  let total = 0;
  let tracked = 0;
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || entry.name === '') throw new AtlasError('a budget entry needs a name');
    if (seen.has(entry.name)) throw new AtlasError(`duplicate budget entry ${entry.name}`);
    seen.add(entry.name);
    const bytes = nonNegative(entry.bytes, `bytes of ${entry.name}`);
    total = add(total, bytes, 'table total');
    if (entry.tracked) tracked = add(tracked, bytes, 'tracked total');
  }
  return Object.freeze({
    entries: Object.freeze(entries.map((e) => Object.freeze({ ...e }))),
    totalBytes: total,
    trackedBytes: tracked,
    gateBytes: gate,
    headroomBytes: gate - total,
    withinGate: total <= gate,
  });
}

/** The most a further resource may take so the table still meets the gate, or null when nothing is left. */
export function remainderForGate(others: readonly BudgetEntry[], gateBytes: number): number | null {
  const left = buildBudgetTable(others, gateBytes).headroomBytes;
  return left >= 1 ? left : null;
}

/** Page-table allowance in the mobile table: room for 20 layers of 50 MP (782 tiles) with margin. */
export const MOBILE_PAGE_TABLE_ALLOWANCE_BYTES = 64 * 1024;

/**
 * The consistent mobile allocation: the atlas at the 192-tile cap, the write scratch array, the
 * download ring and a page-table allowance are fixed by the card's figures; the scratch pool is
 * whatever the 160 MiB gate leaves (44 MiB less the allowance). That pool size is DERIVED from the
 * gate, not a measured need: a workload that needs more has to say so against the gate.
 */
export function mobileBudgetTable(atlasBytes: number): BudgetTable {
  const fixed: BudgetEntry[] = [
    { name: 'atlas', bytes: atlasBytes, tracked: true },
    { name: 'activeWriteScratch', bytes: ACTIVE_WRITE_SCRATCH_BYTES, tracked: true },
    { name: 'downloadRing', bytes: DOWNLOAD_RING_BYTES, tracked: true },
    { name: 'pageTables', bytes: MOBILE_PAGE_TABLE_ALLOWANCE_BYTES, tracked: false },
  ];
  const pool = remainderForGate(fixed, MOBILE_GATE_BYTES);
  if (pool === null) throw new AtlasError('the fixed resources already fill the mobile gate');
  return buildBudgetTable([...fixed, { name: 'scratchPool', bytes: pool, tracked: true }], MOBILE_GATE_BYTES);
}
