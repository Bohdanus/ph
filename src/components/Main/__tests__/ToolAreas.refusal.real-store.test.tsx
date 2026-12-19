// PROPOSED (PEWORK-617 review). Goes in src/components/Main/__tests__/.
// Real StoreProvider + real `useLayers` + real `usePointerPosition`, keyed on documentId:documentRevision exactly as Main.tsx
// keys the tool area. Only the raster processors (a layer's `tmpCanvas` is the pixel sentinel), the preview painters and the
// current-tool read are stubbed. Every test passes at HEAD ae0018a1e.
//
// A refusal is produced the way production can produce one: a store write lands in the same task as the release, so the
// release handler still holds the previous render's writer (`renderSnapshotIsCurrent` false), or a lock refuses a replacement.
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { toolProcessors, type ToolResult } from '../../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, REPLACE_LAYER_SOURCE_ACTION } from '../../../util/constants.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';
import { ShapeToolArea } from '../ShapeToolArea.tsx';

const currentToolArgs = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: currentToolArgs.value }),
}));

const drawLineMock = vi.hoisted(() => vi.fn());
vi.mock('../../../util/draw.ts', async () => ({
  ...(await vi.importActual<typeof import('../../../util/draw.ts')>('../../../util/draw.ts')),
  drawLine: drawLineMock,
}));

const drawShapeMock = vi.hoisted(() => vi.fn());
vi.mock('../../../tools/shape.ts', async () => ({
  ...(await vi.importActual<typeof import('../../../tools/shape.ts')>('../../../tools/shape.ts')),
  drawShape: drawShapeMock,
  setShapeCtx: vi.fn(),
}));

type Probe = { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function makeOverlay() {
  const ctx = {
    canvas: Object.assign(document.createElement('canvas'), { width: 640, height: 480 }),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    clip: vi.fn(),
    rect: vi.fn(),
    setLineDash: vi.fn(),
    setTransform: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
  };
  return ctx as unknown as CanvasRenderingContext2D & { clearRect: ReturnType<typeof vi.fn> };
}

function makeContainer(): HTMLDivElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: 0 },
    clientTop: { configurable: true, value: 0 },
    clientWidth: { configurable: true, value: 800 },
    clientHeight: { configurable: true, value: 600 },
    offsetWidth: { configurable: true, value: 800 },
    offsetHeight: { configurable: true, value: 600 },
  });
  return el;
}

// A STABLE ref object: both areas clear the shared overlay in an effect keyed on it, so a fresh object per render would
// wipe the preview on every store write and hide the very thing under test.
function Harness({ tool, overlayRef }: { tool: 'draw' | 'shape'; overlayRef: { current: CanvasRenderingContext2D } }) {
  const [store, dispatch] = useStore();
  useLayoutEffect(() => {
    probe.current = { store, dispatch };
  });
  const key = `${store.documentId}:${store.documentRevision}`;
  return tool === 'draw' ? (
    <DrawToolArea key={key} className="area" overlayCtxRef={overlayRef} />
  ) : (
    <ShapeToolArea key={key} className="area" overlayCtxRef={overlayRef} />
  );
}

function mount(tool: 'draw' | 'shape', layers: Record<string, Layer> = {}, activeLayerId: string | null = null) {
  const overlay = makeOverlay();
  const overlayRef = { current: overlay };
  const view = render(
    <StoreProvider>
      <Harness tool={tool} overlayRef={overlayRef} />
    </StoreProvider>
  );
  act(() => {
    live().store.containerRef.current = makeContainer();
    live().store.toolOverlayRef.current = document.createElement('canvas');
    live().dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers, activeLayerId, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
  return { view, overlay };
}

const area = () => document.querySelector('.area') as HTMLDivElement;
const press = (x: number, y: number, pointerId = 1) =>
  act(() => void fireEvent.pointerDown(area(), { button: 0, buttons: 1, pointerId, clientX: x, clientY: y }));
const drag = (x: number, y: number, pointerId = 1) =>
  act(() => void fireEvent.pointerMove(area(), { button: -1, buttons: 1, pointerId, clientX: x, clientY: y }));
const release = (x: number, y: number, pointerId = 1) =>
  act(() => void fireEvent.pointerUp(area(), { button: 0, buttons: 0, pointerId, clientX: x, clientY: y }));
/** A store write and the release in ONE task: the release handler still holds the previous render's writer. */
const releaseBehindAStoreWrite = (x: number, y: number, pointerId = 1) =>
  act(() => {
    live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'other-layer' } });
    fireEvent.pointerUp(area(), { button: 0, buttons: 0, pointerId, clientX: x, clientY: y });
  });

const layerIds = () => Object.keys(live().store.layers);
/** Call order of the last whole-overlay clear (the backing store is 640 x 480, not the document size). */
const lastWholeClear = (overlay: { clearRect: ReturnType<typeof vi.fn> }) =>
  Math.max(
    ...overlay.clearRect.mock.calls
      .map((args, index) => ({ args, order: overlay.clearRect.mock.invocationCallOrder[index]! }))
      .filter(({ args }) => args[0] === 0 && args[1] === 0 && args[2] === 640 && args[3] === 480)
      .map(({ order }) => order)
  );
const rasters: OffscreenCanvas[] = [];

beforeEach(() => {
  for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: vi.fn(() => false) });
  }
  rasters.length = 0;
  const next = () => {
    const canvas = new OffscreenCanvas(10, 10);
    rasters.push(canvas);
    return [canvas] as unknown as ToolResult;
  };
  vi.spyOn(toolProcessors.draw, 'imageProcessor').mockImplementation(() => next);
  vi.spyOn(toolProcessors.shape, 'imageProcessor').mockImplementation(() => next);
  currentToolArgs.value = {
    toolName: 'draw',
    alpha: 1,
    color: '#000000',
    penType: 'pen',
    lineWidth: 10,
    points: [],
  };
});

afterEach(() => {
  for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
  resetDocumentGestures();
  vi.restoreAllMocks();
  drawShapeMock.mockClear();
  drawLineMock.mockClear();
});

const strokePoints = (layerId: string) => {
  const source = live().store.layers[layerId]!.source;
  return source?.kind === 'tool' ? (source.args as { points?: Array<{ x: number; y: number }> }).points : undefined;
};

describe('DrawToolArea against the real store (PEWORK-617 scope B)', () => {
  it('an accepted stroke lands as one layer with one NEW_LAYER_ACTION entry, the raster sentinel and no open claim', () => {
    const { overlay } = mount('draw');

    press(40, 50);
    drag(80, 50);
    release(120, 50);

    expect(layerIds()).toHaveLength(1);
    const layer = live().store.layers[layerIds()[0]!]!;
    expect(layer.tmpCanvas).toBe(rasters[0]);
    expect(live().store.history).toHaveLength(1);
    expect(live().store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: layer.id });
    expect(live().store.historyIndex).toBe(0);
    expect(strokePoints(layer.id)).toHaveLength(3);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlay.clearRect).toHaveBeenCalled();
  });

  it('a refused stroke writes nothing, keeps no claim, is not replayed, and the next stroke carries only its own points', () => {
    const { overlay } = mount('draw');
    press(40, 50);
    drag(80, 50);
    releaseBehindAStoreWrite(120, 50);

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
    // The refused stroke leaves no ghost: the last whole-overlay clear comes AFTER the last stroke paint.
    expect(lastWholeClear(overlay)).toBeGreaterThan(Math.max(...drawLineMock.mock.invocationCallOrder));

    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: null } }));
    press(40, 150);
    release(90, 150);

    expect(layerIds()).toHaveLength(1);
    const layer = live().store.layers[layerIds()[0]!]!;
    expect(live().store.history).toHaveLength(1);
    expect(strokePoints(layer.id)).toHaveLength(2);
    expect(layer.tmpCanvas).toBe(rasters[0]);
    expect(rasters).toHaveLength(1);
  });

  it('a lost release the document refuses (swallowed pointerup) is abandoned the same way: nothing written, claim freed, no ghost', () => {
    const { overlay } = mount('draw');
    press(40, 50);
    drag(80, 50);

    act(() => {
      live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'other-layer' } });
      fireEvent(
        area(),
        new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1, buttons: 0, button: -1 })
      );
    });

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(lastWholeClear(overlay)).toBeGreaterThan(Math.max(...drawLineMock.mock.invocationCallOrder));
  });

  it('a document replaced mid-stroke drops the stroke: nothing lands in the replacement and the claim is freed', () => {
    mount('draw');
    press(40, 50);
    drag(80, 50);
    const layers = {};
    act(() => {
      live().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'replacement-document',
          history: [
            {
              id: 'baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'none',
              documentSource: { layers, size, frame },
            },
          ],
          historyIndex: 0,
          updates: { layers, totalSize: size, documentFrame: frame, hasImage: true },
        },
      });
    });
    release(120, 50);

    expect(live().store.documentId).toBe('replacement-document');
    expect(layerIds()).toEqual([]);
    expect(live().store.history).toHaveLength(1);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(rasters).toHaveLength(0);
  });
});

describe('ShapeToolArea against the real store (PEWORK-617 scope C)', () => {
  const rectangle = () => ({
    toolName: 'shape',
    figure: 'rectangle',
    color: '#000000',
    backgroundColor: null,
    alpha: 1,
    lineWidth: 2,
    cornerRadius: 0,
  });
  const dragRect = () => {
    press(10, 20);
    drag(50, 60);
    release(50, 60);
  };
  const wholeClears = (overlay: ReturnType<typeof makeOverlay>) =>
    overlay.clearRect.mock.calls
      .map((args, index) => ({ args, order: overlay.clearRect.mock.invocationCallOrder[index]! }))
      .filter(({ args }) => args[0] === 0 && args[1] === 0 && args[2] === 640 && args[3] === 480);
  const previewSurvived = (overlay: ReturnType<typeof makeOverlay>) =>
    Math.max(...drawShapeMock.mock.invocationCallOrder) > Math.max(...wholeClears(overlay).map(({ order }) => order));

  beforeEach(() => {
    currentToolArgs.value = rectangle();
  });

  it('an accepted drag creates one layer with one NEW_LAYER_ACTION entry and wipes the preview', () => {
    const { overlay } = mount('shape');

    dragRect();

    expect(layerIds()).toHaveLength(1);
    const layer = live().store.layers[layerIds()[0]!]!;
    expect(layer.tmpCanvas).toBe(rasters[0]);
    expect(live().store.history).toHaveLength(1);
    expect(live().store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION, layerId: layer.id });
    expect(previewSurvived(overlay)).toBe(false);
  });

  it('a refused drag creates nothing and leaves the preview painted; a fresh drag then commits once', () => {
    const { overlay } = mount('shape');
    press(10, 20);
    drag(50, 60);
    releaseBehindAStoreWrite(50, 60);

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(previewSurvived(overlay)).toBe(true);
    expect(isDocumentGestureOpen()).toBe(false);

    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: null } }));
    dragRect();

    expect(layerIds()).toHaveLength(1);
    expect(live().store.history).toHaveLength(1);
    expect(rasters).toHaveLength(1);
    expect(previewSurvived(overlay)).toBe(false);
  });

  describe('a drag onto the active shape layer replaces its source', () => {
    const existing = () => {
      const { overlay } = mount('shape');
      dragRect();
      return { id: layerIds()[0]!, overlay };
    };

    it('an accepted replacement appends exactly one REPLACE_LAYER_SOURCE_ACTION entry and swaps the raster', () => {
      const { id } = existing();
      const before = live().store.layers[id]!;
      currentToolArgs.value = { ...rectangle(), color: '#ff0000' };
      act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: id } }));

      dragRect();

      expect(layerIds()).toEqual([id]);
      expect(live().store.layers[id]!.tmpCanvas).toBe(rasters[1]);
      expect(live().store.layers[id]!.tmpCanvas).not.toBe(before.tmpCanvas);
      expect(live().store.history).toHaveLength(2);
      expect(live().store.history[1]).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: id });
      expect(live().store.historyIndex).toBe(1);
      // The stored source carries the new colour AND the same rebased geometry the first commit stored.
      const stored = (layer: Layer | undefined) => (layer?.source?.kind === 'tool' ? layer.source.args : undefined);
      expect(stored(live().store.layers[id])).toMatchObject({ color: '#ff0000' });
      expect(stored(live().store.layers[id])).toMatchObject({
        start: (stored(before) as { start: unknown }).start,
        end: (stored(before) as { end: unknown }).end,
      });
    });

    it('a drag at the same x but another y creates a second layer instead of replacing the active one', () => {
      const { id } = existing();
      act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: id } }));

      press(10, 120);
      drag(50, 160);
      release(50, 160);

      expect(layerIds()).toHaveLength(2);
      expect(live().store.history).toHaveLength(2);
      expect(live().store.history[1]).toMatchObject({ actionName: NEW_LAYER_ACTION });
    });

    it('a refused replacement (locked layer) appends nothing and leaves the preview painted; unlocking then retrying lands once', () => {
      const { id, overlay } = existing();
      currentToolArgs.value = { ...rectangle(), color: '#ff0000' };
      act(() => {
        live().dispatch({
          type: 'BATCH_UPDATES',
          payload: { activeLayerId: id, layers: { [id]: { ...live().store.layers[id]!, locked: true } } },
        });
      });
      const rasterBefore = live().store.layers[id]!.tmpCanvas;

      dragRect();

      expect(live().store.history).toHaveLength(1);
      expect(live().store.layers[id]!.tmpCanvas).toBe(rasterBefore);
      expect(layerIds()).toEqual([id]);
      expect(previewSurvived(overlay)).toBe(true);

      act(() => {
        live().dispatch({
          type: 'BATCH_UPDATES',
          payload: { layers: { [id]: { ...live().store.layers[id]!, locked: false } } },
        });
      });
      dragRect();

      expect(live().store.history).toHaveLength(2);
      expect(live().store.history[1]).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: id });
      expect(layerIds()).toEqual([id]);
      expect(previewSurvived(overlay)).toBe(false);
    });
  });
});
