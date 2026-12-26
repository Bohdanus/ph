/**
 * Open defect (it predates the frame being measured without staging, which removed one of the surfaces it leaves):
 * when the processor fails after the layer was staged, the edit is refused and the document is unchanged, but the staged
 * surface and the surface the processor had begun are never given back. The edit's catch answers `false` without
 * releasing either, so each failed Invert or Curves inside a selection on a layer that needs a surface holds two
 * document-sized rasters until the garbage collector finds them.
 *
 * The test fails on purpose until the edit gives back what it made; then drop `.fails`.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useInvertLayer } from '../useInvertLayer.ts';

vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.8],
    [1, 1],
  ],
};

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    selection: useSelectionHistory(),
    invert: useInvertLayer(),
    curves: useApplyCurves(),
  };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  clearCommandStatus();
  made = installTrackedCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearCommandStatus();
});

describe.each(['Invert', 'Curves'] as const)('%s whose processor fails after the layer was staged', (command) => {
  it.fails('gives back every surface it made', async () => {
    const { result } = renderHook(useHarness, { wrapper: Providers });
    act(() => {
      result.current.store.canvasRef.current = document.createElement('canvas');
      result.current.store.toolOverlayRef.current = document.createElement('canvas');
      result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
    });
    await act(async () => {
      await result.current.layers.createLayerFromBitmap({
        bitmap: ownedBitmapFrom({
          data: new Uint8ClampedArray(LAYER.width * LAYER.height * 4).fill(90),
          width: LAYER.width,
          height: LAYER.height,
        } as unknown as ImageData),
        name: 'subject',
        pos: { ...LAYER },
      });
    });
    await act(async () => {
      const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
      expect(
        await result.current.layers.updateLayerByTool({ id: result.current.store.activeLayerId!, toolArgs: turned })
      ).toBe(true);
    });
    act(() =>
      result.current.selection.commitSelection(
        createCommittedRectangleSelection({
          id: 'sel-1',
          rect: { x1: 8, y1: 4, x2: 15, y2: 11 },
          imageSize: DOCUMENT,
        })!,
        'create'
      )
    );
    // Staging draws, so it succeeds; the processor's own read of the pixels is what fails.
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends TrackedCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          this.ctx.getImageData = () => {
            throw new Error('read failed');
          };
        }
      }
    );
    const madeBefore = made.length;

    let answer = 'none';
    await act(async () => {
      const outcome = await (command === 'Invert'
        ? result.current.invert.invertActiveLayer()
        : result.current.curves.applyCurves(lift));
      answer = outcome.ok ? 'ok' : outcome.refusal.code;
    });

    expect(answer).toBe('commit-refused');
    const surfaces = made.slice(madeBefore);
    expect(surfaces.length).toBeGreaterThan(0);
    expect(surfaces.filter((surface) => !surface.released)).toHaveLength(0);
  });
});
