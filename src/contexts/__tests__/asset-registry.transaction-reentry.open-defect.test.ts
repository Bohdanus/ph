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
    const duplicate = createMockBitmap(4, 4);
    const duplicateProducer = vi.fn(() => duplicate.bitmap);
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

    return { request, nested: nested.promise, first, duplicate, duplicateProducer };
  };

  let observed: Awaited<ReturnType<typeof observe>>;

  async function observe() {
    const { request, nested, first, duplicate, duplicateProducer } = createRequest();
    const [lease, reentrant] = await Promise.all([request, nested]);
    const holdings = registry.censusHoldings();

    // These are controls on the setup, so unrelated failures cannot satisfy it.fails.
    expect(lease.bitmap).toBe(first.bitmap);
    expect(lease.byteSize).toBe(bytesFor4x4);
    expect(holdings.pendingMaterializations).toBe(0);
    expect(first.close).not.toHaveBeenCalled();
    lease.release();
    lease.release();
    if (reentrant.status === 'fulfilled') {
      reentrant.value.release();
      reentrant.value.release();
    }
    registry.clearMaterializations();
    expect(first.close).toHaveBeenCalledOnce();
    expect(registry.censusHoldings().cache).toEqual([]);

    return { reentrant, first, duplicate, duplicateProducer, holdings };
  }

  beforeEach(async () => {
    observed = await observe();
  });

  // Promote when the shared registry reserves the key before invoking its producer.
  it.fails('publishes one backing and never starts a second same-key producer', () => {
    expect(observed.duplicateProducer).not.toHaveBeenCalled();
    expect(observed.duplicate.close).not.toHaveBeenCalled();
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

    it.fails('retains a fresh entry that fits the full cache budget', () => {
      expect(registry.censusHoldings().cache).toEqual([expect.objectContaining({ bitmap: retry.bitmap })]);
      expect(retry.close).not.toHaveBeenCalled();
      registry.clearMaterializations();
      expect(retry.close).toHaveBeenCalledOnce();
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

  describe('independently committed registration during another open transaction', () => {
    let committed: ReturnType<typeof createMockBitmap>;
    let committedId: ReturnType<AssetRegistry['registerBaseline']>;

    beforeEach(() => {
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

    // Raw API counterexample to two independent publications, not a nested savepoint contract.
    // The authority may instead reject the second transaction before it can register or commit.
    it.fails('does not retire the source of a different accepted publication', () => {
      expect(registry.matchesRegisteredSource(committedId, committed.bitmap, documentId)).toBe(true);
      expect(committed.close).not.toHaveBeenCalled();
    });
  });
});

describe('materialization reentry controls', () => {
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
