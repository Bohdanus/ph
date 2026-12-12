/**
 * Page-table residency contract (PEWORK-252). Everything here runs on the real slice-1 allocator
 * (`AtlasAllocator`) with a stand-in for the atlas contents; there is no GPU. What it pins:
 * what a tile reads as, why an out-of-range entry is not a safety net, the update order and its
 * epoch fencing, whole-layer batching under a cap, the binding layout and the debug generation check.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { TILE_SIZE, type TileCoord, tileKey } from '../../raster/tile-address';
import { AtlasAllocator, type SlotRef } from '../webgpu/atlas-allocator';
import { MAX_BANKS } from '../webgpu/composite-gpu';
import {
  ATLAS_BINDING_TARGET,
  DEFAULT_BINDING_LIMITS,
  EMPTY_ENTRY,
  FLAG_RESIDENT,
  GenerationBuffer,
  LayerResidency,
  MAX_TABLE_TILES,
  PageTable,
  ResidencyError,
  atlasBindings,
  bankBindingSlots,
  packEntry,
  planLayerBatches,
  resolveEntry,
  runLayerBatches,
  unpackEntry,
  withinBindingLimits,
  type BatchPlan,
  type LayerBatch,
} from '../webgpu/page-table-residency';

const MiB = 1024 * 1024;

/** An allocator of `banks` banks of `slicesPerBank` 256-px rgba16float slices, with room in the budget. */
const allocatorOf = (banks: number, slicesPerBank: number): AtlasAllocator =>
  new AtlasAllocator({
    format: 'rgba16float',
    tileSize: TILE_SIZE,
    slicesPerBank,
    maxBanks: banks,
    budgetBytes: 512 * MiB,
  });

const residencyOf = (banks: number, slicesPerBank: number, tilesX = 4, tilesY = 4): LayerResidency =>
  new LayerResidency(allocatorOf(banks, slicesPerBank), tilesX, tilesY);

const T = (tx: number, ty: number): TileCoord => ({ tx, ty });

const refuses = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch (error) {
    return error instanceof ResidencyError;
  }
};

const mustPlan = (plan: BatchPlan) => {
  if (plan.status !== 'ok') throw new Error(`expected a plan, got ${plan.status}`);
  return plan;
};

describe('the page table', () => {
  it('starts empty, row-major, two words per tile', () => {
    const table = new PageTable(3, 2);
    expect(Array.from(table.toWords())).toEqual(new Array(12).fill(-1));
    expect(table.entry(T(2, 1))).toEqual(EMPTY_ENTRY);
  });

  it('writes (bank, slice) at (ty * tilesX + tx) * 2', () => {
    const table = new PageTable(3, 2);
    table.set(T(1, 1), 2, 7);
    expect(Array.from(table.toWords())).toEqual([-1, -1, -1, -1, -1, -1, -1, -1, 2, 7, -1, -1]);
    expect(table.entry(T(1, 1))).toEqual({ bank: 2, slice: 7 });
    table.clear(T(1, 1));
    expect(table.entry(T(1, 1))).toEqual(EMPTY_ENTRY);
  });

  it('hands out a copy of the words, not a view', () => {
    const table = new PageTable(2, 2);
    const words = table.toWords();
    table.set(T(0, 0), 1, 1);
    expect(words[0]).toBe(-1);
    words[2] = 9;
    expect(table.entry(T(1, 0))).toEqual(EMPTY_ENTRY);
  });

  it('refuses tiles outside the grid and entries that are not whole non-negative numbers', () => {
    const table = new PageTable(3, 2);
    for (const tile of [T(3, 0), T(0, 2), T(-1, 0), T(0, -1), T(0.5, 0), T(Number.NaN, 0)]) {
      expect(refuses(() => table.entry(tile))).toBe(true);
    }
    for (const [bank, slice] of [
      [-1, 0],
      [0, -1],
      [0.5, 0],
      [0, 1.5],
      [Number.NaN, 0],
      [Infinity, 0],
    ]) {
      expect(refuses(() => table.set(T(0, 0), bank, slice))).toBe(true);
    }
    expect(table.entry(T(0, 0))).toEqual(EMPTY_ENTRY);
  });

  it('refuses a degenerate or oversized grid', () => {
    for (const [x, y] of [
      [0, 1],
      [1, 0],
      [-1, 1],
      [1.5, 1],
      [MAX_TABLE_TILES + 1, 1],
    ]) {
      expect(refuses(() => new PageTable(x, y))).toBe(true);
    }
    expect(new PageTable(MAX_TABLE_TILES, 1).tilesX).toBe(MAX_TABLE_TILES);
  });
});

describe('what an entry reads as (an out-of-range entry is not a safety net)', () => {
  const banks = [4, 4, 4, 4]; // four banks of four layers, the shader probe's layout

  it('a hole reads as zero and is not stale', () => {
    for (const policy of ['clamp', 'zero'] as const) {
      expect(resolveEntry(EMPTY_ENTRY, banks, policy)).toEqual({ kind: 'hole', stale: false });
    }
  });

  it('an in-range entry reads its slot, the first and last layer included', () => {
    expect(resolveEntry({ bank: 0, slice: 0 }, banks, 'clamp')).toEqual({
      kind: 'slot',
      bank: 0,
      slice: 0,
      stale: false,
    });
    expect(resolveEntry({ bank: 3, slice: 3 }, banks, 'zero')).toEqual({
      kind: 'slot',
      bank: 3,
      slice: 3,
      stale: false,
    });
  });

  it('slice 4 on a 4-layer bank is already stale; slice 200 is the probe', () => {
    expect(resolveEntry({ bank: 1, slice: 4 }, banks, 'zero')).toEqual({ kind: 'hole', stale: true });
    expect(resolveEntry({ bank: 1, slice: 4 }, banks, 'clamp')).toEqual({
      kind: 'slot',
      bank: 1,
      slice: 3,
      stale: true,
    });
  });

  it("on a clamping adapter a stale slice shows ANOTHER tile's pixels, on a zeroing adapter a hole, and both are flagged", () => {
    const clamp = resolveEntry({ bank: 2, slice: 200 }, banks, 'clamp');
    const zero = resolveEntry({ bank: 2, slice: 200 }, banks, 'zero');
    expect(clamp).toEqual({ kind: 'slot', bank: 2, slice: 3, stale: true }); // the last layer of the bank
    expect(zero).toEqual({ kind: 'hole', stale: true });
  });

  it('clamping uses the layer count of that bank, not of another', () => {
    expect(resolveEntry({ bank: 1, slice: 9 }, [8, 2], 'clamp')).toEqual({
      kind: 'slot',
      bank: 1,
      slice: 1,
      stale: true,
    });
    expect(resolveEntry({ bank: 0, slice: 9 }, [8, 2], 'clamp')).toEqual({
      kind: 'slot',
      bank: 0,
      slice: 7,
      stale: true,
    });
  });

  it('a bank that is not open, or a half-empty entry, reads as a stale hole under either policy', () => {
    for (const policy of ['clamp', 'zero'] as const) {
      expect(resolveEntry({ bank: 4, slice: 0 }, banks, policy)).toEqual({ kind: 'hole', stale: true });
      expect(resolveEntry({ bank: -1, slice: 2 }, banks, policy)).toEqual({ kind: 'hole', stale: true });
      expect(resolveEntry({ bank: 2, slice: -1 }, banks, policy)).toEqual({ kind: 'hole', stale: true });
      expect(resolveEntry({ bank: 0, slice: 0 }, [], policy)).toEqual({ kind: 'hole', stale: true });
    }
  });
});

describe('the update order and its fencing', () => {
  it('writes the atlas slot BEFORE it publishes the entry', () => {
    const r = residencyOf(1, 4);
    const seen: Array<string | undefined> = [];
    const set = r.table.set.bind(r.table);
    r.table.set = (tile, bank, slice) => {
      seen.push(r.atlas.read(bank, slice)?.content);
      set(tile, bank, slice);
    };
    expect(r.makeResident(T(1, 1), 'pixels-of-1-1').status).toBe('ok');
    expect(seen).toEqual(['pixels-of-1-1']);
  });

  it('refuses to publish a slot that was never written, or whose handout was written before', () => {
    const r = residencyOf(1, 4);
    const slot = r.allocator.allocate() as SlotRef;
    expect(refuses(() => r.publish(T(0, 0), slot))).toBe(true);
    expect(r.table.entry(T(0, 0))).toEqual(EMPTY_ENTRY);
    r.atlas.write(slot, 'old');
    r.allocator.release(slot);
    const again = r.allocator.allocate() as SlotRef; // same slot, next generation, not written
    expect(again.slice).toBe(slot.slice);
    expect(again.generation).toBe(slot.generation + 1);
    expect(refuses(() => r.publish(T(0, 0), again))).toBe(true);
    r.atlas.write(again, 'new');
    r.publish(T(0, 0), again);
    expect(r.state(T(0, 0))).toBe('resident');
  });

  it('refuses to publish a stale slot, and a tile that is already resident', () => {
    const r = residencyOf(1, 4);
    const slot = r.allocator.allocate() as SlotRef;
    r.atlas.write(slot, 'x');
    r.allocator.release(slot);
    expect(refuses(() => r.publish(T(0, 0), slot))).toBe(true);
    r.makeResident(T(0, 0), 'a');
    const other = r.allocator.allocate() as SlotRef;
    r.atlas.write(other, 'b');
    expect(refuses(() => r.publish(T(0, 0), other))).toBe(true);
    const live = r.allocator.stats().live;
    expect(refuses(() => r.makeResident(T(0, 0), 'c'))).toBe(true);
    expect(r.allocator.stats().live).toBe(live); // it did not take a slot first
  });

  it('clears the entry BEFORE it releases the slot', () => {
    const r = residencyOf(1, 4);
    r.makeResident(T(2, 1), 'p');
    const atRelease: Array<unknown> = [];
    const release = r.allocator.release.bind(r.allocator);
    r.allocator.release = (slot) => {
      atRelease.push(r.table.entry(T(2, 1)));
      release(slot);
    };
    r.evict(T(2, 1));
    expect(atRelease).toEqual([EMPTY_ENTRY]);
    expect(r.state(T(2, 1))).toBe('swapped');
  });

  it('an evicted tile is swapped: its entry is a hole and a dispatch that needs it is refused', () => {
    const r = residencyOf(1, 4);
    r.makeResident(T(0, 0), 'a');
    r.makeResident(T(1, 0), 'b');
    r.evict(T(0, 0));
    expect(r.table.entry(T(0, 0))).toEqual(EMPTY_ENTRY);
    expect(r.dispatch([T(1, 0), T(0, 0)])).toEqual({ status: 'refused', reason: 'nonresident', tile: T(0, 0) });
  });

  it('a refused dispatch pins nothing and spends no epoch', () => {
    const r = residencyOf(1, 4);
    r.makeResident(T(0, 0), 'a');
    r.makeResident(T(1, 0), 'b');
    r.markSwapped(T(2, 0));
    expect(r.dispatch([T(0, 0), T(1, 0), T(2, 0)]).status).toBe('refused');
    // The slots were not pinned: evicting them frees them at once, and the next epoch is still 1.
    r.evict(T(0, 0));
    expect(r.allocator.stats()).toMatchObject({ retiring: 0 });
    const ok = r.dispatch([T(1, 0)]);
    expect(ok.status === 'ok' && ok.epoch).toBe(1);
  });

  it('reports the FIRST nonresident tile in the order given', () => {
    const r = residencyOf(1, 4);
    r.markSwapped(T(3, 3));
    r.markSwapped(T(1, 1));
    expect(r.dispatch([T(0, 0), T(3, 3), T(1, 1)])).toMatchObject({ tile: T(3, 3) });
    expect(r.dispatch([T(1, 1), T(3, 3)])).toMatchObject({ tile: T(1, 1) });
  });

  it('empty tiles are logical zero: a dispatch reads nothing for them and is not refused', () => {
    const r = residencyOf(1, 4);
    r.makeResident(T(1, 1), 'a');
    const d = r.dispatch([T(0, 0), T(1, 1), T(2, 2)]);
    expect(d.status).toBe('ok');
    if (d.status === 'ok') expect(Array.from(d.reads.keys())).toEqual(['1,1']);
  });

  it('a discarded tile becomes empty again, and a resident tile cannot be marked swapped', () => {
    const r = residencyOf(1, 4);
    r.makeResident(T(0, 0), 'a');
    expect(refuses(() => r.markSwapped(T(0, 0)))).toBe(true);
    r.discard(T(0, 0));
    expect(r.state(T(0, 0))).toBe('empty');
    expect(r.table.entry(T(0, 0))).toEqual(EMPTY_ENTRY);
    expect(r.dispatch([T(0, 0)]).status).toBe('ok');
    expect(refuses(() => r.evict(T(0, 0)))).toBe(true);
  });

  describe('eviction while a dispatch is in flight', () => {
    const scenario = () => {
      const r = residencyOf(1, 2); // two slots in all
      r.makeResident(T(0, 0), 'content-A');
      r.makeResident(T(1, 0), 'content-B');
      const d = r.dispatch([T(0, 0), T(1, 0)]);
      if (d.status !== 'ok') throw new Error('dispatch refused');
      const slotA = d.reads.get('0,0') as SlotRef;
      return { r, d, slotA };
    };

    it('the evicted slot is not handed out again, so the dispatch still reads its own tile', () => {
      const { r, d, slotA } = scenario();
      r.evict(T(0, 0));
      expect(r.allocator.stats()).toMatchObject({ retiring: 1, free: 0, live: 1 });
      // A new tile cannot take A's slot while the dispatch is unretired.
      const made = r.makeResident(T(2, 0), 'content-C');
      expect(made.status).toBe('refused');
      expect(r.atlas.read(slotA.bank, slotA.slice)).toEqual({ generation: slotA.generation, content: 'content-A' });
      r.retire(d.epoch);
      expect(r.allocator.stats()).toMatchObject({ retiring: 0, free: 1 });
    });

    it('after the dispatch retires the slot is reused with the next generation and the old read is stale', () => {
      const { r, d, slotA } = scenario();
      r.evict(T(0, 0));
      r.retire(d.epoch);
      const made = r.makeResident(T(2, 0), 'content-C');
      expect(made.status === 'ok' && made.slot).toEqual({
        bank: slotA.bank,
        slice: slotA.slice,
        generation: slotA.generation + 1,
      });
      expect(r.allocator.isCurrent(slotA)).toBe(false);
      expect(r.atlas.read(slotA.bank, slotA.slice)?.content).toBe('content-C');
    });

    it('the submission keeps the table words it was made with, whatever happens to the table after', () => {
      const { r, d } = scenario();
      const before = Array.from(d.table);
      r.evict(T(0, 0));
      r.retire(d.epoch);
      r.makeResident(T(2, 0), 'content-C');
      expect(Array.from(d.table)).toEqual(before);
      expect(Array.from(d.table).slice(0, 4)).toEqual([0, 0, 0, 1]); // A in (0,0) and B in (1,0) at submission
      expect(Array.from(r.table.toWords()).slice(0, 6)).toEqual([-1, -1, 0, 1, 0, 0]); // A gone, B, C in A's old slot
    });

    it('a dispatch cannot pin a slot that was evicted, and retirement must be in order', () => {
      const { r, d } = scenario();
      const second = r.dispatch([T(1, 0)]);
      if (second.status !== 'ok') throw new Error('refused');
      expect(second.epoch).toBe(d.epoch + 1);
      expect(() => r.retire(second.epoch + 1)).toThrow(/not in flight/);
      r.retire(d.epoch);
      r.retire(second.epoch);
      expect(() => r.retire(second.epoch)).toThrow(/not in flight/);
    });

    it('an eviction in a SECOND, later dispatch keeps the slot until that one retires, not just the first', () => {
      const { r, d } = scenario();
      const later = r.dispatch([T(0, 0)]);
      if (later.status !== 'ok') throw new Error('refused');
      r.evict(T(0, 0));
      r.retire(d.epoch); // the first retires; the second still reads A
      expect(r.allocator.stats()).toMatchObject({ retiring: 1 });
      expect(r.makeResident(T(2, 0), 'content-C').status).toBe('refused');
      r.retire(later.epoch);
      expect(r.makeResident(T(2, 0), 'content-C').status).toBe('ok');
    });
  });

  it('an output slot named in a dispatch stays out of circulation after its release until the dispatch retires', () => {
    const r = residencyOf(1, 3);
    r.makeResident(T(0, 0), 'in');
    const out = r.allocator.allocate() as SlotRef;
    const d = r.dispatch([T(0, 0)], [out]);
    if (d.status !== 'ok') throw new Error('refused');
    r.allocator.release(out); // the batch is done with it, but the GPU may not be
    expect(r.allocator.stats()).toMatchObject({ retiring: 1, free: 1, live: 1 });
    r.retire(d.epoch);
    expect(r.allocator.stats()).toMatchObject({ retiring: 0, free: 2, live: 1 });
  });

  it('evicts the least recently used tile that is not kept: making resident counts as a use', () => {
    const r = residencyOf(1, 8);
    for (let i = 0; i < 4; i++) r.makeResident(T(i, 0), `p${i}`);
    r.retire((r.dispatch([T(0, 0)]) as { epoch: number }).epoch); // 0 is now the most recent
    const keep = new Set([tileKey(T(1, 0))]);
    expect(r.evictLeastRecentlyUsed(keep)).toEqual(T(2, 0)); // 1 is kept; 2 is the oldest left
    expect(r.evictLeastRecentlyUsed(keep)).toEqual(T(3, 0));
    expect(r.evictLeastRecentlyUsed(keep)).toEqual(T(0, 0));
    expect(r.evictLeastRecentlyUsed(keep)).toBeNull();
    expect(r.state(T(1, 0))).toBe('resident');
  });
});

describe('validate: the CPU check that stands in for the shader', () => {
  const populated = () => {
    const r = residencyOf(1, 8);
    r.makeResident(T(0, 0), 'a');
    r.makeResident(T(1, 0), 'b');
    r.markSwapped(T(2, 0));
    return r;
  };

  it('is empty for a sound state, including swapped and empty tiles', () => {
    expect(populated().validate()).toEqual([]);
    expect(residencyOf(1, 4).validate()).toEqual([]);
  });

  it('flags an entry that points at another slot', () => {
    const r = populated();
    r.table.set(T(0, 0), 0, 5);
    expect(r.validate()).toEqual([{ tile: T(0, 0), problem: 'entry-mismatch' }]);
  });

  it("flags a slice past the bank (the probe's slice 200) as a mismatch", () => {
    const r = populated();
    r.table.set(T(1, 0), 0, 200);
    expect(r.validate()).toEqual([{ tile: T(1, 0), problem: 'entry-mismatch' }]);
  });

  it('flags an entry for a tile with no slot, and a slot whose entry was cleared', () => {
    const r = populated();
    r.table.set(T(3, 3), 0, 6); // an entry for an empty tile
    r.table.set(T(2, 0), 0, 1); // an entry for a swapped tile
    r.table.clear(T(0, 0)); // a resident tile with a hole
    expect(r.validate()).toEqual([
      { tile: T(0, 0), problem: 'slot-without-entry' },
      { tile: T(2, 0), problem: 'entry-without-slot' },
      { tile: T(3, 3), problem: 'entry-without-slot' },
    ]);
  });

  it("flags a slot that was released behind the residency's back", () => {
    const r = populated();
    r.allocator.release(r.slotOf(T(1, 0)) as SlotRef);
    expect(r.validate()).toEqual([{ tile: T(1, 0), problem: 'stale-slot' }]);
    expect(refuses(() => r.dispatch([T(1, 0)]))).toBe(true);
  });

  it('dispatch refuses a tile whose entry disagrees with its slot instead of reading it', () => {
    const r = populated();
    r.table.set(T(0, 0), 0, 5);
    expect(refuses(() => r.dispatch([T(0, 0)]))).toBe(true);
  });

  it('the right slice in the wrong bank is also a mismatch, for validate and for dispatch', () => {
    const r = new LayerResidency(allocatorOf(2, 2), 4, 1);
    for (let i = 0; i < 3; i++) r.makeResident(T(i, 0), `p${i}`);
    expect(r.slotOf(T(2, 0))).toMatchObject({ bank: 1, slice: 0 });
    r.table.set(T(2, 0), 0, 0); // the slice is right, the bank is not
    expect(r.validate()).toEqual([{ tile: T(2, 0), problem: 'entry-mismatch' }]);
    expect(refuses(() => r.dispatch([T(2, 0)]))).toBe(true);
  });
});

describe('batches for a whole-layer operation', () => {
  /** A layer of tilesX x tilesY full tiles. */
  const layerOf = (tilesX: number, tilesY: number) => ({ width: tilesX * TILE_SIZE, height: tilesY * TILE_SIZE });

  it("a 50 MP layer is 782 tiles; at a cap of 192 it needs 5 batches, the card's ceil(782 / 192)", () => {
    const plan = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 0, outputs: 'none' }));
    expect(34 * 23).toBe(782);
    expect(Math.ceil(782 / 192)).toBe(5);
    expect(plan.universalLowerBound).toBe(5);
    expect(plan.batches).toHaveLength(5);
    // Strips of 34 x 5 tiles also take 5 batches; 8 x 23 is the same count with a larger block.
    expect(plan.block).toEqual({ w: 8, h: 23 });
    expect(plan.batches.map((b) => b.core.length)).toEqual([184, 184, 184, 184, 46]);
    expect(plan.batches.map((b) => b.pins.length)).toEqual([184, 184, 184, 184, 46]);
  });

  it('a 64 px apron is one ring of tiles and costs batches: 6 where 5 were enough', () => {
    const plan = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 64, outputs: 'none' }));
    expect(plan.batches).toHaveLength(6);
    expect(plan.block).toEqual({ w: 6, h: 23 });
    // The left and right batches have one ring on one side only; the middle ones on both.
    expect(plan.batches.map((b) => b.core.length)).toEqual([138, 138, 138, 138, 138, 92]);
    expect(plan.batches.map((b) => b.pins.length)).toEqual([161, 184, 184, 184, 184, 115]);
    expect(Math.max(...plan.batches.map((b) => b.slotsNeeded))).toBeLessThanOrEqual(192);
  });

  it('a 256 px apron is still one ring; 257 px is two', () => {
    const one = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 256, outputs: 'none' }));
    const same = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 1, outputs: 'none' }));
    const two = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 257, outputs: 'none' }));
    expect(one.batches.map((b) => b.pins.length)).toEqual(same.batches.map((b) => b.pins.length));
    expect(two.batches.length).toBeGreaterThan(one.batches.length);
    // A 400 px apron (the card's upper figure) is two rings.
    const four = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 400, outputs: 'none' }));
    expect(four.batches.map((b) => b.pins.length)).toEqual(two.batches.map((b) => b.pins.length));
  });

  it('with an output slot per core tile the cap is shared between inputs and outputs', () => {
    const plan = mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 64, outputs: 'per-core-tile' }));
    for (const b of plan.batches) {
      expect(b.outputSlots).toBe(b.core.length);
      expect(b.slotsNeeded).toBe(b.pins.length + b.core.length);
      expect(b.slotsNeeded).toBeLessThanOrEqual(192);
    }
    expect(plan.batches.length).toBeGreaterThan(
      mustPlan(planLayerBatches(layerOf(34, 23), { cap: 192, haloPx: 64, outputs: 'none' })).batches.length
    );
  });

  it('every pin set contains its core and the apron, clipped to the layer, and nothing else', () => {
    const plan = mustPlan(planLayerBatches(layerOf(6, 4), { cap: 20, haloPx: 100, outputs: 'none' }));
    for (const b of plan.batches) {
      const xs = b.core.map((t) => t.tx);
      const ys = b.core.map((t) => t.ty);
      const expected: string[] = [];
      for (let ty = Math.max(0, Math.min(...ys) - 1); ty <= Math.min(3, Math.max(...ys) + 1); ty++) {
        for (let tx = Math.max(0, Math.min(...xs) - 1); tx <= Math.min(5, Math.max(...xs) + 1); tx++)
          expected.push(`${tx},${ty}`);
      }
      expect(b.pins.map(tileKey)).toEqual(expected);
    }
  });

  it('a corner batch pins fewer tiles than an interior one', () => {
    const plan = mustPlan(planLayerBatches(layerOf(9, 9), { cap: 25, haloPx: 10, outputs: 'none' }));
    expect(plan.block).toEqual({ w: 3, h: 3 });
    const counts = plan.batches.map((b) => b.pins.length);
    expect(counts).toEqual([16, 20, 16, 20, 25, 20, 16, 20, 16]); // corners 4x4, edges 4x5 and 5x4, center 5x5
  });

  it('a layer that is not a whole number of tiles has partial edge tiles that are still tiles', () => {
    const plan = mustPlan(planLayerBatches({ width: 300, height: 10 }, { cap: 1, haloPx: 0, outputs: 'none' }));
    expect(plan.batches.map((b) => b.core.map(tileKey))).toEqual([['0,0'], ['1,0']]);
    const small = mustPlan(planLayerBatches({ width: 1, height: 1 }, { cap: 1, haloPx: 500, outputs: 'none' }));
    expect(small.batches).toHaveLength(1);
    expect(small.batches[0].pins.map(tileKey)).toEqual(['0,0']);
  });

  it('refuses when even one core tile and its apron do not fit', () => {
    // A 3x3 pin set around one core tile, and its own output slot.
    expect(planLayerBatches(layerOf(20, 20), { cap: 9, haloPx: 100, outputs: 'per-core-tile' })).toEqual({
      status: 'cap-too-small',
      needed: 10,
      cap: 9,
    });
    expect(planLayerBatches(layerOf(20, 20), { cap: 9, haloPx: 100, outputs: 'none' }).status).toBe('ok');
    expect(planLayerBatches(layerOf(20, 20), { cap: 8, haloPx: 100, outputs: 'none' })).toEqual({
      status: 'cap-too-small',
      needed: 9,
      cap: 8,
    });
  });

  it('a layer smaller than the apron needs only its own tiles', () => {
    expect(planLayerBatches(layerOf(1, 1), { cap: 1, haloPx: 1000, outputs: 'none' }).status).toBe('ok');
    expect(planLayerBatches(layerOf(2, 1), { cap: 2, haloPx: 1000, outputs: 'none' }).status).toBe('ok');
  });

  it('validates its inputs', () => {
    const ok = layerOf(2, 2);
    for (const cap of [0, -1, 1.5, Number.NaN]) {
      expect(refuses(() => planLayerBatches(ok, { cap, haloPx: 0, outputs: 'none' }))).toBe(true);
    }
    for (const haloPx of [-1, 0.5, Number.NaN]) {
      expect(refuses(() => planLayerBatches(ok, { cap: 4, haloPx, outputs: 'none' }))).toBe(true);
    }
    expect(() => planLayerBatches({ width: 0, height: 5 }, { cap: 4, haloPx: 0, outputs: 'none' })).toThrow();
    expect(() => planLayerBatches({ width: 5, height: -1 }, { cap: 4, haloPx: 0, outputs: 'none' })).toThrow();
    expect(refuses(() => planLayerBatches(layerOf(4096, 4096), { cap: 4, haloPx: 0, outputs: 'none' }))).toBe(true);
  });

  it('matches an independent geometric oracle on seeded layers, apron sizes and caps', () => {
    let state = 99;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
    let planned = 0;
    for (let round = 0; round < 200; round++) {
      const width = int(1, 3000);
      const height = int(1, 3000);
      const haloPx = [0, 0, int(1, 600)][int(0, 2)];
      const outputs = next() < 0.5 ? 'none' : 'per-core-tile';
      const cap = int(1, 80);
      const plan = planLayerBatches({ width, height }, { cap, haloPx, outputs });
      const tilesX = Math.ceil(width / TILE_SIZE);
      const tilesY = Math.ceil(height / TILE_SIZE);
      if (plan.status === 'cap-too-small') {
        // Oracle: not even the smallest batch (one core tile) fits.
        const single = onePinSetSize(tilesX, tilesY, haloPx) + (outputs === 'per-core-tile' ? 1 : 0);
        expect(plan.needed).toBeGreaterThan(cap);
        expect(single).toBeGreaterThan(cap);
        continue;
      }
      planned++;
      // Every tile is a core tile exactly once, and nothing else is.
      const seen = new Map<string, number>();
      for (const b of plan.batches) for (const t of b.core) seen.set(tileKey(t), (seen.get(tileKey(t)) ?? 0) + 1);
      expect(seen.size).toBe(tilesX * tilesY);
      expect([...seen.values()].every((n) => n === 1)).toBe(true);
      for (const b of plan.batches) {
        // The pin set is every layer tile whose rectangle meets the core rectangle grown by the apron.
        const x0 = Math.min(...b.core.map((t) => t.tx)) * TILE_SIZE - haloPx;
        const x1 = Math.min((Math.max(...b.core.map((t) => t.tx)) + 1) * TILE_SIZE, width) + haloPx;
        const y0 = Math.min(...b.core.map((t) => t.ty)) * TILE_SIZE - haloPx;
        const y1 = Math.min((Math.max(...b.core.map((t) => t.ty)) + 1) * TILE_SIZE, height) + haloPx;
        const oracle: string[] = [];
        for (let ty = 0; ty < tilesY; ty++) {
          for (let tx = 0; tx < tilesX; tx++) {
            const meetsX = tx * TILE_SIZE < x1 && (tx + 1) * TILE_SIZE > x0;
            const meetsY = ty * TILE_SIZE < y1 && (ty + 1) * TILE_SIZE > y0;
            if (meetsX && meetsY) oracle.push(`${tx},${ty}`);
          }
        }
        expect(b.pins.map(tileKey)).toEqual(oracle);
        expect(b.slotsNeeded).toBe(oracle.length + (outputs === 'per-core-tile' ? b.core.length : 0));
        expect(b.slotsNeeded).toBeLessThanOrEqual(cap);
      }
      expect(plan.batches.length).toBeGreaterThanOrEqual(plan.universalLowerBound);
      // Optimal among block shapes: no (w, h) with a safe bound has fewer batches.
      let fewest = Infinity;
      const ring = Math.ceil(haloPx / TILE_SIZE);
      for (let w = 1; w <= tilesX; w++) {
        for (let h = 1; h <= tilesY; h++) {
          const bound =
            Math.min(w + 2 * ring, tilesX) * Math.min(h + 2 * ring, tilesY) + (outputs === 'per-core-tile' ? w * h : 0);
          if (bound <= cap) fewest = Math.min(fewest, Math.ceil(tilesX / w) * Math.ceil(tilesY / h));
        }
      }
      expect(plan.batches.length).toBe(fewest);
    }
    expect(planned).toBeGreaterThan(50); // the draw exercised real plans, not only refusals
  });
});

/** Slots one batch needs for a single core tile in the middle of a layer, ignoring outputs. */
const onePinSetSize = (tilesX: number, tilesY: number, haloPx: number): number => {
  const ring = Math.ceil(haloPx / TILE_SIZE);
  return Math.min(1 + 2 * ring, tilesX) * Math.min(1 + 2 * ring, tilesY);
};

describe('running a whole-layer operation under a cap, on the real allocator', () => {
  /** 3 banks of 64 slices: the mobile cap of 192 tiles. */
  const cap192 = () => new LayerResidency(allocatorOf(3, 64), 34, 23);

  const allSwapped = (r: LayerResidency) => {
    for (let ty = 0; ty < 23; ty++) for (let tx = 0; tx < 34; tx++) r.markSwapped(T(tx, ty));
  };
  const content = (tile: TileCoord) => `tile-${tileKey(tile)}`;

  it("processes all 782 tiles once each with at most 192 slots, and reads each pinned tile's own pixels", () => {
    const r = cap192();
    allSwapped(r);
    const plan = mustPlan(
      planLayerBatches({ width: 34 * TILE_SIZE, height: 23 * TILE_SIZE }, { cap: 192, haloPx: 0, outputs: 'none' })
    );
    let checked = 0;
    const result = runLayerBatches(r, plan.batches, content, (batch, dispatch) => {
      for (const tile of batch.pins) {
        const slot = dispatch.reads.get(tileKey(tile)) as SlotRef;
        expect(r.atlas.read(slot.bank, slot.slice)?.content).toBe(content(tile));
        checked++;
      }
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.stats.batches).toBe(5);
    expect(result.stats.restores).toBe(782);
    expect(result.stats.evictions).toBe(782 - 192);
    expect(result.stats.peakSlots).toBeLessThanOrEqual(192);
    expect(checked).toBe(782);
    expect(result.stats.written.size).toBe(782);
    expect([...result.stats.written.values()].every((n) => n === 1)).toBe(true);
    expect(r.validate()).toEqual([]);
    expect(r.allocator.stats()).toMatchObject({ live: 192, retiring: 0 });
  });

  it('with a 64 px apron, tiles shared by two batches are restored again only when they were evicted', () => {
    const r = cap192();
    allSwapped(r);
    const plan = mustPlan(
      planLayerBatches({ width: 34 * TILE_SIZE, height: 23 * TILE_SIZE }, { cap: 192, haloPx: 64, outputs: 'none' })
    );
    const result = runLayerBatches(r, plan.batches, content);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.stats.batches).toBe(6);
    expect(result.stats.restores).toBeGreaterThanOrEqual(782);
    expect(result.stats.peakSlots).toBeLessThanOrEqual(192);
    expect(result.stats.written.size).toBe(782);
    expect([...result.stats.written.values()].every((n) => n === 1)).toBe(true);
    expect(r.validate()).toEqual([]);
  });

  it("with outputs, the batch's output slots count against the same 192 and are released after", () => {
    const r = cap192();
    allSwapped(r);
    const plan = mustPlan(
      planLayerBatches(
        { width: 34 * TILE_SIZE, height: 23 * TILE_SIZE },
        { cap: 192, haloPx: 64, outputs: 'per-core-tile' }
      )
    );
    const result = runLayerBatches(r, plan.batches, content);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.stats.peakSlots).toBeLessThanOrEqual(192);
    // Every eviction (for a pinned tile or for an output slot) removes one resident tile.
    expect(result.stats.evictions).toBe(result.stats.restores - r.residentCount);
    expect(r.allocator.stats().retiring).toBe(0);
    expect(r.allocator.stats().live).toBeLessThanOrEqual(192);
    expect(r.validate()).toEqual([]);
  });

  it('a plan made for a larger cap than the atlas has is refused, naming the batch and the tile, and leaves a sound state', () => {
    const r = cap192();
    allSwapped(r);
    const plan = mustPlan(
      planLayerBatches({ width: 34 * TILE_SIZE, height: 23 * TILE_SIZE }, { cap: 250, haloPx: 0, outputs: 'none' })
    );
    const result = runLayerBatches(r, plan.batches, content);
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result).toMatchObject({ batch: 0, reason: 'atlas-full' });
    expect(result.tile).not.toBeNull();
    expect(r.validate()).toEqual([]);
    expect(r.residentCount).toBeLessThanOrEqual(192);
  });

  it('refuses before dispatch when an output slot cannot be found, and gives back the slots it took', () => {
    const r = new LayerResidency(allocatorOf(1, 5), 4, 1);
    for (let i = 0; i < 4; i++) r.markSwapped(T(i, 0));
    const batch: LayerBatch = {
      core: [T(0, 0)],
      pins: [T(0, 0), T(1, 0), T(2, 0), T(3, 0)],
      outputSlots: 2,
      slotsNeeded: 6,
    };
    const result = runLayerBatches(r, [batch], content);
    expect(result).toMatchObject({ status: 'refused', batch: 0, reason: 'atlas-full', tile: null });
    // The first output slot fits (4 pins + 1 = 5) and the second does not; the first is given back.
    expect(r.allocator.stats()).toMatchObject({ live: 4, retiring: 0, free: 1 });
    expect(r.validate()).toEqual([]);
  });

  it('prepare restores swapped pins only: an empty pin is never restored, and outputs come back as asked', () => {
    const r = new LayerResidency(allocatorOf(1, 6), 4, 1);
    r.markSwapped(T(1, 0));
    const restored: string[] = [];
    const prepared = r.prepare(
      [T(0, 0), T(1, 0)],
      (tile) => {
        restored.push(tileKey(tile));
        return content(tile);
      },
      2
    );
    expect(restored).toEqual(['1,0']);
    expect(r.state(T(0, 0))).toBe('empty');
    expect(prepared).toMatchObject({ status: 'ok', restored: 1, evicted: 0 });
    if (prepared.status !== 'ok') return;
    expect(prepared.outputs).toHaveLength(2);
    expect(new Set(prepared.outputs.map((o) => `${o.bank}/${o.slice}`)).size).toBe(2);
    expect(prepared.outputs.every((o) => r.allocator.isCurrent(o))).toBe(true);
    expect(r.allocator.stats().live).toBe(3); // one restored tile and two outputs
  });

  it('cannot evict a slot an unretired submission still reads: prepare reports what is retiring', () => {
    const r = new LayerResidency(allocatorOf(1, 2), 4, 1);
    r.makeResident(T(0, 0), 'a');
    r.makeResident(T(1, 0), 'b');
    r.markSwapped(T(2, 0));
    const inFlight = r.dispatch([T(0, 0), T(1, 0)]);
    if (inFlight.status !== 'ok') throw new Error('refused');
    const prepared = r.prepare([T(2, 0)], content);
    // Both resident tiles may be evicted (they are not in the pin set), but their slots stay retiring.
    expect(prepared).toMatchObject({ status: 'refused', reason: 'atlas-full', tile: T(2, 0), retiring: 2 });
    r.retire(inFlight.epoch);
    expect(r.prepare([T(2, 0)], content)).toMatchObject({ status: 'ok', restored: 1 });
  });

  it('counts how often each tile was written, and names the batch that was refused', () => {
    const r = new LayerResidency(allocatorOf(1, 2), 4, 1);
    for (let i = 0; i < 4; i++) r.markSwapped(T(i, 0));
    const small = (core: TileCoord[]): LayerBatch => ({ core, pins: core, outputSlots: 0, slotsNeeded: core.length });
    const batches = [small([T(0, 0)]), small([T(0, 0), T(1, 0)]), small([T(1, 0), T(2, 0), T(3, 0)])];
    const result = runLayerBatches(r, batches, content);
    expect(result).toMatchObject({ status: 'refused', batch: 2, reason: 'atlas-full' });
    const again = runLayerBatches(r, batches.slice(0, 2), content);
    expect(again.status).toBe('ok');
    if (again.status !== 'ok') return;
    expect(Object.fromEntries(again.stats.written)).toEqual({ '0,0': 2, '1,0': 1 });
  });

  it('restores a swapped pin before it dispatches, calling restore once for it', () => {
    const r = new LayerResidency(allocatorOf(1, 2), 4, 1);
    r.markSwapped(T(0, 0));
    const restored: string[] = [];
    const result = runLayerBatches(
      r,
      [{ core: [T(0, 0)], pins: [T(0, 0)], outputSlots: 0, slotsNeeded: 1 }],
      (tile) => {
        restored.push(tileKey(tile));
        return content(tile);
      }
    );
    expect(result.status).toBe('ok');
    expect(restored).toEqual(['0,0']);
    expect(r.state(T(0, 0))).toBe('resident');
    expect(r.atlas.read(0, 0)?.content).toBe('tile-0,0');
  });
});

describe('the binding layout', () => {
  it('an eight-layer composite: one page-table array is 5 sampled textures, within the target of 6', () => {
    const b = atlasBindings('texture-array', 8);
    expect(b).toEqual({ sampledTextures: 5, storageBuffers: 0 });
    expect(b.sampledTextures).toBeLessThanOrEqual(ATLAS_BINDING_TARGET);
    expect(withinBindingLimits(b)).toBe(true);
  });

  it('one table texture per layer is 12 at eight layers: over the target, though still under the limit of 16', () => {
    const b = atlasBindings('texture-per-layer', 8);
    expect(b).toEqual({ sampledTextures: 12, storageBuffers: 0 });
    expect(b.sampledTextures).toBeGreaterThan(ATLAS_BINDING_TARGET);
    expect(withinBindingLimits(b)).toBe(true);
  });

  it("the compositor's storage buffer is one storage binding and the four banks, whatever the layer count", () => {
    for (const layers of [1, 8, 64]) {
      expect(atlasBindings('storage-buffer', layers)).toEqual({ sampledTextures: 4, storageBuffers: 1 });
    }
    const b = atlasBindings('storage-buffer', 8);
    expect(b.sampledTextures + b.storageBuffers).toBeLessThanOrEqual(ATLAS_BINDING_TARGET);
  });

  it('the limit of 16 sampled textures: 12 layers plus 4 banks pass, 13 fail', () => {
    expect(withinBindingLimits(atlasBindings('texture-per-layer', 12))).toBe(true);
    expect(withinBindingLimits(atlasBindings('texture-per-layer', 13))).toBe(false);
    expect(DEFAULT_BINDING_LIMITS.maxSampledTexturesPerShaderStage).toBe(16);
  });

  it('the storage-buffer limit is checked too', () => {
    expect(withinBindingLimits({ sampledTextures: 1, storageBuffers: 8 })).toBe(true);
    expect(withinBindingLimits({ sampledTextures: 1, storageBuffers: 9 })).toBe(false);
    expect(
      withinBindingLimits(
        { sampledTextures: 3, storageBuffers: 0 },
        { maxSampledTexturesPerShaderStage: 2, maxStorageBuffersPerShaderStage: 8 }
      )
    ).toBe(false);
  });

  it('a layout with a different bank count changes the total by exactly that many bindings', () => {
    expect(atlasBindings('texture-array', 8, 2)).toEqual({ sampledTextures: 3, storageBuffers: 0 });
    expect(atlasBindings('texture-per-layer', 8, 1)).toEqual({ sampledTextures: 9, storageBuffers: 0 });
    expect(refuses(() => atlasBindings('texture-array', 0))).toBe(true);
    expect(refuses(() => atlasBindings('texture-array', 8, 0))).toBe(true);
    expect(refuses(() => atlasBindings('texture-array', 1.5))).toBe(true);
  });

  it('unused bank slots bind one shared dummy texture', () => {
    expect(bankBindingSlots(1)).toEqual({
      slots: [
        { slot: 0, kind: 'bank' },
        { slot: 1, kind: 'dummy' },
        { slot: 2, kind: 'dummy' },
        { slot: 3, kind: 'dummy' },
      ],
      dummyTextures: 1,
    });
    expect(bankBindingSlots(4)).toMatchObject({ dummyTextures: 0 });
    expect(bankBindingSlots(4).slots.every((s) => s.kind === 'bank')).toBe(true);
    expect(bankBindingSlots(0).slots.every((s) => s.kind === 'dummy')).toBe(true);
    expect(bankBindingSlots(0).slots).toHaveLength(4);
    expect(bankBindingSlots(2, 3).slots.map((s) => s.kind)).toEqual(['bank', 'bank', 'dummy']);
    for (const open of [-1, 5, 1.5]) expect(refuses(() => bankBindingSlots(open))).toBe(true);
    expect(refuses(() => bankBindingSlots(0, 0))).toBe(true);
  });
});

describe('the debug generation check', () => {
  it('packs slice, bank, flags and the low 16 generation bits into one u32 and back', () => {
    const entry = { slice: 1023, bank: 3, flags: 15, generation: 65535 };
    const word = packEntry(entry);
    expect(word).toBe(0xffffffff);
    expect(unpackEntry(word)).toEqual(entry);
    expect(packEntry({ slice: 5, bank: 2, flags: 1, generation: 7 })).toBe(0x00071805);
    expect(unpackEntry(0x00071805)).toEqual({ slice: 5, bank: 2, flags: 1, generation: 7 });
  });

  it('is an unsigned number even when the top bit is set', () => {
    const word = packEntry({ slice: 0, bank: 0, flags: 0, generation: 0x8000 });
    expect(word).toBe(0x80000000);
    expect(word).toBeGreaterThan(0);
    expect(unpackEntry(word).generation).toBe(0x8000);
  });

  it('keeps only the low 16 bits of a larger generation', () => {
    expect(unpackEntry(packEntry({ slice: 0, bank: 0, flags: 0, generation: 65537 })).generation).toBe(1);
  });

  it('refuses a field that does not fit', () => {
    const base = { slice: 0, bank: 0, flags: 0, generation: 0 };
    for (const bad of [
      { slice: 1024 },
      { slice: -1 },
      { bank: 4 },
      { bank: -1 },
      { flags: 16 },
      { flags: -1 },
      { slice: 1.5 },
    ]) {
      expect(refuses(() => packEntry({ ...base, ...bad }))).toBe(true);
    }
  });

  it('a current entry passes, a hole is a hole', () => {
    const allocator = allocatorOf(2, 8);
    const gens = new GenerationBuffer(8, 2);
    const slot = allocator.allocate() as SlotRef;
    gens.record(slot);
    expect(gens.check(gens.wordFor(slot))).toBe('ok');
    expect(gens.check(0)).toBe('hole');
    expect(gens.check(packEntry({ slice: 3, bank: 1, flags: 0, generation: 9 }))).toBe('hole'); // no resident flag
  });

  it('catches an entry whose slot was handed to another tile since (a stale entry)', () => {
    const allocator = allocatorOf(1, 4);
    const gens = new GenerationBuffer(4, 1);
    const first = allocator.allocate() as SlotRef;
    gens.record(first);
    const staleWord = gens.wordFor(first);
    allocator.release(first);
    const second = allocator.allocate() as SlotRef;
    gens.record(second);
    expect(second).toMatchObject({ bank: first.bank, slice: first.slice, generation: first.generation + 1 });
    expect(gens.check(staleWord)).toBe('stale-generation');
    expect(gens.check(gens.wordFor(second))).toBe('ok');
  });

  it('reads the generation of the slot an entry names, not of the same slice number in another bank', () => {
    const allocator = allocatorOf(2, 2);
    const gens = new GenerationBuffer(2, 2);
    const slots = [0, 1, 2].map(() => allocator.allocate() as SlotRef);
    for (const s of slots) gens.record(s);
    expect(slots[2]).toMatchObject({ bank: 1, slice: 0, generation: 1 });
    const bank1Word = gens.wordFor(slots[2]);
    const oldBank0Word = gens.wordFor(slots[0]);
    allocator.release(slots[0]);
    const again = allocator.allocate() as SlotRef; // bank 0, slice 0, generation 2
    gens.record(again);
    expect(again).toMatchObject({ bank: 0, slice: 0, generation: 2 });
    expect(gens.check(bank1Word)).toBe('ok');
    expect(gens.check(oldBank0Word)).toBe('stale-generation');
  });

  it('catches an intentionally corrupted entry in each field', () => {
    const allocator = allocatorOf(2, 8);
    const gens = new GenerationBuffer(8, 2);
    const slot = allocator.allocate() as SlotRef;
    gens.record(slot);
    const good = unpackEntry(gens.wordFor(slot));
    expect(gens.check(packEntry({ ...good, generation: good.generation + 1 }))).toBe('stale-generation');
    expect(gens.check(packEntry({ ...good, slice: good.slice + 1 }))).toBe('stale-generation'); // another slot: generation 0
    expect(gens.check(packEntry({ ...good, slice: 200 }))).toBe('bad-slice');
    expect(gens.check(packEntry({ ...good, bank: 3 }))).toBe('bad-bank');
  });

  it('a slot never recorded has generation 0, which no handout carries', () => {
    const gens = new GenerationBuffer(4, 1);
    expect(gens.check(packEntry({ slice: 2, bank: 0, flags: FLAG_RESIDENT, generation: 1 }))).toBe('stale-generation');
  });

  it('known limit: a slot handed out a multiple of 65536 times since reads as current', () => {
    const gens = new GenerationBuffer(4, 1);
    const stale = { bank: 0, slice: 0, generation: 1 };
    gens.record(stale);
    const word = gens.wordFor(stale);
    gens.record({ bank: 0, slice: 0, generation: 1 + 65536 });
    expect(gens.check(word)).toBe('ok');
    gens.record({ bank: 0, slice: 0, generation: 2 + 65536 });
    expect(gens.check(word)).toBe('stale-generation');
  });

  it('refuses a slot outside the buffer and a buffer that the entry cannot address', () => {
    const gens = new GenerationBuffer(4, 2);
    expect(refuses(() => gens.record({ bank: 2, slice: 0, generation: 1 }))).toBe(true);
    expect(refuses(() => gens.record({ bank: 0, slice: 4, generation: 1 }))).toBe(true);
    expect(refuses(() => new GenerationBuffer(1025, 1))).toBe(true);
    expect(refuses(() => new GenerationBuffer(4, 5))).toBe(true);
    expect(new GenerationBuffer(1024, 4).check(0)).toBe('hole');
  });
});

describe('the contract matches the code it describes', () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

  it('the compositor refuses a nonresident tile before dispatch: the guaranteed-resident precondition', () => {
    const source = read('src/engine/backends/webgpu/composite-gpu.ts');
    expect(source).toContain("if (content === 'nonresident') return { status: 'refused', tile: { tx, ty } };");
    expect(source).toContain("reason: 'nonresident'");
  });

  it('the compositor binds the page table as one storage buffer of vec2<i32> and four bank textures', () => {
    const source = read('src/engine/backends/webgpu/composite-gpu.ts');
    expect(source).toContain('var<storage, read> pageTable: array<vec2<i32>>;');
    expect(source).toContain('var bank3: texture_2d_array<f32>;');
    expect(source).not.toContain('bank4');
    expect(MAX_BANKS).toBe(4);
    expect(atlasBindings('storage-buffer', 8, MAX_BANKS)).toEqual({ sampledTextures: 4, storageBuffers: 1 });
  });

  it('an entry can address every bank the compositor can open', () => {
    expect(2 ** 2).toBeGreaterThanOrEqual(MAX_BANKS);
    expect(() => new GenerationBuffer(256, MAX_BANKS)).not.toThrow();
  });

  it('the allocator is where the fencing lives: a pinned slot waits for its epoch', () => {
    const source = read('src/engine/backends/webgpu/atlas-allocator.ts');
    expect(source).toContain("s.state = s.pinnedUntil > this.retiredEpoch ? 'retiring' : 'free';");
  });
});
