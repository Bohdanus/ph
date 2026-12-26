import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releasedOncePerSide,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

/**
 * Open defect, not fixed: a preview whose result grows past the frame of a layer that keeps more pixels than its frame
 * shows makes one more surface to hold the grown raster, and when the output cannot be read into it that surface is held
 * by nobody and never given back. The failure is inside the part of the call the refused-preview cleanup covers, but the
 * surface is made inside the restore, so the cleanup cannot see it.
 *
 * `it.fails` turns green when the defect is fixed and this file must then be flipped to `it`.
 */

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const LAYER = { x: 6, y: 5, width: 12, height: 8 };

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
beforeEach(() => {
  made = installFaultCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  disarmCanvasFaults();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a preview that grows a layer whose raster is denser than its frame, then fails reading its output', () => {
  it.fails('gives back every surface the call made, including the one made to hold the grown raster', async () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => {
      result.current.store.canvasRef.current = document.createElement('canvas');
      result.current.store.toolOverlayRef.current = document.createElement('canvas');
      result.current.layers.createBlankLayer(
        { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 40, height: 30 } },
        true
      );
    });
    const dense = new TrackedCanvas(24, 16);
    const paint = dense.getContext()!;
    paint.fillStyle = '#5a5a5a';
    paint.fillRect(0, 0, 24, 16);
    await act(async () => {
      await result.current.layers.createLayerFromBitmap({ bitmap: dense as never, name: 'subject', pos: { ...LAYER } });
    });
    const id = result.current.store.activeLayerId!;
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation((() => () => {
      const output = new OffscreenCanvas(LAYER.width + 2, LAYER.height);
      return [output, { x: LAYER.x - 2, width: LAYER.width + 2 }];
    }) as never);
    const mark = made.length;
    // Counted from the call: the staged surface, its physical backing, the processor output, then the grown raster.
    armCanvasFaults([{ kind: 'read', ordinal: 2 }]);
    let answer = true;
    act(() => {
      answer = result.current.layers.tempUpdateLayer({ id, toolArgs: { toolName: 'invert' } as ToolArgs });
    });
    disarmCanvasFaults();

    expect(answer).toBe(false);
    const held = reachableCanvases(result.current.store);
    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(4);
    expect(fresh.filter((canvas) => !held.has(canvas) && !releasedOncePerSide(canvas))).toEqual([]);
  });
});
