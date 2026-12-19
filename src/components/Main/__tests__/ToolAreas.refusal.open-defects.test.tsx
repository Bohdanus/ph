// PEWORK-617 open defects (independent review, 19 Dec): a refused Create-dialog OK throws away the typed size (CreateShapeDialog
// closes unconditionally after onCreate) and a refused Draw stroke is dropped without any visible refusal (DrawToolArea ignores the
// null from createLayerFromTool). Real StoreProvider + useLayers + usePointerPosition; a refusal is produced the way production can
// produce one. A refused Shape DRAG that leaves a ghost preview is a policy question and is deliberately not pinned here.
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import {
  claimDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import { useCommandStatus } from '../../../hooks/command-status-store.ts';
import { toolProcessors, type ToolResult } from '../../../tools/toolProcessors.ts';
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

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  status: ReturnType<typeof useCommandStatus>;
};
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
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, status };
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

const visibleRefusal = (): boolean =>
  document.body.querySelector('[role="status"], [role="alert"]') !== null || live().status !== null;

// OPEN DEFECTS (PEWORK-617, independent review): both tests state what the card requires and failed at ae0018a1e, so they were
// `it.fails`; each flips to `it` when its fix lands. Test 1 flipped when CreateShapeDialog learned to stay open on a refusal.
describe('OPEN DEFECT: a refused commit must not silently discard valid input', () => {
  const rectangle = () => ({
    toolName: 'shape',
    figure: 'rectangle',
    color: '#000000',
    backgroundColor: null,
    alpha: 1,
    lineWidth: 2,
    cornerRadius: 0,
  });
  const submit = () =>
    act(() => void fireEvent.click(document.body.querySelector('[data-testid="create-shape-dialog-submit-button"]')!));
  const dialog = () => document.body.querySelector('[data-testid="create-shape-dialog"]');
  const field = (testId: string) => document.body.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;

  it('1. the Create dialog stays open with the typed size after a refused OK, and a retry creates exactly one layer', () => {
    currentToolArgs.value = rectangle();
    mount('shape');
    press(10, 20);
    release(10, 20);
    expect(dialog()).not.toBeNull();
    act(() => void fireEvent.change(field('create-shape-width-input'), { target: { value: '120' } }));
    act(() => void fireEvent.change(field('create-shape-height-input'), { target: { value: '80' } }));

    act(() => void claimDocumentGesture('patch-tool', 41));
    submit();

    expect(layerIds()).toEqual([]);
    expect(live().store.history).toEqual([]);
    expect(dialog()).not.toBeNull();
    expect(field('create-shape-width-input').value).toBe('120');
    expect(field('create-shape-height-input').value).toBe('80');

    act(() => releaseDocumentGesture('patch-tool', 41));
    submit();

    expect(layerIds()).toHaveLength(1);
    expect(live().store.history).toHaveLength(1);
    expect(dialog()).toBeNull();
  });

  it.fails('2. a refused Draw stroke is announced to the user', () => {
    currentToolArgs.value = { toolName: 'draw', alpha: 1, color: '#000000', penType: 'pen', lineWidth: 10, points: [] };
    mount('draw');
    press(40, 50);
    drag(80, 50);
    releaseBehindAStoreWrite(120, 50);

    expect(layerIds()).toEqual([]);
    expect(visibleRefusal()).toBe(true);
  });
});
