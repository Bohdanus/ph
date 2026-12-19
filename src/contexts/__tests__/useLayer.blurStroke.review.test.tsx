// PROPOSED (rev-944). Goes to: src/contexts/__tests__/useLayer.blurStroke.review.test.tsx
// Passes at HEAD ae0018a1e. Kills the surviving mutants in useLayer.ts `tempUpdateLayer`:
//   U11  `rasterBoundary = commit === 'raster' ...` reading `processor.commit` (a stroke would not bake the
//        retained presentation: position and operations of the preview stay those of the unbaked layer)
//   U12  `...(commit === 'raster' ... ? { source: undefined } : {})` reading `processor.commit` (a stroke
//        would keep the layer's source, which re-renders the unblurred layer)
// The existing lifecycle test asserts `preview.source` toBeUndefined on a layer that never had a source,
// and has no retained operations, so neither branch is exercised there. Modelled on
// useLayer.commit.test.tsx 'publishes a cached baked presentation at its bounds when a pixel edit replaces its raster'.
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;

const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

const STROKE = {
  toolName: 'blur',
  radius: 3,
  points: [{ x: 10, y: 10 }],
  size: 10,
  hardness: 50,
  strength: 60,
} as unknown as ToolArgs;

function makeLayer(id: string, order: number, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width: 40, height: 20 } as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function setup(layers: LayersRecord, activeLayerId: string) {
  const { result } = renderHook(useLayerHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
  overrideCanvasFilterSupport(null);
});

describe('a Blur brush stroke previews as a raster edit of the PRESENTED layer', () => {
  it('bakes a cached presentation: the preview takes the baked bounds and drops the operations it baked', () => {
    const cachedRaster = new OffscreenCanvas(80, 40);
    const processedRaster = new OffscreenCanvas(80, 40);
    const enabledTransform = {
      id: 'transform',
      kind: 'affine-transform' as const,
      enabled: true,
      transform: { a: 2, b: 0, c: 0, d: 2, e: 5, f: 3 },
    };
    const disabledFilter = {
      id: 'disabled-filter',
      kind: 'filter' as const,
      enabled: false,
      args: { toolName: 'blur' as const, radius: 2 },
    };
    const layer = makeLayer('edited', 0, {
      tmpCanvas: cachedRaster,
      pos: { x: 10, y: 5, width: 40, height: 20 },
      presentationBounds: { x: 15, y: 8, width: 80, height: 40 },
      operations: [enabledTransform, disabledFilter],
    });
    const processor = vi.spyOn(toolProcessors.blur, 'imageProcessor').mockReturnValue(() => [processedRaster]);
    const result = setup({ edited: layer }, 'edited');

    let previewed = false;
    act(() => {
      previewed = result.current.layers.tempUpdateLayer({ id: 'edited', toolArgs: STROKE });
    });

    expect(previewed).toBe(true);
    const params = processor.mock.calls[0]![0] as { bitmap: OffscreenCanvas; size: { width: number; height: number } };
    expect(params.bitmap).toBe(cachedRaster);
    expect(params.size).toEqual({ width: 80, height: 40 });
    const preview = result.current.store.previewLayers.current.edited!.layer;
    expect(preview.pos).toEqual({ x: 15, y: 8, width: 80, height: 40 });
    expect(preview.operations).toEqual([disabledFilter]);
    expect(preview.presentationBounds).toBeNull();
    expect(preview.tmpCanvas).toBe(processedRaster);
  });

  it('drops the layer source, which would otherwise re-render the layer without the stroke', () => {
    const processedRaster = new OffscreenCanvas(40, 20);
    const layer = makeLayer('edited', 0, {
      source: { kind: 'blank', color: '#ffffff', opacity: 1, pos: { x: 0, y: 0, width: 40, height: 20 } },
    });
    expect(layer.source).toBeDefined();
    vi.spyOn(toolProcessors.blur, 'imageProcessor').mockReturnValue(() => [processedRaster]);
    const result = setup({ edited: layer }, 'edited');

    act(() => {
      result.current.layers.tempUpdateLayer({ id: 'edited', toolArgs: STROKE });
    });

    const preview = result.current.store.previewLayers.current.edited!.layer;
    expect(preview.source).toBeUndefined();
    expect(preview.tmpCanvas).toBe(processedRaster);
  });

  it('keeps the layer source for a whole-layer Blur, which is a retained filter and does not bake', () => {
    const layer = makeLayer('edited', 0, {
      source: { kind: 'blank', color: '#ffffff', opacity: 1, pos: { x: 0, y: 0, width: 40, height: 20 } },
    });
    overrideCanvasFilterSupport(true);
    const result = setup({ edited: layer }, 'edited');

    let previewed = false;
    act(() => {
      previewed = result.current.layers.tempUpdateLayer({
        id: 'edited',
        toolArgs: { toolName: 'blur', radius: 3 } as ToolArgs,
      });
    });

    expect(previewed).toBe(true);
    const preview = result.current.store.previewLayers.current.edited!.layer;
    expect(preview.source).toBeDefined();
    expect(preview.operations).toHaveLength(1);
    expect(preview.operations[0]).toMatchObject({ enabled: true, args: { toolName: 'blur', radius: 3 } });
  });
});
