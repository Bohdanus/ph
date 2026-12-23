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
