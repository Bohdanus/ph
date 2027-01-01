/**
 * A selection gesture that ends while the releases of an accepted transition run is refused by the Store (PEWORK-1664).
 * The writer answers `false`, and the tool must not go on as if it had committed: a path built click by click stays, so
 * the same finish works a moment later; a drag whose pointer is gone is dropped without leaving a draft open.
 *
 * The Store, the selection writer and the tools are real; only the pointer coordinates and the raster close are controlled.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useEffect, useRef, type ComponentType, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap, createMockOffscreenCanvas } from '../../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement } from '../../../__tests__/fixtures/pixelCanvas.ts';
import { pageView } from '../../../contexts/open-physical-scope.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useSelectionHistory } from '../../../contexts/useSelectionHistory.ts';
import {
  clearCommandStatus,
  commandStatusScope,
  setCommittedCommandScope,
  useCommandStatus,
} from '../../../hooks/command-status-store.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { readSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../../util/constants.ts';
import { createCommittedRectangleSelection } from '../../../util/selection.ts';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';
import { FeatherMagneticLassoToolArea } from '../FeatherMagneticLassoToolArea.tsx';
import { MagicWandToolArea } from '../MagicWandToolArea.tsx';
import { PolygonClickToolArea } from '../PolygonClickToolArea.tsx';
import { QuickSelectionToolArea } from '../QuickSelectionToolArea.tsx';
import { RectangularSelectionToolArea } from '../RectangularSelectionToolArea.tsx';
import { SingleRowColumnMarqueeToolArea } from '../SingleRowColumnMarqueeToolArea.tsx';

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };
const tool = vi.hoisted(() => ({ current: { toolName: 'polygonal-lasso' } as Record<string, unknown> }));

vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({ toolArgs: tool.current, getToolArgs: () => tool.current }),
}));

type Area = ComponentType<{ overlayCtxRef: RefObject<CanvasRenderingContext2D | null>; className?: string }>;

let staged: OffscreenCanvas;
let api: ReturnType<typeof useHarness>;
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, selection: useSelectionHistory(), status: useCommandStatus() };
}

function Harness({ area: ToolArea }: { area: Area }) {
  const current = useHarness();
  const { containerRef } = current.store;
  // As the footer does: a reason reported for a state it has not shown yet must still reach the user.
  useEffect(() => {
    api = current;
    setCommittedCommandScope(commandStatusScope(current.store));
    return () => setCommittedCommandScope(null);
  });
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  return (
    <div ref={containerRef as RefObject<HTMLDivElement>}>
      <ToolArea className="area" overlayCtxRef={overlayCtxRef} />
    </div>
  );
}

const live = () => api.store.getCurrentState();

function mount(area: Area, args: Record<string, unknown>) {
  tool.current = args;
  installPixelCanvasElement();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 80, 60));
  for (const [side, value] of [
    ['clientWidth', size.width],
    ['clientHeight', size.height],
    ['offsetWidth', size.width],
    ['offsetHeight', size.height],
  ] as const)
    vi.spyOn(HTMLElement.prototype, side, 'get').mockReturnValue(value);
  const { container } = render(
    <StoreProvider>
      <KeyboardEventsProvider>
        <Harness area={area} />
      </KeyboardEventsProvider>
    </StoreProvider>
  );
  staged = createMockOffscreenCanvas(size.width, size.height) as unknown as OffscreenCanvas;
  const layer = {
    ...createMockLayer({ id: 'a', order: 0, isBedrock: false, pos: frame }),
    source: { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos: frame },
    tmpCanvas: staged,
  };
  const canvas = document.createElement('canvas');
  Object.assign(canvas, size);
  act(() => {
    api.store.canvasRef.current = canvas;
    api.store.toolOverlayRef.current = document.createElement('canvas');
    api.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-selection-refusal',
        history: [
          {
            id: 'open',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'a',
            documentSource: { layers: { a: layer }, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers: { a: layer },
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    });
  });
  const element = container.querySelector('.area') as HTMLElement;
  element.setPointerCapture = () => undefined;
  element.releasePointerCapture = () => undefined;
  element.hasPointerCapture = () => true;
  return element;
}

function editOpacity() {
  const layers = live().layers;
  api.dispatch({
    type: 'COMMIT_DOCUMENT_EDIT',
    payload: {
      updates: { layers: { ...layers, a: { ...layers.a!, opacity: 0.5 } } },
      historyItem: { id: 'outer', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'a', args: { opacity: 0.5 } },
    },
  });
}

/** A transition that appends nothing to History. It names the canvas the layer holds, which composing an edit replaces. */
const promote = () =>
  api.dispatch({
    type: 'PROMOTE_LAYER_PRESENTATIONS',
    payload: {
      promotions: [{ layerId: 'a', canvas: live().layers.a!.tmpCanvas!, bitmap: createMockImageBitmap(80, 60) }],
    },
  });

/** Runs `work` from the synchronous release of an accepted transition, whose sweep closes a raster nothing names. */
function duringRelease(work: () => void, transition: () => void = editOpacity) {
  const raster = createMockImageBitmap(3, 3);
  const close = vi.mocked(raster.close).mockImplementation(work);
  act(() => {
    api.store.adoptLayerBitmaps([raster]);
    transition();
  });
  expect(close).toHaveBeenCalledOnce();
}

const pointer = (element: HTMLElement, type: string, x: number, y: number, init: PointerEventInit = {}) =>
  fireEvent(
    element,
    new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, isPrimary: true, clientX: x, clientY: y, ...init })
  );

const enter = () => fireEvent.keyDown(document, { key: 'Enter' });

function expectRefused(lastEntry = 'outer') {
  expect(live().history.at(-1)?.id).toBe(lastEntry);
  expect(api.status).toMatchObject({
    refusal: { code: 'commit-refused' },
    scope: commandStatusScope(live()),
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  clearCommandStatus();
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.restoreAllMocks();
});

const magneticArgs = {
  toolName: 'feather-magnetic-lasso',
  antiAlias: true,
  edgeContrast: 10,
  featherRadius: 0,
  frequency: 0,
  magneticWidth: 1,
  smoothing: 0,
  snapStrength: 0,
};

describe('a path built click by click', () => {
  // The magnetic lasso read the picture, so only a transition that leaves the pixels alone keeps its path (PEWORK-2173).
  it.each([
    ['the polygonal lasso', PolygonClickToolArea as Area, { toolName: 'polygonal-lasso' }, editOpacity, 'outer'],
    ['the magnetic lasso', FeatherMagneticLassoToolArea as Area, magneticArgs, promote, 'open'],
  ])('is kept by %s when its finish is refused, and the next finish commits it', (_name, area, args, edit, last) => {
    const element = mount(area, args);
    for (const [x, y] of [
      [5, 5],
      [60, 5],
      [60, 50],
    ])
      pointer(element, 'pointerdown', x!, y!);
    expect(live().selectionDraft.status).toBe('draft');

    duringRelease(() => void enter(), edit);
    expectRefused(last);
    expect(live().selections).toHaveLength(0);
    expect(live().selectionDraft.status).toBe('draft');

    enter();
    expect(live().selections).toHaveLength(1);
    expect(live().selectionDraft.status).toBe('idle');
    expect(api.status).toBeNull();
  });

  it('is kept by the freehand lasso, whose stroke has ended', () => {
    const element = mount(PolygonClickToolArea as Area, { toolName: 'freehand-lasso' });
    pointer(element, 'pointerdown', 5, 5);
    pointer(element, 'pointermove', 60, 5);
    pointer(element, 'pointermove', 60, 50);
    duringRelease(() => void pointer(element, 'pointerup', 10, 50));
    expectRefused();
    expect(isDocumentGestureOpen()).toBe(false);
    enter();
    expect(live().selections).toHaveLength(1);
  });
});

describe('a one-press selection', () => {
  const rectangleArgs = {
    toolName: 'rectangular-selection',
    style: 'normal',
    fixedRatio: 1,
    fixedWidth: 10,
    fixedHeight: 10,
  };
  const quickArgs = { toolName: 'quick-selection', mode: 'add', size: 10, tolerance: 20 };
  const wandArgs = { toolName: 'magic-wand', tolerance: 20, smoothing: 0, contiguous: true };

  it.each([
    ['rectangle', RectangularSelectionToolArea as Area, rectangleArgs],
    ['ellipse', EllipticalSelectionToolArea as Area, { toolName: 'elliptical-selection' }],
    ['single row', SingleRowColumnMarqueeToolArea as Area, { toolName: 'single-row-marquee' }],
  ])('leaves no draft open when the release of a %s drag is refused', (_name, area, args) => {
    const element = mount(area, args);
    pointer(element, 'pointerdown', 10, 10);
    pointer(element, 'pointermove', 50, 40);
    expect(live().selectionDraft.status).toBe('draft');
    duringRelease(() => void pointer(element, 'pointerup', 50, 40));
    expectRefused();
    expect(live().selections).toHaveLength(0);
    expect(live().selectionDraft.status).toBe('idle');
    expect(isDocumentGestureOpen()).toBe(false);

    pointer(element, 'pointerdown', 10, 10);
    pointer(element, 'pointermove', 50, 40);
    pointer(element, 'pointerup', 50, 40);
    expect(live().selections).toHaveLength(1);
  });

  // Its stroke is already dropped when History moves under it, so the release is one of a promotion, which appends nothing.
  it('leaves no draft open when the release of a quick selection stroke is refused', () => {
    const element = mount(QuickSelectionToolArea as Area, quickArgs);
    pointer(element, 'pointerdown', 10, 10);
    pointer(element, 'pointermove', 50, 40);
    expect(live().selectionDraft.status).toBe('draft');
    duringRelease(() => void pointer(element, 'pointerup', 50, 40), promote);
    expect(api.status?.refusal.code).toBe('commit-refused');
    expect(live().selections).toHaveLength(0);
    expect(live().selectionDraft.status).toBe('idle');
    pointer(element, 'pointerdown', 10, 10);
    pointer(element, 'pointerup', 10, 10);
    expect(live().selections).toHaveLength(1);
  });

  it('keeps the selection and leaves no draft open when a quick selection that empties it is refused', async () => {
    const element = mount(QuickSelectionToolArea as Area, quickArgs);
    pointer(element, 'pointerdown', 10, 10);
    pointer(element, 'pointerup', 10, 10);
    const selected = live().selections;
    expect(selected).toHaveLength(1);
    // The accepted edit is composed in the background and holds the page, which the next stroke waits for (PEWORK-2053).
    const settled = () => act(() => vi.waitFor(() => expect(pageView().heavyHeld()).toBe(false)));
    await settled();

    const erase = () => {
      pointer(element, 'pointerdown', 10, 10, { altKey: true });
      expect(live().selectionDraft.status).toBe('draft');
    };
    erase();
    duringRelease(() => void pointer(element, 'pointerup', 10, 10, { altKey: true }), promote);
    expect(api.status?.refusal.code).toBe('commit-refused');
    expect(live().selections).toBe(selected);
    expect(live().selectionDraft.status).toBe('idle');

    await settled();
    erase();
    pointer(element, 'pointerup', 10, 10, { altKey: true });
    expect(live().selections).toHaveLength(0);
  });

  it('puts a moved single row back, and the next drag starts from there', () => {
    const element = mount(SingleRowColumnMarqueeToolArea as Area, { toolName: 'single-row-marquee' });
    pointer(element, 'pointerdown', 10, 20);
    pointer(element, 'pointerup', 10, 20);
    const before = live().selections[0]!.pos;

    pointer(element, 'pointerdown', 10, 20);
    pointer(element, 'pointermove', 10, 30);
    duringRelease(() => void pointer(element, 'pointerup', 10, 30));
    expectRefused();
    expect(live().selections.map(({ pos }) => pos)).toEqual([before]);
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);

    pointer(element, 'pointerdown', 10, 20);
    pointer(element, 'pointermove', 10, 30);
    pointer(element, 'pointerup', 10, 30);
    expect(live().selections.map(({ pos }) => pos.y)).toEqual([before.y + 10]);
  });

  it('leaves the document alone when a magic wand click is refused', async () => {
    const element = mount(MagicWandToolArea as Area, wandArgs);
    duringRelease(() => void pointer(element, 'pointerdown', 10, 10));
    expectRefused();
    expect(live().selectionDraft.status).toBe('idle');
    // The accepted edit is composed in the background and holds the page, which the wand waits for (PEWORK-2051).
    await act(() => vi.waitFor(() => expect(pageView().heavyHeld()).toBe(false)));
    pointer(element, 'pointerdown', 10, 10);
    expect(live().selections).toHaveLength(1);
  });

  it.each([
    ['rectangle', RectangularSelectionToolArea as Area, rectangleArgs],
    ['ellipse', EllipticalSelectionToolArea as Area, { toolName: 'elliptical-selection' }],
    ['polygonal lasso', PolygonClickToolArea as Area, { toolName: 'polygonal-lasso' }],
  ])('puts a selection moved with the %s tool back, and the next drag starts from there', (_name, area, args) => {
    const element = mount(area, args);
    const rectangle = createCommittedRectangleSelection({
      id: 'moved',
      rect: { x1: 10, y1: 10, x2: 40, y2: 30 },
      imageSize: size,
    })!;
    act(() => expect(api.selection.commitSelection(rectangle, 'create')).toBe(true));
    const before = live().selections[0]!.pos;

    pointer(element, 'pointerdown', 25, 20);
    pointer(element, 'pointermove', 30, 25);
    duringRelease(() => void pointer(element, 'pointerup', 30, 25));
    expectRefused();
    expect(live().selections[0]!.pos).toEqual(before);
    expect(readSelectionDragPreview()).toBeNull();
    expect(isDocumentGestureOpen()).toBe(false);

    pointer(element, 'pointerdown', 25, 20);
    pointer(element, 'pointermove', 30, 25);
    pointer(element, 'pointerup', 30, 25);
    expect(live().selections[0]!.pos).toMatchObject({ x: before.x + 5, y: before.y + 5 });
  });
});

it('answers whether a clear was accepted', () => {
  mount(PolygonClickToolArea as Area, { toolName: 'polygonal-lasso' });
  act(() => api.selection.selectAll());
  let refused: boolean | undefined;
  duringRelease(() => {
    refused = api.selection.clearSelections();
  });
  expect(refused).toBe(false);
  expect(live().selections).toHaveLength(1);
  act(() => expect(api.selection.clearSelections()).toBe(true));
  expect(live().selections).toHaveLength(0);
});

it('keeps the reason of a refusal that its own release raised', () => {
  mount(PolygonClickToolArea as Area, { toolName: 'polygonal-lasso' });
  let nested: boolean | undefined;
  duringRelease(
    () => {
      nested = api.selection.clearSelections();
    },
    () => api.selection.selectAll()
  );
  expect(nested).toBe(false);
  expect(live().selections).toHaveLength(1);
  expect(api.status).toMatchObject({ refusal: { code: 'commit-refused' }, scope: commandStatusScope(live()) });

  // The next accepted selection answers it.
  act(() => {
    const [selection] = live().selections;
    api.selection.commitSelection({ ...selection!, id: 'next' }, 'create');
  });
  expect(api.status).toBeNull();
});
