// A selected-pixel move records where the layer sat when it was made. Replaying it after an earlier
// entry that moved the layer was switched off must grow the layer from where the layer is in THAT replay
// (PEWORK-1450), exactly as it does in an unchanged timeline.
// Drives the real store and the real History: commit live, then toggle the earlier entry off and on.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const canvas = { data: this.data, width: this.width, height: this.height };
    return {
      save() {},
      restore() {},
      translate() {},
      transform() {},
      setTransform() {},
      fillStyle: '',
      filter: '',
      imageSmoothingEnabled: false,
      fillRect() {
        canvas.data.fill(255);
      },
      drawImage(source: SoftCanvas, x: number, y: number, width = source.width, height = source.height) {
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            canvas.data.set(source.data.subarray(from, from + 4), (ty * canvas.width + tx) * 4);
          }
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData(x: number, y: number, width: number, height: number) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
const asBitmap = (canvas: SoftCanvas) => canvas as unknown as BitmapSource;
const bytesOf = (source: unknown) => {
  const carrier = source as {
    data?: Uint8ClampedArray;
    pixels?: Uint8ClampedArray;
  };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return Array.from(bytes);
};

const size = { width: 4, height: 3 };
const frame = documentFrameFromSize({ width: 40, height: 40 });
// Different x and y everywhere, so a swapped axis cannot pass.
const origin = { x: 5, y: 2, ...size };

// Every pixel distinct so a displaced layer or a displaced pixel shows in the bytes.
function rasterFixture() {
  const canvas = new SoftCanvas(size.width, size.height);
  for (let i = 0; i < size.width * size.height; i++) canvas.data.set([10 + i, 3, 4, 255], i * 4);
  return canvas;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

function mount(documentId: string, layerPos = origin) {
  const source = rasterFixture();
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: asBitmap(source),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: layerPos,
    presentationBounds: null,
    operations: [],
  };
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size: { width: 40, height: 40 }, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          totalSize: { width: 40, height: 40 },
          documentFrame: frame,
          activeLayerId: 'raster',
          hasImage: true,
        },
      },
    });
  });
  return { ...hook, source, original: Array.from(source.data) };
}

const current = (hook: ReturnType<typeof mount>) => {
  const layer = hook.result.current.store.layers.raster!;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  return { pos: { ...layer.pos }, dims: [raster.width, raster.height], pixels: bytesOf(raster) };
};

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', SoftCanvas);
  vi.stubGlobal('createImageBitmap', async (source: SoftCanvas) => ({
    width: source.width,
    height: source.height,
    pixels: source.data.slice(),
    close() {},
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The pixel at local (0, 0) leaves the layer two columns to the left: the layer grows by two on the left. */
const selectionMove = (layerBounds: typeof origin, outlineX: number) => ({
  toolName: 'reposition' as const,
  selectionMove: {
    selectionId: 's',
    selection: {
      points: [],
      rasterMask: {
        ...encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!,
        x: 0,
        y: 0,
      },
      featherRadius: 0,
      antiAlias: false,
    },
    delta: { x: -2, y: 0 },
    layerBounds,
    outlineOrigin: { x: outlineX, y: layerBounds.y },
  },
});

/** The grown layer: two transparent columns on the left, the old layer to their right, the pixel moved to column 0. */
function grownPixels(original: number[]) {
  const out = new Array<number>(6 * 3 * 4).fill(0);
  for (let y = 0; y < 3; y++)
    for (let x = 0; x < 4; x++) {
      if (x === 0 && y === 0) continue;
      out.splice((y * 6 + x + 2) * 4, 4, ...original.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
    }
  out.splice(0, 4, ...original.slice(0, 4));
  return out;
}

async function commitMoveThenSelectionMove(hook: ReturnType<typeof mount>) {
  act(() =>
    hook.result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { selections: [{ id: 's', isActive: true, points: [], pos: { x: 10, y: 20, width: 1, height: 1 } }] },
    })
  );
  await act(async () => {
    expect(
      await hook.result.current.layers.updateLayerByTool({
        id: 'raster',
        toolArgs: { toolName: 'reposition', move: { x: 10, y: 20 } } as unknown as ToolArgs,
      })
    ).toBe(true);
  });
  expect(current(hook).pos).toEqual({ x: 10, y: 20, ...size });
  await act(async () => {
    expect(
      await hook.result.current.layers.updateLayerByTool({
        id: 'raster',
        toolArgs: selectionMove({ x: 10, y: 20, ...size }, 8) as unknown as ToolArgs,
      })
    ).toBe(true);
  });
}

describe('a selected-pixel move replayed after an earlier layer move was switched off (PEWORK-1450)', () => {
  it('grows the layer from where the layer is in each replay, and the pixels are the same either way', async () => {
    const id = 'selection-move-replay-origin';
    const hook = mount(id);
    try {
      await commitMoveThenSelectionMove(hook);
      const moveEntry = hook.result.current.store.history.find((entry) => entry.actionName !== OPEN_DOCUMENT_ACTION)!;
      const live = current(hook);
      // Live: the layer sat at (10, 20) and grew two columns to its left.
      expect(live.pos).toEqual({ x: 8, y: 20, width: 6, height: 3 });
      expect(live.pixels).toEqual(grownPixels(hook.original));

      await act(async () => {
        await hook.result.current.history.toggleDisabled(moveEntry.id);
      });
      // Without the layer move the layer sits at (5, 2): the growth is relative to THAT, not to (10, 20).
      const withoutMove = current(hook);
      expect(withoutMove.pos).toEqual({ x: 3, y: 2, width: 6, height: 3 });
      expect(withoutMove.pixels).toEqual(live.pixels);

      await act(async () => {
        await hook.result.current.history.toggleDisabled(moveEntry.id);
      });
      expect(current(hook)).toEqual(live);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('replays an unchanged timeline to exactly the position the live edit published', async () => {
    const id = 'selection-move-replay-unchanged';
    const hook = mount(id);
    try {
      await commitMoveThenSelectionMove(hook);
      const live = current(hook);
      await act(async () => {
        await hook.result.current.history.undo();
      });
      expect(current(hook).pos).toEqual({ x: 10, y: 20, ...size });
      await act(async () => {
        await hook.result.current.history.redo();
      });
      expect(current(hook)).toEqual(live);
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('grows a live commit from where the layer sits, whatever position the record names', async () => {
    const id = 'selection-move-live-origin';
    const hook = mount(id);
    try {
      act(() =>
        hook.result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: { selections: [{ id: 's', isActive: true, points: [], pos: { x: 5, y: 2, width: 1, height: 1 } }] },
        })
      );
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            // The layer sits at (5, 2); the record names (10, 20).
            toolArgs: selectionMove({ x: 10, y: 20, ...size }, -2) as unknown as ToolArgs,
          })
        ).toBe(true);
      });
      expect(current(hook).pos).toEqual({ x: 3, y: 2, width: 6, height: 3 });
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });

  it('keeps the other axis where the replayed layer sits when the layer grows on one axis only', async () => {
    const id = 'selection-move-replay-one-axis';
    const hook = mount(id);
    try {
      act(() =>
        hook.result.current.dispatch({
          type: 'BATCH_UPDATES',
          payload: {
            selections: [{ id: 's', isActive: true, points: [], pos: { x: 10, y: 20, width: 1, height: 1 } }],
          },
        })
      );
      await act(async () => {
        await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: { toolName: 'reposition', move: { x: 10, y: 20 } } as unknown as ToolArgs,
        });
      });
      const growUp = selectionMove({ x: 10, y: 20, ...size }, 10);
      growUp.selectionMove.delta = { x: 0, y: -1 };
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: growUp as unknown as ToolArgs })
        ).toBe(true);
      });
      expect(current(hook).pos).toEqual({ x: 10, y: 19, width: 4, height: 4 });
      const moveEntry = hook.result.current.store.history.find((entry) => entry.actionName !== OPEN_DOCUMENT_ACTION)!;
      await act(async () => {
        await hook.result.current.history.toggleDisabled(moveEntry.id);
      });
      expect(current(hook).pos).toEqual({ x: 5, y: 1, width: 4, height: 4 });
    } finally {
      hook.unmount();
      getAssetRegistry().disposeDocument(id);
    }
  });
});

it('retains the fractional bounds of a layer after disabling a preceding resize (PEWORK-1721)', async () => {
  const id = 'selection-move-fractional-size';
  const base = { ...origin, width: 3.25, height: 2.5 };
  const resized = { ...origin, width: 3.75, height: 2.75 };
  const hook = mount(id, base);
  try {
    await act(async () => {
      expect(
        await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: { toolName: 'reposition', resize: resized } as ToolArgs,
        })
      ).toBe(true);
    });
    const resizeEntry = hook.result.current.store.history.find((entry) => entry.actionName !== OPEN_DOCUMENT_ACTION)!;
    const selection = createCommittedRectangleSelection({
      id: 's',
      rect: { x1: 5, y1: 2, x2: 6, y2: 3 },
      imageSize: { width: 40, height: 40 },
    })!;
    act(() => hook.result.current.selection.commitSelection(selection, 'create'));
    await act(async () => {
      expect(
        await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: selectionMove(resized, 3) as unknown as ToolArgs,
        })
      ).toBe(true);
    });
    const live = current(hook);
    expect(live.pos).toEqual({ x: 3, y: 2, width: 5.75, height: 2.75 });
    expect(live.pixels).toEqual(grownPixels(hook.original));

    await act(async () => {
      await hook.result.current.history.toggleDisabled(resizeEntry.id);
    });
    expect(current(hook)).toEqual({ ...live, pos: { x: 3, y: 2, width: 5.25, height: 2.5 } });
    expect(hook.result.current.store.selections.find(({ id: selectionId }) => selectionId === 's')?.pos.x).toBe(3);

    await act(async () => {
      await hook.result.current.history.toggleDisabled(resizeEntry.id);
    });
    expect(current(hook)).toEqual(live);
    await act(async () => {
      await hook.result.current.history.undo();
    });
    expect(current(hook).pos).toEqual(resized);
    await act(async () => {
      await hook.result.current.history.redo();
    });
    expect(current(hook)).toEqual(live);
  } finally {
    hook.unmount();
    getAssetRegistry().disposeDocument(id);
  }
});
