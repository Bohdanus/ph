import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ownedBitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { appendDurableEntry, createDurableDocument, setDurableCursor } from '../history-adapter.ts';
import {
  collectDurableAssetIds,
  DURABLE_SCHEMA_VERSION,
  freezeDurableDocument,
  type AssetId,
  type DurableDocument,
  type DurableLayerSnapshot,
  type DurableOperation,
  type SelectionSnapshot,
} from '../history-model.ts';

const docId = 'history-states-reference';
const openFrame = { x: 0, y: 0, width: 4, height: 3 };
const cropFrame = { x: 1, y: 1, width: 3, height: 2 };
const colors = {
  R: [255, 0, 0, 255],
  G: [0, 255, 0, 255],
  B: [0, 0, 255, 255],
  Y: [255, 255, 0, 255],
  C: [0, 255, 255, 255],
  M: [255, 0, 255, 255],
  W: [255, 255, 255, 255],
  K: [0, 0, 0, 255],
} as const;

type Color = keyof typeof colors;

function rgba(rows: readonly string[]): Uint8ClampedArray {
  return Uint8ClampedArray.from(rows.flatMap((row) => [...row].flatMap((color) => [...colors[color as Color]])));
}

const baseRows = ['RRGG', 'RYGG', 'CCMM'] as const;
const selectedRows = ['RBWG', 'RKYG', 'CCMM'] as const;
const emptySelection: SelectionSnapshot = { selections: [], activeSelectionId: null };
const selection: SelectionSnapshot = {
  activeSelectionId: 'selection-b',
  selections: [
    {
      id: 'selection-b',
      pos: { x: 1, y: 1, width: 2, height: 1 },
      points: [
        [
          { x: 0, y: 0 },
          { x: 2, y: 0 },
          { x: 2, y: 1 },
          { x: 0, y: 1 },
        ],
      ],
      isActive: true,
      lifecycle: 'committed',
      geometry: 'rectangle',
      sourceTool: 'rectangular-selection',
    },
  ],
};

function addAsset(registry: AssetRegistry, rows: readonly string[]) {
  const pos = { width: rows[0]!.length, height: rows.length };
  const bitmap = ownedBitmapFrom({ ...pos, data: rgba(rows), colorSpace: 'srgb' } as ImageData);
  const close = vi.spyOn(bitmap, 'close');
  const id = registry.registerBaseline(docId, bitmap, { ownership: 'adopt' });
  return { id, pos, bitmap, close };
}

function layer(
  name: string,
  asset: ReturnType<typeof addAsset>,
  order: number,
  x: number,
  y: number
): DurableLayerSnapshot {
  return {
    id: name,
    name,
    order,
    isBedrock: false,
    visible: true,
    locked: false,
    opacity: 1,
    fillOpacity: 1,
    blendMode: 'source-over',
    pos: { x, y, ...asset.pos },
    source: { kind: 'raster', assetId: asset.id, ...asset.pos },
  };
}

function append(document: DurableDocument, id: string, operation: DurableOperation): DurableDocument {
  return appendDurableEntry(document, { id, enabled: true, schemaVersion: DURABLE_SCHEMA_VERSION, operation });
}

function fixture(registry: AssetRegistry) {
  const a = addAsset(registry, baseRows);
  const b = addAsset(registry, ['BW', 'KY']);
  const c = addAsset(registry, ['B']);
  const initial = createDurableDocument({
    documentId: docId,
    documentRevision: 1,
    branchRevision: 0,
    baseline: { frame: openFrame, layers: [layer('A', a, 0, 0, 0)], selections: emptySelection, activeLayerId: 'A' },
    cursor: -1,
    history: [],
  });
  const first = append(initial, '1-add-B', { kind: 'create-layer', layer: layer('B', b, 1, 1, 0) });
  const second = append(first, '2-select', { kind: 'set-selection', before: emptySelection, after: selection });
  const third = append(second, '3-crop', { kind: 'set-document-frame', previous: openFrame, next: cropFrame });
  const fourth = append(third, '4-remove-B', { kind: 'remove-layer', layerId: 'B' });
  const tip = append(fourth, '5-add-C', { kind: 'create-layer', layer: layer('C', c, 2, 2, 1) });
  return { a, b, c, initial, second, tip };
}

async function expectPixels(registry: AssetRegistry, document: DurableDocument, rows: readonly string[]) {
  const replay = replayDurableDocument(document);
  const composite = await composeDurableDocument(replay, {
    documentId: docId,
    baselineAssetGeneration: registry.getDocumentGeneration(docId),
    operationSetRevision: document.durableRevision,
    assetRegistry: registry,
  });
  try {
    expect(readPixelSource(composite.bitmap)).toEqual({
      width: rows[0]!.length,
      height: rows.length,
      data: rgba(rows),
    });
  } finally {
    composite.release();
  }
}

function nominalAssetBytes(registry: AssetRegistry, assets: readonly AssetId[]) {
  return [...new Set(assets)].reduce((bytes, id) => bytes + (registry.getRecord(id)?.byteSize ?? 0), 0);
}

// PEWORK-1351: the proposed three-row display limit is a reference projection only.
// These cases exercise existing replay, composition, branch and lease primitives, not a mounted snapshot feature.
describe('History States reference: display rows, durable replay and asset ownership', () => {
  let registry: AssetRegistry;

  beforeEach(() => {
    registry = new AssetRegistry();
    stubPixelOffscreenCanvas();
    vi.stubGlobal('createImageBitmap', undefined);
  });

  afterEach(() => {
    registry.shutdown();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('can show three recent rows without deleting the prefix needed to restore their pixels and metadata', async () => {
    const { tip, second, a, b, c } = fixture(registry);

    // Proposed display projection, not the native counting rule or a new history writer.
    const visibleRows = tip.history.slice(-3);
    expect(visibleRows.map(({ id }) => id)).toEqual(['3-crop', '4-remove-B', '5-add-C']);
    expect(tip.history).toHaveLength(5);

    expect(replayDurableDocument(tip)).toMatchObject({
      frame: cropFrame,
      activeLayerId: 'C',
      selections: selection,
    });
    expect(Object.keys(replayDurableDocument(tip).layers)).toEqual(['A', 'C']);
    await expectPixels(registry, tip, ['YBG', 'CMM']);

    const oldestVisible = setDurableCursor(tip, 2);
    expect(oldestVisible.history).toBe(tip.history);
    expect(replayDurableDocument(oldestVisible)).toMatchObject({
      frame: cropFrame,
      activeLayerId: 'B',
      selections: selection,
    });
    expect(Object.keys(replayDurableDocument(oldestVisible).layers)).toEqual(['A', 'B']);
    await expectPixels(registry, oldestVisible, ['KYG', 'CMM']);

    const undoOne = setDurableCursor(tip, 3);
    await expectPixels(registry, undoOne, ['YGG', 'CMM']);
    await expectPixels(registry, setDurableCursor(undoOne, 4), ['YBG', 'CMM']);

    // The full-document fixture at edit 2 is older than the display window.
    expect(replayDurableDocument(second)).toMatchObject({
      frame: openFrame,
      activeLayerId: 'B',
      selections: selection,
    });
    expect(Object.keys(replayDurableDocument(second).layers)).toEqual(['A', 'B']);
    await expectPixels(registry, second, selectedRows);
    expect([...collectDurableAssetIds(oldestVisible)]).toEqual([a.id, b.id, c.id]);

    const restored = setDurableCursor(tip, second.cursor);
    expect(replayDurableDocument(restored).selections).toEqual(selection);
    await expectPixels(registry, restored, selectedRows);
    const afterRestore = append(restored, 'branch-after-2', {
      kind: 'set-layer-properties',
      layerId: 'B',
      patch: { visible: false },
    });
    expect(afterRestore.history.map(({ id }) => id)).toEqual(['1-add-B', '2-select', 'branch-after-2']);
    expect(replayDurableDocument(afterRestore).layers.B?.snapshot.visible).toBe(false);
    expect(replayDurableDocument(afterRestore).selections).toEqual(selection);
    await expectPixels(registry, afterRestore, baseRows);
    await expectPixels(registry, second, selectedRows);
  });

  it('demonstrates the concrete failure if the display limit is implemented by slicing the replay log', async () => {
    const { tip, a, c } = fixture(registry);
    // Negative control only: keeping the old baseline but throwing away the first two edits.
    const truncated = freezeDurableDocument({ ...tip, history: tip.history.slice(-3), cursor: 0 });
    const replay = replayDurableDocument(truncated);
    expect(replay.frame).toEqual(cropFrame);
    expect(Object.keys(replay.layers)).toEqual(['A']);
    expect(replay.selections).toEqual(emptySelection);
    await expectPixels(registry, truncated, ['YGG', 'CMM']);
    expect([...collectDurableAssetIds(truncated)]).toEqual([a.id, c.id]);
    // The safe original cursor still contains the lost layer/selection.
    await expectPixels(registry, setDurableCursor(tip, 2), ['KYG', 'CMM']);
  });

  it('retains shared sources once and a named-source lease across a branch that discards its edit', async () => {
    const { tip, second, a, b, c } = fixture(registry);
    const snapshotIds = [...collectDurableAssetIds(second)];
    expect(snapshotIds).toEqual([a.id, b.id]);
    const leases = await Promise.all(snapshotIds.map((id) => registry.resolve(id)));

    try {
      expect(nominalAssetBytes(registry, [...collectDurableAssetIds(tip), ...snapshotIds])).toBe(68);
      expect(registry.censusHoldings().assets).toHaveLength(3);

      // Simulate ordinary navigation to the opening state and a new edit. The snapshot
      // itself is an immutable fixture, not a mounted command or a new history authority.
      const branch = append(setDurableCursor(tip, -1), 'new-branch', {
        kind: 'set-layer-properties',
        layerId: 'A',
        patch: { name: 'renamed A' },
      });
      expect(branch.history.map(({ id }) => id)).toEqual(['new-branch']);
      expect(branch.branchRevision).toBe(tip.branchRevision + 1);
      expect([...collectDurableAssetIds(branch)]).toEqual([a.id]);
      registry.reconcileDocumentAssets(docId, collectDurableAssetIds(branch));

      expect(c.close).toHaveBeenCalledTimes(1);
      expect(b.close).not.toHaveBeenCalled();
      expect(a.close).not.toHaveBeenCalled();
      expect(registry.censusHoldings().assets).toHaveLength(2);
      expect(nominalAssetBytes(registry, [a.id, b.id, c.id])).toBe(64);
      await expectPixels(registry, branch, baseRows);
      await expectPixels(registry, second, selectedRows);
      expect(replayDurableDocument(second).layers.A?.snapshot.name).toBe('A');
      expect(replayDurableDocument(branch).layers.A?.snapshot.name).toBe('renamed A');
    } finally {
      leases.forEach((lease) => lease.release());
    }
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(registry.getRecord(b.id)).toBeUndefined();
    expect(registry.censusHoldings().assets).toHaveLength(1);
    expect(registry.getRecord(a.id)?.byteSize).toBe(48);
    expect(a.close).not.toHaveBeenCalled();
    registry.disposeDocument(docId);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(registry.censusHoldings().assets).toHaveLength(0);
  });
});
