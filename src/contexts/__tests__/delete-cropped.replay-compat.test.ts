/**
 * PLACE IN: src/contexts/__tests__/delete-cropped.replay-compat.test.ts (no registration needed under src/).
 *
 * History written by hand, as an older build wrote it, replayed by the legacy replay and by the durable
 * one. A Crop entry without the deleting field must replay exactly as before: no layer touched, no
 * trimmed marker. The same entry with the field trims. A deleting entry of an impossible shape is
 * refused by both replays instead of being read loosely.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { HistoryReplayEntryError, replayHistory, type HistoryReplayDependencies } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import { materializeLayer } from '../materialization.ts';
import type { Layer } from '../layer-types.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const FRAME = { x: 0, y: 0, width: 12, height: 8 };
const NEXT = { x: 3, y: 2, width: 6, height: 4 };
const POS = { x: 1, y: 1, width: 10, height: 6 };
const ID = 'layer-1';

function raster(width: number, height: number): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  const image = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) image.set([5 + index, 9, 40, 255], index * 4);
  context.putImageData({ data: image, width, height, colorSpace: 'srgb' } as unknown as ImageData, 0, 0);
  return canvas;
}

const baseline = (): Layer => ({
  id: ID,
  name: 'Layer',
  isBedrock: false,
  tmpCanvas: raster(POS.width, POS.height),
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: { ...POS },
  presentationBounds: null,
  source: { kind: 'blank', color: '#000000', opacity: 1, pos: { ...POS } },
  operations: [],
});

const dependencies = (layer: Layer): HistoryReplayDependencies => ({
  createLayer: () => layer,
  applyRasterTool: (replayed) => replayed,
});

const entry = (extra: Record<string, unknown> = {}): HistoryItem =>
  ({
    id: 'crop',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args: { previousFrame: FRAME, nextFrame: NEXT, ...extra },
  }) as unknown as HistoryItem;

const timeline = (layer: Layer, crop: HistoryItem): HistoryItem[] => [
  {
    id: 'open',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId: ID,
    documentSource: { layers: { [ID]: layer }, size: { width: FRAME.width, height: FRAME.height }, frame: FRAME },
  } as unknown as HistoryItem,
  crop,
];

const alphaMask = (source: unknown) => {
  const { data, width, height } = readPixelSource(source)!;
  return { width, height, alpha: Array.from({ length: width * height }, (_, index) => data[index * 4 + 3]) };
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

describe('legacy replay of a Crop entry', () => {
  it('without the deleting field leaves every layer as it was (an entry an older build wrote)', () => {
    const layer = baseline();
    const result = replayHistory(timeline(layer, entry()), 1, { width: 12, height: 8 }, dependencies(layer));
    expect(result.diagnostics).toEqual([]);
    expect(result.documentFrame).toEqual(NEXT);
    expect(result.layers[ID]!.tmpCanvas).toBe(layer.tmpCanvas);
    expect(alphaMask(result.layers[ID]!.tmpCanvas).alpha.every((alpha) => alpha === 255)).toBe(true);
  });

  it('with the field trims the raster to the frame and keeps its size', () => {
    const layer = baseline();
    const result = replayHistory(
      timeline(layer, entry({ deleteCropped: true })),
      1,
      { width: 12, height: 8 },
      dependencies(layer)
    );
    const mask = alphaMask(result.layers[ID]!.tmpCanvas);
    expect({ width: mask.width, height: mask.height }).toEqual({ width: POS.width, height: POS.height });
    // The layer sits at (1,1); the frame is x 3..9, y 2..6 -> raster columns 2..7, rows 1..4.
    const kept = mask.alpha.flatMap((alpha, index) => {
      const column = index % POS.width;
      const row = Math.floor(index / POS.width);
      return alpha === 255 ? [[column, row]] : [];
    });
    expect(kept).toHaveLength(6 * 4);
    expect(kept.every(([column, row]) => column! >= 2 && column! < 8 && row! >= 1 && row! < 5)).toBe(true);
  });

  it.each([
    ['false', { deleteCropped: false }],
    ['a string', { deleteCropped: 'yes' }],
    ['with a resample', { deleteCropped: true, resample: 'smooth' }],
    ['with a transform', { deleteCropped: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }],
  ])('refuses a deleting field that is %s instead of reading it loosely', (_, extra) => {
    const layer = baseline();
    expect(() =>
      replayHistory(timeline(layer, entry(extra)), 1, { width: 12, height: 8 }, dependencies(layer))
    ).toThrow(HistoryReplayEntryError);
    const registry = new AssetRegistry();
    // The conversion reports it, and stops at that entry, rather than writing a durable entry.
    const converted = legacyHistoryToDurable(timeline(layer, entry(extra)), { documentId: 'compat', registry });
    expect(converted.firstErrorIndex).toBe(1);
    expect(converted.diagnostics.length).toBeGreaterThan(0);
  });
});

describe('durable replay of the same entries', () => {
  async function pixelsAfter(crop: HistoryItem) {
    const layer = baseline();
    const registry = new AssetRegistry();
    const { document } = legacyHistoryToDurable(timeline(layer, crop), { documentId: 'compat', registry });
    const replay = replayDurableDocument(document);
    const durable = replay.layers[ID]!;
    const materialized = await materializeLayer(durable, {
      documentId: 'compat',
      baselineAssetGeneration: registry.getDocumentGeneration('compat'),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    const mask = alphaMask(materialized.bitmap);
    materialized.lease.release();
    return { durable, mask, frame: replay.frame, operation: document.history.at(-1)!.operation };
  }

  it('an old entry has no trimmed marker, keeps the whole raster, and records only two frames', async () => {
    const { durable, mask, frame, operation } = await pixelsAfter(entry());
    expect(frame).toEqual(NEXT);
    expect(durable.clippedFrom).toBeUndefined();
    expect(Object.keys(operation).sort()).toEqual(['kind', 'next', 'previous']);
    expect(mask.alpha.every((alpha) => alpha === 255)).toBe(true);
  });

  it('a deleting entry marks the layer trimmed and materializes the same kept rectangle as the legacy replay', async () => {
    const { durable, mask, operation } = await pixelsAfter(entry({ deleteCropped: true }));
    expect(durable.clippedFrom?.frame).toEqual(NEXT);
    expect(operation).toMatchObject({ kind: 'set-document-frame', deleteCropped: true });
    const kept = mask.alpha.filter((alpha) => alpha === 255).length;
    expect(kept).toBe(6 * 4);
  });

  it('a layer wholly inside the frame is not marked trimmed', async () => {
    const small = { x: 4, y: 3, width: 3, height: 2 };
    const layer: Layer = {
      ...baseline(),
      pos: small,
      tmpCanvas: raster(3, 2),
      source: { kind: 'blank', color: '#000000', opacity: 1, pos: small },
    };
    const registry = new AssetRegistry();
    const { document } = legacyHistoryToDurable(timeline(layer, entry({ deleteCropped: true })), {
      documentId: 'inside',
      registry,
    });
    expect(replayDurableDocument(document).layers[ID]!.clippedFrom).toBeUndefined();
    void NEW_LAYER_ACTION;
  });
});
