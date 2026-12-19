// OPEN DEFECT (independent review of PEWORK-1072, the card's own KNOWN FOLLOW-UP): the two tests that expect the live frame are
// `it.fails` tripwires; flip them to `it` when the paste re-centres after the raster materialisation or refuses on a frame change.
// The test gates createImageBitmap, commits a crop while the INTERNAL paste's raster materialisation is pending, releases it,
// and checks where the layer lands. The control passes.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import type { SelectionClipboard } from '../general-types.ts';
import type { Layer } from '../layer-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const DOC = { width: 800, height: 600 };
const NEGATIVE_CROP = { x1: -120, y1: -80, x2: 500, y2: 400 }; // frame (-120, -80, 620, 480)

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), clip: useSelectionClipboard() };
}
type Harness = { current: ReturnType<typeof useHarness> };

const clipboardOf = (width: number, height: number): SelectionClipboard => ({
  bitmap: {
    width,
    height,
    pixels: new Uint8ClampedArray(width * height * 4).fill(200),
  } as unknown as SelectionClipboard['bitmap'],
  copiedAt: 1,
  name: 'Selection copy',
  pos: { x: 3, y: 4, width, height },
  sourceSelectionId: 'selection-1',
  sourceTool: 'rectangular-selection',
});

function setup(): Harness {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  act(() => {
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, size: { ...DOC }, isBedrock: true }, true);
  });
  return result;
}

const pasted = (result: Harness): Layer[] =>
  Object.values(result.current.store.layers).filter((layer) => !layer.isBedrock);
const canvasTopLeft = (result: Harness, layer: Layer) => {
  const frame = result.current.store.documentFrame;
  return { x: layer.pos.x - frame.x, y: layer.pos.y - frame.y };
};

let releaseRaster: (() => void) | null = null;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  releaseRaster = null;
  const materialise = (source: { width: number; height: number; transferToImageBitmap?: () => ImageBitmap }) => {
    if (typeof source.transferToImageBitmap === 'function') {
      const snapshot = source.transferToImageBitmap() as unknown as { pixels: Uint8ClampedArray };
      return { ...snapshot, close: vi.fn() } as unknown as ImageBitmap;
    }
    const raster = readPixelSource(source);
    return (raster
      ? { width: raster.width, height: raster.height, pixels: raster.data, close: vi.fn() }
      : { width: source.width, height: source.height, close: vi.fn() }) as unknown as ImageBitmap;
  };
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((source: { width: number; height: number; transferToImageBitmap?: () => ImageBitmap }) => {
      // Only the paste's own materialisation (useLayer.ts immutableRaster) is gated.
      if (new Error().stack?.includes('immutableRaster') && releaseRaster === null) {
        return new Promise<ImageBitmap>((resolve) => {
          releaseRaster = () => resolve(materialise(source));
        });
      }
      return Promise.resolve(materialise(source));
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FOLLOWUP: an internal paste centres in the frame that is live when the layer is published', () => {
  async function pasteWithCropWhilePending(result: Harness) {
    act(() => {
      result.current.dispatch({ type: 'SET_SELECTION_CLIPBOARD', payload: clipboardOf(40, 20) });
    });
    let pending!: Promise<boolean>;
    act(() => {
      pending = result.current.clip.pasteSelectionClipboard();
    });
    // The paste has computed its centre and is parked on the raster materialisation. A crop is committed now.
    expect(releaseRaster).not.toBeNull();
    act(() => {
      expect(result.current.layers.applyDocumentCrop(NEGATIVE_CROP)).toBe(true);
    });
    expect(result.current.store.documentFrame).toEqual({ x: -120, y: -80, width: 620, height: 480 });
    await act(async () => {
      releaseRaster!();
      await pending;
    });
    return pending;
  }

  it('control (passes at HEAD): the paste is published at all, not refused, because a crop does not bump the revision', async () => {
    const result = setup();
    await expect(pasteWithCropWhilePending(result)).resolves.toBe(true);
    expect(pasted(result)).toHaveLength(1);
  });

  it.fails(
    'centres in the NEW frame: canvas (290, 230) = document (170, 150)  (FAILS AT HEAD: the pre-crop centre (380, 290) is kept)',
    async () => {
      const result = setup();
      await pasteWithCropWhilePending(result);
      const [layer] = pasted(result);
      expect({ x: layer!.pos.x, y: layer!.pos.y }).toEqual({ x: 170, y: 150 });
      expect(canvasTopLeft(result, layer!)).toEqual({ x: 290, y: 230 });
    }
  );

  it.fails(
    'or the paste is refused: it is never published at the stale pre-crop placement (FAILS AT HEAD)',
    async () => {
      const result = setup();
      const outcome = await pasteWithCropWhilePending(result);
      const [layer] = pasted(result);
      // Acceptable fixes: re-centre after materialisation (layer at canvas (290, 230)) or refuse (no layer, outcome false).
      const centred = layer ? canvasTopLeft(result, layer).x === 290 && canvasTopLeft(result, layer).y === 230 : false;
      expect(outcome === false || centred).toBe(true);
    }
  );
});
