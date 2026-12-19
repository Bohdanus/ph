// Reviewer test for PEWORK-620 / 7a938135d (EllipticalSelectionToolArea): a REFUSED document gesture claim starts nothing.
// Passes at HEAD (8e48be410). Fails on the mutant that ignores the claim result in handlePointerDown:
//   `if (!claimDocumentGesture('elliptical-selection', pointerId)) return;`  ->  `claimDocumentGesture('elliptical-selection', pointerId);`
// (that mutant survives all eight 7a938135d test files: the Polygon, Single row/column and Rectangular areas have a
// refused-claim test, the Elliptical area has none). Intended destination:
//   src/components/Main/__tests__/EllipticalSelectionToolArea.refused-claim.test.tsx
// The mocks above the describe are copied from EllipticalSelectionToolArea.test.tsx so the file stands alone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';
import { type EllipticalSelectionToolArgs } from '../../../tools/ellipticalSelection.ts';
import { clearSelectionDragPreview, readSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  readDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import type { Selection } from '../../../contexts/general-types.ts';

const dispatchMock = vi.hoisted(() => vi.fn());
const pointerState = vi.hoisted(() => ({ isMouseDown: { current: false }, activePointer: null as number | null }));
const storeState = vi.hoisted(
  (): {
    selections: Selection[];
    activeSelectionId: string | null;
    documentFrame: { x: number; y: number; width: number; height: number } | null;
  } => ({ selections: [], activeSelectionId: null, documentFrame: null })
);

/**
 * `useSelectionHistory` is NOT mocked, and that is the point: the commit this file pins is the
 * real one, so a gesture that should write nothing is observed as the absence of a
 * `COMMIT_DOCUMENT_EDIT` rather than as the absence of a mock call. The store mock therefore
 * carries every field the single-writer hook destructures, not only the ones the tool area reads
 * — `history` / `historyIndex` are the legacy append point it plans against, and omitting them
 * would make every commit read as a corrupt timeline.
 */
vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 200, height: 120 },
      get selections() {
        return storeState.selections;
      },
      get activeSelectionId() {
        return storeState.activeSelectionId;
      },
      get documentFrame() {
        return storeState.documentFrame;
      },
      history: [],
      historyIndex: 0,
      getCurrentState: () => ({
        selections: storeState.selections,
        activeSelectionId: storeState.activeSelectionId,
        totalSize: { width: 200, height: 120 },
        documentFrame: storeState.documentFrame,
        history: [],
        historyIndex: 0,
      }),
    },
    dispatchMock,
  ],
}));

/**
 * `getToolArgs` is keyed by tool name, and the key is load-bearing: returning `null` for a name
 * that is not this file's is what makes a neighbouring area's args unreachable, and a mock that
 * ignored the name would let a wrong key mount a working marquee.
 */
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: (toolName: string) =>
      toolName === 'elliptical-selection'
        ? ({
            toolName: 'elliptical-selection',
            style: 'normal',
            fixedRatio: 1,
            fixedWidth: 80,
            fixedHeight: 60,
          } as EllipticalSelectionToolArgs)
        : null,
  }),
}));

/**
 * A faithful stand-in for the real `usePointerPosition` capture contract: the first `pointerDown`
 * claims the pointer, and only that pointer's move/up are valid.
 *
 * The pointer ID matters more here than in the paint areas, because this surface carries the id
 * on its own drag record and refuses a move, a release or an abort whose id is not the one the
 * press took (the move, release and abort handlers of `EllipticalSelectionToolArea`). A double that let every
 * event through would let a second pointer steer a drag it did not start, and every case below
 * would still pass.
 */
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0) return false;
      if (pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.isMouseDown.current = true;
      return true;
    }),
    isPointerMoveValid: vi.fn(() => pointerState.activePointer !== null && pointerState.isMouseDown.current),
    isPointerUpValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0) return false;
      if (pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
      return true;
    }),
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: pointerState.isMouseDown,
  }),
}));

/**
 * The tool overlay is one 2D context for the whole session, and this area repaints it on mount,
 * on every move and on every release. A context short of these calls would make the repaint a
 * `TypeError`, which is a failure that says nothing about the behaviour under test.
 */
function createOverlayContext() {
  return {
    canvas: { width: 200, height: 120 },
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    setLineDash: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
}

/** A committed polygon covering the whole 200x120 document, with the document frame at (0,0). */
const coveringSelection = (): Selection => ({
  id: 'selection-1',
  isActive: true,
  geometry: 'polygon',
  sourceTool: 'polygonal-lasso',
  lifecycle: 'committed',
  pos: { x: 0, y: 0, width: 200, height: 120 },
  points: [
    [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 120 },
      { x: 0, y: 120 },
    ],
  ],
});

const renderArea = (ctx = createOverlayContext()) => {
  const { container } = render(
    <EllipticalSelectionToolArea className="test-elliptical-selection-area" overlayCtxRef={{ current: ctx }} />
  );

  return container.firstElementChild as HTMLDivElement;
};

/**
 * One `COMMIT_DOCUMENT_EDIT` the mocked dispatch received. `durableEntry` is deliberately not
 * narrowed: the store publishes the planned entry only when its durable document still describes
 * the timeline the plan was made against, and the append boundary's failure fallback omits it
 * entirely — both are correct, so the pin asserts the contract the two paths share.
 */
type SelectionEdit = {
  type: string;
  payload: {
    historyItem: { actionName: string; id: string };
    updates: { selections: Selection[]; activeSelectionId: string | null };
  };
};

function selectionEdits(): SelectionEdit[] {
  return (dispatchMock.mock.calls as unknown[][])
    .map(([action]) => action as SelectionEdit)
    .filter((action) => action.type === 'COMMIT_DOCUMENT_EDIT');
}

function draftDispatches(): unknown[] {
  return (dispatchMock.mock.calls as unknown[][])
    .map(([action]) => action)
    .filter((action) => (action as { type: string }).type === 'START_SELECTION_DRAFT');
}

describe('EllipticalSelectionToolArea when another gesture already holds the document', () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.documentFrame = null;
    resetDocumentGestures();
    clearSelectionDragPreview();
  });

  afterEach(() => {
    clearSelectionDragPreview();
    resetDocumentGestures();
  });

  it('a press that would MOVE the selection starts no drag, publishes no preview and commits nothing', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    expect(claimDocumentGesture('paint-stroke', 11)).toBe(true);
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    for (const x of [105, 120, 140]) {
      fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: 80 });
      expect(readSelectionDragPreview(), `preview after move to ${x}`).toBeNull();
    }
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 80 });

    expect(readSelectionDragPreview()).toBeNull();
    expect(selectionEdits()).toEqual([]);
    expect(draftDispatches()).toEqual([]);
    expect(readDocumentGesture()).toEqual({ kind: 'paint-stroke', pointerId: 11 });
  });

  it('a press that would CREATE a selection starts no drag, no draft and no commit', () => {
    expect(claimDocumentGesture('paint-stroke', 11)).toBe(true);
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 90 });

    expect(draftDispatches()).toEqual([]);
    expect(selectionEdits()).toEqual([]);
    expect(readSelectionDragPreview()).toBeNull();
    expect(readDocumentGesture()).toEqual({ kind: 'paint-stroke', pointerId: 11 });
  });

  it('a refused press takes no pointer: once the other claim ends, the next press is accepted', () => {
    expect(claimDocumentGesture('paint-stroke', 11)).toBe(true);
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    expect(pointerState.activePointer).toBeNull();
    releaseDocumentGesture('paint-stroke', 11);

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2, clientX: 100, clientY: 60 });
    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 2 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 2, clientX: 100, clientY: 60 });
    expect(isDocumentGestureOpen()).toBe(false);
  });
});
