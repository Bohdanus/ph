import { describe, expect, it } from 'vitest';

import { TIERS, TILE_BYTES } from '../../capability/tier-table';
import { AtlasAllocator, AtlasError, bankBytes, isRefusal, type SlotRef } from '../webgpu/atlas-allocator';
import {
  ACTIVE_WRITE_SCRATCH_BYTES,
  DOWNLOAD_RING_BYTES,
  MOBILE_GATE_BYTES,
  MOBILE_PAGE_TABLE_ALLOWANCE_BYTES,
  SPEC_MAX_SLICES_PER_BANK,
  buildBudgetTable,
  mobileBudgetTable,
  oomLoweredCap,
  pageTableBytes,
  planAtlasBanks,
  planCapLowering,
  remainderForGate,
  tilesPerLayer,
  tilesWithinBytes,
  toAtlasConfig,
  type AtlasBankPlan,
  type BudgetEntry,
} from '../webgpu/atlas-budget';

const MiB = 1024 * 1024;

const refuses = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch (error) {
    return error instanceof AtlasError;
  }
};

/*
 * Every figure below was recomputed independently in Python when this file was written (a tile is
 * 256 x 256 x 8 bytes = 524,288; MiB = 1,048,576) and is the one PEWORK-251 records.
 */
describe('finding 1: bank size follows the cap', () => {
  it('the spec formula S = min(256, layers) gives a 128 MiB bank, 32 MiB over the 96 MiB mobile cap', () => {
    const naive = bankBytes({
      format: 'rgba16float',
      tileSize: 256,
      slicesPerBank: SPEC_MAX_SLICES_PER_BANK,
      maxBanks: 1,
      budgetBytes: 1,
    });
    expect(naive).toBe(134_217_728);
    expect(naive - TIERS.mobile.bytes).toBe(33_554_432);
    // The allocator already refuses it under a 96 MiB budget; the plan is what makes a legal one.
    expect(
      () =>
        new AtlasAllocator({
          format: 'rgba16float',
          tileSize: 256,
          slicesPerBank: 256,
          maxBanks: 1,
          budgetBytes: TIERS.mobile.bytes,
        })
    ).toThrow(/does not fit the budget/);
  });

  it('the rule yields one 192-slice bank at the mobile cap, exactly the tier bytes', () => {
    const plan = planAtlasBanks({ capTiles: TIERS.mobile.tiles, maxTextureArrayLayers: 256 });
    expect(plan.bankSlices).toEqual([192]);
    expect(plan.slicesPerBank).toBe(192); // clamped to the cap, not the spec's 256
    expect(plan.sliceBytes).toBe(TILE_BYTES);
    expect(plan.allocatedBytes).toBe(100_663_296);
    expect(plan.allocatedBytes).toBe(TIERS.mobile.bytes);
    expect(plan.largestBankBytes).toBeLessThanOrEqual(TIERS.mobile.bytes);
  });

  it('and two 256-slice banks at the desktop cap, again exactly the tier bytes', () => {
    const plan = planAtlasBanks({ capTiles: TIERS.desktop.tiles, maxTextureArrayLayers: 256 });
    expect(plan.bankSlices).toEqual([256, 256]);
    expect(plan.allocatedBytes).toBe(268_435_456);
    expect(plan.allocatedBytes).toBe(TIERS.desktop.bytes);
  });

  it('the device layer limit binds when it is below the spec ceiling', () => {
    expect(planAtlasBanks({ capTiles: 512, maxTextureArrayLayers: 128 }).bankSlices).toEqual([128, 128, 128, 128]);
    expect(planAtlasBanks({ capTiles: 5, maxTextureArrayLayers: 1 }).bankSlices).toEqual([1, 1, 1, 1, 1]);
  });

  it('a caller ceiling below 256 makes more, smaller banks', () => {
    expect(planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256, maxSlicesPerBank: 64 }).bankSlices).toEqual([
      64, 64, 64,
    ]);
  });

  it('rgba32float tiles are 1 MiB, so the same 96 MiB holds half the tiles and the plan still fits it', () => {
    expect(tilesWithinBytes(TIERS.mobile.bytes, 'rgba32float')).toBe(96);
    expect(tilesWithinBytes(TIERS.mobile.bytes)).toBe(192);
    // Rounds down: a byte short of a tile is not a tile.
    expect(tilesWithinBytes(TIERS.mobile.bytes - 1)).toBe(191);
    expect(tilesWithinBytes(TIERS.mobile.bytes + 1)).toBe(192);
    expect(tilesWithinBytes(TIERS.mobile.bytes - 1, 'rgba32float')).toBe(95);
    expect(tilesWithinBytes(TILE_BYTES - 1)).toBe(0);
    const plan = planAtlasBanks({ capTiles: 96, maxTextureArrayLayers: 256, format: 'rgba32float' });
    expect(plan.bankSlices).toEqual([96]);
    expect(plan.sliceBytes).toBe(1_048_576);
    expect(plan.allocatedBytes).toBe(TIERS.mobile.bytes);
  });

  it('counts every mip level of every slice', () => {
    // 4 x 4 tile, 3 levels: 16 + 4 + 1 texels, 8 bytes each = 168 bytes a slice.
    const plan = planAtlasBanks({ capTiles: 10, maxTextureArrayLayers: 256, tileSize: 4, mipLevelCount: 3 });
    expect(plan.sliceBytes).toBe(168);
    expect(plan.allocatedBytes).toBe(1680);
  });
});

describe('finding 2: the zero tile', () => {
  it('counts inside the cap by default: 192 slices, 191 usable', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256 });
    expect(plan.params.zeroSlice).toBe('inside-cap');
    expect(plan.allocatedSlices).toBe(192);
    expect(plan.usableSlices).toBe(191);
  });

  it('outside the cap it adds one slice and keeps the whole cap usable', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256, zeroSlice: 'outside-cap' });
    expect(plan.bankSlices).toEqual([193]);
    expect(plan.allocatedSlices).toBe(193);
    expect(plan.usableSlices).toBe(192);
    expect(plan.allocatedBytes).toBe(101_187_584);
    expect(plan.allocatedBytes - TIERS.mobile.bytes).toBe(TILE_BYTES);
  });

  it('a cap of one has nothing left inside the cap, and is fine outside it', () => {
    expect(refuses(() => planAtlasBanks({ capTiles: 1, maxTextureArrayLayers: 256 }))).toBe(true);
    expect(planAtlasBanks({ capTiles: 2, maxTextureArrayLayers: 256 }).usableSlices).toBe(1);
    expect(planAtlasBanks({ capTiles: 1, maxTextureArrayLayers: 256, zeroSlice: 'outside-cap' }).usableSlices).toBe(1);
  });

  it('the allocator needs no change: the zero tile is its first allocation and the rest follow', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256 });
    const allocator = new AtlasAllocator(toAtlasConfig(plan, plan.allocatedBytes));
    const zero = allocator.allocate() as SlotRef;
    expect(zero).toMatchObject({ bank: 0, slice: 0 });
    let granted = 0;
    for (;;) {
      const next = allocator.allocate();
      if (isRefusal(next)) {
        expect(next.refused).toBe('atlas-full');
        break;
      }
      granted++;
    }
    expect(granted).toBe(plan.usableSlices); // 191
    expect(allocator.stats().live).toBe(plan.allocatedSlices); // zero tile included
    expect(allocator.usedBytes()).toBe(TIERS.mobile.bytes);
  });
});

describe('finding 3: the tail bank', () => {
  it.each([
    [300, 256, [256, 44]],
    [300, 128, [128, 128, 44]],
    [257, 256, [256, 1]],
    [256, 256, [256]],
    [2, 256, [2]],
  ])('cap %i with %i layers is %j, never more than the cap', (capTiles, layers, banks) => {
    const plan = planAtlasBanks({ capTiles, maxTextureArrayLayers: layers });
    expect(plan.bankSlices).toEqual(banks);
    expect(plan.allocatedSlices).toBe(capTiles);
  });

  it('the allocator cannot represent a tail bank, so the config refuses instead of exceeding the cap', () => {
    const plan = planAtlasBanks({ capTiles: 300, maxTextureArrayLayers: 256 });
    expect(() => toAtlasConfig(plan, plan.allocatedBytes)).toThrow(/tail bank of 44 slices/);
  });

  it('a config for a uniform plan opens exactly the planned banks and no more', () => {
    const plan = planAtlasBanks({ capTiles: 512, maxTextureArrayLayers: 256 });
    const config = toAtlasConfig(plan, plan.allocatedBytes);
    expect(config).toMatchObject({ slicesPerBank: 256, maxBanks: 2, budgetBytes: 268_435_456, format: 'rgba16float' });
    const allocator = new AtlasAllocator(config);
    let granted = 0;
    while (!isRefusal(allocator.allocate())) granted++;
    expect(granted).toBe(512);
    expect(allocator.stats().banks).toBe(2);
  });

  it('refuses a budget that cannot open every bank, and limits the plan exceeds', () => {
    const plan = planAtlasBanks({ capTiles: 512, maxTextureArrayLayers: 256 });
    expect(() => toAtlasConfig(plan, plan.allocatedBytes - 1)).toThrow(/cannot open every bank/);
    expect(() =>
      toAtlasConfig(plan, plan.allocatedBytes, { maxTextureDimension2D: 8192, maxTextureArrayLayers: 128 })
    ).toThrow(/exceeds maxTextureArrayLayers 128/);
    expect(() =>
      toAtlasConfig(plan, plan.allocatedBytes, { maxTextureDimension2D: 128, maxTextureArrayLayers: 256 })
    ).toThrow(/exceeds maxTextureDimension2D/);
    expect(() =>
      toAtlasConfig(plan, plan.allocatedBytes, { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 })
    ).not.toThrow();
  });
});

describe('the plan holds for any shape (seeded)', () => {
  it('sums to the cap, never exceeds a bank limit, and uses the fewest banks', () => {
    let state = 2024;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    const formats = ['rgba8unorm', 'rgba16float', 'rgba32float'] as const;
    let tails = 0;
    for (let i = 0; i < 4000; i++) {
      const capTiles = 2 + Math.floor(next() * 3000);
      const layers = 1 + Math.floor(next() * 600);
      const maxSlicesPerBank = 1 + Math.floor(next() * 300);
      const zeroSlice = next() < 0.5 ? ('inside-cap' as const) : ('outside-cap' as const);
      const format = formats[Math.floor(next() * 3)]!;
      const plan = planAtlasBanks({ capTiles, maxTextureArrayLayers: layers, maxSlicesPerBank, zeroSlice, format });
      const limit = Math.min(layers, maxSlicesPerBank);
      const allocated = zeroSlice === 'inside-cap' ? capTiles : capTiles + 1;
      expect(plan.bankSlices.reduce((a, b) => a + b, 0)).toBe(allocated);
      expect(plan.allocatedSlices).toBe(allocated);
      expect(plan.usableSlices).toBe(allocated - 1);
      expect(Math.max(...plan.bankSlices)).toBeLessThanOrEqual(limit);
      expect(plan.bankSlices.length).toBe(Math.ceil(allocated / Math.min(limit, allocated)));
      plan.bankSlices.slice(0, -1).forEach((slices) => expect(slices).toBe(plan.bankSlices[0]));
      expect(plan.bankSlices[plan.bankSlices.length - 1]!).toBeLessThanOrEqual(plan.bankSlices[0]!);
      expect(plan.allocatedBytes).toBe(allocated * plan.sliceBytes);
      expect(plan.bankBytes.reduce((a, b) => a + b, 0)).toBe(plan.allocatedBytes);
      // No bank is larger than the whole cap.
      expect(plan.largestBankBytes).toBeLessThanOrEqual(plan.allocatedBytes);
      if (plan.bankSlices[plan.bankSlices.length - 1] !== plan.bankSlices[0]) tails++;
    }
    expect(tails).toBeGreaterThan(500); // the tail case was exercised, not just divisors
  });

  it('refuses inputs that cannot be a plan', () => {
    const ok = { capTiles: 192, maxTextureArrayLayers: 256 };
    for (const bad of [
      { capTiles: 0 },
      { capTiles: 1.5 },
      { capTiles: Number.NaN },
      { maxTextureArrayLayers: 0 },
      { maxSlicesPerBank: 0 },
      { tileSize: 0 },
      { mipLevelCount: 0 },
      { mipLevelCount: 10 }, // a 256 tile has 9 levels
      { format: 'rgb8' as never },
      { format: 'toString' as never },
      { zeroSlice: 'beside-cap' as never },
    ]) {
      expect(
        refuses(() => planAtlasBanks({ ...ok, ...bad })),
        JSON.stringify(bad)
      ).toBe(true);
    }
    expect(planAtlasBanks({ ...ok, mipLevelCount: 9 }).sliceBytes).toBeGreaterThan(TILE_BYTES);
    // A name on the prototype chain is not a format, and is refused for that reason.
    expect(() => planAtlasBanks({ ...ok, format: 'toString' as never })).toThrow(/unsupported atlas format/);
    expect(() => planAtlasBanks({ ...ok, format: 'rgb8' as never })).toThrow(/unsupported atlas format/);
  });
});

describe('finding 4: lowering the cap frees whole banks', () => {
  it('85 percent of the cap, floored', () => {
    expect(oomLoweredCap(192)).toBe(163);
    expect(oomLoweredCap(512)).toBe(435);
    expect(oomLoweredCap(10, 0.5)).toBe(5);
    expect(refuses(() => oomLoweredCap(192, 1))).toBe(true);
    expect(refuses(() => oomLoweredCap(192, 0))).toBe(true);
  });

  it('a single 192-slice mobile bank evicts everything to lower the cap by 15 percent', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256 });
    const lowered = planCapLowering(plan, oomLoweredCap(192));
    expect(lowered.next.bankSlices).toEqual([163]);
    expect(lowered.kept).toEqual([]);
    expect(lowered.freed).toEqual([0]);
    expect(lowered.opened).toEqual([163]);
    expect(lowered.evictedSlices).toBe(192);
    expect(lowered.evictedFraction).toBe(1);
  });

  it('three 64-slice banks evict a third for the same step', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256, maxSlicesPerBank: 64 });
    const lowered = planCapLowering(plan, 163);
    expect(lowered.next.bankSlices).toEqual([64, 64, 35]);
    expect(lowered.kept).toEqual([0, 1]);
    expect(lowered.freed).toEqual([2]);
    expect(lowered.opened).toEqual([35]);
    expect(lowered.evictedSlices).toBe(64);
    expect(lowered.evictedFraction).toBeCloseTo(1 / 3, 12);
  });

  it('desktop 512 to 435 keeps the first bank and replaces the second', () => {
    const plan = planAtlasBanks({ capTiles: 512, maxTextureArrayLayers: 256 });
    const lowered = planCapLowering(plan, oomLoweredCap(512));
    expect(lowered.next.bankSlices).toEqual([256, 179]);
    expect(lowered.kept).toEqual([0]);
    expect(lowered.freed).toEqual([1]);
    expect(lowered.opened).toEqual([179]);
    expect(lowered.evictedFraction).toBe(0.5);
  });

  it('freeing before opening means the transition never holds more than the old plan', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256 });
    const lowered = planCapLowering(plan, 163);
    expect(lowered.peakBytes).toBe(plan.allocatedBytes);
    expect(lowered.next.allocatedBytes).toBe(163 * TILE_BYTES);
  });

  it('keeps the longest identical prefix and never a bank that changed size', () => {
    const plan = planAtlasBanks({ capTiles: 300, maxTextureArrayLayers: 128 }); // [128, 128, 44]
    expect(planCapLowering(plan, 290).kept).toEqual([0, 1]); // [128, 128, 34]
    expect(planCapLowering(plan, 290).opened).toEqual([34]);
    expect(planCapLowering(plan, 250).kept).toEqual([0]); // [128, 122]
    expect(planCapLowering(plan, 250).freed).toEqual([1, 2]);
    expect(planCapLowering(plan, 100).kept).toEqual([]); // [100]
  });

  it('refuses a cap that is not lower', () => {
    const plan = planAtlasBanks({ capTiles: 192, maxTextureArrayLayers: 256 });
    expect(refuses(() => planCapLowering(plan, 192))).toBe(true);
    expect(refuses(() => planCapLowering(plan, 400))).toBe(true);
    expect(refuses(() => planCapLowering(plan, 0))).toBe(true);
    expect(refuses(() => planCapLowering(plan, 1))).toBe(true); // inside-cap needs two
  });

  it('is consistent for any step (seeded): kept + opened rebuild the new plan, freed account for the rest', () => {
    let state = 77;
    const next = () => {
      state = (Math.imul(state, 22695477) + 1) | 0;
      return (state >>> 0) / 4294967296;
    };
    let partial = 0;
    for (let i = 0; i < 3000; i++) {
      const capTiles = 10 + Math.floor(next() * 2000);
      const layers = 16 + Math.floor(next() * 300);
      const maxSlicesPerBank = 8 + Math.floor(next() * 300);
      const plan: AtlasBankPlan = planAtlasBanks({ capTiles, maxTextureArrayLayers: layers, maxSlicesPerBank });
      const lower = 2 + Math.floor(next() * (capTiles - 2));
      const lowered = planCapLowering(plan, lower);
      const rebuilt = [...lowered.kept.map((k) => plan.bankSlices[k]!), ...lowered.opened];
      expect(rebuilt).toEqual([...lowered.next.bankSlices]);
      expect(lowered.kept.length + lowered.freed.length).toBe(plan.bankSlices.length);
      expect(lowered.evictedSlices).toBe(lowered.freed.reduce((sum, k) => sum + plan.bankSlices[k]!, 0));
      expect(lowered.evictedFraction).toBeGreaterThanOrEqual(0);
      expect(lowered.evictedFraction).toBeLessThanOrEqual(1);
      // maximal prefix: the first freed bank differs from the new plan's bank at that index
      const k = lowered.kept.length;
      if (k < plan.bankSlices.length && k < lowered.next.bankSlices.length) {
        expect(plan.bankSlices[k]).not.toBe(lowered.next.bankSlices[k]);
      }
      expect(lowered.peakBytes).toBe(Math.max(plan.allocatedBytes, lowered.next.allocatedBytes));
      if (lowered.kept.length > 0 && lowered.freed.length > 0) partial++;
    }
    expect(partial).toBeGreaterThan(500);
  });
});

describe('finding 3 of the card: the mobile budget table, exactly', () => {
  const atlas = TIERS.mobile.bytes;
  const entry = (name: string, bytes: number, tracked = true): BudgetEntry => ({ name, bytes, tracked });

  it('names the resource sizes', () => {
    expect(ACTIVE_WRITE_SCRATCH_BYTES).toBe(16 * MiB); // 256 x 256 x 32 rgba16float
    expect(DOWNLOAD_RING_BYTES).toBe(4 * MiB); // 8 half-MiB slots
    expect(MOBILE_GATE_BYTES).toBe(167_772_160);
  });

  it('reading A (a 64 MiB pool beside the write scratch) is 180 MiB, 20 MiB over the gate', () => {
    const table = buildBudgetTable(
      [entry('atlas', atlas), entry('writeScratch', 16 * MiB), entry('ring', 4 * MiB), entry('pool', 64 * MiB)],
      MOBILE_GATE_BYTES
    );
    expect(table.totalBytes).toBe(188_743_680);
    expect(table.totalBytes / MiB).toBe(180);
    expect(table.withinGate).toBe(false);
    expect(table.headroomBytes).toBe(-20_971_520);
  });

  it('reading B (scratch counted inside the pool) is 164 MiB, still 4 MiB over', () => {
    const table = buildBudgetTable(
      [entry('atlas', atlas), entry('pool', 64 * MiB), entry('ring', 4 * MiB)],
      MOBILE_GATE_BYTES
    );
    expect(table.totalBytes).toBe(171_966_464);
    expect(table.totalBytes / MiB).toBe(164);
    expect(table.headroomBytes).toBe(-4_194_304);
  });

  it('a pool of at most 44 MiB meets the gate exactly', () => {
    const others = [entry('atlas', atlas), entry('writeScratch', 16 * MiB), entry('ring', 4 * MiB)];
    expect(remainderForGate(others, MOBILE_GATE_BYTES)).toBe(44 * MiB);
    const table = buildBudgetTable([...others, entry('pool', 44 * MiB)], MOBILE_GATE_BYTES);
    expect(table.totalBytes).toBe(MOBILE_GATE_BYTES);
    expect(table.withinGate).toBe(true);
    expect(table.headroomBytes).toBe(0);
    expect(buildBudgetTable([...others, entry('pool', 44 * MiB + 1)], MOBILE_GATE_BYTES).withinGate).toBe(false);
  });

  it('no remainder when the others already fill or exceed the gate', () => {
    expect(remainderForGate([entry('atlas', MOBILE_GATE_BYTES)], MOBILE_GATE_BYTES)).toBeNull();
    expect(remainderForGate([entry('atlas', MOBILE_GATE_BYTES + 1)], MOBILE_GATE_BYTES)).toBeNull();
    expect(remainderForGate([entry('atlas', MOBILE_GATE_BYTES - 1)], MOBILE_GATE_BYTES)).toBe(1);
  });

  it('page tables are negligible: 782 tiles a layer at 4 bytes is 3,128 bytes', () => {
    expect(tilesPerLayer(8660, 5774)).toBe(782);
    expect(pageTableBytes(1, 782)).toBe(3128);
    expect(pageTableBytes(10, 782)).toBe(31_280);
    // The 64 KiB allowance covers 20 layers of 50 MP and not 21.
    expect(pageTableBytes(20, 782)).toBeLessThanOrEqual(MOBILE_PAGE_TABLE_ALLOWANCE_BYTES);
    expect(pageTableBytes(21, 782)).toBeGreaterThan(MOBILE_PAGE_TABLE_ALLOWANCE_BYTES);
  });

  it('the logical size: 10 layers of 782 tiles is 3.82 GiB, and the cap holds 2.5 percent of it', () => {
    const tiles = 10 * tilesPerLayer(8660, 5774);
    expect(tiles).toBe(7820);
    expect(tiles * TILE_BYTES).toBe(4_099_932_160);
    expect((tiles * TILE_BYTES) / 2 ** 30).toBeCloseTo(3.8184, 4);
    expect(TIERS.mobile.tiles / tiles).toBeCloseTo(0.02455, 5);
  });

  it('edge tiles round up', () => {
    expect(tilesPerLayer(256, 256)).toBe(1);
    expect(tilesPerLayer(257, 256)).toBe(2);
    expect(tilesPerLayer(1, 1)).toBe(1);
    expect(tilesPerLayer(512, 513)).toBe(6);
  });

  it('mobileBudgetTable sums to the gate exactly and the atlas matches the planned bank bytes', () => {
    const plan = planAtlasBanks({ capTiles: TIERS.mobile.tiles, maxTextureArrayLayers: 256 });
    const table = mobileBudgetTable(plan.allocatedBytes);
    expect(table.totalBytes).toBe(MOBILE_GATE_BYTES);
    expect(table.headroomBytes).toBe(0);
    expect(table.withinGate).toBe(true);
    expect(table.entries.map((e) => e.name)).toEqual([
      'atlas',
      'activeWriteScratch',
      'downloadRing',
      'pageTables',
      'scratchPool',
    ]);
    expect(table.entries.find((e) => e.name === 'scratchPool')!.bytes).toBe(
      44 * MiB - MOBILE_PAGE_TABLE_ALLOWANCE_BYTES
    );
    expect(table.trackedBytes).toBe(MOBILE_GATE_BYTES - MOBILE_PAGE_TABLE_ALLOWANCE_BYTES);
    expect(table.entries.find((e) => e.name === 'atlas')!.bytes).toBe(TIERS.mobile.bytes);
  });

  it('an allocation added without updating the table pushes it over the gate', () => {
    const table = mobileBudgetTable(TIERS.mobile.bytes);
    const grown = buildBudgetTable([...table.entries, entry('newThing', 1)], MOBILE_GATE_BYTES);
    expect(grown.withinGate).toBe(false);
    expect(grown.headroomBytes).toBe(-1);
  });

  it('the tracked sum is what the allocator holds: it grants every slot and reservation and then refuses a byte more', () => {
    const plan = planAtlasBanks({ capTiles: TIERS.mobile.tiles, maxTextureArrayLayers: 256 });
    const table = mobileBudgetTable(plan.allocatedBytes);
    const allocator = new AtlasAllocator(toAtlasConfig(plan, table.trackedBytes));
    let slots = 0;
    while (!isRefusal(allocator.allocate())) slots++;
    expect(slots).toBe(192);
    expect(allocator.usedBytes()).toBe(TIERS.mobile.bytes);
    for (const e of table.entries.filter((x) => x.tracked && x.name !== 'atlas')) {
      const kind = e.name === 'downloadRing' ? 'readback' : 'scratch';
      expect(isRefusal(allocator.reserve(kind, e.bytes)), e.name).toBe(false);
    }
    expect(allocator.usedBytes()).toBe(table.trackedBytes);
    expect(allocator.availableBytes()).toBe(0);
    const over = allocator.reserve('scratch', 1);
    expect(isRefusal(over) && over.refused).toBe('over-budget');
  });

  it('table input is checked', () => {
    expect(refuses(() => buildBudgetTable([entry('a', 1), entry('a', 2)], 10))).toBe(true);
    expect(refuses(() => buildBudgetTable([entry('', 1)], 10))).toBe(true);
    expect(refuses(() => buildBudgetTable([entry('a', -1)], 10))).toBe(true);
    expect(refuses(() => buildBudgetTable([entry('a', 1.5)], 10))).toBe(true);
    expect(refuses(() => buildBudgetTable([entry('a', 1)], 0))).toBe(true);
    expect(refuses(() => buildBudgetTable([entry('a', Number.MAX_SAFE_INTEGER), entry('b', 1)], 10))).toBe(true);
    expect(buildBudgetTable([], 10)).toMatchObject({ totalBytes: 0, headroomBytes: 10, withinGate: true });
  });
});
