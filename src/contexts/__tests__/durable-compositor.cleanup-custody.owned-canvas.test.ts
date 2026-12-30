// The three gaps that remained after the cleanup change (PEMSG-6537), now closed; each case asserts the behaviour the card and
// the cleanup contract call for.
//
//  1. Without createImageBitmap the scratch canvas itself is the composite bitmap: the returned release resets it, as every
//     other exit of the composition does, instead of leaving its backing store to garbage collection.
//  2. A failed composition reports a cleanup failure with console.error. A console.error that itself throws must not
//     replace the failure that ended the composition.
//  3. The compositor gives back the canvas an owned direct-affine source was drawn from (a blank source's canvas is an
//     owned canvas), as materialization already does.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { pageView } from '../open-physical-scope.ts';
import { documentFrameSize, type DocumentFrame } from '../document-frame.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import type { DurableLayerSource } from '../history-model.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import type { DurableOperation } from '../history-model.ts';
import { installConversions, layerOf } from './materialization-scratch.harness.ts';

const frame: DocumentFrame = { x: 0, y: 0, width: 40, height: 30 };

function oneLayer(): DurableReplayResult {
  const source = { kind: 'blank', color: '#336699', opacity: 1, size: { width: 10, height: 10 } } as DurableLayerSource;
  const layer: DurableReplayLayer = layerOf('only', source, { width: 10, height: 10 });
  return Object.freeze({
    documentId: 'doc',
    documentRevision: 1,
    branchRevision: 0,
    durableRevision: 1,
    cursor: 0,
    frame,
    totalSize: documentFrameSize(frame),
    layers: Object.freeze({ only: layer }),
    selections: Object.freeze({ selections: Object.freeze([]), activeSelectionId: null }),
    activeLayerId: 'only',
  });
}

function requestOn(registry: AssetRegistry, signal?: AbortSignal) {
  return {
    documentId: 'doc',
    baselineAssetGeneration: registry.getDocumentGeneration('doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
    signal,
  };
}

let allowFixtureDrain = false;
afterEach(() => {
  allowFixtureDrain = true;
  try {
    expect(pageView().retryUnsettledMemory()).toBe(false);
  } finally {
    allowFixtureDrain = false;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
});

describe('durable composition cleanup custody: owned canvases and a throwing console', () => {
  it('gives the scratch canvas back when the composite released is that canvas', async () => {
    overrideCanvasFilterSupport(true);
    const { canvases } = installConversions();
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const composite = await composeDurableDocument(oneLayer(), requestOn(registry));
    expect(composite.bitmap).toBe(canvases[0]);
    composite.release();
    expect([canvases[0]?.width, canvases[0]?.height]).toEqual([0, 0]);
    registry.shutdown();
  });

  it('keeps the failure that ended the composition when the report of a cleanup failure throws', async () => {
    overrideCanvasFilterSupport(true);
    installConversions();
    const registry = new AssetRegistry();
    const controller = new AbortController();
    vi.stubGlobal('createImageBitmap', async () => {
      controller.abort();
      const bitmap = {
        width: frame.width,
        height: frame.height,
        close() {
          if (!allowFixtureDrain) throw new Error('composite close failed');
          bitmap.width = 0;
          bitmap.height = 0;
        },
      };
      return bitmap;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('console.error failed');
    });
    await expect(composeDurableDocument(oneLayer(), requestOn(registry, controller.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    registry.shutdown();
  });

  it('gives back the canvas an owned direct-affine source was drawn from', async () => {
    overrideCanvasFilterSupport(true);
    const { canvases } = installConversions();
    const registry = new AssetRegistry();
    const source = {
      kind: 'blank',
      color: '#336699',
      opacity: 1,
      size: { width: 10, height: 10 },
    } as DurableLayerSource;
    const shift = {
      kind: 'apply-affine-transform',
      layerId: 'only',
      transform: { a: 1, b: 0, c: 0, d: 1, e: 2, f: 1 },
    } as DurableOperation;
    const replay = oneLayer();
    const direct = layerOf('only', source, { width: 10, height: 10 }, [shift]);
    const composite = await composeDurableDocument(
      { ...replay, layers: Object.freeze({ only: direct }) },
      requestOn(registry)
    );
    composite.release();
    registry.shutdown();
    // Every canvas the layer made, for materialization and for the direct draw, is back once nothing holds it.
    const held = canvases
      .filter((canvas) => canvas.constructedAs[0] === 10 && !canvas.released)
      .map((canvas) => canvas.index);
    expect(held).toEqual([]);
  });
});
