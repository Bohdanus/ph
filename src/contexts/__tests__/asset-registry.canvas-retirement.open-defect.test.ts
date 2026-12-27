import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { BitmapSource } from '../general-types.ts';
import { materializeLayer, resolveLayerSourceBitmap, type MaterializationRequest } from '../materialization.ts';

const documentId = 'canvas-retirement';
const size = { width: 4, height: 3 };
const pos = { x: 0, y: 0, ...size };
const layer: DurableReplayLayer = {
  snapshot: {
    id: 'blank',
    name: 'Blank',
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    source: { kind: 'blank', color: '#123456', opacity: 1, size },
  },
  operations: [],
};

const invalidate = {
  'document disposal': (registry: AssetRegistry) => registry.disposeDocument(documentId),
  shutdown: (registry: AssetRegistry) => registry.shutdown(),
};

function expectLivePixels(bitmap: BitmapSource) {
  expect(bitmap).toMatchObject(size);
  expect(readPixelSource(bitmap)?.data.slice(0, 4)).toEqual(Uint8ClampedArray.of(18, 52, 86, 255));
}

let registry: AssetRegistry;
let request: MaterializationRequest;
const createImageBitmap = vi.fn();

beforeEach(() => {
  stubPixelOffscreenCanvas();
  // This source hands the canvas to the registry even with ImageBitmap support.
  vi.stubGlobal('createImageBitmap', createImageBitmap);
  registry = new AssetRegistry({ maxCacheEntries: 0 });
  request = {
    documentId,
    baselineAssetGeneration: registry.getDocumentGeneration(documentId),
    operationSetRevision: 0,
    assetRegistry: registry,
  };
});

afterEach(() => {
  registry.shutdown();
  vi.unstubAllGlobals();
});

describe.each(['eviction', 'document disposal', 'shutdown'] as const)('owned blank canvas after %s', (trigger) => {
  let retired: BitmapSource;

  // Keep the ownership, pixel, and eviction checks in the hook so a failure
  // there cannot satisfy the expected failure about the retired dimensions.
  beforeEach(async () => {
    const [first, second] = await Promise.all([materializeLayer(layer, request), materializeLayer(layer, request)]);
    retired = first.bitmap;
    try {
      expect(first.bitmap).toBeInstanceOf(OffscreenCanvas);
      expect(second.bitmap).toBe(first.bitmap);
      expect(first.lease.byteSize).toBe(48);
      expect(createImageBitmap).not.toHaveBeenCalled();
      expect(registry.censusHoldings().cache).toEqual([expect.objectContaining({ bitmap: retired, retainCount: 2 })]);

      if (trigger !== 'eviction') invalidate[trigger](registry);
      expectLivePixels(second.bitmap);
      first.lease.release();
      expectLivePixels(second.bitmap);
      expect(registry.censusHoldings().cache).toEqual([expect.objectContaining({ bitmap: retired, retainCount: 1 })]);
    } finally {
      first.lease.release();
      second.lease.release();
    }
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  // Remove .fails when the registry retires its owned canvas backing.
  it.fails('zeros both backing dimensions after the final lease', () => {
    expect(retired).toMatchObject({ width: 0, height: 0 });
  });
});

describe.each(['document disposal', 'shutdown'] as const)('blank canvas settling late after %s', (trigger) => {
  let retired: BitmapSource;

  beforeEach(async () => {
    const source = await resolveLayerSourceBitmap(layer, request);
    retired = source.bitmap;
    expect(source.borrowed).toBe(false);
    expectLivePixels(retired);

    let finish!: (bitmap: BitmapSource) => void;
    const pending = new Promise<BitmapSource>((resolve) => {
      finish = resolve;
    });
    const materialization = registry.materialize({
      key: 'late-blank',
      documentId,
      expectedDocumentGeneration: request.baselineAssetGeneration,
      producer: () => pending,
    });
    const rejected = expect(materialization).rejects.toMatchObject({ name: 'AbortError' });
    expect(registry.censusHoldings().pendingMaterializations).toBe(1);

    invalidate[trigger](registry);
    finish(retired);
    await rejected;
    expect(registry.censusHoldings()).toMatchObject({ cache: [], pendingMaterializations: 0 });
  });

  it.fails('zeros both backing dimensions of the rejected result', () => {
    expect(retired).toMatchObject({ width: 0, height: 0 });
  });
});

it('closes an owned ImageBitmap once and preserves the borrowed baseline', async () => {
  const borrowed = { ...size, close: vi.fn() } as unknown as ImageBitmap;
  const closeOwned = vi.fn();
  const owned = { ...size, close: closeOwned } as unknown as ImageBitmap;
  const assetId = registry.registerBorrowed(documentId, borrowed);
  const baseline = await registry.resolve(assetId);
  const presentation = await registry.materialize({ key: 'owned-bitmap', documentId, producer: () => owned });

  registry.shutdown();
  expect(closeOwned).not.toHaveBeenCalled();
  expect(baseline.bitmap).toBe(borrowed);
  presentation.release();
  presentation.release();
  baseline.release();

  expect(closeOwned).toHaveBeenCalledOnce();
  expect(borrowed.close).not.toHaveBeenCalled();
  expect(borrowed).toMatchObject(size);
  expect(registry.censusHoldings()).toMatchObject({ assets: [], cache: [], pendingMaterializations: 0 });
});
