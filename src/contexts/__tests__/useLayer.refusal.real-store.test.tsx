// PROPOSED (PEWORK-617 review). Goes in src/contexts/__tests__/ (next to useLayer.creation.edge.test.tsx, whose harness it copies).
// The landed real-store refusals pin createLayerFromTool only. This pins the same answers for replaceLayerSource (the Shape
// replacement and the Text edit commit rely on them) and for a store that has been unmounted. Every test passes at HEAD ae0018a1e.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors, type ToolResult } from '../../tools/toolProcessors.ts';
import { REPLACE_LAYER_SOURCE_ACTION } from '../../util/constants.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';

type DrawLayersToCanvas = (canvas: HTMLCanvasElement, layers: readonly Layer[], frame: DocumentFrame) => boolean;
const drawLayersToCanvas = vi.hoisted(() => vi.fn<DrawLayersToCanvas>(() => true));

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const pos = { x: 5, y: 6, width: 20, height: 10 };

function shapeArgs(overrides: Partial<ToolArgs> = {}): ToolArgs {
  return {
    toolName: 'shape',
    figure: 'rectangle',
    alpha: 1,
    color: '#000000',
    backgroundColor: null,
    lineWidth: 2,
    ...overrides,
  } as ToolArgs;
}

function shapeLayer(id: string, raster: OffscreenCanvas): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: raster,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { ...pos },
    presentationBounds: null,
    operations: [],
    source: { kind: 'tool', args: shapeArgs(), pos: { ...pos } } as Layer['source'],
  };
}

function useLayerHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

function setup(layers: LayersRecord, activeLayerId: string) {
  const view = renderHook(useLayerHarness, { wrapper: StoreProvider });
  const { result } = view;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return view;
}

const replacement = () => ({ kind: 'tool' as const, args: shapeArgs({ color: '#ff0000' }), pos: { ...pos } });

let original: OffscreenCanvas;
let rebuilt: OffscreenCanvas;
let processor: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  original = new OffscreenCanvas(20, 10);
  rebuilt = new OffscreenCanvas(20, 10);
  processor = vi
    .spyOn(toolProcessors.shape, 'imageProcessor')
    .mockReturnValue(() => [rebuilt] as unknown as ToolResult);
});

afterEach(() => {
  resetDocumentGestures();
  drawLayersToCanvas.mockReset();
  vi.restoreAllMocks();
});

describe('useLayers replaceLayerSource and createLayerFromTool refusals leave the document untouched (PEWORK-617)', () => {
  it('control: an idle store accepts the replacement as one REPLACE_LAYER_SOURCE_ACTION entry with the rebuilt raster', () => {
    const layer = shapeLayer('shape', original);
    const { result } = setup({ shape: layer }, 'shape');

    let replaced: Layer | null = null;
    act(() => {
      replaced = result.current.layers.replaceLayerSource('shape', replacement());
    });

    const next = replaced as Layer | null;
    expect(next).not.toBeNull();
    expect(next!.tmpCanvas).toBe(rebuilt);
    expect(result.current.store.layers.shape).toBe(next);
    expect(result.current.store.history).toHaveLength(1);
    expect(result.current.store.history[0]).toMatchObject({
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId: 'shape',
    });
    expect(result.current.store.historyIndex).toBe(0);
  });

  it('answers null while another document gesture is open, with no history entry and no raster rebuild', () => {
    const layer = shapeLayer('shape', original);
    const { result } = setup({ shape: layer }, 'shape');

    let replaced: Layer | null = layer;
    act(() => {
      expect(claimDocumentGesture('patch-tool', 41)).toBe(true);
      replaced = result.current.layers.replaceLayerSource('shape', replacement());
    });

    expect(replaced).toBeNull();
    expect(result.current.store.layers.shape).toBe(layer);
    expect(result.current.store.history).toEqual([]);
    expect(processor).not.toHaveBeenCalled();
  });

  it('answers null for a writer whose render the store has moved past, and the current writer still succeeds', () => {
    const layer = shapeLayer('shape', original);
    const { result } = setup({ shape: layer, other: { ...shapeLayer('other', original), order: 1 } }, 'shape');
    const stale = result.current.layers;

    act(() => result.current.dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'other' } }));

    let refused: Layer | null = layer;
    act(() => {
      refused = stale.replaceLayerSource('shape', replacement());
    });
    expect(refused).toBeNull();
    expect(result.current.store.layers.shape).toBe(layer);
    expect(result.current.store.history).toEqual([]);
    expect(processor).not.toHaveBeenCalled();

    let accepted: Layer | null = null;
    act(() => {
      accepted = result.current.layers.replaceLayerSource('shape', replacement());
    });
    expect(accepted).not.toBeNull();
    expect(result.current.store.history).toHaveLength(1);
  });

  it('answers null for a replacement of a locked layer', () => {
    const layer = { ...shapeLayer('shape', original), locked: true };
    const { result } = setup({ shape: layer }, 'shape');

    let replaced: Layer | null = layer;
    act(() => {
      replaced = result.current.layers.replaceLayerSource('shape', replacement());
    });

    expect(replaced).toBeNull();
    expect(result.current.store.history).toEqual([]);
    expect(processor).not.toHaveBeenCalled();
  });

  it('answers null from both writers once the store has unmounted', () => {
    const layer = shapeLayer('shape', original);
    const view = setup({ shape: layer }, 'shape');
    const writers = view.result.current.layers;

    view.unmount();

    expect(writers.replaceLayerSource('shape', replacement())).toBeNull();
    expect(writers.createLayerFromTool({ args: shapeArgs(), pos: { ...pos } })).toBeNull();
    expect(processor).not.toHaveBeenCalled();
  });
});
