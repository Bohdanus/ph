// PROPOSED (PEWORK-617 review). Goes in src/components/Main/__tests__/.
// Real StoreProvider + real `useLayers` + real `usePointerPosition`, keyed on documentId:documentRevision exactly as Main.tsx
// keys the tool area. Only the raster processors (a layer's `tmpCanvas` is the pixel sentinel), the preview painters and the
// current-tool read are stubbed. Every test passes at HEAD ae0018a1e.
//
// A refusal is produced the way production can produce one: a store write lands in the same task as the release, so the
// release handler still holds the previous render's writer (`renderSnapshotIsCurrent` false).
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { toolProcessors, type ToolResult } from '../../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';
import { GradientToolArea } from '../GradientToolArea.tsx';
import { PatchToolArea } from '../PatchToolArea.tsx';
import { ShapeToolArea } from '../ShapeToolArea.tsx';

const currentToolArgs = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: currentToolArgs.value, getToolArgs: () => currentToolArgs.value }),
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
type Tool = 'draw' | 'shape' | 'patch' | 'gradient';
function Harness({ tool, overlayRef }: { tool: Tool; overlayRef: { current: CanvasRenderingContext2D } }) {
  const [store, dispatch] = useStore();
  useLayoutEffect(() => {
    probe.current = { store, dispatch };
  });
  const key = `${store.documentId}:${store.documentRevision}`;
  if (tool === 'patch') return <PatchToolArea key={key} className="area" overlayCtxRef={overlayRef} />;
  if (tool === 'gradient') return <GradientToolArea key={key} className="area" overlayCtxRef={overlayRef} />;
  return tool === 'draw' ? (
    <DrawToolArea key={key} className="area" overlayCtxRef={overlayRef} />
  ) : (
    <ShapeToolArea key={key} className="area" overlayCtxRef={overlayRef} />
  );
}

function mount(tool: Tool, layers: Record<string, Layer> = {}, activeLayerId: string | null = null) {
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

  describe('a drag from the corner of the active shape layer is a new layer (PEWORK-1322)', () => {
    const existing = () => {
      const { overlay } = mount('shape');
      dragRect();
      return { id: layerIds()[0]!, overlay };
    };

    it('appends one NEW_LAYER_ACTION entry and leaves the first shape as it was', () => {
      const { id } = existing();
      const before = live().store.layers[id]!;
      currentToolArgs.value = { ...rectangle(), color: '#ff0000' };
      act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: id } }));

      // The same two points as the first drag, so the origin and the extent are both identical.
      dragRect();

      expect(layerIds()).toHaveLength(2);
      expect(layerIds()).toContain(id);
      expect(live().store.layers[id]!.tmpCanvas).toBe(before.tmpCanvas);
      expect(live().store.layers[id]!.source).toEqual(before.source);
      expect(live().store.history).toHaveLength(2);
      expect(live().store.history[1]).toMatchObject({ actionName: NEW_LAYER_ACTION });
    });

    it('draws a new layer over a locked active shape without touching it', () => {
      const { id, overlay } = existing();
      act(() => {
        live().dispatch({
          type: 'BATCH_UPDATES',
          payload: { activeLayerId: id, layers: { [id]: { ...live().store.layers[id]!, locked: true } } },
        });
      });
      const before = live().store.layers[id]!;

      dragRect();

      expect(layerIds()).toHaveLength(2);
      expect(live().store.layers[id]!.tmpCanvas).toBe(before.tmpCanvas);
      expect(live().store.layers[id]!.source).toEqual(before.source);
      expect(live().store.history).toHaveLength(2);
      expect(previewSurvived(overlay)).toBe(false);
    });
  });
});

const photo = (locked = false): Layer => ({
  id: 'photo',
  name: 'Photo',
  isBedrock: false,
  tmpCanvas: new OffscreenCanvas(size.width, size.height),
  bitmap: null,
  visible: true,
  opacity: 1,
  locked,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
});
const preview = () => live().store.previewLayers.current.photo;
/** A preview somebody else staged on the same layer after this gesture's. */
const stageAnother = () => {
  const other = { layer: live().store.layers.photo!, baseLayer: live().store.layers.photo! };
  live().store.previewLayers.current.photo = other;
  return other;
};

describe('PatchToolArea against the real store (PEWORK-2405)', () => {
  const selection = {
    id: 'selection',
    isActive: true,
    points: [
      [
        { x: 50, y: 50 },
        { x: 150, y: 50 },
        { x: 150, y: 150 },
        { x: 50, y: 150 },
      ],
    ],
    pos: { x: 50, y: 50, width: 100, height: 100 },
  };
  let refuse = false;

  beforeEach(() => {
    refuse = false;
    currentToolArgs.value = { toolName: 'patch', diffusion: 4 };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(toolProcessors.patch, 'imageProcessor').mockImplementation(() => () => {
      if (refuse) throw new Error('refused patch');
      return [new OffscreenCanvas(size.width, size.height)] as unknown as ToolResult;
    });
  });

  const mountPatch = (locked = false) => {
    mount('patch', { photo: photo(locked) }, 'photo');
    act(() =>
      live().dispatch({ type: 'BATCH_UPDATES', payload: { selections: [selection], activeSelectionId: 'selection' } })
    );
  };
  const escape = () => act(() => void fireEvent.keyDown(window, { key: 'Escape' }));

  it('returning to the start drops only the preview this drag staged', () => {
    mountPatch();
    press(60, 60);
    drag(90, 60);
    expect(preview()).toBeDefined();
    const other = stageAnother();

    drag(60, 60);
    release(60, 60);

    expect(preview()).toBe(other);
    expect(live().store.history).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a refused draft gives the drag nothing to cancel', () => {
    mountPatch();
    press(60, 60);
    const other = stageAnother();
    refuse = true;
    drag(90, 60);

    drag(60, 60);
    release(60, 60);

    expect(preview()).toBe(other);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a refusal after an accepted draft still retires that draft, and the next drag commits once', async () => {
    mountPatch();
    press(60, 60);
    drag(90, 60);
    refuse = true;
    drag(100, 60);
    escape();

    expect(preview()).toBeUndefined();
    expect(live().store.history).toEqual([]);

    refuse = false;
    press(60, 60, 2);
    drag(90, 60, 2);
    // The commit releases the claim a microtask after the pointer.
    await act(async () => release(90, 60, 2));

    expect(live().store.history).toHaveLength(1);
    expect(preview()).toBeUndefined();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('Escape abandons the drag, and its release then writes nothing', () => {
    mountPatch();
    press(60, 60);
    drag(90, 60);

    escape();

    expect(preview()).toBeUndefined();
    expect(isDocumentGestureOpen()).toBe(false);
    release(90, 60);
    expect(live().store.history).toEqual([]);
  });

  it('a locked layer starts no gesture and stages nothing', () => {
    mountPatch(true);

    press(60, 60);

    expect(isDocumentGestureOpen()).toBe(false);
    drag(90, 60);
    expect(preview()).toBeUndefined();
  });
});

describe('GradientToolArea against the real store (PEWORK-2394)', () => {
  let refuse = false;
  const gradientArgs = { toolName: 'gradient', type: 'linear', colorA: '#000000', colorB: '#ffffff', alpha: 1 };

  beforeEach(() => {
    refuse = false;
    currentToolArgs.value = { ...gradientArgs };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(toolProcessors.gradient, 'imageProcessor').mockImplementation(() => () => {
      if (refuse) throw new Error('refused gradient');
      return [new OffscreenCanvas(size.width, size.height)] as unknown as ToolResult;
    });
  });

  const mountGradient = (locked = false) => mount('gradient', { photo: photo(locked) }, 'photo');

  it('returning to the start drops only the preview this drag staged', () => {
    mountGradient();
    press(60, 60);
    drag(90, 60);
    expect(preview()).toBeDefined();
    const other = stageAnother();

    drag(60, 60);
    release(60, 60);

    expect(preview()).toBe(other);
    expect(live().store.history).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a refused draft gives the drag nothing to cancel', () => {
    mountGradient();
    press(60, 60);
    const other = stageAnother();
    refuse = true;
    drag(90, 60);

    drag(60, 60);
    release(60, 60);

    expect(preview()).toBe(other);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it("a refused draft keeps the accepted one as this drag's own, so returning to the start retires it", () => {
    mountGradient();
    press(60, 60);
    drag(90, 60);
    refuse = true;
    drag(100, 60);

    drag(60, 60);

    expect(preview()).toBeUndefined();
    release(60, 60);
    expect(live().store.history).toEqual([]);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a commit the document refuses leaves no draft, and the next drag commits once', async () => {
    mountGradient();
    press(60, 60);
    drag(90, 60);
    expect(preview()).toBeDefined();

    await act(async () => releaseBehindAStoreWrite(90, 60));

    expect(preview()).toBeUndefined();
    expect(live().store.history).toEqual([]);

    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { activeLayerId: 'photo' } }));
    press(60, 60, 2);
    drag(90, 60, 2);
    await act(async () => release(90, 60, 2));

    expect(live().store.history).toHaveLength(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['a locked layer', true, 1],
    ['zero opacity', false, 0],
  ])('%s starts no gesture', (_, locked, alpha) => {
    currentToolArgs.value = { ...gradientArgs, alpha };
    mountGradient(locked);

    press(60, 60);

    expect(isDocumentGestureOpen()).toBe(false);
    drag(90, 60);
    expect(preview()).toBeUndefined();
  });
});
