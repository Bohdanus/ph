import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DurableLayerSnapshot, DurableOperation } from '../history-model.ts';
import { materializeLayer, type MaterializationRequest } from '../materialization.ts';

/**
 * PEWORK-1600. The text creator keeps the surface it draws in a cache and answers it again for the same text, size and style.
 * A replay that treated that surface as its own gave it back once a later step replaced it (the retained transform of a
 * layer), which left the cache holding a surface with no size, and the next replay of the same text drew from nothing. In
 * the editor this skipped the layer and refused the composition (crop history, a text layer through a sequence of frames).
 */
const pos = { x: 10, y: 14, width: 44, height: 30 };

const textLayer = (operations: DurableOperation[] = []): DurableReplayLayer =>
  Object.freeze({
    snapshot: Object.freeze({
      id: 'styled-text',
      name: 'Layer',
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over' as GlobalCompositeOperation,
      order: 0,
      pos,
      source: Object.freeze({
        kind: 'text' as const,
        toolName: 'text',
        args: Object.freeze({ toolName: 'text', text: 'Frame\nparity', fontSize: 13 }),
        size: { width: pos.width, height: pos.height },
        sourcePos: Object.freeze({ ...pos }),
      }),
    }) as DurableLayerSnapshot,
    operations: Object.freeze([...operations]),
  });

const rotate: DurableOperation = {
  kind: 'apply-affine-transform',
  layerId: 'styled-text',
  transform: { a: 0.9, b: 0.3, c: -0.3, d: 0.9, e: 2, f: 3 },
};

const invert: DurableOperation = {
  kind: 'apply-raster-processor',
  layerId: 'styled-text',
  processorId: 'invert',
  version: 1,
  args: { toolName: 'invert' },
};

const request = (registry: AssetRegistry, overrides: Partial<MaterializationRequest> = {}): MaterializationRequest => ({
  documentId: 'doc',
  baselineAssetGeneration: registry.getDocumentGeneration('doc'),
  operationSetRevision: 0,
  assetRegistry: registry,
  ...overrides,
});

const cachedSurfaces = () =>
  textRasterCacheHoldings().filter((held): held is OffscreenCanvas => typeof held !== 'string');

beforeEach(() => {
  stubPixelOffscreenCanvas();
  clearTextRasterCache();
});

afterEach(() => {
  clearTextRasterCache();
  vi.unstubAllGlobals();
});

describe('a text layer replays from the text creator cache without giving the cached surface back (PEWORK-1600)', () => {
  it('leaves the cached surface its size after a retained transform replaced it', async () => {
    const registry = new AssetRegistry();

    const result = await materializeLayer(textLayer([rotate]), request(registry));

    const held = cachedSurfaces();
    expect(held).toHaveLength(1);
    expect([held[0]!.width, held[0]!.height]).toEqual([pos.width, pos.height]);
    result.lease.release();
    registry.shutdown();
  });

  it('replays the same text again with a surface that still has pixels to draw from', async () => {
    const registry = new AssetRegistry();
    const first = await materializeLayer(textLayer([rotate]), request(registry));
    const surface = cachedSurfaces()[0]!;

    // Another operation-set revision is another cache key, so this one replays rather than being answered from the registry.
    const second = await materializeLayer(textLayer([rotate]), request(registry, { operationSetRevision: 1 }));

    expect(second.bitmap).not.toBe(first.bitmap);
    expect([second.bitmap.width, second.bitmap.height]).toEqual([first.bitmap.width, first.bitmap.height]);
    expect(second.bitmap.width).toBeGreaterThan(0);
    expect(cachedSurfaces()).toEqual([surface]);
    expect([surface.width, surface.height]).toEqual([pos.width, pos.height]);
    first.lease.release();
    second.lease.release();
    registry.shutdown();
  });

  it('runs a raster processor on a copy, so the cached surface keeps its size and pixels', async () => {
    const registry = new AssetRegistry();
    const plain = await materializeLayer(textLayer(), request(registry));
    const surface = cachedSurfaces()[0]!;
    const before = Array.from(surface.getContext('2d')!.getImageData(0, 0, pos.width, pos.height).data);

    const result = await materializeLayer(textLayer([invert]), request(registry, { operationSetRevision: 1 }));

    expect([surface.width, surface.height]).toEqual([pos.width, pos.height]);
    expect(Array.from(surface.getContext('2d')!.getImageData(0, 0, pos.width, pos.height).data)).toEqual(before);
    expect(result.bitmap).not.toBe(surface);
    plain.lease.release();
    result.lease.release();
    registry.shutdown();
  });

  it('publishes a copy of the cached surface when nothing replaces it, and giving that back leaves the cache alone', async () => {
    const registry = new AssetRegistry();

    const result = await materializeLayer(textLayer(), request(registry));
    const surface = cachedSurfaces()[0]!;

    expect(result.bitmap).not.toBe(surface);
    result.lease.release();
    expect([surface.width, surface.height]).toEqual([pos.width, pos.height]);
    registry.shutdown();
  });
});
