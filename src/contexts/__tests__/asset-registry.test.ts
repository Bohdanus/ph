import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BitmapSource } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { convertLayer } from '../history-adapter.ts';

function createOwnedBitmap(width = 1, height = 1) {
  const close = vi.fn();
  const bitmap = { width, height, close } as unknown as ImageBitmap;
  return { bitmap, close };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AssetRegistry ownership', () => {
  it('invalidates async work when the document is reopened and disposed again', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const reopened = createOwnedBitmap(5, 5);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    try {
      registry.disposeDocument('document-a');
      expect(registry.getDocumentGeneration('document-a')).toBe(1);
      const registration = registry.registerBaselineAsync('document-a', source);
      registry.registerBaseline('document-a', reopened.bitmap, { ownership: 'adopt' });
      expect(registry.getDocumentGeneration('document-a')).toBe(2);
      registry.disposeDocument('document-a');
      expect(registry.getDocumentGeneration('document-a')).toBe(3);
      pending.resolve(bitmap);

      await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
      expect(close).toHaveBeenCalledOnce();
      expect(reopened.close).toHaveBeenCalledOnce();
    } finally {
      registry.shutdown();
    }
  });

  it('reopens a disposed document when its still-leased source is registered again', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const createImageBitmap = vi.fn(async () => createOwnedBitmap(10, 10).bitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    let releaseLease: (() => void) | undefined;

    try {
      const assetId = registry.registerBorrowed('document-a', source);
      const lease = await registry.resolve(assetId);
      releaseLease = lease.release;

      registry.disposeDocument('document-a');
      expect(registry.getDocumentGeneration('document-a')).toBe(2);
      expect(registry.getRecord(assetId)).toBeDefined();

      await expect(registry.registerBaselineAsync('document-a', source)).resolves.toBe(assetId);
      expect(registry.getDocumentGeneration('document-a')).toBe(3);
      expect(registry.matchesRegisteredSource(assetId, source, 'document-a')).toBe(true);
      expect(createImageBitmap).not.toHaveBeenCalled();

      registry.disposeDocument('document-a');
      expect(registry.getRecord(assetId)).toBeDefined();
      releaseLease();
      releaseLease = undefined;
      expect(registry.getRecord(assetId)).toBeUndefined();
    } finally {
      releaseLease?.();
      registry.shutdown();
    }
  });

  it('cannot spend a lease by calling an unscoped asset-id release', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const assetId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const first = await registry.resolve(assetId);
    const second = await registry.resolve(assetId);
    const rawRelease = Reflect.get(registry, 'release');
    try {
      if (typeof rawRelease === 'function') {
        Reflect.apply(rawRelease, registry, [assetId]);
        Reflect.apply(rawRelease, registry, [assetId]);
      }
      registry.disposeDocument('document-a');
      expect(close).not.toHaveBeenCalled();
      expect(registry.getRecord(assetId)).toBeDefined();
      first.release();
      first.release();
      expect(close).not.toHaveBeenCalled();
      second.release();
      expect(close).toHaveBeenCalledOnce();
      expect(registry.getRecord(assetId)).toBeUndefined();
      expect(rawRelease).toBeUndefined();
    } finally {
      first.release();
      second.release();
      registry.shutdown();
    }
  });

  it('cannot mint an ownerless retained obligation by asset id', () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const assetId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const rawRetain = Reflect.get(registry, 'retain');
    try {
      if (typeof rawRetain === 'function') Reflect.apply(rawRetain, registry, [assetId]);
      registry.disposeDocument('document-a');
      expect(close).toHaveBeenCalledOnce();
      expect(registry.getRecord(assetId)).toBeUndefined();
      expect(rawRetain).toBeUndefined();
    } finally {
      registry.shutdown();
    }
  });

  it('does not double-close an adopted ImageBitmap registered by multiple documents', () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);

    const firstId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-b', bitmap, { ownership: 'adopt' });

    expect(secondId).toBe(firstId);

    registry.disposeDocument('document-a');
    expect(close).not.toHaveBeenCalled();

    registry.disposeDocument('document-b');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('matches a live asset to the exact source object registered for it', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap(10, 10);
    const second = createOwnedBitmap(10, 10);

    const firstId = registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-a', second.bitmap, { ownership: 'adopt' });

    expect(registry.matchesRegisteredSource(firstId, first.bitmap, 'document-a')).toBe(true);
    expect(registry.matchesRegisteredSource(firstId, second.bitmap, 'document-a')).toBe(false);
    expect(registry.matchesRegisteredSource(secondId, first.bitmap, 'document-a')).toBe(false);

    registry.disposeDocument('document-a');
    expect(registry.matchesRegisteredSource(firstId, first.bitmap, 'document-a')).toBe(false);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('matches the same source alias registered by multiple documents', () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);

    const firstId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-b', bitmap, { ownership: 'adopt' });

    expect(secondId).toBe(firstId);
    expect(registry.matchesRegisteredSource(firstId, bitmap, 'document-a')).toBe(true);
    expect(registry.matchesRegisteredSource(firstId, bitmap, 'document-b')).toBe(true);

    registry.disposeDocument('document-a');
    expect(registry.matchesRegisteredSource(firstId, bitmap, 'document-a')).toBe(false);
    expect(registry.matchesRegisteredSource(firstId, bitmap, 'document-b')).toBe(true);
    registry.disposeDocument('document-b');
    expect(registry.matchesRegisteredSource(firstId, bitmap, 'document-b')).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it('matches an asynchronous mutable-source registration to its original source object', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => Promise.resolve(bitmap));

    const assetId = await registry.registerBaselineAsync('document-a', source);

    expect(registry.matchesRegisteredSource(assetId, source, 'document-a')).toBe(true);
    registry.disposeDocument('document-a');
    expect(close).toHaveBeenCalledOnce();
  });

  it('allows concurrent registrations of distinct mutable sources in one document', async () => {
    const registry = new AssetRegistry();
    const firstSource = document.createElement('canvas');
    const secondSource = document.createElement('canvas');
    const firstCopy = deferred<ImageBitmap>();
    const secondCopy = deferred<ImageBitmap>();
    const first = createOwnedBitmap(10, 10);
    const second = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', (source: HTMLCanvasElement) =>
      source === firstSource ? firstCopy.promise : secondCopy.promise
    );

    const firstRegistration = registry.registerBaselineAsync('document-a', firstSource);
    const secondRegistration = registry.registerBaselineAsync('document-a', secondSource);
    firstCopy.resolve(first.bitmap);
    secondCopy.resolve(second.bitmap);

    const [firstId, secondId] = await Promise.all([firstRegistration, secondRegistration]);

    expect(firstId).not.toBe(secondId);
    expect(registry.matchesRegisteredSource(firstId, firstSource, 'document-a')).toBe(true);
    expect(registry.matchesRegisteredSource(secondId, secondSource, 'document-a')).toBe(true);
    expect(registry.getRecord(firstId)).toBeDefined();
    expect(registry.getRecord(secondId)).toBeDefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(2);

    registry.disposeDocument('document-a');
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('deduplicates concurrent registrations of the same mutable source and closes the redundant copy', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const firstCopy = deferred<ImageBitmap>();
    const secondCopy = deferred<ImageBitmap>();
    const first = createOwnedBitmap(10, 10);
    const redundant = createOwnedBitmap(10, 10);
    const createCopy = vi.fn().mockReturnValueOnce(firstCopy.promise).mockReturnValueOnce(secondCopy.promise);
    vi.stubGlobal('createImageBitmap', createCopy);

    const firstRegistration = registry.registerBaselineAsync('document-a', source);
    const secondRegistration = registry.registerBaselineAsync('document-a', source);
    firstCopy.resolve(first.bitmap);
    const firstId = await firstRegistration;
    secondCopy.resolve(redundant.bitmap);
    const secondId = await secondRegistration;

    expect(firstId).toBe(secondId);
    expect(registry.matchesRegisteredSource(firstId, source, 'document-a')).toBe(true);
    expect(createCopy).toHaveBeenCalledTimes(2);
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
    expect(first.close).not.toHaveBeenCalled();
    expect(redundant.close).toHaveBeenCalledOnce();

    registry.disposeDocument('document-a');
    expect(first.close).toHaveBeenCalledOnce();
    expect(redundant.close).toHaveBeenCalledOnce();
  });

  it('closes an async raster snapshot when its document is disposed before registration completes', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    const registration = registry.registerBaselineAsync('document-a', source);
    registry.disposeDocument('document-a');
    pending.resolve(bitmap);

    await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
  });

  it('closes a pending async baseline when authoritative reconciliation changes document assets', async () => {
    const registry = new AssetRegistry();
    const existing = createOwnedBitmap(10, 10);
    const existingId = registry.registerBaseline('document-a', existing.bitmap, { ownership: 'adopt' });
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    const registration = registry.registerBaselineAsync('document-a', source);
    registry.reconcileDocumentAssets('document-a', new Set());
    expect(registry.getRecord(existingId)).toBeUndefined();
    expect(existing.close).toHaveBeenCalledOnce();
    pending.resolve(bitmap);

    await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getDocumentGeneration('document-a')).toBe(2);
    registry.shutdown();
  });

  it('keeps a disposed scope tombstoned when mutable baseline copying fails', () => {
    const registry = new AssetRegistry();
    registry.disposeDocument('document-a');
    vi.stubGlobal('OffscreenCanvas', undefined);

    expect(() => registry.registerBaseline('document-a', document.createElement('canvas'))).toThrow(
      /OffscreenCanvas is required/
    );
    registry.disposeDocument('document-a');

    expect(registry.getDocumentGeneration('document-a')).toBe(1);
  });

  it('closes a mutable baseline copy that completes after registry shutdown', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    const registration = registry.registerBaselineAsync('document-a', source);
    registry.shutdown();
    expect(() => registry.registerBaseline('document-b', bitmap, { ownership: 'adopt' })).toThrow(
      /asset registry shutdown/
    );
    pending.resolve(bitmap);

    await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getDocumentGeneration('document-a')).toBe(0);
  });

  it('invalidates an async reopening when an already-disposed document is disposed again', async () => {
    const registry = new AssetRegistry();
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    registry.disposeDocument('document-a');
    const registration = registry.registerBaselineAsync('document-a', source);
    registry.disposeDocument('document-a');
    pending.resolve(bitmap);

    await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
  });

  it('waits for an active baseline lease before disposing its bitmap', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const assetId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const lease = await registry.resolve(assetId);

    registry.disposeDocument('document-a');
    expect(close).not.toHaveBeenCalled();

    lease.release();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('never closes a borrowed canvas when its baseline is disposed', () => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    const close = vi.fn();
    Object.defineProperty(canvas, 'close', { value: close });
    const assetId = registry.registerBorrowed('document-a', canvas);

    registry.disposeDocument('document-a');

    expect(close).not.toHaveBeenCalled();
    expect(registry.getRecord(assetId)).toBeUndefined();
  });

  it('evicts released materializations and closes owned bitmaps under a byte budget', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();

    const firstLease = await registry.materialize({
      key: 'first',
      producer: () => first.bitmap,
      byteSize: 4,
    });
    firstLease.release();

    const secondLease = await registry.materialize({
      key: 'second',
      producer: () => second.bitmap,
      byteSize: 4,
    });

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();

    secondLease.release();
  });
});

describe('AssetRegistry raster source handling', () => {
  it('never closes a borrowed HTMLImageElement when its baseline is disposed', () => {
    const registry = new AssetRegistry();
    const image = document.createElement('img');
    const assetId = registry.registerBorrowed('document-a', image);

    registry.disposeDocument('document-a');

    expect(registry.getRecord(assetId)).toBeUndefined();
  });

  it('throws when resolving an unknown asset id', async () => {
    const registry = new AssetRegistry();
    await expect(registry.resolve('nonexistent' as never)).rejects.toThrow(/Unknown or disposed asset/);
  });

  it('throws when resolving a disposed asset', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const assetId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });

    registry.disposeDocument('document-a');
    expect(close).toHaveBeenCalledTimes(1);

    await expect(registry.resolve(assetId)).rejects.toThrow(/Unknown or disposed asset/);
  });

  it('aborted resolve releases its retain exactly once even if lease.release is called again', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    const assetId = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    const controller = new AbortController();

    const lease = await registry.resolve(assetId, controller.signal);
    const releaseSpy = vi.fn();
    Object.defineProperty(lease, 'release', { value: releaseSpy });

    controller.abort();

    // Calling release again must be a no-op — the abort already released
    // the retain count, so the bitmap must not be closed yet (document-a
    // baseline is still alive).
    lease.release();
    lease.release();

    expect(close).not.toHaveBeenCalled();

    registry.disposeDocument('document-a');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a borrowed bitmap alive while an active lease prevents disposal', async () => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    const assetId = registry.registerBorrowed('document-a', canvas);

    const lease = await registry.resolve(assetId);
    registry.disposeDocument('document-a');

    // The canvas is borrowed, so it is never closed even after document
    // disposal — the lease kept the entry alive past the document's removal.
    expect((canvas as unknown as { close?: unknown }).close).toBeUndefined();
    lease.release();
  });
});

describe('AssetRegistry materialization cache', () => {
  it('provides a releasable lease for each materialization', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap();

    const lease = await registry.materialize({
      key: 'mat-1',
      producer: () => bitmap,
      byteSize: 4,
    });

    expect(lease.bitmap).toBe(bitmap);
    expect(lease.release).toBeDefined();
    lease.release();
    expect(close).not.toHaveBeenCalled(); // cache may evict after release
  });

  it('returns the cached bitmap for a duplicate key without calling the producer again', async () => {
    const registry = new AssetRegistry();
    const { bitmap } = createOwnedBitmap(4, 4);
    const producer = vi.fn(() => bitmap);

    const first = await registry.materialize({
      key: 'dup',
      producer,
      byteSize: 64,
    });
    const second = await registry.materialize({
      key: 'dup',
      producer,
      byteSize: 64,
    });

    expect(producer).toHaveBeenCalledOnce();
    expect(second.bitmap).toBe(first.bitmap);
    first.release();
    second.release();
  });

  it('deduplicates concurrent same-key requests, sharing one producer result without leaking', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 1024 });
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();

    const firstDeferred = deferred<BitmapSource>();
    const secondDeferred = deferred<BitmapSource>();
    const producerA = vi.fn(() => firstDeferred.promise);
    const producerB = vi.fn(() => secondDeferred.promise);

    const matA = registry.materialize({
      key: 'shared',
      producer: producerA,
      byteSize: 4,
    });
    const matB = registry.materialize({
      key: 'shared',
      producer: producerB,
      byteSize: 4,
    });

    firstDeferred.resolve(first.bitmap);
    const leaseA = await matA;

    secondDeferred.resolve(second.bitmap);
    const leaseB = await matB;

    // Only the first producer is called; the second is deduplicated onto the
    // in-flight pending promise. The second bitmap is never produced.
    expect(producerA).toHaveBeenCalledOnce();
    expect(producerB).not.toHaveBeenCalled();

    // Both callers share the same cached bitmap.
    expect(leaseA.bitmap).toBe(first.bitmap);
    expect(leaseB.bitmap).toBe(first.bitmap);

    leaseA.release();
    leaseB.release();

    // second.bitmap was never produced — no leak.
    expect(second.close).not.toHaveBeenCalled();

    // first.bitmap is held by the cache until cleanup evicts it.
    registry.shutdown();
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it('does not evict a cache entry that has an active lease', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();

    const firstLease = await registry.materialize({
      key: 'first',
      producer: () => first.bitmap,
      byteSize: 4,
    });
    // firstLease stays active (not released).

    const secondLease = await registry.materialize({
      key: 'second',
      producer: () => second.bitmap,
      byteSize: 4,
    });

    // first is retained by its lease and must NOT be evicted.
    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();

    firstLease.release();
    // Now first can be evicted under the byte budget.
    expect(first.close).toHaveBeenCalledTimes(1);
    secondLease.release();
  });

  it('tombstones a cache entry with an active lease when its document is disposed, then cleans up on lease release', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap();

    const lease = await registry.materialize({
      key: 'doc-mat',
      documentId: 'document-a',
      producer: () => bitmap,
      byteSize: 4,
    });

    // Lease is active; disposing the document must tombstone rather than
    // close the bitmap immediately.
    registry.disposeDocument('document-a');
    expect(close).not.toHaveBeenCalled();

    // Releasing the tombstoned lease cleans up the entry and closes the bitmap.
    lease.release();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('eviction only closes cache-owned, unleased materializations', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const owned = createOwnedBitmap();
    const leased = createOwnedBitmap();

    const ownedLease = await registry.materialize({
      key: 'owned',
      producer: () => owned.bitmap,
      byteSize: 4,
    });
    ownedLease.release();

    const leasedLease = await registry.materialize({
      key: 'leased',
      producer: () => leased.bitmap,
      byteSize: 4,
    });
    // leasedLease stays active to prevent its eviction.

    // Under the byte budget, the unleased (owned) entry is closed, but the
    // leased entry survives.
    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(leased.close).not.toHaveBeenCalled();

    leasedLease.release();
    registry.shutdown();
    expect(leased.close).toHaveBeenCalledTimes(1);
  });

  it('bounds the cache to maxCacheEntries after releases and evictions', async () => {
    const registry = new AssetRegistry({ maxCacheEntries: 2, maxCacheBytes: 1024 });
    const bitmaps = Array.from({ length: 5 }, () => createOwnedBitmap());
    const leases: Array<ReturnType<typeof registry.materialize> extends Promise<infer T> ? T : never> = [];

    for (let i = 0; i < 5; i++) {
      const lease = await registry.materialize({
        key: `entry-${i}`,
        producer: () => bitmaps[i]!.bitmap,
        byteSize: 4,
      });
      lease.release();
      leases.push(lease);
    }

    void leases;
    // All bitmaps created; cache should never exceed maxCacheEntries.
    void bitmaps;
    // First 3 should have been evicted (entries 0, 1, 2), keeping the last 2.
    expect(bitmaps[0]!.close).toHaveBeenCalled();
    expect(bitmaps[4]!.close).not.toHaveBeenCalled();
  });
});

describe('AssetRegistry durable asset reconciliation', () => {
  it('releases a baseline omitted by the reachable set and keeps a reachable one', async () => {
    const registry = new AssetRegistry();
    const reachable = createOwnedBitmap(8, 8);
    const unreachable = createOwnedBitmap(8, 8);
    const reachableId = registry.registerBaseline('document-a', reachable.bitmap, { ownership: 'adopt' });
    const unreachableId = registry.registerBaseline('document-a', unreachable.bitmap, { ownership: 'adopt' });

    registry.reconcileDocumentAssets('document-a', new Set([reachableId]));

    expect(unreachable.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(unreachableId)).toBeUndefined();
    await expect(registry.resolve(unreachableId)).rejects.toThrow(/Unknown or disposed asset/);

    expect(reachable.close).not.toHaveBeenCalled();
    expect(registry.getRecord(reachableId)).toBeDefined();
    const lease = await registry.resolve(reachableId);
    expect(lease.bitmap).toBe(reachable.bitmap);
    lease.release();
  });

  it('does not let a rolled-back asset transaction resurrect a reconciled baseline', () => {
    const registry = new AssetRegistry();
    const kept = createOwnedBitmap();
    const stale = createOwnedBitmap();
    const pending = createOwnedBitmap();
    const keptId = registry.registerBaseline('document-a', kept.bitmap, { ownership: 'adopt' });
    const staleId = registry.registerBaseline('document-a', stale.bitmap, { ownership: 'adopt' });

    // The transaction snapshots the pre-existing baselines, then a new asset
    // is registered while the transaction is open.
    const transaction = registry.beginDocumentAssetTransaction('document-a');
    const pendingId = registry.registerBaseline('document-a', pending.bitmap, { ownership: 'adopt' });

    registry.reconcileDocumentAssets('document-a', new Set([keptId, pendingId]));
    transaction.rollback();

    // Reconciliation is final: rollback neither resurrects the stale baseline
    // nor double-releases the kept one.
    expect(registry.getRecord(staleId)).toBeUndefined();
    expect(stale.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(keptId)).toBeDefined();
    expect(kept.close).not.toHaveBeenCalled();
    // Only the asset registered inside the transaction is rolled back.
    expect(registry.getRecord(pendingId)).toBeUndefined();
    expect(pending.close).toHaveBeenCalledTimes(1);
  });

  describe('asset transactions that nest (an edit accepted while an outer one is open)', () => {
    it('rolls back only what the outer transaction registered, not a nested transaction that committed', () => {
      const registry = new AssetRegistry();
      const outerOwn = createOwnedBitmap();
      const nestedOwn = createOwnedBitmap();

      const outer = registry.beginDocumentAssetTransaction('document-a');
      const outerId = registry.registerBaseline('document-a', outerOwn.bitmap, { ownership: 'adopt' });
      const nested = registry.beginDocumentAssetTransaction('document-a');
      const nestedId = registry.registerBaseline('document-a', nestedOwn.bitmap, { ownership: 'adopt' });
      nested.commit();
      outer.rollback();

      // The outer edit was refused and releases its own asset; the nested edit was accepted and keeps its own.
      expect(registry.getRecord(outerId)).toBeUndefined();
      expect(outerOwn.close).toHaveBeenCalledTimes(1);
      expect(registry.getRecord(nestedId)).toBeDefined();
      expect(nestedOwn.close).not.toHaveBeenCalled();
    });

    it('rolls back only the nested transaction when it is the one refused, and keeps the outer one’s asset', () => {
      const registry = new AssetRegistry();
      const outerOwn = createOwnedBitmap();
      const nestedOwn = createOwnedBitmap();

      const outer = registry.beginDocumentAssetTransaction('document-a');
      const outerId = registry.registerBaseline('document-a', outerOwn.bitmap, { ownership: 'adopt' });
      const nested = registry.beginDocumentAssetTransaction('document-a');
      const nestedId = registry.registerBaseline('document-a', nestedOwn.bitmap, { ownership: 'adopt' });
      nested.rollback();
      outer.commit();

      expect(registry.getRecord(nestedId)).toBeUndefined();
      expect(nestedOwn.close).toHaveBeenCalledTimes(1);
      expect(registry.getRecord(outerId)).toBeDefined();
      expect(outerOwn.close).not.toHaveBeenCalled();
    });

    it('does not release an asset both transactions registered through, when the outer one is refused', () => {
      const registry = new AssetRegistry();
      const shared = createOwnedBitmap();

      const outer = registry.beginDocumentAssetTransaction('document-a');
      const outerId = registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' });
      const nested = registry.beginDocumentAssetTransaction('document-a');
      // The same bitmap again: it is already the document's, so the nested edit attached nothing, but it now names it.
      expect(registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' })).toBe(outerId);
      nested.commit();
      outer.rollback();

      expect(registry.getRecord(outerId)).toBeDefined();
      expect(shared.close).not.toHaveBeenCalled();
    });

    it('attributes a registration to the outer transaction again once the nested one has settled', () => {
      const registry = new AssetRegistry();
      const late = createOwnedBitmap();

      const outer = registry.beginDocumentAssetTransaction('document-a');
      const nested = registry.beginDocumentAssetTransaction('document-a');
      nested.commit();
      // The nested transaction is closed: this is the outer edit's own registration, and its refusal must release it. A nested
      // transaction that stayed on the stack would own it, and the refused outer edit would leave it attached.
      const lateId = registry.registerBaseline('document-a', late.bitmap, { ownership: 'adopt' });
      outer.rollback();

      expect(registry.getRecord(lateId)).toBeUndefined();
      expect(late.close).toHaveBeenCalledTimes(1);
    });

    it('a transaction that has settled owns nothing a later rollback can release', () => {
      const registry = new AssetRegistry();
      const later = createOwnedBitmap();

      const earlier = registry.beginDocumentAssetTransaction('document-a');
      const laterId = registry.registerBaseline('document-a', later.bitmap, { ownership: 'adopt' });
      earlier.commit();
      // Settled transactions own nothing any more: a rollback asked afterwards, or a new one that registered nothing, releases none.
      earlier.rollback();
      registry.beginDocumentAssetTransaction('document-a').rollback();

      expect(registry.getRecord(laterId)).toBeDefined();
      expect(later.close).not.toHaveBeenCalled();
    });

    it('never releases another document’s baseline of the same bitmap', () => {
      const registry = new AssetRegistry();
      const common = createOwnedBitmap();

      const theirs = registry.registerBaseline('document-b', common.bitmap, { ownership: 'adopt' });
      const mine = registry.beginDocumentAssetTransaction('document-a');
      expect(registry.registerBaseline('document-a', common.bitmap, { ownership: 'adopt' })).toBe(theirs);
      mine.rollback();

      // Document A attached the bitmap and its edit was refused: A lets go, and B still holds it.
      expect(registry.getRecord(theirs)).toBeDefined();
      expect(common.close).not.toHaveBeenCalled();
      registry.disposeDocument('document-b');
      expect(common.close).toHaveBeenCalledTimes(1);
    });

    it('leaves a transaction that was never settled out of attribution once its document is disposed', () => {
      const registry = new AssetRegistry();
      const after = createOwnedBitmap();

      // An edit that threw before it could settle: its entry must not own what a later user of the same id registers.
      const abandoned = registry.beginDocumentAssetTransaction('document-a');
      registry.disposeDocument('document-a');
      const afterId = registry.registerBaseline('document-a', after.bitmap, { ownership: 'adopt' });
      abandoned.rollback();

      expect(registry.getRecord(afterId)).toBeDefined();
      expect(after.close).not.toHaveBeenCalled();
    });

    it('lets a transaction that outlived its document release nothing the document registers again', () => {
      const registry = new AssetRegistry();
      const common = createOwnedBitmap();

      // Another document holds the bitmap, so the disposal of this one does not retire it.
      const held = registry.registerBaseline('document-z', common.bitmap, { ownership: 'adopt' });
      const stale = registry.beginDocumentAssetTransaction('document-y');
      expect(registry.registerBaseline('document-y', common.bitmap, { ownership: 'adopt' })).toBe(held);
      registry.disposeDocument('document-y');
      // The same id is used again, and registers the same bitmap: this is the new owner's, not the stale transaction's.
      const reused = registry.beginDocumentAssetTransaction('document-y');
      expect(registry.registerBaseline('document-y', common.bitmap, { ownership: 'adopt' })).toBe(held);
      stale.rollback();

      expect(
        registry.censusHoldings().assets.find((entry) => entry.baselineDocumentIds.includes('document-y'))
      ).toBeDefined();
      reused.commit();
    });

    it('keeps an asset both transactions registered through when both are refused, until the document is reconciled', () => {
      const registry = new AssetRegistry();
      const shared = createOwnedBitmap();

      const outer = registry.beginDocumentAssetTransaction('document-a');
      const sharedId = registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' });
      const nested = registry.beginDocumentAssetTransaction('document-a');
      registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' });
      nested.rollback();
      outer.rollback();

      // Conservative by design: neither refusal can tell the other did not keep the asset, so neither closes what a document might
      // name. The document's next reconciliation, which knows what it names, releases it.
      expect(registry.getRecord(sharedId)).toBeDefined();
      expect(shared.close).not.toHaveBeenCalled();
      registry.reconcileDocumentAssets('document-a', new Set());
      expect(shared.close).toHaveBeenCalledTimes(1);
    });
  });

  it('a committed asset transaction keeps the assets registered inside it', () => {
    const registry = new AssetRegistry();
    const committed = createOwnedBitmap();

    const transaction = registry.beginDocumentAssetTransaction('document-a');
    const committedId = registry.registerBaseline('document-a', committed.bitmap, { ownership: 'adopt' });
    transaction.commit();

    // A committed transaction keeps the asset; a later reconcile that omits it
    // still releases it.
    expect(registry.getRecord(committedId)).toBeDefined();
    expect(committed.close).not.toHaveBeenCalled();

    registry.reconcileDocumentAssets('document-a', new Set());

    expect(committed.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(committedId)).toBeUndefined();
  });

  it('invalidates an in-flight materialization when reconciliation advances the document generation', async () => {
    const registry = new AssetRegistry();
    const baseline = createOwnedBitmap();
    const produced = createOwnedBitmap();
    const baselineId = registry.registerBaseline('document-a', baseline.bitmap, { ownership: 'adopt' });
    expect(registry.getDocumentGeneration('document-a')).toBe(1);

    const producerDeferred = deferred<BitmapSource>();
    const pending = registry.materialize({
      key: 'in-flight',
      documentId: 'document-a',
      producer: () => producerDeferred.promise,
    });

    // Reconciliation releases the only baseline and advances the generation
    // while the producer is still running.
    registry.reconcileDocumentAssets('document-a', new Set());
    expect(registry.getRecord(baselineId)).toBeUndefined();
    expect(baseline.close).toHaveBeenCalledTimes(1);

    producerDeferred.resolve(produced.bitmap);
    await expect(pending).rejects.toThrow(/invalidated by document disposal/);
    expect(produced.close).toHaveBeenCalledTimes(1);
  });

  it('bumps the document generation exactly once when several baselines are released', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    const kept = createOwnedBitmap();
    registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    registry.registerBaseline('document-a', second.bitmap, { ownership: 'adopt' });
    const keptId = registry.registerBaseline('document-a', kept.bitmap, { ownership: 'adopt' });

    expect(registry.getDocumentGeneration('document-a')).toBe(3);

    registry.reconcileDocumentAssets('document-a', new Set([keptId]));

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(kept.close).not.toHaveBeenCalled();
    expect(registry.getDocumentGeneration('document-a')).toBe(4);
  });

  it('does not bump the document generation when the reachable set already covers every baseline', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    const firstId = registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-a', second.bitmap, { ownership: 'adopt' });

    registry.reconcileDocumentAssets('document-a', new Set([firstId, secondId]));

    expect(registry.getDocumentGeneration('document-a')).toBe(2);
    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();

    // Repeating a fully covered reconciliation stays inert.
    registry.reconcileDocumentAssets('document-a', new Set([firstId, secondId]));
    expect(registry.getDocumentGeneration('document-a')).toBe(2);
  });

  it('invalidates a pending baseline when reconciliation keeps every current asset', async () => {
    const registry = new AssetRegistry();
    const existing = createOwnedBitmap();
    const existingId = registry.registerBaseline('document-a', existing.bitmap, { ownership: 'adopt' });
    const source = document.createElement('canvas');
    const pending = deferred<ImageBitmap>();
    const { bitmap, close } = createOwnedBitmap(10, 10);
    vi.stubGlobal('createImageBitmap', () => pending.promise);

    const registration = registry.registerBaselineAsync('document-a', source);
    registry.reconcileDocumentAssets('document-a', new Set([existingId]));
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
    pending.resolve(bitmap);

    await expect(registration).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    expect(existing.close).not.toHaveBeenCalled();
    expect(registry.getRecord(existingId)).toBeDefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
    registry.shutdown();
  });

  it('detaches a shared asset from the reconciled document only', () => {
    const registry = new AssetRegistry();
    const shared = createOwnedBitmap();
    const other = createOwnedBitmap();
    const sharedId = registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' });
    registry.registerBaseline('document-b', shared.bitmap, { ownership: 'adopt' });
    const otherId = registry.registerBaseline('document-b', other.bitmap, { ownership: 'adopt' });

    registry.reconcileDocumentAssets('document-a', new Set());

    // document-b still holds the shared asset, so neither the record nor the
    // bitmap may go away, and document-b's generation is untouched.
    expect(registry.getRecord(sharedId)).toBeDefined();
    expect(registry.getRecord(otherId)).toBeDefined();
    expect(shared.close).not.toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();
    expect(registry.getDocumentGeneration('document-b')).toBe(2);
    expect(registry.getDocumentGeneration('document-a')).toBe(2);

    registry.disposeDocument('document-b');

    expect(registry.getRecord(sharedId)).toBeUndefined();
    expect(shared.close).toHaveBeenCalledTimes(1);
    expect(other.close).toHaveBeenCalledTimes(1);
  });

  it('detaches a leased asset from the document without closing its bitmap', async () => {
    const registry = new AssetRegistry();
    const leased = createOwnedBitmap();
    const leasedId = registry.registerBaseline('document-a', leased.bitmap, { ownership: 'adopt' });
    const lease = await registry.resolve(leasedId);

    registry.reconcileDocumentAssets('document-a', new Set());

    // The document no longer references the asset, but the active lease keeps
    // the entry (and its bitmap) alive.
    expect(registry.getDocumentGeneration('document-a')).toBe(2);
    expect(leased.close).not.toHaveBeenCalled();
    expect(lease.bitmap).toBe(leased.bitmap);
    expect(registry.getRecord(leasedId)).toBeDefined();

    // Reconciling again releases nothing new because the baseline ref is gone.
    registry.reconcileDocumentAssets('document-a', new Set());
    expect(registry.getDocumentGeneration('document-a')).toBe(2);
    expect(leased.close).not.toHaveBeenCalled();

    lease.release();
    lease.release();
    expect(leased.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(leasedId)).toBeUndefined();
  });

  it('never touches baselines that belong to a different document', () => {
    const registry = new AssetRegistry();
    const other = createOwnedBitmap();
    const otherId = registry.registerBaseline('document-b', other.bitmap, { ownership: 'adopt' });

    // 'asset-b' is the only reachable id, and it belongs to document-b.
    registry.reconcileDocumentAssets('document-a', new Set([otherId]));

    expect(other.close).not.toHaveBeenCalled();
    expect(registry.getRecord(otherId)).toBeDefined();
    expect(registry.getDocumentGeneration('document-b')).toBe(1);
    expect(registry.getDocumentGeneration('document-a')).toBe(0);
  });

  it('releases every baseline of the document for an empty reachable set', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    const firstId = registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-a', second.bitmap, { ownership: 'adopt' });

    registry.reconcileDocumentAssets('document-a', new Set());

    expect(registry.getRecord(firstId)).toBeUndefined();
    expect(registry.getRecord(secondId)).toBeUndefined();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(registry.getDocumentGeneration('document-a')).toBe(3);
  });

  it('is a no-op on an empty registry', () => {
    const registry = new AssetRegistry();

    registry.reconcileDocumentAssets('document-a', new Set());

    expect(registry.getDocumentGeneration('document-a')).toBe(0);
  });

  it('is a safe no-op for an unknown document id', () => {
    const registry = new AssetRegistry();
    const known = createOwnedBitmap();
    const knownId = registry.registerBaseline('document-a', known.bitmap, { ownership: 'adopt' });

    expect(() => registry.reconcileDocumentAssets('document-missing', new Set())).not.toThrow();

    expect(registry.getDocumentGeneration('document-missing')).toBe(0);
    expect(registry.getRecord(knownId)).toBeDefined();
    expect(known.close).not.toHaveBeenCalled();
    expect(registry.getDocumentGeneration('document-a')).toBe(1);
  });
});

describe('AssetRegistry document disposal tombstone', () => {
  it('makes a repeated disposeDocument inert', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    registry.registerBaseline('document-a', second.bitmap, { ownership: 'adopt' });

    registry.disposeDocument('document-a');
    expect(registry.getDocumentGeneration('document-a')).toBe(3);

    registry.disposeDocument('document-a');
    registry.disposeDocument('document-a');

    expect(registry.getDocumentGeneration('document-a')).toBe(3);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('registerBaseline clears the tombstone so a reopened document can be disposed again', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });

    registry.disposeDocument('document-a');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(registry.getDocumentGeneration('document-a')).toBe(2);

    const reopened = createOwnedBitmap();
    const reopenedId = registry.registerBaseline('document-a', reopened.bitmap, { ownership: 'adopt' });
    expect(registry.getDocumentGeneration('document-a')).toBe(3);

    registry.disposeDocument('document-a');

    expect(reopened.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(reopenedId)).toBeUndefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(4);
  });

  it('registerBorrowed clears the tombstone for a canvas-backed document', () => {
    const registry = new AssetRegistry();
    const first = document.createElement('canvas');
    const firstId = registry.registerBorrowed('document-a', first);

    registry.disposeDocument('document-a');
    expect(registry.getRecord(firstId)).toBeUndefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(2);

    const reopened = document.createElement('canvas');
    const reopenedId = registry.registerBorrowed('document-a', reopened);
    expect(registry.getDocumentGeneration('document-a')).toBe(3);

    registry.disposeDocument('document-a');

    expect(registry.getRecord(reopenedId)).toBeUndefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(4);
  });

  it('registerBaselineAsync clears the tombstone', async () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });

    registry.disposeDocument('document-a');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(registry.getDocumentGeneration('document-a')).toBe(2);

    const reopened = createOwnedBitmap();
    const reopenedId = await registry.registerBaselineAsync('document-a', reopened.bitmap, { ownership: 'adopt' });
    expect(registry.getDocumentGeneration('document-a')).toBe(3);

    registry.disposeDocument('document-a');

    expect(reopened.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(reopenedId)).toBeUndefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(4);
  });

  it('shutdown disposes every document and stays safe to call twice', () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    const shared = createOwnedBitmap();
    const firstId = registry.registerBaseline('document-a', first.bitmap, { ownership: 'adopt' });
    const secondId = registry.registerBaseline('document-b', second.bitmap, { ownership: 'adopt' });
    const sharedId = registry.registerBaseline('document-a', shared.bitmap, { ownership: 'adopt' });
    registry.registerBaseline('document-b', shared.bitmap, { ownership: 'adopt' });

    registry.shutdown();

    expect(registry.getRecord(firstId)).toBeUndefined();
    expect(registry.getRecord(secondId)).toBeUndefined();
    expect(registry.getRecord(sharedId)).toBeUndefined();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    // The shared asset survives the first document disposal and is closed once
    // the second document drops it.
    expect(shared.close).toHaveBeenCalledTimes(1);
    expect(registry.getDocumentGeneration('document-a')).toBeGreaterThan(0);
    expect(registry.getDocumentGeneration('document-b')).toBeGreaterThan(0);

    const generationA = registry.getDocumentGeneration('document-a');
    const generationB = registry.getDocumentGeneration('document-b');
    registry.shutdown();

    expect(registry.getDocumentGeneration('document-a')).toBe(generationA);
    expect(registry.getDocumentGeneration('document-b')).toBe(generationB);
  });

  it('registerBaselineAsync clears the tombstone for a mutable raster source', async () => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    const createImageBitmapSpy = vi.spyOn(globalThis, 'createImageBitmap').mockImplementation(async () => {
      const adopted = createOwnedBitmap(10, 10);
      return adopted.bitmap;
    });
    const assetId = await registry.registerBaselineAsync('document-a', canvas);
    expect(createImageBitmapSpy).toHaveBeenCalledTimes(1);

    registry.disposeDocument('document-a');

    // The registry owns (and closes) the immutable copy, never the canvas.
    expect(registry.getRecord(assetId)).toBeUndefined();
    expect((canvas as unknown as { close?: unknown }).close).toBeUndefined();
    expect(registry.getDocumentGeneration('document-a')).toBe(2);
  });

  it('disposeDocument removes unleased materializations and only reopens for the current generation', async () => {
    const registry = new AssetRegistry();
    const stale = createOwnedBitmap();
    const generationBeforeDispose = registry.getDocumentGeneration('document-a');
    const staleLease = await registry.materialize({
      key: 'doc-mat',
      documentId: 'document-a',
      producer: () => stale.bitmap,
      byteSize: 4,
    });
    staleLease.release();

    registry.disposeDocument('document-a');

    expect(stale.close).toHaveBeenCalledTimes(1);
    const fresh = createOwnedBitmap();
    const producer = vi.fn(() => fresh.bitmap);
    await expect(
      registry.materialize({
        key: 'doc-mat',
        documentId: 'document-a',
        expectedDocumentGeneration: generationBeforeDispose,
        producer,
        byteSize: 4,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(producer).not.toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();

    const next = await registry.materialize({
      key: 'doc-mat',
      documentId: 'document-a',
      expectedDocumentGeneration: registry.getDocumentGeneration('document-a'),
      producer,
      byteSize: 4,
    });
    expect(producer).toHaveBeenCalledOnce();
    expect(next.bitmap).toBe(fresh.bitmap);
    next.release();
    registry.disposeDocument('document-a');
    expect(fresh.close).toHaveBeenCalledOnce();
  });

  it('does not join a stale same-key producer after reopening at a new document generation', async () => {
    const registry = new AssetRegistry();
    const stale = createOwnedBitmap();
    const staleProducer = deferred<BitmapSource>();
    const initialGeneration = registry.getDocumentGeneration('document-a');
    const staleRequest = registry.materialize({
      key: 'shared-key',
      documentId: 'document-a',
      expectedDocumentGeneration: initialGeneration,
      producer: () => staleProducer.promise,
      byteSize: 4,
    });

    registry.disposeDocument('document-a');
    const reopenedBaseline = createOwnedBitmap();
    registry.registerBaseline('document-a', reopenedBaseline.bitmap, { ownership: 'adopt' });
    const fresh = createOwnedBitmap();
    const freshProducer = vi.fn(() => fresh.bitmap);
    const freshLease = await registry.materialize({
      key: 'shared-key',
      documentId: 'document-a',
      expectedDocumentGeneration: registry.getDocumentGeneration('document-a'),
      producer: freshProducer,
      byteSize: 4,
    });

    expect(freshProducer).toHaveBeenCalledOnce();
    expect(freshLease.bitmap).toBe(fresh.bitmap);
    staleProducer.resolve(stale.bitmap);
    await expect(staleRequest).rejects.toMatchObject({ name: 'AbortError' });
    expect(stale.close).toHaveBeenCalledOnce();

    freshLease.release();
    registry.disposeDocument('document-a');
    expect(reopenedBaseline.close).toHaveBeenCalledOnce();
    expect(fresh.close).toHaveBeenCalledOnce();
  });

  it('allows the same materialization key in a reopened generation while an old lease drains', async () => {
    const registry = new AssetRegistry();
    const first = createOwnedBitmap();
    const firstLease = await registry.materialize({
      key: 'shared-key',
      documentId: 'document-a',
      expectedDocumentGeneration: registry.getDocumentGeneration('document-a'),
      producer: () => first.bitmap,
      byteSize: 4,
    });

    registry.disposeDocument('document-a');
    expect(first.close).not.toHaveBeenCalled();

    const baseline = createOwnedBitmap();
    registry.registerBaseline('document-a', baseline.bitmap, { ownership: 'adopt' });
    const second = createOwnedBitmap();
    const secondLease = await registry.materialize({
      key: 'shared-key',
      documentId: 'document-a',
      expectedDocumentGeneration: registry.getDocumentGeneration('document-a'),
      producer: () => second.bitmap,
      byteSize: 4,
    });
    expect(secondLease.bitmap).toBe(second.bitmap);
    expect(first.close).not.toHaveBeenCalled();

    firstLease.release();
    expect(first.close).toHaveBeenCalledOnce();
    secondLease.release();
    registry.disposeDocument('document-a');
    expect(baseline.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('keeps a caller key from colliding with a document-scoped cache key', async () => {
    const registry = new AssetRegistry();
    const unscoped = createOwnedBitmap();
    const scoped = createOwnedBitmap();
    const baseline = createOwnedBitmap();
    const legacyScopedKey = JSON.stringify(['layer-key', 'document-a', 1]);

    const globalLease = await registry.materialize({
      key: legacyScopedKey,
      producer: () => unscoped.bitmap,
      byteSize: 4,
    });
    registry.registerBaseline('document-a', baseline.bitmap, { ownership: 'adopt' });
    const scopedProducer = vi.fn(() => scoped.bitmap);
    const scopedLease = await registry.materialize({
      key: 'layer-key',
      documentId: 'document-a',
      expectedDocumentGeneration: registry.getDocumentGeneration('document-a'),
      producer: scopedProducer,
      byteSize: 4,
    });

    expect(scopedProducer).toHaveBeenCalledOnce();
    expect(scopedLease.bitmap).toBe(scoped.bitmap);
    expect(globalLease.bitmap).toBe(unscoped.bitmap);
    globalLease.release();
    scopedLease.release();
    registry.shutdown();
    expect(unscoped.close).toHaveBeenCalledOnce();
    expect(scoped.close).toHaveBeenCalledOnce();
    expect(baseline.close).toHaveBeenCalledOnce();
  });

  it('treats an empty document ID as a scoped cache owner', async () => {
    const registry = new AssetRegistry();
    const unscoped = createOwnedBitmap();
    const scoped = createOwnedBitmap();
    const baseline = createOwnedBitmap();
    const unscopedLease = await registry.materialize({ key: 'same-key', producer: () => unscoped.bitmap });
    registry.registerBaseline('', baseline.bitmap, { ownership: 'adopt' });
    const scopedProducer = vi.fn(() => scoped.bitmap);

    const scopedLease = await registry.materialize({
      key: 'same-key',
      documentId: '',
      expectedDocumentGeneration: registry.getDocumentGeneration(''),
      producer: scopedProducer,
    });

    expect(scopedProducer).toHaveBeenCalledOnce();
    expect(scopedLease.bitmap).toBe(scoped.bitmap);
    expect(unscopedLease.bitmap).toBe(unscoped.bitmap);
    unscopedLease.release();
    scopedLease.release();
    registry.shutdown();
    expect(unscoped.close).toHaveBeenCalledOnce();
    expect(scoped.close).toHaveBeenCalledOnce();
    expect(baseline.close).toHaveBeenCalledOnce();
  });

  it('shutdown disposes a document with baselines and materializations and stays safe to call twice', async () => {
    const registry = new AssetRegistry();
    const baseline = createOwnedBitmap();
    const materialized = createOwnedBitmap();
    registry.registerBaseline('document-c', baseline.bitmap, { ownership: 'adopt' });
    const lease = await registry.materialize({
      key: 'doc-mat',
      documentId: 'document-c',
      producer: () => materialized.bitmap,
      byteSize: 4,
    });

    registry.shutdown();

    // One generation for the registration plus one for the disposal.
    expect(registry.getDocumentGeneration('document-c')).toBe(2);
    expect(baseline.close).toHaveBeenCalledTimes(1);
    // The leased materialization is tombstoned rather than closed.
    expect(materialized.close).not.toHaveBeenCalled();
    await expect(
      registry.materialize({
        key: 'doc-mat',
        documentId: 'document-c',
        producer: () => createOwnedBitmap().bitmap,
      })
    ).rejects.toThrow(/asset registry shutdown/);

    registry.shutdown();
    expect(registry.getDocumentGeneration('document-c')).toBe(2);

    lease.release();
    expect(materialized.close).toHaveBeenCalledTimes(1);
  });

  it('shutdown disposes a document that owns only materializations', async () => {
    const registry = new AssetRegistry();
    const materialized = createOwnedBitmap();
    const lease = await registry.materialize({
      key: 'doc-mat',
      documentId: 'document-c',
      producer: () => materialized.bitmap,
      byteSize: 4,
    });

    registry.shutdown();

    expect(registry.getDocumentGeneration('document-c')).toBe(1);
    expect(materialized.close).not.toHaveBeenCalled();

    await expect(
      registry.materialize({
        key: 'doc-mat',
        documentId: 'document-c',
        producer: () => createOwnedBitmap().bitmap,
      })
    ).rejects.toThrow(/asset registry shutdown/);

    lease.release();
    expect(materialized.close).toHaveBeenCalledOnce();
  });

  it('shutdown invalidates active unscoped materializations and closes them on release', async () => {
    const registry = new AssetRegistry();
    const materialized = createOwnedBitmap();
    const lease = await registry.materialize({ key: 'unscoped', producer: () => materialized.bitmap });

    registry.shutdown();

    expect(materialized.close).not.toHaveBeenCalled();
    await expect(
      registry.materialize({ key: 'after-shutdown', producer: () => createOwnedBitmap().bitmap })
    ).rejects.toMatchObject({
      name: 'AbortError',
    });

    lease.release();
    expect(materialized.close).toHaveBeenCalledOnce();
  });

  it('closes unscoped producer results that complete after registry shutdown', async () => {
    const registry = new AssetRegistry();
    const producer = deferred<BitmapSource>();
    const pending = registry.materialize({ key: 'unscoped-pending', producer: () => producer.promise });
    const materialized = createOwnedBitmap();

    registry.shutdown();
    producer.resolve(materialized.bitmap);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(materialized.close).toHaveBeenCalledOnce();
  });

  it('does not deliver a lease if shutdown invalidates the cache before the caller resumes', async () => {
    const registry = new AssetRegistry({ maxCacheEntries: 1 });
    const materialized = createOwnedBitmap();
    const previous = createOwnedBitmap();
    // The real eviction close callback can synchronously tear down the isolated
    // registry after the new producer installed its entry, before either waiter resumes.
    previous.close.mockImplementationOnce(() => registry.shutdown());
    const prior = await registry.materialize({ key: 'older', producer: () => previous.bitmap });
    prior.release();

    const owner = registry.materialize({ key: 'shutdown-race', producer: () => materialized.bitmap, byteSize: 4 });
    const waiterProducer = vi.fn(() => createOwnedBitmap().bitmap);
    const waiter = registry.materialize({ key: 'shutdown-race', producer: waiterProducer, byteSize: 4 });
    expect(waiterProducer).not.toHaveBeenCalled();

    const results = await Promise.allSettled([owner, waiter]);

    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ name: 'AbortError' });
    }
    expect(previous.close).toHaveBeenCalledOnce();
    expect(materialized.close).toHaveBeenCalledOnce();
  });
});

describe('AssetRegistry byte accounting inputs (PEWORK-1226)', () => {
  const invalid: Array<[string, number]> = [
    ['NaN', Number.NaN],
    ['negative', -1],
    ['fractional', 1.5],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['past the safe integer range', 2 ** 53],
  ];

  it.each(invalid)('rejects a %s maxCacheBytes and maxCacheEntries at construction', (_label, value) => {
    expect(() => new AssetRegistry({ maxCacheBytes: value })).toThrow(RangeError);
    expect(() => new AssetRegistry({ maxCacheEntries: value })).toThrow(RangeError);
  });

  it('accepts zero and the largest safe integer as limits, and the defaults when omitted', () => {
    expect(() => new AssetRegistry({ maxCacheBytes: 0, maxCacheEntries: 0 })).not.toThrow();
    expect(() => new AssetRegistry({ maxCacheBytes: Number.MAX_SAFE_INTEGER })).not.toThrow();
    expect(() => new AssetRegistry({ maxCacheBytes: undefined, maxCacheEntries: undefined })).not.toThrow();
    expect(() => new AssetRegistry()).not.toThrow();
  });

  it.each(invalid)('rejects a %s byteSize override before the producer runs', async (_label, value) => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const producer = vi.fn(() => createOwnedBitmap().bitmap);

    await expect(registry.materialize({ key: 'bad', producer, byteSize: value })).rejects.toBeInstanceOf(RangeError);

    expect(producer).not.toHaveBeenCalled();
    registry.shutdown();
  });

  it('keeps accounting exact after a rejected size, so a later valid entry still evicts under the budget', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const poisoned = vi.fn(() => createOwnedBitmap().bitmap);
    await expect(registry.materialize({ key: 'nan', producer: poisoned, byteSize: Number.NaN })).rejects.toThrow();

    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    (await registry.materialize({ key: 'first', producer: () => first.bitmap, byteSize: 4 })).release();
    const secondLease = await registry.materialize({ key: 'second', producer: () => second.bitmap, byteSize: 4 });

    // With a poisoned total (NaN) the comparison `cacheBytes > 4` is never true and `first` would stay open.
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    secondLease.release();
    registry.shutdown();
  });

  it('disposes an unadopted bitmap exactly once and inserts nothing when the computed size overflows', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 1024 });
    const huge = createOwnedBitmap(2 ** 28, 2 ** 28);
    const producer = vi.fn(() => huge.bitmap);

    await expect(registry.materialize({ key: 'huge', producer })).rejects.toBeInstanceOf(RangeError);

    expect(huge.close).toHaveBeenCalledOnce();
    // Nothing was cached: the same key produces again instead of hitting a poisoned entry.
    const small = createOwnedBitmap(2, 2);
    const lease = await registry.materialize({ key: 'huge', producer: () => small.bitmap });
    expect(lease.byteSize).toBe(16);
    expect(small.close).not.toHaveBeenCalled();
    lease.release();
    registry.shutdown();
  });

  it('settles every concurrent waiter on an overflowing size and still closes the bitmap once', async () => {
    const registry = new AssetRegistry();
    const huge = createOwnedBitmap(2 ** 28, 2 ** 28);
    const gate = deferred<ImageBitmap>();
    const producer = vi.fn(() => gate.promise);

    const waiters = [1, 2, 3].map(() => registry.materialize({ key: 'huge', producer }));
    gate.resolve(huge.bitmap);
    const settled = await Promise.allSettled(waiters);

    expect(settled.map((entry) => entry.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(producer).toHaveBeenCalledOnce();
    expect(huge.close).toHaveBeenCalledOnce();
    registry.shutdown();
  });

  it('refuses an entry whose size would push the running total past the safe range', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: Number.MAX_SAFE_INTEGER });
    const first = createOwnedBitmap();
    const second = createOwnedBitmap();
    const heldLease = await registry.materialize({
      key: 'first',
      producer: () => first.bitmap,
      byteSize: Number.MAX_SAFE_INTEGER,
    });

    await expect(
      registry.materialize({ key: 'second', producer: () => second.bitmap, byteSize: 1 })
    ).rejects.toBeInstanceOf(RangeError);

    expect(second.close).toHaveBeenCalledOnce();
    // The active lease is untouched by the rejection.
    expect(first.close).not.toHaveBeenCalled();
    expect(heldLease.byteSize).toBe(Number.MAX_SAFE_INTEGER);
    heldLease.release();
    registry.shutdown();
  });

  it.each([0, 4, 63])('charges a real bitmap its pixels when the override is a smaller %i', async (byteSize) => {
    const registry = new AssetRegistry({ maxCacheBytes: 63 });
    const { bitmap, close } = createOwnedBitmap(4, 4);

    const lease = await registry.materialize({ key: 'under', producer: () => bitmap, byteSize });
    expect(lease.byteSize).toBe(64);
    lease.release();

    expect(close).toHaveBeenCalledOnce();
    registry.shutdown();
  });

  it('keeps an override larger than the pixels', async () => {
    const registry = new AssetRegistry();
    const { bitmap } = createOwnedBitmap(4, 4);

    const lease = await registry.materialize({ key: 'over', producer: () => bitmap, byteSize: 100 });

    expect(lease.byteSize).toBe(100);
    lease.release();
    registry.shutdown();
  });

  it.each([
    ['zero width', 0, 4],
    ['zero height', 4, 0],
    ['negative width', -4, 4],
    ['fractional height', 4, 1.5],
    ['NaN width', Number.NaN, 4],
    ['infinite height', 4, Number.POSITIVE_INFINITY],
    ['an unsafe pixel product', 2 ** 28, 2 ** 28],
  ])('refuses %s even with a valid override, closing the result once and caching nothing', async (_label, w, h) => {
    const registry = new AssetRegistry();
    const bad = createOwnedBitmap(w, h);

    await expect(registry.materialize({ key: 'geometry', producer: () => bad.bitmap, byteSize: 4 })).rejects.toThrow(
      RangeError
    );

    expect(bad.close).toHaveBeenCalledOnce();
    expect(registry.censusHoldings().cache).toEqual([]);
    registry.shutdown();
    expect(bad.close).toHaveBeenCalledOnce();
  });

  it('keeps an entry that is exactly at the byte limit and evicts one byte over it', async () => {
    const registry = new AssetRegistry({ maxCacheBytes: 4 });
    const exact = createOwnedBitmap();
    const over = createOwnedBitmap();

    (await registry.materialize({ key: 'exact', producer: () => exact.bitmap, byteSize: 4 })).release();
    expect(exact.close).not.toHaveBeenCalled();

    (await registry.materialize({ key: 'over', producer: () => over.bitmap, byteSize: 1 })).release();
    // Two 4-byte entries exceed 4, so the least recently used released entry goes, and only that one.
    expect(exact.close).toHaveBeenCalledOnce();
    expect(over.close).not.toHaveBeenCalled();
    registry.shutdown();
  });
});

describe('AssetRegistry source identity (PEWORK-1225)', () => {
  it('keeps the first snapshot of a redrawn canvas until the asset is released', () => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    canvas.width = 10;

    const id = registry.registerBaseline('document-a', canvas);
    canvas.width = 20;

    expect(registry.registerBaseline('document-a', canvas)).toBe(id);
    expect(registry.registerBaseline('document-b', canvas)).toBe(id);
    expect(registry.getRecord(id)?.width).toBe(10);

    registry.disposeDocument('document-a');
    registry.disposeDocument('document-b');
    const recaptured = registry.registerBaseline('document-a', canvas);
    expect(recaptured).not.toBe(id);
    expect(registry.getRecord(recaptured)?.width).toBe(20);
    registry.shutdown();
  });

  it('does not recapture a redrawn canvas on async re-registration', async () => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    canvas.width = 10;
    const capture = vi.fn((source: HTMLCanvasElement) => Promise.resolve(createOwnedBitmap(source.width).bitmap));
    vi.stubGlobal('createImageBitmap', capture);

    const id = await registry.registerBaselineAsync('document-a', canvas);
    canvas.width = 20;

    await expect(registry.registerBaselineAsync('document-a', canvas)).resolves.toBe(id);
    expect(registry.getRecord(id)?.width).toBe(10);
    expect(capture).toHaveBeenCalledOnce();
    registry.shutdown();
  });

  it.each([
    ['earlier', 0, 10],
    ['later', 1, 20],
  ])('gives both overlapping captures the %s one when it settles first', async (_label, winner, width) => {
    const registry = new AssetRegistry();
    const canvas = document.createElement('canvas');
    const captures: Array<{ settle: () => void; close: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('createImageBitmap', (source: HTMLCanvasElement) => {
      const pending = deferred<ImageBitmap>();
      const { bitmap, close } = createOwnedBitmap(source.width);
      captures.push({ settle: () => pending.resolve(bitmap), close });
      return pending.promise;
    });

    canvas.width = 10;
    const earlier = registry.registerBaselineAsync('document-a', canvas);
    canvas.width = 20;
    const later = registry.registerBaselineAsync('document-b', canvas);
    const registrations = [earlier, later];
    captures[winner]!.settle();
    const id = await registrations[winner]!;
    captures[1 - winner]!.settle();

    await expect(registrations[1 - winner]).resolves.toBe(id);
    expect(registry.getRecord(id)?.width).toBe(width);
    expect(captures[1 - winner]!.close).toHaveBeenCalledOnce();
    expect(captures[winner]!.close).not.toHaveBeenCalled();

    registry.disposeDocument('document-a');
    expect(captures[winner]!.close).not.toHaveBeenCalled();
    registry.disposeDocument('document-b');
    expect(captures[winner]!.close).toHaveBeenCalledOnce();
    expect(captures[1 - winner]!.close).toHaveBeenCalledOnce();
  });

  it('never closes a bitmap first borrowed, even when another document later asks to adopt it', () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap();

    const id = registry.registerBaseline('document-a', bitmap, { ownership: 'borrow' });
    expect(registry.registerBaseline('document-b', bitmap, { ownership: 'adopt' })).toBe(id);
    expect(registry.getRecord(id)?.ownership).toBe('borrow');

    registry.disposeDocument('document-a');
    registry.disposeDocument('document-b');
    registry.shutdown();
    expect(registry.getRecord(id)).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
  });

  it('closes a bitmap first adopted once, only after every document and lease let go', async () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap();

    const id = registry.registerBaseline('document-a', bitmap, { ownership: 'adopt' });
    expect(registry.registerBaseline('document-b', bitmap, { ownership: 'borrow' })).toBe(id);
    expect(registry.getRecord(id)?.ownership).toBe('adopt');
    const lease = await registry.resolve(id);

    registry.disposeDocument('document-a');
    registry.disposeDocument('document-b');
    expect(close).not.toHaveBeenCalled();
    lease.release();
    lease.release();
    registry.shutdown();
    expect(close).toHaveBeenCalledOnce();
  });

  it('borrows the layer raster that history conversion registers', () => {
    const registry = new AssetRegistry();
    const { bitmap, close } = createOwnedBitmap(4, 4);
    const layer: Layer = {
      id: 'layer',
      name: 'Layer',
      bitmap,
      tmpCanvas: null,
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 4, height: 4 },
      presentationBounds: null,
      operations: [],
    };

    const { source } = convertLayer(layer, 'document-a', registry);
    if (source.kind !== 'raster') throw new Error(`Expected a raster source, got ${source.kind}`);
    expect(registry.getRecord(source.assetId)?.ownership).toBe('borrow');

    registry.shutdown();
    expect(close).not.toHaveBeenCalled();
  });
});
