import { describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { BitmapSource } from '../general-types.ts';

function owned(error?: Error) {
  const close = vi.fn(() => {
    if (error) throw error;
  });
  return { bitmap: { width: 4, height: 3, close } as unknown as BitmapSource, close };
}

describe('registry cleanup continuation', () => {
  it('rolls back every new baseline despite a throwing close, preserving other owners and leases', async () => {
    const registry = new AssetRegistry();
    const before = owned();
    const shared = owned();
    const first = owned(new Error('first close'));
    const second = owned();
    const leased = owned();
    const beforeId = registry.registerBaseline('doc', before.bitmap);
    const sharedId = registry.registerBaseline('other', shared.bitmap);
    const transaction = registry.beginDocumentAssetTransaction('doc');
    expect(registry.registerBaseline('doc', shared.bitmap)).toBe(sharedId);
    const firstId = registry.registerBaseline('doc', first.bitmap);
    const secondId = registry.registerBaseline('doc', second.bitmap);
    const leasedId = registry.registerBaseline('doc', leased.bitmap);
    const lease = await registry.resolve(leasedId);

    expect(() => transaction.rollback()).toThrow('first close');
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(registry.getRecord(firstId)).toBeUndefined();
    expect(registry.getRecord(secondId)).toBeUndefined();
    expect(registry.matchesRegisteredSource(beforeId, before.bitmap, 'doc')).toBe(true);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'other')).toBe(true);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'doc')).toBe(false);
    expect(registry.matchesRegisteredSource(leasedId, leased.bitmap, 'doc')).toBe(false);
    expect(leased.close).not.toHaveBeenCalled();
    expect(() => transaction.rollback()).not.toThrow();
    lease.release();
    lease.release();
    expect(leased.close).toHaveBeenCalledOnce();
    expect(registry.getRecord(leasedId)).toBeUndefined();
    registry.disposeDocument('doc');
    registry.disposeDocument('other');
    expect(before.close).toHaveBeenCalledOnce();
    expect(shared.close).toHaveBeenCalledOnce();
    expect(first.close).toHaveBeenCalledOnce();
  });

  it('reconciles all unreachable baselines and advances generation even when a close throws', async () => {
    const registry = new AssetRegistry();
    const reachable = owned();
    const shared = owned();
    const first = owned(new Error('first close'));
    const second = owned();
    const leased = owned();
    const reachableId = registry.registerBaseline('doc', reachable.bitmap);
    const sharedId = registry.registerBaseline('other', shared.bitmap);
    registry.registerBaseline('doc', shared.bitmap);
    const firstId = registry.registerBaseline('doc', first.bitmap);
    const secondId = registry.registerBaseline('doc', second.bitmap);
    const leasedId = registry.registerBaseline('doc', leased.bitmap);
    const lease = await registry.resolve(leasedId);
    const generation = registry.getDocumentGeneration('doc');
    const keep = new Set([reachableId]);

    expect(() => registry.reconcileDocumentAssets('doc', keep)).toThrow('first close');
    expect(registry.getDocumentGeneration('doc')).toBe(generation + 1);
    expect(registry.matchesRegisteredSource(reachableId, reachable.bitmap, 'doc')).toBe(true);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'other')).toBe(true);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'doc')).toBe(false);
    expect(registry.getRecord(firstId)).toBeUndefined();
    expect(registry.getRecord(secondId)).toBeUndefined();
    expect(second.close).toHaveBeenCalledOnce();
    expect(leased.close).not.toHaveBeenCalled();
    expect(() => registry.reconcileDocumentAssets('doc', keep)).not.toThrow();
    expect(registry.getDocumentGeneration('doc')).toBe(generation + 1);
    lease.release();
    expect(leased.close).toHaveBeenCalledOnce();
    registry.disposeDocument('doc');
    registry.disposeDocument('other');
    expect(reachable.close).toHaveBeenCalledOnce();
    expect(shared.close).toHaveBeenCalledOnce();
    expect(first.close).toHaveBeenCalledOnce();
  });

  it.each(['rollback', 'reconcile'] as const)('reports all failures after %s attempts every close', (operation) => {
    const registry = new AssetRegistry();
    const errors = [new Error('first'), new Error('second')];
    const transaction = registry.beginDocumentAssetTransaction('doc');
    const resources = errors.map(owned);
    const ids = resources.map(({ bitmap }) => registry.registerBaseline('doc', bitmap));
    const generation = registry.getDocumentGeneration('doc');
    const cleanup = () =>
      operation === 'rollback' ? transaction.rollback() : registry.reconcileDocumentAssets('doc', new Set());

    let failure: unknown;
    try {
      cleanup();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual(errors);
    for (const [index, resource] of resources.entries()) {
      expect(resource.close).toHaveBeenCalledOnce();
      expect(registry.getRecord(ids[index]!)).toBeUndefined();
    }
    if (operation === 'reconcile') expect(registry.getDocumentGeneration('doc')).toBe(generation + 1);
    expect(cleanup).not.toThrow();
  });

  it.each(['rollback', 'reconcile'] as const)('detaches baselines before reentrant %s callbacks', (operation) => {
    const registry = new AssetRegistry();
    const transaction = registry.beginDocumentAssetTransaction('doc');
    const first = owned();
    const second = owned();
    registry.registerBaseline('doc', first.bitmap);
    const secondId = registry.registerBaseline('doc', second.bitmap);
    const generation = registry.getDocumentGeneration('doc');
    const cleanup = () =>
      operation === 'rollback' ? transaction.rollback() : registry.reconcileDocumentAssets('doc', new Set());
    first.close.mockImplementation(() => {
      expect(registry.matchesRegisteredSource(secondId, second.bitmap, 'doc')).toBe(false);
      if (operation === 'reconcile') expect(registry.getDocumentGeneration('doc')).toBe(generation + 1);
      cleanup();
      throw new Error('reentrant close');
    });
    expect(() => cleanup()).toThrow('reentrant close');
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(cleanup).not.toThrow();
  });

  it('keeps committed baselines and makes a successful rollback idempotent', () => {
    const registry = new AssetRegistry();
    const committed = registry.beginDocumentAssetTransaction('doc');
    const kept = owned();
    const keptId = registry.registerBaseline('doc', kept.bitmap);
    committed.commit();
    committed.rollback();
    const rolledBack = registry.beginDocumentAssetTransaction('doc');
    const removed = owned();
    const removedId = registry.registerBaseline('doc', removed.bitmap);
    rolledBack.rollback();
    rolledBack.rollback();
    expect(registry.getRecord(keptId)).toBeDefined();
    expect(registry.getRecord(removedId)).toBeUndefined();
    expect(kept.close).not.toHaveBeenCalled();
    expect(removed.close).toHaveBeenCalledOnce();
    registry.disposeDocument('doc');
    expect(kept.close).toHaveBeenCalledOnce();
  });
});

describe('eviction failure and lease delivery (PEWORK-1220)', () => {
  /** Reads the registry's private maps directly, so the checks do not rely on its own bookkeeping helpers. */
  function snapshot(registry: AssetRegistry) {
    const internals = registry as unknown as {
      cache: Map<string, { key: string; retainCount: number; byteSize: number }>;
      cacheBytes: number;
      pendingMaterializations: Map<string, unknown>;
    };
    const entries = [...internals.cache.values()];
    expect(internals.cacheBytes).toBe(entries.reduce((sum, entry) => sum + entry.byteSize, 0));
    return {
      retained: Object.fromEntries(entries.map((entry) => [entry.key, entry.retainCount])),
      bytes: internals.cacheBytes,
      pending: internals.pendingMaterializations.size,
    };
  }

  const materialize = (registry: AssetRegistry, key: string, bitmap: BitmapSource, documentId?: string) =>
    registry.materialize({ key, documentId, producer: () => bitmap });

  it('delivers the new lease and reports the failure when closing the evicted bitmap throws', async () => {
    const onReleaseError = vi.fn();
    const registry = new AssetRegistry({ maxCacheEntries: 1, onReleaseError });
    const error = new Error('A close');
    const a = owned(error);
    const b = owned();
    const c = owned();
    const leaseA = await materialize(registry, 'A', a.bitmap, 'doc');
    leaseA.release();
    leaseA.release();
    expect(snapshot(registry)).toEqual({ retained: { A: 0 }, bytes: 48, pending: 0 });

    const leaseB = await materialize(registry, 'B', b.bitmap);
    expect(leaseB.bitmap).toBe(b.bitmap);
    expect(b.close).not.toHaveBeenCalled();
    expect(snapshot(registry)).toEqual({ retained: { B: 1 }, bytes: 48, pending: 0 });
    expect(registry.releaseFailures).toEqual([{ documentId: 'doc', error }]);
    expect(onReleaseError).toHaveBeenCalledExactlyOnceWith({ documentId: 'doc', error });

    leaseB.release();
    leaseB.release();
    expect(snapshot(registry)).toEqual({ retained: { B: 0 }, bytes: 48, pending: 0 });
    const leaseC = await materialize(registry, 'C', c.bitmap);
    expect(b.close).toHaveBeenCalledOnce();
    expect(snapshot(registry)).toEqual({ retained: { C: 1 }, bytes: 48, pending: 0 });
    leaseC.release();
    registry.shutdown();
    expect(snapshot(registry)).toEqual({ retained: {}, bytes: 0, pending: 0 });
    for (const resource of [a, b, c]) expect(resource.close).toHaveBeenCalledOnce();
    expect(registry.releaseFailures).toHaveLength(1);
  });

  it('gives concurrent same-key waiters independent leases when the eviction fails', async () => {
    const registry = new AssetRegistry({ maxCacheEntries: 1 });
    const a = owned(new Error('A close'));
    const b = owned();
    (await materialize(registry, 'A', a.bitmap)).release();
    const producer = vi.fn(() => b.bitmap);

    const [first, second] = await Promise.all([
      registry.materialize({ key: 'B', producer }),
      registry.materialize({ key: 'B', producer }),
    ]);
    expect(producer).toHaveBeenCalledOnce();
    expect(snapshot(registry)).toEqual({ retained: { B: 2 }, bytes: 48, pending: 0 });
    first.release();
    first.release();
    expect(snapshot(registry).retained).toEqual({ B: 1 });
    registry.clearMaterializations();
    expect(b.close).not.toHaveBeenCalled();
    second.release();
    registry.clearMaterializations();
    expect(snapshot(registry)).toEqual({ retained: {}, bytes: 0, pending: 0 });
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).toHaveBeenCalledOnce();
  });

  it('continues evicting past a failed close until the budget is met, sparing leased entries', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 144 });
    const pinned = owned();
    const failing = owned(new Error('close'));
    const healthy = owned();
    const large = { width: 8, height: 3, close: vi.fn() } as unknown as BitmapSource;
    const pinnedLease = await materialize(registry, 'pinned', pinned.bitmap);
    (await materialize(registry, 'failing', failing.bitmap)).release();
    (await materialize(registry, 'healthy', healthy.bitmap)).release();

    const lease = await materialize(registry, 'large', large);
    expect(snapshot(registry)).toEqual({ retained: { pinned: 1, large: 1 }, bytes: 144, pending: 0 });
    expect(failing.close).toHaveBeenCalledOnce();
    expect(healthy.close).toHaveBeenCalledOnce();
    expect(pinned.close).not.toHaveBeenCalled();
    lease.release();
    pinnedLease.release();
    registry.shutdown();
    expect(pinned.close).toHaveBeenCalledOnce();
  });

  it.each(['clearMaterializations', 'shutdown'] as const)(
    '%s retires every entry when a close throws',
    async (retire) => {
      const registry = new AssetRegistry();
      const failing = owned(new Error('close'));
      const healthy = owned();
      (await materialize(registry, 'failing', failing.bitmap)).release();
      (await materialize(registry, 'healthy', healthy.bitmap)).release();

      expect(() => registry[retire]()).toThrow('close');
      expect(snapshot(registry)).toEqual({ retained: {}, bytes: 0, pending: 0 });
      expect(() => registry[retire]()).not.toThrow();
      expect(failing.close).toHaveBeenCalledOnce();
      expect(healthy.close).toHaveBeenCalledOnce();
    }
  );
});
