import { act, fireEvent, render } from '@testing-library/react';
import { type ReactElement, type RefObject, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type PathPixelCanvas, stubPathPixelCanvas } from '../../../__tests__/fixtures/pathPixelCanvas.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import type { Pos } from '../../../contexts/general-types.ts';
import { resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import {
  claimDocumentGesture,
  type DocumentGestureKind,
  type DocumentGestureReceiptSlot,
  holdsDocumentGesture,
  isDocumentGestureOpen,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import type { ToolName } from '../../../contexts/tool-types.ts';
import { DodgeToolArea } from '../DodgeToolArea.tsx';
import { DrawToolArea } from '../DrawToolArea.tsx';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';
import { EraserToolArea } from '../EraserToolArea.tsx';
import { MoveToolArea } from '../MoveToolArea.tsx';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';
import { ShapeToolArea } from '../ShapeToolArea.tsx';
import { SingleRowColumnMarqueeToolArea } from '../SingleRowColumnMarqueeToolArea.tsx';

// Mounted Store, tool settings, layer writer, claim module and pointer hooks: only the claim is taken away.
const ants = vi.hoisted(() => ({ draw: vi.fn(), clear: vi.fn() }));
vi.mock('../../../hooks/useAnts.ts', () => ({ useMarchingAnts: () => ants }));
vi.mock('../../../hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));
vi.mock('../../../hooks/useKeyboardEvents.tsx', () => ({ useKeyDownShortcut: vi.fn() }));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const DOC = { width: 40, height: 30 };
const ZOOM = 10;
const BOX: Pos = { x: 5, y: 5, width: 20, height: 10 };
const POINTER = 1;

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}
const probe: { current: ReturnType<typeof useHarness> | null } = { current: null };
const live = () => probe.current!;

function Harness({ tool }: { tool: () => ReactElement }) {
  const value = useHarness();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return <CurrentToolProvider>{value.store.toolName ? tool() : null}</CurrentToolProvider>;
}

type Point = [x: number, y: number];
type Case = {
  tool: ToolName;
  kind: DocumentGestureKind;
  area: () => ReactElement;
  from: Point;
  mid: Point;
  to: Point;
};

const overlay: RefObject<CanvasRenderingContext2D | null> = { current: null };
const drag = { from: [8, 8] as Point, mid: [14, 11] as Point, to: [18, 13] as Point };
const CASES: [name: string, Case][] = [
  ['Eraser', { tool: 'eraser', kind: 'eraser-stroke', area: () => <EraserToolArea className="area" />, ...drag }],
  [
    'Brush',
    {
      tool: 'draw',
      kind: 'brush-stroke',
      area: () => <DrawToolArea className="area" overlayCtxRef={overlay} />,
      ...drag,
    },
  ],
  [
    'Shape',
    {
      tool: 'shape',
      kind: 'shape-draw',
      area: () => <ShapeToolArea className="area" overlayCtxRef={overlay} />,
      ...drag,
    },
  ],
  [
    'Dodge (shared paint stroke)',
    {
      tool: 'dodge',
      kind: 'paint-stroke',
      area: () => <DodgeToolArea className="area" overlayCtxRef={overlay} />,
      ...drag,
    },
  ],
  [
    'Move layer',
    { tool: 'reposition', kind: 'layer-transform', area: () => <MoveToolArea className="area" />, ...drag },
  ],
  [
    'Rectangular marquee',
    {
      tool: 'rectangular-selection',
      kind: 'rectangular-selection',
      area: () => <RectangularSelectionToolArea className="area" />,
      ...drag,
    },
  ],
  [
    'Elliptical marquee',
    {
      tool: 'elliptical-selection',
      kind: 'elliptical-selection',
      area: () => <EllipticalSelectionToolArea className="area" overlayCtxRef={overlay} />,
      ...drag,
    },
  ],
  [
    'Single row marquee',
    {
      tool: 'single-row-marquee',
      kind: 'single-row-marquee',
      area: () => <SingleRowColumnMarqueeToolArea className="area" overlayCtxRef={overlay} />,
      ...drag,
    },
  ],
  [
    'Freehand lasso',
    {
      tool: 'freehand-lasso',
      kind: 'freehand-lasso',
      area: () => <PolygonClickToolArea className="area" overlayCtxRef={overlay} />,
      from: [8, 8],
      mid: [30, 9],
      to: [20, 22],
    },
  ],
];

function container() {
  const element = document.createElement('div');
  const width = DOC.width * ZOOM;
  const height = DOC.height * ZOOM;
  element.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
  for (const [key, value] of Object.entries({
    clientLeft: 0,
    clientTop: 0,
    clientWidth: width,
    clientHeight: height,
    offsetWidth: width,
    offsetHeight: height,
  }))
    Object.defineProperty(element, key, { configurable: true, value });
  return element;
}

const frames = new Map<number, FrameRequestCallback>();
const runFrames = () =>
  act(async () => {
    const due = [...frames.values()];
    frames.clear();
    for (const frame of due) frame(0);
  });

let layerId = '';

async function mount({ tool, area }: Case) {
  render(
    <StoreProvider>
      <Harness tool={area} />
    </StoreProvider>
  );
  act(() => {
    live().store.containerRef.current = container();
    const canvas = () => Object.assign(document.createElement('canvas'), DOC);
    live().store.toolOverlayRef.current = canvas();
    live().store.rectOverlayRef.current = canvas();
    const context = canvas().getContext('2d')!;
    // The shared pixel double has no rectangle outline, which the Shape tool strokes and no assertion here reads.
    Object.assign(Object.getPrototypeOf(context), { strokeRect: () => {} });
    overlay.current = context;
  });
  act(() => {
    live().layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: { ...DOC } }, true);
  });
  const before = new Set(Object.keys(live().store.layers));
  act(() => {
    live().layers.createBlankLayer({ color: '#ff0000', opacity: 1, pos: BOX });
  });
  layerId = Object.keys(live().store.layers).find((id) => !before.has(id))!;
  act(() => void live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
  Object.assign(surface(), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
  await act(async () => {});
}

const surface = () => document.querySelector('.area') as HTMLElement;
const at = ([x, y]: Point) => ({ button: 0, buttons: 1, pointerId: POINTER, clientX: x * ZOOM, clientY: y * ZOOM });
const press = (point: Point) => act(async () => void fireEvent.pointerDown(surface(), at(point)));
const move = (point: Point) => act(async () => void fireEvent.pointerMove(surface(), at(point)));
const release = (point: Point) => act(async () => void fireEvent.pointerUp(surface(), at(point)));

const document_ = () => ({
  history: live().store.history.length,
  selections: live().store.selections.length,
  layers: Object.keys(live().store.layers).length,
});
const previews = () => Object.keys(live().store.previewLayers.current);

/** Take the press's claim away and give the document to a successor under the same kind and pointer id. */
function revoke(kind: DocumentGestureKind) {
  resetDocumentGestures();
  const successor: DocumentGestureReceiptSlot = { current: null };
  expect(claimDocumentGesture(kind, POINTER, successor)).toBe(true);
  return () => holdsDocumentGesture(successor.current);
}

beforeEach(() => {
  stubPathPixelCanvas();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async ({ width, height, pixels }: PathPixelCanvas) => ({
      width,
      height,
      pixels: new Uint8ClampedArray(pixels),
      close: vi.fn(),
    }))
  );
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    next += 1;
    frames.set(next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
  frames.clear();
  lastSavedSettings.reposition = { ...defaultSettings.reposition };
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a gesture whose document claim was taken from it', () => {
  it.each(CASES)('%s: the same gesture commits once while it holds its claim', async (_name, gesture) => {
    await mount(gesture);
    const before = document_();

    await press(gesture.from);
    await move(gesture.mid);
    await runFrames();
    await move(gesture.to);
    await release(gesture.to);

    expect(document_().history).toBe(before.history + 1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each(CASES)('%s: a move after the loss drops the drag and leaves the successor alone', async (_name, gesture) => {
    await mount(gesture);
    const before = document_();

    await press(gesture.from);
    const successorHolds = revoke(gesture.kind);
    await move(gesture.mid);
    await runFrames();

    expect(successorHolds()).toBe(true);
    expect(live().store.selectionDraft.status).toBe('idle');

    await move(gesture.to);
    await release(gesture.to);
    await runFrames();

    expect(document_()).toEqual(before);
    expect(successorHolds()).toBe(true);
  });

  it.each(CASES)('%s: a release after the loss commits nothing and gives the preview back', async (_name, gesture) => {
    await mount(gesture);
    const before = document_();

    await press(gesture.from);
    await move(gesture.mid);
    await runFrames();
    resetDocumentGestures();
    await release(gesture.to);
    await runFrames();

    expect(document_()).toEqual(before);
    expect(previews()).toEqual([]);
    expect(live().store.selectionDraft.status).toBe('idle');
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['moves while it holds its claim', false],
    ['stays once the drag loses its claim', true],
  ])('Lasso selection drag: the outline %s', async (_name, revoked) => {
    const lasso = CASES.find(([name]) => name === 'Freehand lasso')![1];
    await mount(lasso);
    await press(lasso.from);
    await move(lasso.mid);
    await move(lasso.to);
    await release(lasso.to);
    const outline = live().store.selections[0].pos;
    const before = document_();

    await press([19, 12]);
    await move([21, 13]);
    if (revoked) resetDocumentGestures();
    await release([23, 14]);

    if (revoked) {
      expect(document_()).toEqual(before);
      expect(live().store.selections[0].pos).toEqual(outline);
    } else {
      expect(live().store.selections[0].pos).toEqual({ ...outline, x: outline.x + 4, y: outline.y + 2 });
    }
    expect(isDocumentGestureOpen()).toBe(false);
  });

  const PREVIEWING = CASES.filter(([name]) => /Eraser|Dodge|Move/.test(name));

  it.each(PREVIEWING)('%s: its own preview is given back while a successor holds the claim', async (_name, gesture) => {
    await mount(gesture);

    await press(gesture.from);
    await move(gesture.mid);
    await runFrames();
    expect(previews()).toEqual([layerId]);
    const successorHolds = revoke(gesture.kind);
    await release(gesture.to);
    await runFrames();

    expect(previews()).toEqual([]);
    expect(successorHolds()).toBe(true);
  });

  it.each(PREVIEWING)("%s: a successor's preview of the same layer stays", async (_name, gesture) => {
    await mount(gesture);

    await press(gesture.from);
    await move(gesture.mid);
    await runFrames();
    expect(previews()).toEqual([layerId]);

    const successorHolds = revoke(gesture.kind);
    act(
      () =>
        void live().layers.tempUpdateLayer({ id: layerId, toolArgs: { toolName: 'reposition', move: { x: 1, y: 1 } } })
    );
    const successorPreview = live().store.previewLayers.current[layerId];
    await move(gesture.to);
    await release(gesture.to);
    await runFrames();

    expect(live().store.previewLayers.current[layerId]).toBe(successorPreview);
    expect(successorHolds()).toBe(true);
  });
});
