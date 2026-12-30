import { expect, it, vi } from 'vitest';

import { getAssetRegistry } from '../asset-registry.ts';

it('does not expose whole-registry teardown through the mounted-editor registry accessor', async () => {
  const registry = getAssetRegistry();
  const documentId = 'singleton-accepted-document';
  const close = vi.fn();
  const charge = vi.fn();
  const bitmap = { width: 1, height: 1, close } as unknown as ImageBitmap;
  const assetId = registry.registerBaseline(documentId, bitmap, { ownership: 'adopt' });
  registry.attachDocumentRelease(documentId, charge);
  const generation = registry.getDocumentGeneration(documentId);
  const lease = await registry.resolve(assetId);
  const shutdown = Reflect.get(registry, 'shutdown');
  try {
    if (typeof shutdown === 'function') Reflect.apply(shutdown, registry, []);
    expect(registry.getDocumentGeneration(documentId)).toBe(generation);
    expect(charge).not.toHaveBeenCalled();
    expect(registry.getRecord(assetId)).toBeDefined();
    expect(close).not.toHaveBeenCalled();
    expect(shutdown).toBeUndefined();
  } finally {
    lease.release();
    registry.disposeDocument(documentId);
  }
  expect(charge).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('does not expose registry backing maps or unscoped internal retirement functions', async () => {
  const registry = getAssetRegistry();
  const id = 'singleton-private-custody';
  const charge = vi.fn();
  const close = vi.fn();
  const assetId = registry.registerBaseline(id, { width: 1, height: 1, close } as unknown as ImageBitmap);
  registry.attachDocumentRelease(id, charge);
  const generation = registry.getDocumentGeneration(id);
  try {
    const rawSettlement = Reflect.get(registry, 'runDocumentReleases');
    if (typeof rawSettlement === 'function') Reflect.apply(rawSettlement, registry, [id]);
    const rawAssets = Reflect.get(registry, 'assets');
    if (rawAssets instanceof Map) rawAssets.delete(assetId);
    expect(charge).not.toHaveBeenCalled();
    expect(registry.getDocumentGeneration(id)).toBe(generation);
    expect(registry.getRecord(assetId)).toBeDefined();
    for (const name of [
      'assets',
      'externalIds',
      'documentGenerations',
      'documentInvalidationEpochs',
      'disposedDocuments',
      'documentReleases',
      'heldReleases',
      'failedReleases',
      'cache',
      'pendingMaterializations',
      'cacheBytes',
      'shutdownComplete',
      'nextGeneration',
      'runRelease',
      'runDocumentReleases',
      'cacheLease',
      'removeCacheEntry',
      'evictCache',
    ])
      expect(Reflect.get(registry, name), name).toBeUndefined();
  } finally {
    registry.disposeDocument(id);
  }
  expect(charge).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
