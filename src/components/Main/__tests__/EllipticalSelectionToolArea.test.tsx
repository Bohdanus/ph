import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { EllipticalSelectionToolArea } from '../EllipticalSelectionToolArea.tsx';
import {
  ELLIPTICAL_SELECTION_SOURCE_TOOL,
  type EllipticalSelectionToolArgs,
} from '../../../tools/ellipticalSelection.ts';
import { clearSelectionDragPreview, readSelectionDragPreview } from '../../../hooks/selection-drag-preview.ts';
import { isDocumentGestureOpen, readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { setTemporaryHandActive } from '../../../hooks/temporary-hand.ts';
import { getSelectionAbsolutePoints, hasSameSelectionGeometry, moveSelectionByDelta } from '../../../util/selection.ts';
import type { Point, Selection } from '../../../contexts/general-types.ts';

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
 * press took (`EllipticalSelectionToolArea.tsx:181`, `:221`, `:276`). A double that let every
 * event through would let a second pointer steer a drag it did not start, and every case below
 * would still pass.
 */
vi.mock('../../../hooks/usePointerPosition.ts', () => {
  const releasePointer = () => {
    pointerState.activePointer = null;
    pointerState.isMouseDown.current = false;
  };
  return {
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
        releasePointer();
        return true;
      }),
      releasePointer,
      getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
      isMouseDown: pointerState.isMouseDown,
    }),
  };
});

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

function singleSelectionEdit(): SelectionEdit {
  const edits = selectionEdits();
  expect(edits).toHaveLength(1);
  return edits[0];
}

function draftDispatches(): unknown[] {
  return (dispatchMock.mock.calls as unknown[][])
    .map(([action]) => action)
    .filter((action) => (action as { type: string }).type === 'START_SELECTION_DRAFT');
}

describe('EllipticalSelectionToolArea', () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.documentFrame = null;
    resetDocumentGestures();
    setTemporaryHandActive(false);
    // The drag channel is a module-level slot that outlives any one mount, so an entry a case
    // leaves behind is read by the ants loop of the NEXT one — which is the same reason
    // `document-gesture.ts` needs its own reset. Cleared on both sides of every case so neither a
    // leak out of one nor an inherited entry into another can be what an assertion below sees.
    clearSelectionDragPreview();
  });

  afterEach(() => {
    clearSelectionDragPreview();
    resetDocumentGestures();
    setTemporaryHandActive(false);
  });

  it('starts no selection draft for a press inside the active selection, because that press moves it', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });

    // The arm that returns before the draft dispatch (`EllipticalSelectionToolArea.tsx:155-165`).
    // A draft dispatched here would put a second, half-built selection into the store over the
    // one the drag is about to replace, and the drag's own commit would then resolve against a
    // selection the user never made.
    expect(draftDispatches()).toEqual([]);
    // The press is not a dead end either: it is the only route by which a committed selection
    // can be repositioned with this tool.
    expect(dispatchMock).not.toHaveBeenCalled();

    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    // One commit, and it is a MOVE: still exactly one selection, still carrying its own id. A
    // create would have appended a second, and the count is what distinguishes them.
    const edit = singleSelectionEdit();
    expect(edit.payload.updates.selections).toHaveLength(1);
    expect(edit.payload.updates.selections[0].id).toBe('selection-1');
    // The delta is document-space, and the frame is at the origin here, so the selection's own
    // origin moves by exactly what the pointer did.
    expect(edit.payload.updates.selections[0].pos).toEqual({ x: 20, y: 20, width: 200, height: 120 });
    expect(edit.payload.updates.activeSelectionId).toBe('selection-1');
  });

  it('starts the selection draft exactly once for a press on empty canvas', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });

    // The source tool is a BORROWED value, deliberately: `SelectionSourceTool` has no
    // `'elliptical-selection'` member, and borrowing `'magic-wand'` is the one borrowed value
    // that is also the right behaviour — it is what `drawSelectionAnchors` returns before painting
    // for, and what `findSelectionAnchorAtPoint` returns `null` for, and a tessellated ellipse must
    // carry neither per-vertex handles nor an anchor hit-test. `src/tools/ellipticalSelection.ts:37`-`:48`
    // is where that rule is stated once; the border itself no longer consults the source at all,
    // because the marching ants stroke every active selection whatever made it.
    // Pinned through the constant so the day the real member lands, this is the one place to read.
    expect(draftDispatches()).toEqual([
      { type: 'START_SELECTION_DRAFT', payload: { sourceTool: ELLIPTICAL_SELECTION_SOURCE_TOOL } },
    ]);
    expect(ELLIPTICAL_SELECTION_SOURCE_TOOL).toBe('magic-wand');
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it('commits one selection after leave and re-entry, with its points in document space', () => {
    // A crop moves the document's origin off the canvas origin, which is the only state in which
    // canvas and document coordinates differ. A commit that stored canvas points would place the
    // marquee 30px left of and 40px above where the user dragged it — off by exactly the frame
    // offset, so it would look right on an uncropped document and wrong on every cropped one.
    storeState.documentFrame = { x: 30, y: 40, width: 200, height: 120 };
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 10 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 80 });
    fireEvent.pointerLeave(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 80 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 220, clientY: 140 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 80 });

    // One commit for one drag, and the move in between wrote only the overlay: the store has
    // been untouched since the draft.
    const edit = singleSelectionEdit();
    const [selection] = edit.payload.updates.selections;
    expect(selection.geometry).toBe('polygon');
    expect(selection.lifecycle).toBe('committed');
    expect(selection.isActive).toBe(true);
    expect(selection.sourceTool).toBe(ELLIPTICAL_SELECTION_SOURCE_TOOL);
    expect(edit.payload.updates.activeSelectionId).toBe(selection.id);

    // The drag's rect in canvas space is (20,10) to (100,80), whose centre is (60,45). A
    // tessellated ellipse's vertex MEAN is exactly its centre for any vertex count, so the
    // centre recovered from the stored selection is the one number that says which space the
    // geometry is in. `pos` is the document-space origin of the normalised polygon and `points`
    // are relative to it, so the absolute centre is `pos` plus the mean of `points`.
    const centre = (axis: 'x' | 'y'): number => {
      const pts = selection.points.flat();
      return selection.pos[axis] + pts.reduce((sum, point) => sum + point[axis], 0) / pts.length;
    };

    // Document space: the canvas centre plus the frame origin. The canvas answer would be
    // (60, 45) and the test would fail, which is the whole claim.
    expect(centre('x')).toBeCloseTo(90, 6);
    expect(centre('y')).toBeCloseTo(85, 6);

    // And the far edge, independently of the centroid: the ellipse is inscribed in a rect whose
    // right edge is canvas x=100, so in document space its rightmost vertex is exactly 130 — the
    // first vertex sits at angle 0, so this one is exact rather than approximate. In canvas space
    // it would be exactly 100.
    const absolute: Point[] = getSelectionAbsolutePoints(selection);
    expect(Math.max(...absolute.map((point) => point.x))).toBe(130);
    // The tessellated polygon's leftmost vertex stops short of the rect's left edge by the chord
    // sagitta, so this one is a bound rather than a literal.
    expect(Math.min(...absolute.map((point) => point.x))).toBeGreaterThanOrEqual(50);
  });

  it('uses the pointer-up coordinate for the final Space-repositioned ellipse and releases ownership', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 10 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 1 });

    setTemporaryHandActive(true);
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 112, clientY: 89 });

    const selection = singleSelectionEdit().payload.updates.selections[0];
    const absolute = getSelectionAbsolutePoints(selection);
    const left = Math.min(...absolute.map((point) => point.x));
    const top = Math.min(...absolute.map((point) => point.y));
    const right = Math.max(...absolute.map((point) => point.x));
    const bottom = Math.max(...absolute.map((point) => point.y));
    expect(left).toBeGreaterThanOrEqual(32);
    expect(left).toBeLessThan(32.25);
    expect(top).toBeGreaterThanOrEqual(19);
    expect(top).toBeLessThan(19.25);
    expect(right).toBe(112);
    expect(bottom).toBeGreaterThan(88.75);
    expect(bottom).toBeLessThanOrEqual(89);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    [0, false],
    [1, true],
  ])('releases a repositioned draft at x=%i with positive area=%s', (endX, commits) => {
    const previous = { ...coveringSelection(), pos: { x: 150, y: 90, width: 10, height: 10 } };
    previous.points = [
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 },
      ],
    ];
    storeState.selections = [previous];
    storeState.activeSelectionId = previous.id;
    storeState.documentFrame = { x: 30, y: 40, width: 200, height: 120 };
    const toolArea = renderArea();
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
    setTemporaryHandActive(true);
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: endX, clientY: 40 });
    expect(selectionEdits()).toHaveLength(commits ? 1 : 0);
    expect(storeState.selections).toEqual([previous]);
    expect(isDocumentGestureOpen()).toBe(false);
    if (commits) {
      const points = getSelectionAbsolutePoints(singleSelectionEdit().payload.updates.selections.at(-1)!);
      expect(Math.min(...points.map((p) => p.x))).toBeCloseTo(30);
      expect(Math.max(...points.map((p) => p.x))).toBeCloseTo(31);
    } else {
      expect(dispatchMock).toHaveBeenCalledWith({ type: 'CANCEL_SELECTION_DRAFT' });
    }
  });

  it('cancels an unfinished create draft and releases ownership when the area unmounts', () => {
    const { container, unmount } = render(
      <EllipticalSelectionToolArea className="test-elliptical-selection-area" overlayCtxRef={{ current: null }} />
    );
    const toolArea = container.firstElementChild as HTMLDivElement;
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);

    unmount();

    expect(dispatchMock).toHaveBeenLastCalledWith({ type: 'CANCEL_SELECTION_DRAFT' });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('commits nothing for a marquee drag that never moved, and cancels the draft instead', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });

    // `resolveEllipseRect` returns null for a zero-extent box, so there is no ellipse to commit
    // — and the draft the press opened is closed rather than left half-built.
    expect(selectionEdits()).toEqual([]);
    expect(dispatchMock).toHaveBeenLastCalledWith({ type: 'CANCEL_SELECTION_DRAFT' });
  });

  it('commits nothing for a move drag that went out and came back to the press point', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const baseline = storeState.selections[0];
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    // OUT to (160, 100): the first frame's delta is (+60, +40).
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 160, clientY: 100 });
    // BACK to the press point: the second frame's delta is (-60, -40), and the two sum to zero.
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });

    expect(selectionEdits()).toEqual([]);

    // A one-frame drag on the same mount still commits its full displacement.
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    const [moved] = singleSelectionEdit().payload.updates.selections;
    expect(moved.pos).toEqual({ x: 20, y: 20, width: 200, height: 120 });
    expect(moved.pos).not.toEqual(baseline.pos);
  });

  // A cropped document, so canvas and document coordinates differ: client (70, 20) is document (100, 60).
  it.each([
    ['no move at all', [], [110, 60], { x: 40, y: 40 }],
    ['the release farther than the last move', [[90, 40]], [130, 80], { x: 60, y: 60 }],
    ['the release back past the press', [[130, 60]], [50, 0], { x: -20, y: -20 }],
  ])('moves the selection to the release coordinate with %s', (_path, moves, [upX, upY], pos) => {
    storeState.documentFrame = { x: 30, y: 40, width: 200, height: 120 };
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 70, clientY: 20 });
    for (const [clientX, clientY] of moves as number[][]) {
      fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX, clientY });
    }
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: upX, clientY: upY });

    const [moved] = singleSelectionEdit().payload.updates.selections;
    expect(moved.pos).toEqual({ ...pos, width: 200, height: 120 });
    expect(moved.points).toEqual(storeState.selections[0].points);
    expect(draftDispatches()).toEqual([]);
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('commits nothing when the release is back at the press, whatever the last move said', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 160, clientY: 100 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });

    expect(selectionEdits()).toEqual([]);
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('commits the whole drag for a move drag whose frames all travel the same way', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 100 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 160, clientY: 120 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 160, clientY: 120 });

    const [moved] = singleSelectionEdit().payload.updates.selections;
    expect(moved.pos).toEqual({ x: 60, y: 60, width: 200, height: 120 });
  });

  it('commits nothing for a selection drag whose last move had no delta', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const baseline = storeState.selections[0];
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 110, clientY: 70 });
    // A pointer that reports a move without changing position: the ordinary case of a device
    // rounding a drag onto the same pixel, and the only way a selection drag ends on a zero
    // delta. The move is real, so the run really does call `moveSelectionByDelta`.
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 110, clientY: 70 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 110, clientY: 70 });

    // Nothing, and the reason is arithmetic rather than a flag. Both move builders bump
    // `metadata.movedAtVersion` on EVERY call, so the selection the drag built is never deep-equal
    // to the one it came from — it is different AND geometrically identical at the same time. A
    // deep comparison could therefore never report "unchanged", and every `COMMIT_DOCUMENT_EDIT`
    // marks the document dirty and adds an undo step, so a drag that moved nothing would write a
    // history entry and label the file modified.
    expect(selectionEdits()).toEqual([]);

    // The control that makes the assertion above meaningful: the same zero delta through the
    // production builder, showing the marker moved while the geometry did not.
    const jittered = moveSelectionByDelta(baseline, { x: 0, y: 0 });
    expect(jittered).not.toBe(baseline);
    expect(jittered.metadata?.movedAtVersion).toBe(1);
    expect(jittered).not.toEqual(baseline);
    expect(hasSameSelectionGeometry(baseline, jittered)).toBe(true);
  });

  /**
   * THE tripwire for the border's ownership — inverted, because the ownership moved.
   *
   * The ants canvas is the selection border for EVERY selection tool, this one included, and not
   * for the polygon ones alone; the reasoning and Adobe's own selection-tools table behind that are
   * `Main.tsx:39`-`:51`. So the claim here is a NEGATIVE one: a committed selection sitting in the
   * store puts nothing on this overlay. The static stroke that used to stand here painted the same
   * selection twice, in two colours on two canvases, and the second copy could not follow the
   * pointer — which is why the move arm has no representation here at all and publishes instead.
   *
   * The fixture is a selection this tool ITSELF commits, carrying `ELLIPTICAL_SELECTION_SOURCE_TOOL`
   * rather than the polygonal lasso the shared fixture uses, so that the case stays about the tool
   * that produces the selection it is asked to ignore. `points` are NORMALIZED to the selection's
   * own origin and `pos` offsets them (`getSelectionAbsolutePoints`), so its border would have been
   * drawn at pos + points — the coordinate the first assertion below is written against, and the
   * one a re-added stroke would come back with.
   */
  it('paints no committed border on the tool overlay, because the ants canvas owns it', () => {
    storeState.selections = [
      {
        ...coveringSelection(),
        sourceTool: ELLIPTICAL_SELECTION_SOURCE_TOOL,
        pos: { x: 20, y: 30, width: 100, height: 60 },
        points: [
          [
            { x: 0, y: 0 },
            { x: 100, y: 0 },
            { x: 100, y: 60 },
            { x: 0, y: 60 },
          ],
        ],
      },
    ];
    storeState.activeSelectionId = 'selection-1';
    const ctx = createOverlayContext();
    const toolArea = renderArea(ctx);

    // The mount repaint is the observation. Not one dash, not one vertex, not one `arc`: this
    // overlay paints the live marquee or nothing at all.
    expect(ctx.moveTo).not.toHaveBeenCalledWith(20, 30);
    expect(ctx.lineTo).not.toHaveBeenCalled();
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.setLineDash).not.toHaveBeenCalled();
    expect(ctx.arc).not.toHaveBeenCalled();

    // The control that makes those five mean something: the SAME context, on the SAME mount,
    // strokes the dashed marquee as soon as a NEW ellipse is being dragged — and the committed
    // selection's own corner is still absent from it. So the overlay is not silent because it
    // cannot paint; it is silent about the committed border specifically.
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });

    expect(ctx.setLineDash).toHaveBeenCalledWith([6, 4]);
    expect(ctx.stroke).toHaveBeenCalled();
    expect(ctx.moveTo).not.toHaveBeenCalledWith(20, 30);
  });

  it('publishes the DRAGGED selection to the ants channel, and the release clears it', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    // The press alone publishes nothing: a preview exists only once a frame has run, and the ants
    // have the committed selection to paint until then.
    expect(readSelectionDragPreview()).toBeNull();

    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    // `follow`, not `marquee`: the ants must keep showing THIS selection's border and hold its dash
    // while it moves, rather than clearing their canvas for a draft nobody drew. And the geometry
    // is the dragged one — the stored baseline was at (0, 0) and the pointer moved it by (20, 20).
    expect(readSelectionDragPreview()).toEqual({
      kind: 'follow',
      selection: expect.objectContaining({
        id: 'selection-1',
        pos: { x: 20, y: 20, width: 200, height: 120 },
      }),
    });

    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    // The slot is a module-level variable that outlives the gesture, so the release is what gives
    // the ants their crawl back; a stale `follow` would freeze the border for every later tool.
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('clears the ants channel on the abort route, which leaves the store holding the un-moved band', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    // Read before the abort, so the `null` below is a clearing rather than a slot that was empty.
    expect(readSelectionDragPreview()).not.toBeNull();

    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    expect(readSelectionDragPreview()).toBeNull();
    // Nothing was committed either, and nothing needed to be: the store still shows the un-moved
    // selection, so the ants pick its geometry up again the moment the preview above is gone.
    expect(selectionEdits()).toEqual([]);
  });

  it('clears the ants channel on unmount, which is the route that looks least like a gesture', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    // Rendered here rather than through `renderArea` because this is the one case that needs the
    // `unmount` handle; every other case only wants the element.
    const { container, unmount } = render(
      <EllipticalSelectionToolArea className="test-elliptical-selection-area" overlayCtxRef={{ current: null }} />
    );
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(readSelectionDragPreview()).not.toBeNull();

    unmount();

    // Nothing about an unmount looks like a pointer event, so this is the route that gets dropped
    // when the other three are wired. The slot outlives the mount; an entry left in it would freeze
    // the ants on a selection this tool no longer serves.
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('clears the ants channel on unmount, which is the route that looks least like a gesture', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    // Rendered here rather than through `renderArea` because this is the one case that needs the
    // `unmount` handle; every other case only wants the element.
    const { container, unmount } = render(
      <EllipticalSelectionToolArea className="test-elliptical-selection-area" overlayCtxRef={{ current: null }} />
    );
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(readSelectionDragPreview()).not.toBeNull();

    unmount();

    // Nothing about an unmount looks like a pointer event, so this is the route that gets dropped
    // when the other three are wired. The slot outlives the mount; an entry left in it would freeze
    // the ants on a selection this tool no longer serves.
    expect(readSelectionDragPreview()).toBeNull();
  });

  it('cancels a create drag via pointerCancel (abortDrag)', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(dispatchMock).toHaveBeenLastCalledWith({ type: 'CANCEL_SELECTION_DRAFT' });
    expect(readSelectionDragPreview()).toBeNull();
    // The overlay is cleared but the committed selection stays
    expect(selectionEdits()).toEqual([]);
  });

  it('cancels a move drag via pointerCancel and restores the original selection', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(readSelectionDragPreview()).not.toBeNull();

    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });

    expect(readSelectionDragPreview()).toBeNull();
    expect(selectionEdits()).toEqual([]);
    // The store still shows the un-moved selection
    expect(storeState.selections[0].pos).toEqual({ x: 0, y: 0, width: 200, height: 120 });
  });

  it('cancels a new marquee on capture loss and accepts another drag', () => {
    const ctx = createOverlayContext();
    const toolArea = renderArea(ctx);
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 30 });
    fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 120, clientY: 80 });
    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 1 });
    expect(ctx.stroke).toHaveBeenCalled();
    vi.mocked(ctx.clearRect).mockClear();

    fireEvent.lostPointerCapture(toolArea, { pointerId: 2 });
    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 1 });
    expect(pointerState.activePointer).toBe(1);
    expect(ctx.clearRect).not.toHaveBeenCalled();

    fireEvent.lostPointerCapture(toolArea, { pointerId: 1 });
    expect(readDocumentGesture()).toBeNull();
    expect(pointerState.activePointer).toBeNull();
    expect(ctx.clearRect).toHaveBeenCalled();
    expect(dispatchMock.mock.calls).toEqual([
      [{ type: 'START_SELECTION_DRAFT', payload: { sourceTool: ELLIPTICAL_SELECTION_SOURCE_TOOL } }],
      [{ type: 'CANCEL_SELECTION_DRAFT' }],
    ]);

    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(selectionEdits()).toEqual([]);
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 3, clientX: 40, clientY: 30 });
    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 3 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 3, clientX: 120, clientY: 80 });
    fireEvent.lostPointerCapture(toolArea, { pointerId: 3 });
    expect(readDocumentGesture()).toBeNull();
    expect(selectionEdits()).toHaveLength(1);
    expect(dispatchMock.mock.calls.map(([action]) => action.type)).toEqual([
      'START_SELECTION_DRAFT',
      'CANCEL_SELECTION_DRAFT',
      'START_SELECTION_DRAFT',
      'COMMIT_DOCUMENT_EDIT',
    ]);
  });

  it('drops the moving preview on capture loss and preserves the committed selection', () => {
    const selection = coveringSelection();
    storeState.selections = [selection];
    storeState.activeSelectionId = selection.id;
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 120, clientY: 80 });
    const preview = { kind: 'follow', selection: moveSelectionByDelta(selection, { x: 20, y: 20 }) };
    expect(readSelectionDragPreview()).toEqual(preview);

    fireEvent.lostPointerCapture(toolArea, { pointerId: 2 });
    expect(readSelectionDragPreview()).toEqual(preview);
    fireEvent.lostPointerCapture(toolArea, { pointerId: 1 });
    expect(readSelectionDragPreview()).toBeNull();
    expect(readDocumentGesture()).toBeNull();
    expect(pointerState.activePointer).toBeNull();
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(selectionEdits()).toEqual([]);
    expect(draftDispatches()).toEqual([]);
    expect(storeState.selections[0].pos).toEqual({ x: 0, y: 0, width: 200, height: 120 });
  });

  it('unmounts during a move drag and cancels the preview', () => {
    storeState.selections = [coveringSelection()];
    storeState.activeSelectionId = 'selection-1';
    const { container, unmount } = render(
      <EllipticalSelectionToolArea className="test-elliptical-selection-area" overlayCtxRef={{ current: null }} />
    );
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(readSelectionDragPreview()).not.toBeNull();

    unmount();

    expect(readSelectionDragPreview()).toBeNull();
    // The store still shows the un-moved selection
    expect(selectionEdits()).toEqual([]);
  });

  it.fails('pointerCancel with wrong pointerId does nothing', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);

    // Different pointerId should be ignored
    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 2, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(true);
    expect(readSelectionDragPreview()).not.toBeNull();
  });

  it.fails('pointerUp with wrong pointerId does nothing', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);

    // Different pointerId should be ignored
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 2, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(true);
    expect(readSelectionDragPreview()).not.toBeNull();
    expect(selectionEdits()).toEqual([]);
  });

  it.fails('pointerMove with wrong pointerId does nothing', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    expect(isDocumentGestureOpen()).toBe(true);

    // Different pointerId should be ignored
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 2, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(true);
    expect(readSelectionDragPreview()).not.toBeNull();
  });

  it('ignores non-primary mouse button on pointerDown', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 1, pointerId: 1, clientX: 100, clientY: 60 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(draftDispatches()).toEqual([]);
  });

  it('ignores non-primary mouse button on pointerUp', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 1, pointerId: 1, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(true);
    expect(selectionEdits()).toEqual([]);
  });

  it('ignores non-primary mouse button on pointerCancel', () => {
    const toolArea = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 80 });
    fireEvent.pointerCancel(toolArea, { button: 1, pointerId: 1, clientX: 120, clientY: 80 });

    expect(isDocumentGestureOpen()).toBe(false);
  });

  describe('the drag preview is published only while a document gesture claim is open', () => {
    /** Every observation: a non-null preview with no open claim is the violation. */
    const observe = (seen: { preview: boolean; claim: boolean }[]) => {
      seen.push({ preview: readSelectionDragPreview() !== null, claim: isDocumentGestureOpen() });
    };

    it.each(['pointerUp', 'pointerCancel'] as const)('a move drag ended by %s', (ending) => {
      storeState.selections = [coveringSelection()];
      storeState.activeSelectionId = 'selection-1';
      const toolArea = renderArea();
      const seen: { preview: boolean; claim: boolean }[] = [];

      observe(seen);
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
      observe(seen);
      for (const x of [105, 120, 140]) {
        fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: 80 });
        observe(seen);
      }
      fireEvent[ending](toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 80 });
      observe(seen);

      expect(
        seen.filter((point) => point.preview && !point.claim),
        'a preview was visible without a claim'
      ).toEqual([]);
      expect(
        seen.some((point) => point.preview),
        'the drag did publish'
      ).toBe(true);
      expect(readSelectionDragPreview()).toBeNull();
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('a create drag never shows a preview without the claim', () => {
      const toolArea = renderArea();
      const seen: { preview: boolean; claim: boolean }[] = [];
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
      observe(seen);
      for (const x of [105, 120, 140]) {
        fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: x, clientY: 80 });
        observe(seen);
      }
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 140, clientY: 80 });
      observe(seen);
      expect(seen.filter((point) => point.preview && !point.claim)).toEqual([]);
      expect(readSelectionDragPreview()).toBeNull();
      expect(isDocumentGestureOpen()).toBe(false);
    });
  });
});
