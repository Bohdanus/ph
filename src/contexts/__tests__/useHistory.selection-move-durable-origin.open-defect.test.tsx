/**
 * OPEN DEFECT (PEWORK-1308 / PEWORK-1450, found in review; low severity): the durable materialization of a layer that
 * grew by a selected-pixel move and was moved as a whole afterwards does not land where the live layer is.
 *
 * Timeline: a 4 x 3 layer at (5, 2); a selected-pixel move of its left column two pixels left (the layer grows to
 * the left by two); then a whole-layer move to (10, 20). The live document (and the legacy replay) puts the layer at
 * (10, 20). The durable materialization starts from the FINAL position, which the later whole-layer move has already
 * set, and then grows left again, so it puts the layer at (8, 20). Pixels and raster size agree; only the position is
 * off, by the grown amount on the sides the layer grew to the left and up.
 *
 * Impact today is small: layers with raster operations are not yet used for durable painting or Save/export (the
 * parity gate `durableLayerPresentationMismatch` keeps the legacy path), so only "Sample All Layers" document
 * composites read the materialized position. It will matter as soon as that gate opens for raster operations.
 *
 * `it.fails` marks the defect as known: the test PASSES while the defect exists and FAILS when it is fixed, which is
 * the moment to turn it into a plain `it` and rename this file. The control next to it passes today.
 * Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { AssetRegistry, getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import type { BitmapSource, Selection } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { materializeLayer } from '../materialization.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';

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
  transferToImageBitmap() {
    return { width: this.width, height: this.height, pixels: this.data.slice(), close() {} };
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
        const sd = source.data ?? (source as unknown as { pixels: Uint8ClampedArray }).pixels;
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            // Opaque-or-clear model: a clear source pixel leaves the destination alone (source-over).
            if (sd[from + 3] === 0) continue;
            canvas.data.set(sd.subarray(from, from + 4), (ty * canvas.width + tx) * 4);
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
  const carrier = source as { data?: Uint8ClampedArray; pixels?: Uint8ClampedArray };
  const bytes = carrier.data ?? carrier.pixels;
  if (!bytes) throw new Error('Expected a pixel-bearing source');
  return Array.from(bytes);
};

const DOC = { width: 40, height: 40 };
const frame = documentFrameFromSize(DOC);

// ---------------------------------------------------------------- store harness
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

type Model = { x: number; y: number; w: number; h: number; px: number[]; outline: { x: number; y: number } | null };

function mount(documentId: string, base: Model) {
  const source = new SoftCanvas(base.w, base.h);
  source.data.set(base.px);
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
    pos: { x: base.x, y: base.y, width: base.w, height: base.h },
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
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  return hook;
}
type Hook = ReturnType<typeof mount>;

const readState = (hook: Hook) => {
  const layer = hook.result.current.store.layers.raster!;
  const raster = (layer.tmpCanvas ?? layer.bitmap)!;
  const sel = hook.result.current.store.selections.find((s) => s.id === 's');
  return {
    x: layer.pos.x,
    y: layer.pos.y,
    lw: layer.pos.width,
    lh: layer.pos.height,
    w: raster.width,
    h: raster.height,
    px: bytesOf(raster),
    outline: sel ? { x: sel.pos.x, y: sel.pos.y } : null,
  };
};

async function durableState(hook: Hook, documentId: string) {
  const store = hook.result.current.store;
  const registry = new AssetRegistry();
  try {
    const converted = legacyHistoryToDurable(store.history.slice(0, store.historyIndex + 1), { registry, documentId });
    const doc = converted.document;
    const replay = replayDurableDocument(doc);
    const layer = replay.layers.raster;
    if (!layer) return { error: 'no layer' } as const;
    const m = await materializeLayer(layer, {
      documentId,
      baselineAssetGeneration: registry.getDocumentGeneration(documentId),
      operationSetRevision: 0,
      assetRegistry: registry,
    });
    const out = {
      x: m.bounds.x,
      y: m.bounds.y,
      w: m.bitmap.width,
      h: m.bitmap.height,
      lw: m.bounds.width,
      lh: m.bounds.height,
      px: bytesOf(m.bitmap),
      diag: converted.diagnostics.length,
    };
    m.lease.release();
    registry.shutdown();
    return out;
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) } as const;
  }
}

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

const SOURCE = Array.from({ length: 12 }, (_, i) => [10 + i, 20, 30, 255]).flat();

async function buildTimeline(withLaterMove: boolean) {
  const documentId = `open-defect-${withLaterMove ? 'later-move' : 'control'}`;
  const hook = mount(documentId, { x: 5, y: 2, w: 4, h: 3, px: SOURCE, outline: null });
  try {
    const committed = createCommittedRectangleSelection({
      id: 's',
      rect: { x1: 5, y1: 2, x2: 6, y2: 5 },
      imageSize: DOC,
    });
    act(() =>
      hook.result.current.selection.commitSelection(
        { ...committed!, metadata: { featherRadius: 0 } } as Selection,
        'create'
      )
    );
    const sel = hook.result.current.store.selections.find((s) => s.id === 's')!;
    const live = readState(hook);
    await act(async () => {
      expect(
        await hook.result.current.layers.updateLayerByTool({
          id: 'raster',
          toolArgs: {
            toolName: 'reposition',
            selectionMove: {
              selectionId: 's',
              selection: getSelectionProcessorSnapshot(sel, { x: live.x, y: live.y }),
              delta: { x: -2, y: 0 },
              layerBounds: { x: live.x, y: live.y, width: live.lw, height: live.lh },
              outlineOrigin: { x: sel.pos.x - 2, y: sel.pos.y },
            },
          } as unknown as ToolArgs,
        })
      ).toBe(true);
    });
    if (withLaterMove) {
      await act(async () => {
        expect(
          await hook.result.current.layers.updateLayerByTool({
            id: 'raster',
            toolArgs: { toolName: 'reposition', move: { x: 10, y: 20 } } as unknown as ToolArgs,
          })
        ).toBe(true);
      });
    }
    return { live: readState(hook), durable: await durableState(hook, documentId) };
  } finally {
    hook.unmount();
    getAssetRegistry().disposeDocument(documentId);
  }
}

describe('a grown selected-pixel move, then a whole-layer move: live layer against durable materialization', () => {
  it('control: with no later move the live layer and the durable materialization agree on position, size and pixels', async () => {
    const { live, durable } = await buildTimeline(false);
    if ('error' in durable) throw new Error(durable.error);
    expect([live.x, live.y, live.w, live.h]).toEqual([3, 2, 6, 3]);
    expect([durable.x, durable.y, durable.w, durable.h]).toEqual([3, 2, 6, 3]);
    expect(durable.px).toEqual(live.px);
  });

  it('the pixels and size agree after the later move, which is the part that works today', async () => {
    const { live, durable } = await buildTimeline(true);
    if ('error' in durable) throw new Error(durable.error);
    expect([live.x, live.y, live.w, live.h]).toEqual([10, 20, 6, 3]);
    expect([durable.w, durable.h]).toEqual([6, 3]);
    expect(durable.px).toEqual(live.px);
  });

  it.fails('puts the durable layer where the live layer is, at the position the whole-layer move named', async () => {
    const { live, durable } = await buildTimeline(true);
    if ('error' in durable) throw new Error(durable.error);
    expect([durable.x, durable.y]).toEqual([live.x, live.y]);
  });
});
