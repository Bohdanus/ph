import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeRasterSelectionMask, isRasterSelectionPixelSelectedAt } from '../../util/selection-mask.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import type { Selection } from '../general-types.ts';
import {
  bytesOf,
  installCanvasGlobals,
  mount,
  redo,
  releaseAll,
  run,
  shownRaster,
  topLayer,
  undo,
} from './pixel-history.harness.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

beforeEach(installCanvasGlobals);
afterEach(() => {
  releaseAll();
  vi.unstubAllGlobals();
});

describe('selection command baseline for Reselect and Inverse', () => {
  it('Deselect records one reversible change without losing the prior mask, origin, or image pixels', async () => {
    const hook = mount('selection-command-mask');
    const strip = Uint8Array.of(0, 1, 0, 1);
    const rasterMask = encodeRasterSelectionMask(strip, 4, 1, { x: 0, y: 0, width: 4, height: 1 })!;
    const selection: Selection = {
      id: 'strip',
      points: [],
      rasterMask,
      isActive: true,
      pos: { x: 11, y: 9, width: 4, height: 1 },
      lifecycle: 'committed',
      geometry: 'polygon',
      sourceTool: 'magic-wand',
    };
    const pixelsBefore = bytesOf(shownRaster(topLayer(hook))).slice();
    const store = () => hook.result.current.store;
    await run(() => hook.result.current.selection.commitSelection(selection, 'replace'));
    const selectedCursor = store().historyIndex;

    const clear = hook.result.current.selection.clearSelections;
    await run(() => {
      clear();
      clear();
    });
    expect(store().historyIndex).toBe(selectedCursor + 1);
    expect(store().history).toHaveLength(selectedCursor + 2);
    expect(store().selections).toEqual([]);
    expect(store().activeSelectionId).toBeNull();

    const durable = store().durableDocument!;
    expect(replayDurableDocument(durable).selections.selections).toEqual([]);
    expect(replayDurableDocument(durable, durable.cursor - 1).selections.selections).toEqual([selection]);

    await undo(hook);
    expect(store().activeSelectionId).toBe(selection.id);
    expect(store().selections).toEqual([selection]);
    const restored = store().selections[0]!.rasterMask!;
    expect(Array.from(strip, (_, x) => Number(isRasterSelectionPixelSelectedAt(restored, x, 0)))).toEqual([...strip]);
    expect(bytesOf(shownRaster(topLayer(hook)))).toEqual(pixelsBefore);

    await redo(hook);
    expect(store().historyIndex).toBe(selectedCursor + 1);
    expect(store().selections).toEqual([]);
    expect(bytesOf(shownRaster(topLayer(hook)))).toEqual(pixelsBefore);
  });

  it('distinguishes no active selection from Select All and keeps repeated commands idempotent', async () => {
    const hook = mount('selection-command-all');
    const store = () => hook.result.current.store;
    const before = store();
    const { selectAll, clearSelections } = hook.result.current.selection;

    await run(clearSelections);
    expect(store().history).toBe(before.history);
    expect(store().hasUnsavedChanges).toBe(before.hasUnsavedChanges);

    await run(() => {
      selectAll();
      selectAll();
    });
    expect(store().historyIndex).toBe(before.historyIndex + 1);
    expect(store().history).toHaveLength(before.history.length + 1);
    expect(store().selections).toHaveLength(1);
    expect(store().activeSelectionId).toBe(store().selections[0]!.id);
    expect(store().selections[0]!.pos).toEqual({ x: 0, y: 0, width: 60, height: 60 });
  });
});
