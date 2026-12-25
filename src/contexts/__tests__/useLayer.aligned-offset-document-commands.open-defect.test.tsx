// Goes to: src/contexts/__tests__/useLayer.aligned-offset-document-commands.open-defect.test.tsx
// Registration: none (src/ test, not scripts/__tests__).
//
// OPEN DEFECT, pinned with it.fails: it passes while the defect exists and starts failing the day it is fixed;
// then turn it into a plain it.
//
// The Clone Stamp and the Healing Brush keep the Alt-clicked source, and the Aligned offset it fixes, as document
// points in the tool arguments. Image Size resamples the document, so every layer moves and scales about the frame
// origin, but nothing rescales or clears those two values: the next stroke samples from a place that was chosen
// at the old scale. The source point had this before the offset replaced the advancing sample point.
//
// Canvas Size moves only the frame, and a whole-layer move changes only where the layer's pixels sit in the same
// document space, so a document point stays a document point there: the tests of those two commands pass and
// say so.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useApp } from '../../hooks/useApp.ts';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const DOC = { width: 12, height: 6 };

function useHarness() {
  const [store, dispatch] = useStore();
  const app = useApp();
  return {
    store,
    dispatch,
    app,
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
    tool: useCurrentTool(),
  };
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <StoreProvider>
    <UnsavedChangesProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </UnsavedChangesProvider>
  </StoreProvider>
);

async function setup(resolution?: number) {
  const { result } = renderHook(useHarness, { wrapper });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const data = new Uint8ClampedArray(12 * 6 * 4).map((_, index) => (index % 4 === 3 ? 255 : index % 251));
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom({ data, ...DOC, colorSpace: 'srgb' } as unknown as ImageData),
        name: 'photo',
        size: { ...DOC },
        isBedrock: true,
      },
      true,
      undefined,
      undefined,
      undefined,
      resolution
    );
  });
  return result;
}
type Harness = Awaited<ReturnType<typeof setup>>;

async function imageSize(result: Harness, ...args: Parameters<Harness['current']['layers']['applyImageSize']>) {
  let refusal: string | null = 'not run';
  await act(async () => {
    refusal = result.current.layers.applyImageSize(...args);
  });
  return refusal;
}
beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SOURCE = { x: 4, y: 2 };
const OFFSET = { x: -3, y: 1 };

async function withStoredSource(tool: 'clone-stamp' | 'healing-brush') {
  const result = await setup();
  act(() => result.current.dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
  act(() => result.current.tool.patchToolArgs(tool, { source: SOURCE, alignedOffset: OFFSET } as never));
  expect(result.current.tool.getToolArgs(tool)).toMatchObject({ source: SOURCE, alignedOffset: OFFSET });
  return result;
}

const scaled = (point: { x: number; y: number }, factor: number) => ({ x: point.x * factor, y: point.y * factor });

describe.each(['clone-stamp', 'healing-brush'] as const)('the stored source and Aligned offset, %s', (tool) => {
  it.fails('are rescaled or dropped when Image Size doubles the document', async () => {
    const result = await withStoredSource(tool);
    expect(await imageSize(result, { width: 24, height: 12 }, 'nearest')).toBeNull();
    const { source, alignedOffset } = result.current.tool.getToolArgs(tool) as {
      source: { x: number; y: number } | null;
      alignedOffset: { x: number; y: number } | null;
    };
    expect(source === null || (source.x === scaled(SOURCE, 2).x && source.y === scaled(SOURCE, 2).y)).toBe(true);
    expect(
      alignedOffset === null || (alignedOffset.x === scaled(OFFSET, 2).x && alignedOffset.y === scaled(OFFSET, 2).y)
    ).toBe(true);
  });

  it('stay as they were when Canvas Size moves only the frame, and the layers keep their document position', async () => {
    const result = await withStoredSource(tool);
    const before = Object.values(result.current.store.layers).map(({ id, pos }) => [id, { ...pos }]);
    await act(async () => {
      expect(result.current.layers.applyCanvasSize({ width: 20, height: 10 }, 'bottom-right')).toBe(true);
    });
    expect(result.current.store.documentFrame).toMatchObject({ x: -8, y: -4, width: 20, height: 10 });
    expect(Object.values(result.current.store.layers).map(({ id, pos }) => [id, { ...pos }])).toEqual(before);
    expect(result.current.tool.getToolArgs(tool)).toMatchObject({ source: SOURCE, alignedOffset: OFFSET });
  });
});
