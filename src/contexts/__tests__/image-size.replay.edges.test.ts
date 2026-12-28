// Goes to: src/contexts/__tests__/image-size.replay.edges.test.ts (a new file under src/, no registration needed).
//
// What the durable side does with a layer that Image Size resampled, for the three things the first suite
// leaves out: the operations the layer held are kept inside what the resample starts from and are not
// applied a second time on the result, the browser is told which smoothing to use when the layer is made
// again from its durable form, and the durable presentation path declines a resampled layer so the legacy
// renderer paints it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { durableLayerPresentationMismatch } from '../durable-render-projection.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import type { HistoryItem } from '../history-types.ts';
import { materializeLayer } from '../materialization.ts';
import type { MaterializationRequest } from '../materialization.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { bitmapFrom, imageDataFrom, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { TransformToolArgs } from '../../tools/transform.ts';

const layerId = 'layer-1';
const frame = { x: 0, y: 0, width: 40, height: 30 };
const pos = { x: 2, y: 3, width: 12, height: 8 };

const baselineLayer = (): Layer => ({
  id: layerId,
  name: layerId,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { ...pos },
  presentationBounds: null,
  source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: { ...pos } },
  operations: [],
});

const rotation: TransformToolArgs = {
  toolName: 'transform',
  rotate: 90,
  mirrorH: false,
  mirrorV: false,
  skewX: 0,
  skewY: 0,
  trapezoid: 0,
  resizeX: 100,
  resizeY: 100,
};

const convert = (registry: AssetRegistry, ...items: HistoryItem[]) =>
  legacyHistoryToDurable(
    [
      {
        id: 'baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId,
        documentSource: { layers: { [layerId]: baselineLayer() }, size: { width: 40, height: 30 }, frame },
      },
      ...items,
    ],
    { documentId: 'resample-edges', registry }
  ).document;

describe('a durable layer that Image Size resampled', () => {
  it('keeps the operations it had inside what the resample starts from, and holds none of its own', () => {
    const registry = new AssetRegistry();
    const document = convert(
      registry,
      { id: 'rotate', actionName: TOOL_ACTION, layerId, args: rotation },
      {
        id: 'resize',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: {
          previousFrame: frame,
          nextFrame: { ...frame, width: 80, height: 60 },
          command: 'image-size',
          resample: 'smooth',
        },
      }
    );
    const before = replayDurableDocument(document, -1).layers[layerId]!;
    const rotated = replayDurableDocument(document, 0).layers[layerId]!;
    const after = replayDurableDocument(document).layers[layerId]!;
    expect(rotated.operations.map(({ kind }) => kind)).toEqual(['apply-affine-transform']);
    expect(before.operations).toEqual([]);

    // Applying the rotation again on the resampled pixels would turn the layer twice.
    expect(after.operations).toEqual([]);
    expect(after.resampledFrom!.layer.operations.map(({ kind }) => kind)).toEqual(['apply-affine-transform']);
    expect(after.resampledFrom!.method).toBe('smooth');
    expect(after.snapshot.pos).toEqual({ x: 4, y: 6, width: 24, height: 16 });
  });
});

describe('materializing a resampled layer', () => {
  beforeEach(() => {
    stubPixelOffscreenCanvas();
    vi.stubGlobal('createImageBitmap', undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Every value the code under test gives a 2D context for `imageSmoothingEnabled`, in the order it does. */
  function recordSmoothing() {
    const settings: boolean[] = [];
    const original = globalThis.OffscreenCanvas.prototype.getContext as (...args: unknown[]) => unknown;
    vi.spyOn(globalThis.OffscreenCanvas.prototype, 'getContext').mockImplementation(function (
      this: OffscreenCanvas,
      ...args: unknown[]
    ) {
      const context = original.apply(this, args) as object | null;
      if (!context) return context;
      return new Proxy(context, {
        set(target, key, value) {
          if (key === 'imageSmoothingEnabled') settings.push(value as boolean);
          return Reflect.set(target, key, value);
        },
      });
    } as never);
    return settings;
  }

  const resampledLayer = (assetId: string, method: 'nearest' | 'smooth'): DurableReplayLayer => {
    const source = { kind: 'raster' as const, assetId, width: 2, height: 1 };
    const snapshot = {
      id: 'a',
      name: 'a',
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over' as const,
      order: 0,
      pos: { x: 0, y: 0, width: 2, height: 1 },
      source,
    };
    const before: DurableReplayLayer = { snapshot: snapshot as never, operations: [] };
    return {
      snapshot: { ...snapshot, pos: { x: 0, y: 0, width: 6, height: 3 } } as never,
      operations: [],
      resampledFrom: { layer: before, size: { width: 6, height: 3 }, method },
    };
  };

  it.each([
    ['nearest', false],
    ['smooth', true],
  ] as const)('asks the browser for %s sampling: smoothing %s', async (method, expected) => {
    const registry = new AssetRegistry();
    const assetId = registry.registerBorrowed(
      'doc',
      bitmapFrom(
        imageDataFrom(2, 1, [
          [0, 0, 10, 20, 30],
          [1, 0, 40, 50, 60],
        ])
      )
    );
    const settings = recordSmoothing();
    const request = {
      documentId: 'doc',
      baselineAssetGeneration: registry.getDocumentGeneration('doc'),
      documentRevision: 0,
      durableRevision: 0,
      assetRegistry: registry,
    } as unknown as MaterializationRequest;
    const materialized = await materializeLayer(resampledLayer(assetId, method), request);
    materialized.lease.release();
    // Everything else that paints the layer smooths nothing, so a smoothing request can only be the resample's.
    expect(settings.length).toBeGreaterThan(0);
    expect(settings.includes(true)).toBe(expected);
    registry.shutdown();
  });
});

describe('the durable presentation path for a resampled layer', () => {
  const legacy: Layer = Object.freeze({ ...baselineLayer(), fillOpacity: 1 });
  const plain: DurableReplayLayer = Object.freeze({
    snapshot: Object.freeze({
      id: layerId,
      name: layerId,
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over' as const,
      order: 0,
      pos: Object.freeze({ ...pos }),
      source: Object.freeze({
        kind: 'blank' as const,
        color: '#ffffff',
        opacity: 1,
        size: { width: 12, height: 8 },
        isBedrock: false,
      }),
    }),
    operations: Object.freeze([]),
  });

  it('accepts the layer as it was, and declines the same layer once it is resampled, so the legacy renderer paints it', () => {
    expect(durableLayerPresentationMismatch(plain, legacy, legacy.pos)).toBeNull();
    const resampled: DurableReplayLayer = Object.freeze({
      ...plain,
      resampledFrom: Object.freeze({
        layer: plain,
        size: Object.freeze({ width: 12, height: 8 }),
        method: 'nearest' as const,
      }),
    });
    expect(durableLayerPresentationMismatch(resampled, legacy, legacy.pos)).toMatch(
      /resampled layer is not pixel-parity approved/
    );
  });
});
