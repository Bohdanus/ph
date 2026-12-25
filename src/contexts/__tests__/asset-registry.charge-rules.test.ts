/**
 * Pins the registry's materialization charge rules from outside, for the cases a reader of the stated rules would try
 * first: the pixel floor, an override that can only raise the charge, geometry that is refused, and what a refusal
 * leaves behind. The seeded ledger test compares whole sequences; these name each rule.
 *
 * Mutants this kills (ids are the review's): every registry mutant of the review except the five equivalent ones (R09, R13,
 * R14, R15, R19) and R30, which the seeded ledger test kills.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';

function ownedBitmap(width: unknown, height: unknown) {
  const close = vi.fn();
  const bitmap: Record<string, unknown> = { close };
  if (width !== undefined) bitmap.width = width;
  if (height !== undefined) bitmap.height = height;
  return { bitmap: bitmap as unknown as ImageBitmap, close };
}

type Internals = { cacheBytes: number; cache: Map<string, unknown> };
const internals = (registry: AssetRegistry) => registry as unknown as Internals;

afterEach(() => vi.restoreAllMocks());

describe('asset registry charge: the pixel floor and the override', () => {
  it.each([
    [1, 1, 4],
    [3, 5, 60],
    [16, 16, 1024],
    [1, 4096, 16_384],
  ])('charges a %i x %i bitmap %i bytes with no override', async (width, height, expected) => {
    const registry = new AssetRegistry();
    const { bitmap } = ownedBitmap(width, height);
    const lease = await registry.materialize({ key: 'k', producer: () => bitmap });
    expect(lease.byteSize).toBe(expected);
    expect(internals(registry).cacheBytes).toBe(expected);
    lease.release();
    registry.shutdown();
  });

  it.each([
    ['no override', undefined, 60],
    ['zero', 0, 60],
    ['one under the pixels', 59, 60],
    ['exactly the pixels', 60, 60],
    ['one over the pixels', 61, 61],
    ['far over the pixels', 5000, 5000],
  ])(
    'with %s a 3 x 5 bitmap is charged the larger of the override and its pixels',
    async (_label, override, expected) => {
      const registry = new AssetRegistry();
      const { bitmap } = ownedBitmap(3, 5);
      const lease = await registry.materialize({
        key: 'k',
        producer: () => bitmap,
        ...(override === undefined ? {} : { byteSize: override }),
      });
      expect(lease.byteSize).toBe(expected);
      expect(internals(registry).cacheBytes).toBe(expected);
      lease.release();
      registry.shutdown();
    }
  );

  it('adds up the charges of several retained entries and gives each back when it goes', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 1_000_000 });
    const first = await registry.materialize({ key: 'a', producer: () => ownedBitmap(2, 2).bitmap }); // 16
    const second = await registry.materialize({ key: 'b', producer: () => ownedBitmap(3, 3).bitmap, byteSize: 200 }); // 200
    expect(internals(registry).cacheBytes).toBe(216);
    first.release();
    registry.clearMaterializations();
    expect(internals(registry).cacheBytes).toBe(200);
    second.release();
    registry.clearMaterializations();
    expect(internals(registry).cacheBytes).toBe(0);
    expect(internals(registry).cache.size).toBe(0);
  });

  it('evicts every released entry under a zero byte budget, even one that came with a zero override', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 0 });
    const kept = ownedBitmap(1, 1);
    const lease = await registry.materialize({ key: 'k', producer: () => kept.bitmap, byteSize: 0 });
    expect(kept.close).not.toHaveBeenCalled();
    lease.release();
    expect(kept.close).toHaveBeenCalledOnce();
    expect(internals(registry).cacheBytes).toBe(0);
    expect(internals(registry).cache.size).toBe(0);
  });

  it('keeps a held entry over the byte budget and closes it once it is released', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 10 });
    const big = ownedBitmap(4, 4);
    const lease = await registry.materialize({ key: 'k', producer: () => big.bitmap });
    expect(internals(registry).cacheBytes).toBe(64);
    expect(big.close).not.toHaveBeenCalled();
    lease.release();
    expect(big.close).toHaveBeenCalledOnce();
    expect(internals(registry).cacheBytes).toBe(0);
  });

  it('drops the least recently used released entry first, and only as many as the budget needs', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 128 });
    const [a, b, c] = [ownedBitmap(4, 4), ownedBitmap(4, 4), ownedBitmap(4, 4)]; // 64 bytes each
    (await registry.materialize({ key: 'a', producer: () => a.bitmap })).release();
    (await registry.materialize({ key: 'b', producer: () => b.bitmap })).release();
    expect(internals(registry).cacheBytes).toBe(128);
    (await registry.materialize({ key: 'c', producer: () => c.bitmap })).release();
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).not.toHaveBeenCalled();
    expect(c.close).not.toHaveBeenCalled();
    expect(internals(registry).cacheBytes).toBe(128);
  });
});

describe('asset registry charge: geometry the cache refuses', () => {
  const CASES: Array<[string, unknown, unknown]> = [
    ['zero width', 0, 4],
    ['zero height', 4, 0],
    ['both zero, as a closed bitmap reads', 0, 0],
    ['negative width', -4, 4],
    ['negative height', 4, -4],
    ['fractional width', 1.5, 4],
    ['fractional height', 4, 2.5],
    ['NaN height', 4, Number.NaN],
    ['infinite width', Number.POSITIVE_INFINITY, 4],
    ['missing width', undefined, 4],
    ['missing height', 4, undefined],
    ['missing both', undefined, undefined],
    ['text for a width', '4', 4],
    ['an unsafe pixel product', 2 ** 28, 2 ** 28],
    ['sides past the safe range', 2 ** 53, 1],
  ];

  it.each(CASES)(
    '%s: rejects with a RangeError, closes the result once, and caches nothing',
    async (_label, width, height) => {
      const registry = new AssetRegistry();
      const bad = ownedBitmap(width, height);
      await expect(registry.materialize({ key: 'k', producer: () => bad.bitmap })).rejects.toBeInstanceOf(RangeError);
      expect(bad.close).toHaveBeenCalledOnce();
      expect(internals(registry).cacheBytes).toBe(0);
      expect(internals(registry).cache.size).toBe(0);
      registry.clearMaterializations();
      registry.shutdown();
      expect(bad.close).toHaveBeenCalledOnce();
    }
  );

  it.each(CASES)('%s: a valid override does not admit it', async (_label, width, height) => {
    const registry = new AssetRegistry();
    const bad = ownedBitmap(width, height);
    await expect(
      registry.materialize({ key: 'k', producer: () => bad.bitmap, byteSize: 1_000_000 })
    ).rejects.toBeInstanceOf(RangeError);
    expect(bad.close).toHaveBeenCalledOnce();
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  it('a refusal leaves the registry clean: the next valid result for the same key is charged and cached normally', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 100 });
    const bad = ownedBitmap(0, 0);
    await expect(registry.materialize({ key: 'k', producer: () => bad.bitmap })).rejects.toBeInstanceOf(RangeError);
    const good = ownedBitmap(2, 2);
    const lease = await registry.materialize({ key: 'k', producer: () => good.bitmap });
    expect(lease.byteSize).toBe(16);
    expect(internals(registry).cacheBytes).toBe(16);
    lease.release();
    expect(good.close).not.toHaveBeenCalled();
    expect(bad.close).toHaveBeenCalledOnce();
  });

  it('settles a concurrent waiter on a refused result with the same error and closes the result once', async () => {
    const registry = new AssetRegistry();
    const bad = ownedBitmap(0, 3);
    const producer = vi.fn(() => bad.bitmap);
    const first = registry.materialize({ key: 'k', producer });
    const second = registry.materialize({ key: 'k', producer, byteSize: 64 });
    const settled = await Promise.allSettled([first, second]);
    expect(settled.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    for (const outcome of settled) expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(RangeError);
    expect(producer).toHaveBeenCalledOnce();
    expect(bad.close).toHaveBeenCalledOnce();
  });

  it('refuses a result that is one byte too many for the running total, and keeps the total exact', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: Number.MAX_SAFE_INTEGER });
    const first = await registry.materialize({
      key: 'a',
      producer: () => ownedBitmap(1, 1).bitmap,
      byteSize: Number.MAX_SAFE_INTEGER - 4,
    });
    expect(internals(registry).cacheBytes).toBe(Number.MAX_SAFE_INTEGER - 4);
    const fits = ownedBitmap(1, 1); // 4 more: exactly the largest safe integer
    const fitsLease = await registry.materialize({ key: 'b', producer: () => fits.bitmap });
    expect(internals(registry).cacheBytes).toBe(Number.MAX_SAFE_INTEGER);
    const over = ownedBitmap(1, 1);
    await expect(registry.materialize({ key: 'c', producer: () => over.bitmap })).rejects.toBeInstanceOf(RangeError);
    expect(over.close).toHaveBeenCalledOnce();
    expect(internals(registry).cacheBytes).toBe(Number.MAX_SAFE_INTEGER);
    first.release();
    fitsLease.release();
  });

  it('never closes a bitmap twice through eviction, then removal, then disposal', async () => {
    const registry = new AssetRegistry({ maxCacheEntries: 1 });
    const first = ownedBitmap(2, 2);
    const second = ownedBitmap(2, 2);
    const a = await registry.materialize({ key: 'a', documentId: 'doc', producer: () => first.bitmap });
    a.release();
    (await registry.materialize({ key: 'b', documentId: 'doc', producer: () => second.bitmap })).release();
    expect(first.close).toHaveBeenCalledOnce();
    registry.clearMaterializations();
    registry.disposeDocument('doc');
    registry.shutdown();
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });
});

describe('asset registry charge: the override is validated before anything runs', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5, 2 ** 53])(
    'rejects %s before the producer runs',
    async (override) => {
      const registry = new AssetRegistry();
      const producer = vi.fn(() => ownedBitmap(1, 1).bitmap);
      await expect(registry.materialize({ key: 'k', producer, byteSize: override })).rejects.toBeInstanceOf(RangeError);
      expect(producer).not.toHaveBeenCalled();
      expect(internals(registry).cacheBytes).toBe(0);
    }
  );

  it('accepts a zero override and the largest safe integer as an override', async () => {
    const registry = new AssetRegistry();
    const lease = await registry.materialize({ key: 'zero', producer: () => ownedBitmap(1, 1).bitmap, byteSize: 0 });
    expect(lease.byteSize).toBe(4);
    const big = await registry.materialize({
      key: 'big',
      producer: () => ownedBitmap(1, 1).bitmap,
      byteSize: Number.MAX_SAFE_INTEGER - 4,
    });
    expect(big.byteSize).toBe(Number.MAX_SAFE_INTEGER - 4);
    lease.release();
    big.release();
  });
});
