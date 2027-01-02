/**
 * PEWORK-2294 over the real Store: a Paste whose copy cannot be drawn says so once and changes nothing, and the next
 * press of the same button pastes the copied pixels. The toolbar, Store, workspace and clipboard are real; the canvases
 * are the pixel double's.
 */
import { useLayoutEffect, type RefObject } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: () => ({ mode: 'new', featherRadius: 0, antiAlias: true }),
    patchToolArgs: vi.fn(),
  }),
}));

import {
  installPixelCanvasElement,
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider } from '../../../contexts/WorkspaceContext.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import RectangularSelection from '../RectangularSelection/RectangularSelection.tsx';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const DOCUMENT = 'toolbar-paste';

type Store = ReturnType<typeof useStore>;
const Probe = ({ storeRef }: { storeRef: RefObject<Store | null> }) => {
  const store = useStore();
  useLayoutEffect(() => {
    storeRef.current = store;
  });
  return null;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  // The shared stand-in answers a bitmap with no pixels in it; the pasted layer has to keep what was copied.
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return { pixels: data, width, height, close: () => {} };
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(DOCUMENT);
});

/** Opens an 8 x 8 document whose pixel (x, y) is (x * 30, y * 30, 7), with (1, 1)-(5, 4) selected. */
function open() {
  const pixels = new Uint8ClampedArray(8 * 8 * 4);
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) pixels.set([x * 30, y * 30, 7, 255], (y * 8 + x) * 4);
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { width: 8, height: 8, pixels, close: () => {} } as unknown as ImageBitmap,
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  const store: RefObject<Store | null> = { current: null };
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <Probe storeRef={store} />
        <RectangularSelection />
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => {
    store.current![1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: DOCUMENT,
        history: [
          {
            id: 'open',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: background.id,
            documentSource: { layers, size: SIZE, frame: FRAME },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          totalSize: SIZE,
          documentFrame: FRAME,
          activeLayerId: background.id,
          hasImage: true,
          hasUnsavedChanges: false,
          selections: [],
          activeSelectionId: null,
        },
      },
    });
  });
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    // Copy reads what the canvas shows.
    (composite.getContext('2d') as unknown as { pixels: Uint8ClampedArray }).pixels.set(pixels);
    store.current![0].canvasRef.current = composite;
    store.current![1]({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection',
        rect: { x1: 1, y1: 1, x2: 5, y2: 4 },
        imageSize: SIZE,
      })!,
    });
  });
  return () => store.current![0].getCurrentState();
}

const press = async (name: RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};

describe('Paste from the rectangular selection toolbar over the real Store', () => {
  it('survives a copy that cannot be drawn, and then pastes exactly what was copied', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = open();
    await press(/^copy/i);
    expect(state().selectionClipboard).toBeTruthy();
    const before = state();
    vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(() => null as never);

    await press(/^paste/i);

    expect(logged).toHaveBeenCalledExactlyOnceWith('Unable to paste selection clipboard', expect.any(Error));
    expect(state().history).toBe(before.history);
    expect(state().layers).toBe(before.layers);
    expect(state().selectionClipboard).toBe(before.selectionClipboard);

    await press(/^paste/i);

    expect(logged).toHaveBeenCalledTimes(1);
    expect(state().history).toHaveLength(before.history.length + 1);
    const pasted = state().layers[state().activeLayerId!];
    expect(pasted.id).not.toBe('background');
    const { data, width, height } = readPixelSource(pasted.bitmap)!;
    expect([width, height]).toEqual([4, 3]);
    const expected = [1, 2, 3].flatMap((y) => [1, 2, 3, 4].flatMap((x) => [x * 30, y * 30, 7, 255]));
    expect(Array.from(data)).toEqual(expected);
  });
});
