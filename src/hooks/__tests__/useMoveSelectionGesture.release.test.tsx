/**
 * Before a Move of selected pixels is recorded, the hook stages the layer and cuts the selection only to learn whether
 * there is anything to move. Nothing made for that look is kept; the layer's own raster is borrowed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { useMoveSelectionNudge } from '../useMoveSelectionGesture.ts';

const world = vi.hoisted(() => ({ store: {} as Record<string, unknown>, write: vi.fn(async () => true) }));
// The mask itself is drawn with a path, which the test canvases do not rasterize: the whole selection is covered here.
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  createSelectionRegionMask: () => ({
    bounds: { x: 2, y: 2, width: 4, height: 3 },
    alpha: new Uint8Array(12).fill(255),
  }),
}));
vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [world.store, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: world.write }) }));

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
  installPixelCanvasElement();
  world.write.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A layer whose raster is twice as dense as its frame, so a look at it has to stage copies. */
function openStore(painted: boolean) {
  const raster = new TrackedCanvas(24, 16);
  if (painted) {
    const context = raster.getContext()!;
    context.fillStyle = '#c00000';
    context.fillRect(0, 0, 24, 16);
  }
  const layer = {
    id: 'layer',
    name: 'Layer',
    isBedrock: false,
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: 'source-over',
    order: 1,
    bitmap: null,
    tmpCanvas: raster,
    pos: { x: 0, y: 0, width: 12, height: 8 },
    presentationBounds: null,
    operations: [],
  };
  const selection = createCommittedRectangleSelection({
    id: 'selection',
    rect: { x1: 2, y1: 2, x2: 6, y2: 5 },
    imageSize: { width: 40, height: 30 },
  })!;
  const store = {
    activeLayerId: 'layer',
    layers: { layer },
    documentId: 'document',
    documentRevision: 0,
    toolName: 'reposition',
    branchRevision: 0,
    historyIndex: 0,
    selections: [selection],
    activeSelectionId: 'selection',
    previewLayers: { current: {} },
    getCurrentState: () => store,
  };
  world.store = store;
  return { raster, store };
}

const nudge = async () => {
  const { result } = renderHook(useMoveSelectionNudge);
  const mark = made.length;
  await act(async () => result.current({ x: 1, y: 0 }));
  return made.slice(mark);
};

describe('the look for pixels before a selected area is moved', () => {
  it('keeps a nudge on the same resolved selection when the explicit ID goes stale', async () => {
    const { store } = openStore(true);
    store.selections[0]!.isActive = true;
    store.getCurrentState = () => ({ ...store, activeSelectionId: 'stale' });
    await nudge();
    expect(world.write).toHaveBeenCalledOnce();
  });

  it.each(['layer', 'selection', 'document', 'same-ID replacement', 'branch', 'tool', 'locked layer'])(
    'does no pixel work when the live %s changes before the next render',
    async (change) => {
      const { store } = openStore(true);
      const other = { ...store.selections[0]!, id: 'other', isActive: false };
      store.selections.push(other);
      const current = { ...store };
      store.getCurrentState = () => current;
      if (change === 'layer') current.activeLayerId = 'other';
      if (change === 'selection') current.activeSelectionId = other.id;
      if (change === 'document') current.documentId = 'other';
      if (change === 'same-ID replacement') current.documentRevision++;
      if (change === 'branch') current.branchRevision++;
      if (change === 'tool') current.toolName = 'brush';
      if (change === 'locked layer') current.layers = { layer: { ...store.layers.layer, locked: true } };
      expect(await nudge()).toHaveLength(0);
      expect(world.write).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['there are pixels and the move is recorded', true, 1],
    ['the selected area is empty', false, 0],
  ])('keeps nothing it made when %s', async (_name, painted, writes) => {
    const { raster } = openStore(painted);

    const looked = await nudge();

    expect(world.write).toHaveBeenCalledTimes(writes);
    expect(looked.length).toBeGreaterThan(0);
    expect(looked.filter((canvas) => !canvas.released)).toHaveLength(0);
    expect([raster.width, raster.height]).toEqual([24, 16]);
  });
});
