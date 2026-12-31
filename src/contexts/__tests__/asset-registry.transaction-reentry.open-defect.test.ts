import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDeferredPromise, createMockBitmap } from '../../__tests__/fixtures/asset-registry.ts';
import { AssetRegistry, type MaterializationLease } from '../asset-registry.ts';

const documentId = 'photo-a';
const bytesFor4x4 = 4 * 4 * 4;

let registry: AssetRegistry;

beforeEach(() => {
  registry = new AssetRegistry({ maxCacheBytes: bytesFor4x4 });
});

afterEach(() => {
  registry.shutdown();
});

describe('synchronous registry materialization reentry', () => {
  const createRequest = () => {
    const first = createMockBitmap(4, 4);
    let duplicate: ReturnType<typeof createMockBitmap> | undefined;
    const duplicateProducer = vi.fn(() => {
      duplicate = createMockBitmap(4, 4);
      return duplicate.bitmap;
    });
    const nested = createDeferredPromise<PromiseSettledResult<MaterializationLease>>();

    const request = registry.materialize({
      documentId,
      key: 'preview',
      producer: () => {
        // Reenter before this producer returns, but never await one's own key.
        void registry.materialize({ documentId, key: 'preview', producer: duplicateProducer }).then(
          (value) => nested.resolve({ status: 'fulfilled', value }),
          (reason: unknown) => nested.resolve({ status: 'rejected', reason })
        );
        return first.bitmap;
      },
    });

    return { request, nested: nested.promise, first, peekDuplicate: () => duplicate, duplicateProducer };
  };

  let observed: Awaited<ReturnType<typeof observe>>;

  async function observe(releaseFirst: 'nested' | 'outer') {
    const { request, nested, first, peekDuplicate, duplicateProducer } = createRequest();
    const [lease, reentrant] = await Promise.all([request, nested]);
    const holdings = registry.censusHoldings();
    const duplicate = peekDuplicate();

    expect(lease.bitmap).toBe(first.bitmap);
    expect(lease.byteSize).toBe(bytesFor4x4);
    expect(holdings.pendingMaterializations).toBe(0);
    expect(first.close).not.toHaveBeenCalled();
    if (reentrant.status === 'fulfilled') {
      const joined = reentrant.value;
      const sharesBacking = joined.bitmap === first.bitmap;
      const [released, held] = releaseFirst === 'nested' ? [joined, lease] : [lease, joined];
      const heldBacking = held.bitmap === first.bitmap ? first : duplicate;
      expect(heldBacking?.bitmap).toBe(held.bitmap);

      released.release();
      released.release();
      registry.clearMaterializations();
      expect(heldBacking?.close).not.toHaveBeenCalled();
      if (sharesBacking) {
        expect(registry.censusHoldings().cache).toEqual([
          expect.objectContaining({ bitmap: held.bitmap, retainCount: 1 }),
        ]);
      }
      held.release();
      held.release();
    } else {
      expect(reentrant.reason).toMatchObject({ name: 'AbortError' });
      lease.release();
      lease.release();
    }
    registry.clearMaterializations();
    expect(first.close).toHaveBeenCalledOnce();
    expect(registry.censusHoldings().cache).toEqual([]);

    return { reentrant, first, duplicate, duplicateProducer, holdings };
  }

  describe.each(['nested', 'outer'] as const)('release %s lease first', (releaseFirst) => {
    beforeEach(async () => {
      observed = await observe(releaseFirst);
    });

    it('settles the reentrant request and keeps the remaining consumer live until release', () => {
      expect(observed.holdings.pendingMaterializations).toBe(0);
      expect(observed.first.close).toHaveBeenCalledOnce();
      expect(registry.censusHoldings().cache).toEqual([]);
    });

    // Promote when the shared registry reserves the key before invoking its producer.
    it.fails('publishes one backing and never starts a second same-key producer', () => {
      expect(observed.duplicateProducer).not.toHaveBeenCalled();
      expect(observed.duplicate).toBeUndefined();
      const { reentrant } = observed;
      if (reentrant.status === 'fulfilled') {
        expect(reentrant.value.bitmap).toBe(observed.first.bitmap);
        expect(observed.holdings.cache).toEqual([expect.objectContaining({ retainCount: 2 })]);
      } else {
        expect(reentrant.reason).toMatchObject({ name: 'AbortError' });
        expect(observed.holdings.cache).toEqual([expect.objectContaining({ retainCount: 1 })]);
      }
    });

    // A residual cache charge evicts this otherwise fitting entry on release.
    describe('after clearing all leases', () => {
      let retry: ReturnType<typeof createMockBitmap>;

      beforeEach(async () => {
        retry = createMockBitmap(4, 4);
        const lease = await registry.materialize({ documentId, key: 'preview', producer: () => retry.bitmap });
        expect(lease.byteSize).toBe(bytesFor4x4);
        expect(lease.bitmap).toBe(retry.bitmap);
        lease.release();
      });

      it('delivers the fresh lease and drains its backing once', () => {
        registry.clearMaterializations();
        expect(retry.close).toHaveBeenCalledOnce();
        expect(registry.censusHoldings().cache).toEqual([]);
      });

      it.fails('retains a fresh entry that fits the full cache budget', () => {
        expect(registry.censusHoldings().cache).toEqual([expect.objectContaining({ bitmap: retry.bitmap })]);
        expect(retry.close).not.toHaveBeenCalled();
        registry.clearMaterializations();
        expect(retry.close).toHaveBeenCalledOnce();
      });
    });
  });
});

describe('registry transaction rollback', () => {
  it('rolling back the inner write preserves the outer baseline and a shared borrowed source', async () => {
    const outer = registry.beginDocumentAssetTransaction(documentId);
    const kept = createMockBitmap();
    const keptId = registry.registerBaseline(documentId, kept.bitmap);
    const inner = registry.beginDocumentAssetTransaction(documentId);
    const staged = createMockBitmap();
    const stagedId = registry.registerBaseline(documentId, staged.bitmap);
    const shared = createMockBitmap();
    const sharedId = registry.registerBaseline('photo-b', shared.bitmap, { ownership: 'borrow' });
    expect(registry.registerBaseline(documentId, shared.bitmap)).toBe(sharedId);
    const lease = await registry.resolve(stagedId);

    inner.rollback();
    inner.rollback();
    outer.commit();

    expect(registry.matchesRegisteredSource(keptId, kept.bitmap, documentId)).toBe(true);
    expect(registry.matchesRegisteredSource(stagedId, staged.bitmap, documentId)).toBe(false);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, documentId)).toBe(false);
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'photo-b')).toBe(true);
    expect(lease.bitmap).toBe(staged.bitmap);
    expect(staged.close).not.toHaveBeenCalled();
    lease.release();
    lease.release();
    expect(staged.close).toHaveBeenCalledOnce();
    expect(registry.getRecord(stagedId)).toBeUndefined();

    registry.disposeDocument(documentId);
    expect(kept.close).toHaveBeenCalledOnce();
    expect(registry.matchesRegisteredSource(sharedId, shared.bitmap, 'photo-b')).toBe(true);
    registry.disposeDocument('photo-b');
    expect(registry.getRecord(sharedId)).toBeUndefined();
    expect(shared.close).not.toHaveBeenCalled();
  });

  describe('legacy raw API permits overlapping same-document transactions', () => {
    let committed: ReturnType<typeof createMockBitmap>;
    let committedId: ReturnType<AssetRegistry['registerBaseline']>;

    const prior = () => {
      const firstAccepted = registry.beginDocumentAssetTransaction(documentId);
      const baseline = createMockBitmap();
      const id = registry.registerBaseline(documentId, baseline.bitmap);
      firstAccepted.commit();
      return { id, baseline };
    };
    let accepted: ReturnType<typeof prior>;

    beforeEach(() => {
      accepted = prior();
      const first = registry.beginDocumentAssetTransaction(documentId);
      const rejected = createMockBitmap();
      const rejectedId = registry.registerBaseline(documentId, rejected.bitmap);
      const second = registry.beginDocumentAssetTransaction(documentId);
      committed = createMockBitmap();
      committedId = registry.registerBaseline(documentId, committed.bitmap);
      second.commit();
      expect(registry.matchesRegisteredSource(committedId, committed.bitmap, documentId)).toBe(true);

      first.rollback();
      first.rollback();
      expect(rejected.close).toHaveBeenCalledOnce();
      expect(registry.getRecord(rejectedId)).toBeUndefined();
    });

    it('preserves a baseline accepted before the rollback and accepts a fresh transaction', () => {
      expect(registry.matchesRegisteredSource(accepted.id, accepted.baseline.bitmap, documentId)).toBe(true);
      expect(accepted.baseline.close).not.toHaveBeenCalled();
      const fresh = prior();
      expect(registry.matchesRegisteredSource(fresh.id, fresh.baseline.bitmap, documentId)).toBe(true);
    });

    // The counterexample for the permissive raw API, fixed: a transaction owns exactly what it registered, so the rollback of the
    // older one cannot release what a newer, committed one registered. Refusing the overlap before staging or allocation is
    // still the semantic command's job at the acquisition boundary.
    it('a rollback of the older transaction leaves the separately committed registration live', () => {
      expect(registry.matchesRegisteredSource(committedId, committed.bitmap, documentId)).toBe(true);
      expect(committed.close).not.toHaveBeenCalled();
    });
  });
});

describe('materialization reentry controls', () => {
  it.each([0, 1] as const)('keeps an ordinary same-key join live after lease %s releases', async (firstToRelease) => {
    const raster = createMockBitmap(4, 4);
    const pending = createDeferredPromise<typeof raster.bitmap>();
    const produce = vi.fn(() => pending.promise);
    const duplicateProducer = vi.fn(() => createMockBitmap(4, 4).bitmap);
    const request = registry.materialize({ documentId, key: 'preview', producer: produce });
    const joined = registry.materialize({ documentId, key: 'preview', producer: duplicateProducer });
    pending.resolve(raster.bitmap);
    const leases = await Promise.all([request, joined]);

    expect(produce).toHaveBeenCalledOnce();
    expect(duplicateProducer).not.toHaveBeenCalled();
    const [released, held] = firstToRelease === 0 ? leases : [leases[1], leases[0]];
    expect(released.bitmap).toBe(raster.bitmap);
    expect(held.bitmap).toBe(raster.bitmap);
    released.release();
    released.release();
    registry.clearMaterializations();
    expect(raster.close).not.toHaveBeenCalled();
    expect(registry.censusHoldings().cache).toEqual([
      expect.objectContaining({ bitmap: raster.bitmap, retainCount: 1 }),
    ]);
    held.release();
    held.release();
    registry.clearMaterializations();
    expect(raster.close).toHaveBeenCalledOnce();
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  it('keeps different-key reentry isolated when the outer producer throws and retries', async () => {
    const other = createMockBitmap(2, 2);
    const retry = createMockBitmap(2, 2);
    const failed = new Error('outer producer failed');
    const nested = createDeferredPromise<MaterializationLease>();

    const first = registry.materialize({
      key: 'first',
      documentId,
      producer: () => {
        nested.resolve(registry.materialize({ key: 'other', documentId, producer: () => other.bitmap }));
        throw failed;
      },
    });

    await expect(first).rejects.toBe(failed);
    const otherLease = await nested.promise;
    expect(otherLease.bitmap).toBe(other.bitmap);
    const retryLease = await registry.materialize({ key: 'first', documentId, producer: () => retry.bitmap });
    expect(retryLease.bitmap).toBe(retry.bitmap);
    expect(registry.censusHoldings().pendingMaterializations).toBe(0);
    expect(registry.censusHoldings().cache).toHaveLength(2);
    otherLease.release();
    retryLease.release();
    registry.clearMaterializations();
    expect(other.close).toHaveBeenCalledOnce();
    expect(retry.close).toHaveBeenCalledOnce();
  });
});
