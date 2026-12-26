// Tripwires for three gaps that remain after the cleanup change: each case below asserts the behaviour the card and the
// cleanup contract call for and is expected to FAIL today. When a gap is fixed its case starts passing, `it.fails`
// turns red, and the case moves into durable-compositor.cleanup-custody.test.ts as an ordinary test.
//
//  1. Without createImageBitmap the scratch canvas itself is the composite bitmap. The returned release closes nothing
//     (a canvas has no close) and never gives the canvas back, so its backing store waits for garbage collection.
//  2. A failed composition reports a cleanup failure with console.error. When console.error itself throws, that throw
//     leaves composeDurableDocument in place of the failure that ended the composition.
//  3. The compositor closes an owned direct-affine source with its own closeOwnedBitmap, which only closes an
//     ImageBitmap. The canvas a blank source is drawn from is an owned canvas, and materialization already gives such a
//     canvas back, so it is left at full size with nobody holding it.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
});

describe('durable composition cleanup custody: open defects', () => {
  it.fails('gives the scratch canvas back when the composite released is that canvas', async () => {
    overrideCanvasFilterSupport(true);
    const { canvases } = installConversions();
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const composite = await composeDurableDocument(oneLayer(), requestOn(registry));
    expect(composite.bitmap).toBe(canvases[0]);
    composite.release();
    expect([canvases[0]?.width, canvases[0]?.height]).toEqual([1, 1]);
    registry.shutdown();
  });

  it.fails('keeps the failure that ended the composition when the report of a cleanup failure throws', async () => {
    overrideCanvasFilterSupport(true);
    installConversions();
    const registry = new AssetRegistry();
    const controller = new AbortController();
    vi.stubGlobal('createImageBitmap', async () => {
      controller.abort();
      return {
        width: frame.width,
        height: frame.height,
        close: () => {
          throw new Error('composite close failed');
        },
      };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('console.error failed');
    });
    await expect(composeDurableDocument(oneLayer(), requestOn(registry, controller.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    registry.shutdown();
  });

  it.fails('gives back the canvas an owned direct-affine source was drawn from', async () => {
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
