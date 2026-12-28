import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  imageDataFrom,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { AssetRegistry } from '../asset-registry.ts';
import * as crop from '../delete-cropped.ts';
import * as compositor from '../durable-compositor.ts';
import type { DurableOperation } from '../history-model.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import * as resize from '../image-size.ts';
import { materializeLayer, resolveLayerSourceBitmap, type MaterializationRequest } from '../materialization.ts';

const documentId = 'doc';
const extent = { x: 0, y: 0, width: 2, height: 1 };
type Revocation = 'live' | 'signal' | 'generation';

function fixture() {
  stubPixelOffscreenCanvas();
  vi.stubGlobal('createImageBitmap', undefined);
  const registry = new AssetRegistry();
  const controller = new AbortController();
  const source = bitmapFrom(
    imageDataFrom(2, 1, [
      [0, 0, 10, 20, 30],
      [1, 0, 40, 50, 60],
    ])
  );
  const assetId = registry.registerBorrowed(documentId, source);
  const request: MaterializationRequest = {
    documentId,
    baselineAssetGeneration: registry.getDocumentGeneration(documentId),
    operationSetRevision: 0,
    assetRegistry: registry,
    signal: controller.signal,
  };
  const layer: DurableReplayLayer = {
    snapshot: {
      id: 'pixels',
      name: 'Pixels',
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: extent,
      source: { kind: 'raster', assetId, width: extent.width, height: extent.height },
    },
    operations: [],
  };
  function revoke(mode: Revocation) {
    if (mode === 'signal') controller.abort();
    if (mode === 'generation') registry.disposeDocument(documentId);
  }
  return { registry, request, layer, source, revoke };
}

function redPixels(source: unknown) {
  const actual = readPixelSource(source);
  if (!actual) throw new Error('Expected pixel-backed raster');
  return Array.from(actual.data).filter((_, index) => index % 4 === 0);
}

async function probeNested(kind: 'resize' | 'clip', mode: Revocation) {
  const { registry, request, layer, source, revoke } = fixture();
  const resample = vi.spyOn(resize, 'resampleRaster');
  const clip = vi.spyOn(crop, 'clipRaster');
  const actual = registry.materialize.bind(registry);
  const release = vi.fn();
  const acquire = vi.spyOn(registry, 'materialize').mockImplementation(async (options) => {
    const lease = await actual(options);
    release.mockImplementation(lease.release);
    // The real nested producer has already returned an acquired result. Revoke in the
    // gap before the parent resumes, so registry entry checks cannot supply the guard.
    revoke(mode);
    return { ...lease, release };
  });

  const next: DurableReplayLayer =
    kind === 'resize'
      ? { ...layer, resampledFrom: { layer, size: { width: 4, height: 1 }, method: 'nearest' } }
      : { ...layer, clippedFrom: { layer, frame: { x: 1, y: 0, width: 1, height: 1 } } };
  let pixels: number[] | undefined;
  let error: unknown;
  try {
    try {
      const result = await resolveLayerSourceBitmap(next, request);
      pixels = redPixels(result.bitmap);
      result.release();
      if (!result.borrowed && result.bitmap instanceof OffscreenCanvas) releaseCanvas(result.bitmap);
    } catch (failure) {
      error = failure;
    }
    return {
      calls: (kind === 'resize' ? resample : clip).mock.calls.length,
      acquired: acquire.mock.calls.length,
      released: release.mock.calls.length,
      pixels,
      errorName: (error as Error | undefined)?.name,
      baseline: redPixels(source),
    };
  } finally {
    registry.shutdown();
  }
}

const invertOperation: DurableOperation = {
  kind: 'apply-raster-processor',
  layerId: 'pixels',
  processorId: 'invert',
  version: 1,
  args: { toolName: 'invert' },
};
const retainedTransform: DurableOperation = {
  kind: 'apply-affine-transform',
  layerId: 'pixels',
  transform: { a: 1, b: 0, c: 0, d: 1, e: 1, f: 0 },
};

async function probeBorrowedCopy(path: 'processor' | 'retained' | 'frame', mode: Revocation) {
  const { registry, request, layer, source, revoke } = fixture();
  const invert = vi.spyOn(toolProcessors.invert, 'imageProcessor');
  const close = vi.fn();
  let copyCount = 0;
  let output: ImageBitmap | undefined;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (canvas: OffscreenCanvas) => {
      const context = canvas.getContext('2d')!;
      const copy = ownedBitmapFrom(context.getImageData(0, 0, canvas.width, canvas.height));
      if (++copyCount === 1) {
        const closeCopy = copy.close.bind(copy);
        output = copy;
        vi.spyOn(copy, 'close').mockImplementation(() => {
          close();
          closeCopy();
        });
        revoke(mode);
      }
      return copy;
    })
  );
  let error: unknown;
  let pixels: number[] | undefined;
  try {
    try {
      const result = await materializeLayer(
        path === 'frame'
          ? layer
          : {
              ...layer,
              operations: path === 'retained' ? [retainedTransform, invertOperation] : [invertOperation],
            },
        path === 'frame' ? { ...request, frame: extent } : request
      );
      pixels = redPixels(result.bitmap);
      result.lease.release();
    } catch (failure) {
      error = failure;
    }
  } finally {
    registry.shutdown();
  }
  return {
    processors: invert.mock.calls.length,
    copies: copyCount,
    firstCopyRetired: output ? close.mock.calls.length : null,
    errorName: (error as Error | undefined)?.name,
    pixels,
    baseline: redPixels(source),
  };
}

/** The source raster is resolved, and the producer's authority is revoked before its first operation is looked at. */
async function probeResolvedSource(mode: Revocation) {
  const { registry, request, layer, source, revoke } = fixture();
  const processor = vi.spyOn(toolProcessors.invert, 'imageProcessor');
  const release = vi.fn();
  const actual = registry.resolve.bind(registry);
  vi.spyOn(registry, 'resolve').mockImplementation(async (assetId, signal) => {
    const lease = await actual(assetId, signal);
    release.mockImplementation(lease.release);
    revoke(mode);
    return { ...lease, release };
  });
  let error: unknown;
  try {
    try {
      const result = await materializeLayer({ ...layer, operations: [invertOperation] }, request);
      result.lease.release();
    } catch (failure) {
      error = failure;
    }
  } finally {
    registry.shutdown();
  }
  return {
    processors: processor.mock.calls.length,
    released: release.mock.calls.length,
    errorName: (error as Error | undefined)?.name,
    baseline: redPixels(source),
  };
}

async function probeDocumentSample(mode: Revocation) {
  const { registry, request, layer, source, revoke } = fixture();
  const processor = vi.spyOn(toolProcessors.invert, 'imageProcessor');
  const release = vi.fn();
  const captured: DurableReplayResult = {
    documentId,
    documentRevision: 0,
    branchRevision: 0,
    durableRevision: 0,
    cursor: 0,
    frame: extent,
    totalSize: extent,
    layers: { pixels: layer },
    selections: { selections: [], activeSelectionId: null },
    activeLayerId: 'pixels',
  };
  const compose = compositor.composeDurableDocument;
  const sample = vi.spyOn(compositor, 'composeDurableDocument').mockImplementation(async (replay, options) => {
    const actual = await compose(replay, options);
    release.mockImplementation(actual.release);
    revoke(mode);
    return { ...actual, release };
  });

  let error: unknown;
  let pixels: number[] | undefined;
  try {
    try {
      const result = await materializeLayer(
        { ...layer, operations: [invertOperation], documentSamples: { 0: captured } },
        request
      );
      pixels = redPixels(result.bitmap);
      result.lease.release();
    } catch (failure) {
      error = failure;
    }
  } finally {
    registry.shutdown();
  }
  return {
    processors: processor.mock.calls.length,
    composited: sample.mock.calls.length,
    released: release.mock.calls.length,
    errorName: (error as Error | undefined)?.name,
    pixels,
    baseline: redPixels(source),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('durable replay after producer authority is revoked', () => {
  it.each(['resize', 'clip'] as const)('materializes a live nested %s and releases its lease', async (kind) => {
    await expect(probeNested(kind, 'live')).resolves.toEqual({
      calls: 1,
      acquired: 1,
      released: 1,
      pixels: kind === 'resize' ? [10, 10, 40, 40] : [0, 40],
      errorName: undefined,
      baseline: [10, 40],
    });
  });

  const nested = ['resize', 'clip'] as const;
  const refusedNested = {
    calls: 0,
    acquired: 1,
    released: 1,
    pixels: undefined,
    errorName: 'AbortError',
    baseline: [10, 40],
  };

  it.each(nested)('already refuses a nested %s after signal abort', async (kind) => {
    await expect(probeNested(kind, 'signal')).resolves.toEqual(refusedNested);
  });

  it.each(nested)('does not start a nested %s after generation revocation', async (kind) => {
    await expect(probeNested(kind, 'generation')).resolves.toEqual(refusedNested);
  });

  describe.each(['signal', 'generation'] as const)('%s revocation at the producer boundary', (mode) => {
    it.each(['processor', 'retained', 'frame'] as const)(
      'does not start the %s after the borrowed copy returns stale',
      async (path) => {
        const observed = await probeBorrowedCopy(path, mode);
        expect(observed).toEqual({
          processors: 0,
          copies: 1,
          firstCopyRetired: 1,
          errorName: 'AbortError',
          pixels: undefined,
          baseline: [10, 40],
        });
      }
    );
  });

  it.each(['signal', 'generation'] as const)(
    'does not start the first operation after the source resolves with %s authority already revoked',
    async (mode) => {
      await expect(probeResolvedSource(mode)).resolves.toEqual({
        processors: 0,
        released: 1,
        errorName: 'AbortError',
        baseline: [10, 40],
      });
    }
  );

  it('passes a live document sample to the processor and releases it once', async () => {
    await expect(probeDocumentSample('live')).resolves.toEqual({
      processors: 1,
      composited: 1,
      released: 1,
      errorName: undefined,
      pixels: [245, 215],
      baseline: [10, 40],
    });
  });

  it.each(['signal', 'generation'] as const)(
    'does not start a processor after its document sample loses %s authority',
    async (mode) => {
      await expect(probeDocumentSample(mode)).resolves.toEqual({
        processors: 0,
        composited: 1,
        released: 1,
        errorName: 'AbortError',
        pixels: undefined,
        baseline: [10, 40],
      });
    }
  );

  it.each(['processor', 'retained', 'frame'] as const)('keeps the live %s path correct', async (path) => {
    const observed = await probeBorrowedCopy(path, 'live');
    expect(observed.errorName).toBeUndefined();
    expect(observed.pixels).toEqual(path === 'frame' ? [10, 40] : [245, 215]);
    expect(observed.processors).toBe(path === 'frame' ? 0 : 1);
    expect(observed.firstCopyRetired).toBe(1);
    expect(observed.baseline).toEqual([10, 40]);
  });
});
