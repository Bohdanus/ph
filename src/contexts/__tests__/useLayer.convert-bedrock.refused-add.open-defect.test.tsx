/**
 * PEWORK-2428 witness: Layer from Background does not read whether the Store took the new layer.
 *
 * `convertBedrockLayer` calls `_addLayer`, drops its answer, adopts the copied raster and returns a layer.
 * Today no Store state reaches that: right before the write, and with no await between, it re-checks every
 * condition under which the Store refuses, as the page-held case here shows. So the last cases drop the one
 * write at the Store boundary. `wasDocumentEditAccepted` is then really false, but the refusal is injected:
 * this guards the contract for the next refusal the Store gains, and is not an incident.
 *
 * Real Store and `useLayers`; `createImageBitmap` is held and `adoptLayerBitmaps` is observed. `it.fails`
 * states the behaviour wanted: once the conversion reads the answer, that expected failure becomes an
 * unexpected pass, and the case turns into a plain `it`.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { documentFrameFromSize } from '../document-frame.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';

const adoptLayerBitmaps = vi.hoisted(() => vi.fn());
// `drop` swallows the next document edit before the Store sees it; `writes` counts the ones attempted.
const boundary = vi.hoisted(() => ({ drop: false, writes: 0 }));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      const observed: typeof dispatch = (action) => {
        if (action.type === 'COMMIT_DOCUMENT_EDIT') {
          boundary.writes += 1;
          if (boundary.drop) return;
        }
        dispatch(action);
      };
      return [{ ...store, adoptLayerBitmaps }, observed];
    },
  };
});

const size = { width: 80, height: 60 };
const releases: Array<() => void> = [];

let held: { resolve: () => void; close: ReturnType<typeof vi.fn> } | null = null;

afterEach(() => {
  releases.splice(0).forEach((release) => release());
  held = null;
  boundary.drop = false;
  vi.unstubAllGlobals();
});

async function openBackground() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers() };
    },
    { wrapper: StoreProvider }
  );
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: {},
        activeLayerId: null,
        totalSize: { ...size },
        documentFrame: documentFrameFromSize(size),
        hasImage: true,
      },
    });
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: new OffscreenCanvas(size.width, size.height), name: 'Background', isBedrock: true, size },
      true
    );
  });
  const background = Object.keys(result.current.store.layers)[0]!;
  // Newer pixels in a mutable surface, as a raster tool leaves them: the conversion has to copy these.
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: {
          [background]: {
            ...result.current.store.layers[background]!,
            tmpCanvas: new OffscreenCanvas(size.width, size.height),
          },
        },
      },
    });
  });
  return { result, background };
}

/** Starts the conversion and leaves its pixel copy pending. */
function startConversion({ result, background }: Awaited<ReturnType<typeof openBackground>>) {
  const close = vi.fn();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(
      () =>
        new Promise((resolve) => {
          held = { resolve: () => resolve({ ...size, close }), close };
        })
    )
  );
  adoptLayerBitmaps.mockClear();
  boundary.writes = 0;
  let conversion!: ReturnType<typeof result.current.layers.convertBedrockLayer>;
  act(() => {
    conversion = result.current.layers.convertBedrockLayer(background);
  });
  if (!held) throw new Error('the conversion did not copy the pixels');
  return conversion;
}

async function convert(options: { takePage?: boolean; dropWrite?: boolean } = {}) {
  const document = await openBackground();
  const conversion = startConversion(document);
  const before = document.result.current.store.getCurrentState();
  if (options.takePage) {
    const taken = openPhysicalScope().holdOperation('another command');
    if (!('held' in taken)) throw new Error('the page was not taken');
    releases.push(() => taken.held.release());
  }
  boundary.drop = options.dropWrite ?? false;
  let converted: Awaited<typeof conversion> = null;
  await act(async () => {
    held!.resolve();
    converted = await conversion;
  });
  return { ...document, before, after: document.result.current.store.getCurrentState(), converted, close: held!.close };
}

describe('Layer from Background when the Store does not take the new layer', () => {
  it('control: with the page free the copy is published and adopted once', async () => {
    const { after, background, converted, close } = await convert();

    expect(converted).not.toBeNull();
    expect(after.layers[background]!.isBedrock).toBe(false);
    expect(boundary.writes).toBe(1);
    expect(adoptLayerBitmaps).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('a page taken during the copy is seen before the write: nothing is sent and the copy is closed', async () => {
    const { before, after, converted, close } = await convert({ takePage: true });

    expect(converted).toBeNull();
    expect(boundary.writes).toBe(0);
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a dropped write leaves the Background and its History as they were', async () => {
    const { before, after, background } = await convert({ dropWrite: true });

    expect(boundary.writes).toBe(1);
    expect(after.layers[background]!.isBedrock).toBe(true);
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
  });

  it.fails('reports a dropped write and closes the copy the document never received', async () => {
    const { converted, close } = await convert({ dropWrite: true });

    expect(converted).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    expect(adoptLayerBitmaps).not.toHaveBeenCalled();
  });
});
