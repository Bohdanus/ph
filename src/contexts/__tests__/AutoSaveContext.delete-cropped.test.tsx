/**
 * Crop with Delete Cropped Pixels, then autosave, then restore: the trimmed pixels stay gone.
 *
 * What is real: `StoreProvider`, `useLayers` (the crop), `AutoSaveProvider`, `savePsd` and `loadPsd` (the layered
 * PSD writer and reader), `autosave-storage.ts` and the pixel fixtures. The IndexedDB is an in-memory double
 * installed before the storage module loads, so the storage code runs unchanged.
 *
 * What is replaced: the app's `setImageFromUpload` (it takes the decoded document into the app shell, which this
 * test does not mount). The test rebuilds the store from the decoded layers itself, through the same
 * `createLayerFromBitmap` path a fresh document uses. The recovery prompt, unsaved-changes and the tool are stubbed.
 *
 * NOT COVERED: a real browser IndexedDB transaction, a page reload and the app shell's own import flow.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { Pos } from '../general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { LOCK_LAYER_ACTION } from '../../util/constants.ts';

/** An in-memory IndexedDB with only the calls autosave-storage makes. Requests complete as microtasks. */
const idb = vi.hoisted(() => {
  const rows = new Map<string, unknown>();
  const clone = <T,>(value: T): T => (value === undefined ? value : structuredClone(value));
  const request = (run: () => unknown) => {
    const req: { result?: unknown; error: null; onsuccess?: () => void; onerror?: () => void } = { error: null };
    queueMicrotask(() => {
      req.result = run();
      req.onsuccess?.();
    });
    return req;
  };
  const database = {
    createObjectStore: () => ({}),
    transaction: () => {
      const tx: { error: null; oncomplete?: () => void; onerror?: () => void; onabort?: () => void } = { error: null };
      const store = {
        put: (value: { key: string }) => request(() => rows.set(value.key, clone(value))),
        get: (key: string) => request(() => clone(rows.get(key))),
        delete: (key: string) => request(() => rows.delete(key)),
        count: (key: string) => request(() => (rows.has(key) ? 1 : 0)),
      };
      // Every request is queued before this, so the transaction completes after its requests.
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return Object.assign(tx, { objectStore: () => store });
    },
  };
  const factory = {
    open: () => {
      const open: { result?: unknown; error: null; onupgradeneeded?: () => void; onsuccess?: () => void } = {
        error: null,
      };
      queueMicrotask(() => {
        open.result = database;
        open.onupgradeneeded?.();
        open.onsuccess?.();
      });
      return open;
    },
  };
  return { rows, factory };
});

vi.hoisted(() => {
  (globalThis as { indexedDB?: unknown }).indexedDB = idb.factory;
});

vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'reposition' },
    getToolArgsForCommit: () => ({ toolName: 'reposition' }),
  }),
}));
vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({
    confirmDiscard: vi.fn().mockResolvedValue(true),
    isDocumentDirty: () => false,
    requestReplacement: vi.fn().mockResolvedValue({ isCurrent: () => true, renew: async () => true }),
  }),
}));
vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({ default: () => null }));

/** What the app shell would have received from the recovered copy: set by the stub, applied by the test. */
const restored = vi.hoisted(() => ({
  document: null as null | { size: { width: number; height: number }; layers: LayersRecord },
}));
vi.mock('../../hooks/useApp.ts', () => ({
  documentImportRevision: () => 0,
  useApp: () => ({
    setImageFromUpload: vi.fn(
      async (
        data: { document: { size: { width: number; height: number }; layers: LayersRecord } },
        options: { onPublished?: (published: { documentId: string }) => void }
      ) => {
        restored.document = data.document;
        options.onPublished?.({ documentId: 'restored' });
        return true;
      }
    ),
  }),
}));

/** Crop with Delete Cropped Pixels on, through the real store: one entry trims every raster layer, or nothing changes. */
const DOC = { width: 8, height: 6 };
const RECT = { x1: 2, y1: 1, x2: 7, y2: 5 };
const FRAME = { x: 2, y: 1, width: 5, height: 4 };

/** Binary alpha: a PSD stores colour un-premultiplied, so a partly transparent pixel does not survive the round trip exactly. */
function pattern(width: number, height: number, seed: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([(seed + index) % 256, 255 - (index % 256), (index * 3) % 256, index % 3 === 0 ? 0 : 255], index * 4);
  }
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
}

const PLACED: readonly [string, Pos, { width: number; height: number }?][] = [
  ['offset', { x: -3, y: 2, width: 7, height: 4 }],
  ['locked', { x: 0, y: 0, width: 4, height: 3 }],
  ['inside', { x: 3, y: 2, width: 2, height: 2 }],
  ['outside', { x: 20, y: 20, width: 3, height: 3 }],
];

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

/** The mounted store and autosave provider, read from inside the tree. */
type Api = ReturnType<typeof useHarness> & { autosave: ReturnType<typeof useAutoSave> };

/** Mounts the store and the provider; `build` lays out the test document, a fresh mount starts empty like a reload. */
async function mount({ build = true }: { build?: boolean } = {}) {
  let api!: Api;
  function Probe() {
    const harness = useHarness();
    const autosave = useAutoSave();
    useLayoutEffect(() => {
      api = { ...harness, autosave };
    });
    return null;
  }
  render(
    <StoreProvider>
      <AutoSaveProvider>
        <Probe />
      </AutoSaveProvider>
    </StoreProvider>
  );
  await act(async () => {
    api.store.canvasRef.current = document.createElement('canvas');
    api.store.toolOverlayRef.current = document.createElement('canvas');
    api.store.previewLayers.current = {};
  });
  // The startup read of the recovery slot settles before recovery is offered.
  await waitFor(() => expect(api.autosave.isCheckingAutosave).toBe(false));
  if (!build) return { get: () => api };
  await act(async () => {
    await api.layers.createLayerFromBitmap(
      { bitmap: pattern(DOC.width, DOC.height, 1), name: 'Background', size: { ...DOC }, isBedrock: true },
      true
    );
  });
  for (const [index, [name, pos, size = pos]] of PLACED.entries()) {
    await act(async () => {
      await api.layers.createLayerFromBitmap({
        bitmap: pattern(size.width, size.height, 20 * (index + 1)),
        name,
        pos: { ...pos },
        isBedrock: false,
      });
    });
  }
  await act(async () => {
    api.layers.updateLayer(named(api, 'locked').id, { locked: true }, LOCK_LAYER_ACTION);
  });
  return { get: () => api };
}

const named = (api: Api, name: string): Layer =>
  Object.values(api.store.layers).find((layer) => layer.name.startsWith(`${name} `))!;

const rasterOf = (layer: Layer) => readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;

/** A canvas stores no colour for a fully transparent pixel; the fixture does, so it is dropped before comparing. */
function painted(data: ArrayLike<number>): number[] {
  return Array.from(data, (value, index) => (data[index - (index % 4) + 3] === 0 ? 0 : value));
}

/**
 * The raster a layer must hold after a trim to `frame`, worked out per pixel: a raster pixel stays exactly when the
 * document area it covers touches the frame. Independent of the code under test.
 */
function trimmed(layer: Layer, frame: Pos): number[] {
  const { width, height, ...pixels } = rasterOf(layer);
  const data = painted(pixels.data);
  const sx = width / layer.pos.width;
  const sy = height / layer.pos.height;
  const out = new Array<number>(data.length).fill(0);
  for (let j = 0; j < height; j += 1) {
    for (let i = 0; i < width; i += 1) {
      const inX = layer.pos.x + (i + 1) / sx > frame.x && layer.pos.x + i / sx < frame.x + frame.width;
      const inY = layer.pos.y + (j + 1) / sy > frame.y && layer.pos.y + j / sy < frame.y + frame.height;
      const at = (j * width + i) * 4;
      if (inX && inY) for (let channel = 0; channel < 4; channel += 1) out[at + channel] = data[at + channel]!;
    }
  }
  return [width, height, ...out];
}

async function crop(
  api: () => Api,
  rect = RECT,
  { deleteCropped = true, angle = 0 }: { deleteCropped?: boolean; angle?: number } = {}
) {
  let applied = false;
  await act(async () => {
    applied = deleteCropped
      ? api().layers.applyDocumentCrop(rect, angle, { deleteCropped: true, onRefused: () => {} })
      : api().layers.applyDocumentCrop(rect, angle);
  });
  return applied;
}

beforeEach(() => {
  idb.rows.clear();
  restored.document = null;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('autosave of a layer trimmed by Delete Cropped Pixels', () => {
  it('restores the trimmed pixels, and the area outside the old crop is transparent once the canvas is expanded', async () => {
    let handle = await mount();
    const api = () => handle.get();

    // The pre-crop layers, and the raster each must keep after a trim. Worked out before the crop: the trim writes into
    // the same pixels, so a snapshot taken after it would describe the trimmed raster, not the old one.
    const original = new Map<string, Layer>(
      Object.values(api().store.layers).map((layer): [string, Layer] => [layer.name.replace(/ \d+$/, ''), { ...layer }])
    );
    const expected = new Map([...original].map(([name, layer]) => [name, trimmed(layer, FRAME)]));

    expect(await crop(api)).toBe(true);
    expect(api().store.documentFrame).toEqual(FRAME);
    act(() => api().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true } as never));

    // Autosave captures the cropped document through the real provider, PSD writer and storage.
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_600);
      });
    });
    expect(idb.rows.size).toBe(1);

    // A reload: the slot is read at startup, and recovery is offered for the stored copy.
    cleanup();
    handle = await mount({ build: false });
    await waitFor(() => expect(api().autosave.autosaveMetadata).not.toBeNull());
    // Recovery decodes the stored copy with the real PSD reader; the shell stub captures what it would receive.
    await act(async () => {
      await api().autosave.recoverFromAutosave();
    });
    expect(restored.document).not.toBeNull();
    const { size, layers: decoded } = restored.document!;
    expect(size).toEqual({ width: FRAME.width, height: FRAME.height });

    const byName = new Map<string, Layer>(
      Object.values(decoded).map((layer): [string, Layer] => [layer.name.replace(/ \d+$/, ''), layer])
    );
    expect([...byName.keys()].sort()).toEqual([...original.keys()].sort());

    // Coordinates of the recovered canvas: the old crop is the whole of it, and an expansion back over the old document
    // reveals every raster pixel the file holds. Each one whose document area misses the old crop must be clear.
    const kept = { x: 0, y: 0, width: FRAME.width, height: FRAME.height };
    for (const [name, before] of original) {
      const after = byName.get(name)!;
      const pixels = readPixelSource(after.bitmap)!;
      const sx = pixels.width / after.pos.width;
      const sy = pixels.height / after.pos.height;
      expect(after.pos, name).toEqual({
        x: before.pos.x - FRAME.x,
        y: before.pos.y - FRAME.y,
        width: before.pos.width,
        height: before.pos.height,
      });
      for (let j = 0; j < pixels.height; j += 1) {
        for (let i = 0; i < pixels.width; i += 1) {
          const overlaps =
            after.pos.x + (i + 1) / sx > kept.x &&
            after.pos.x + i / sx < kept.x + kept.width &&
            after.pos.y + (j + 1) / sy > kept.y &&
            after.pos.y + j / sy < kept.y + kept.height;
          if (!overlaps) expect(pixels.data[(j * pixels.width + i) * 4 + 3], `${name} outside the old crop`).toBe(0);
        }
      }
      // The kept pixels are the trimmed ones, not the old ones.
      expect([pixels.width, pixels.height, ...painted(pixels.data)], name).toEqual(expected.get(name));
    }
  });
});
