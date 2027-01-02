import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { EraserToolArea } from '../EraserToolArea.tsx';
import { readBacking } from '../../../contexts/background-layer.ts';
import {
  isDocumentGestureOpen,
  readDocumentGesture,
  resetDocumentGestures,
  claimDocumentGesture,
  releaseDocumentGesture,
} from '../../../hooks/document-gesture.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import type { Point, Selection } from '../../../contexts/general-types.ts';
import type { HistoryItem } from '../../../contexts/history-types.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';

const updateLayerByToolMock = vi.hoisted(() =>
  vi.fn((_params: { id?: string; toolArgs: Record<string, unknown> }) => Promise.resolve(true))
);
const tempUpdateLayerMock = vi.hoisted(() =>
  vi.fn((_params: { id?: string; toolArgs: Record<string, unknown> }) => Promise.resolve(true))
);
const cancelLayerPreviewMock = vi.hoisted(() => vi.fn());
const previewState = vi.hoisted(() => ({ current: {} as Record<string, { layer: unknown }> }));
const createLayerFromToolMock = vi.hoisted(() => vi.fn());
const pointerState = vi.hoisted(() => ({ isMouseDown: { current: false }, activePointer: null as number | null }));
const storeState = vi.hoisted(
  (): {
    documentFrame: { x: number; y: number; width: number; height: number } | null;
    layers: LayersRecord;
    activeLayerId: string | null;
    selections: Selection[];
    activeSelectionId: string | null;
    backgroundColor: string;
    documentRevision: number;
    historyIndex: number;
    branchRevision: number;
    history: HistoryItem[];
  } => ({
    backgroundColor: '#ffffff',
    documentRevision: 1,
    historyIndex: 0,
    branchRevision: 0,
    history: [],
    documentFrame: null,
    layers: {},
    activeLayerId: null,
    selections: [],
    activeSelectionId: null,
  })
);
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({
  toolArgs: { toolName: 'eraser', mode: 'pencil', alpha: 1, color: '#000000', lineWidth: 10, points: [] },
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 300, height: 200 },
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentFrame() {
        return storeState.documentFrame;
      },
      get selections() {
        return storeState.selections;
      },
      get activeSelectionId() {
        return storeState.activeSelectionId;
      },
      documentId: 'document',
      get documentRevision() {
        return storeState.documentRevision;
      },
      get backgroundColor() {
        return storeState.backgroundColor;
      },
      get history() {
        return storeState.history;
      },
      previewLayers: previewState,
      getCurrentState: () => ({
        documentId: 'document',
        documentRevision: storeState.documentRevision,
        historyIndex: storeState.historyIndex,
        branchRevision: storeState.branchRevision,
        activeLayerId: storeState.activeLayerId,
        layers: storeState.layers,
        history: storeState.history,
        backgroundColor: storeState.backgroundColor,
      }),
    },
    vi.fn(),
  ],
}));

/**
 * `createLayerFromTool` is present in the mock on purpose even though the component must never
 * reach it. A `useLayers` mock that simply omitted it would make the dead-eraser bug a `TypeError`
 * rather than an assertion, and a test that cannot fail on the defect is not a pin.
 */
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    updateLayerByTool: updateLayerByToolMock,
    tempUpdateLayer: (params: { id?: string; toolArgs: Record<string, unknown> }) => {
      const preview = { layer: { id: params.id, toolArgs: params.toolArgs } };
      if (params.id) previewState.current[params.id] = preview;
      return tempUpdateLayerMock(params);
    },
    cancelLayerPreview: (id?: string) => {
      cancelLayerPreviewMock(id);
      if (id) delete previewState.current[id];
    },
    createLayerFromTool: createLayerFromToolMock,
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

/**
 * A faithful stand-in for the real `usePointerPosition` capture contract: the first `pointerDown`
 * claims the pointer, and only that pointer's move/up are valid. A mock that let every event
 * through would make "a stray pointerup with no gesture in flight commits a stroke" unobservable,
 * which is exactly the shape the guards exist to prevent. The pointer ID is tracked rather than a
 * boolean, so "a foreign pointer's release must not hand the document back" is observable too —
 * which the document gesture gate below pins.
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
    releasePointer: vi.fn(() => {
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
    }),
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: pointerState.isMouseDown,
  }),
}));

const makeLayer = (id: string, pos: Layer['pos']): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  operations: [],
});

const renderArea = () => {
  const { container, unmount } = render(<EraserToolArea className="test-eraser-area" />);
  return { toolArea: container.firstElementChild as HTMLDivElement, unmount };
};

const settleCommit = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

const stroke = (toolArea: HTMLDivElement, from: number[], ...to: number[][]) => {
  fireEvent.pointerDown(toolArea, { button: 0, clientX: from[0], clientY: from[1] });
  for (const [clientX, clientY] of to) {
    fireEvent.pointerMove(toolArea, { button: 0, clientX, clientY });
  }
  const [lastX, lastY] = to[to.length - 1] ?? from;
  fireEvent.pointerUp(toolArea, { button: 0, clientX: lastX, clientY: lastY });
};
describe('EraserToolArea', () => {
  beforeEach(() => {
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();
    cancelLayerPreviewMock.mockClear();
    previewState.current = {};
    createLayerFromToolMock.mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.documentRevision = 1;
    storeState.historyIndex = 0;
    storeState.branchRevision = 0;
    storeState.history = [];
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
    storeState.selections = [];
    storeState.activeSelectionId = null;
    toolState.toolArgs = {
      toolName: 'eraser',
      mode: 'pencil',
      alpha: 1,
      color: '#000000',
      lineWidth: 10,
      points: [],
    };
  });

  it('edits the active layer instead of creating one', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [40, 50], [120, 80], [200, 110]);

    // The assertion that would have caught the dead eraser. `DrawToolArea` commits through
    // `createLayerFromTool`, which yields a NEW layer holding a transparent hole — that composites
    // as nothing, so the tool would be selectable, draggable and visibly inert.
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);

    // The target id is captured at press time so a delayed result cannot drift onto a new active layer.
    const [params] = updateLayerByToolMock.mock.calls[0] as [{ id?: unknown; toolArgs: Record<string, unknown> }];
    expect(params.id).toBe('base');
    expect(params.toolArgs).toMatchObject({ toolName: 'eraser', mode: 'pencil', lineWidth: 10, flow: 100 });
  });

  it('records one commit per gesture rather than one per pointer event', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [10, 20], [30, 50], [60, 70], [90, 100], [120, 130], [150, 160]);

    // Four pointer moves and a release. A commit per pointer event is the exact defect the
    // architecture constraints forbid, and it would make a single stroke five history states.
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
  });

  it('records one commit for a click that never moves', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [70, 70]);

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    const [params] = updateLayerByToolMock.mock.calls[0] as [{ toolArgs: { points: { x: number; y: number }[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 70, y: 70 }]);
  });

  it('commits the stroke in the active layer local frame and never crops it', () => {
    storeState.layers = { base: makeLayer('base', { x: 30, y: 20, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
    const { toolArea } = renderArea();

    stroke(toolArea, [40, 50], [120, 80], [200, 110]);

    // `updateLayerByTool` takes no `pos`, so the layer cannot be resized by a stroke. The points
    // are shifted into the layer's own frame and the stroke is NOT cropped to its bounding box the
    // way `DrawToolArea` does — cropping would shrink the destination out from under the erase.
    const [params] = updateLayerByToolMock.mock.calls[0] as [{ toolArgs: { points: { x: number; y: number }[] } }];
    expect(params.toolArgs.points).toEqual([
      { x: 10, y: 30 },
      { x: 90, y: 60 },
      { x: 170, y: 90 },
    ]);
  });

  it('converts canvas coordinates through the document frame before reaching the layer', () => {
    storeState.documentFrame = { x: 10, y: 15, width: 300, height: 200 };
    storeState.layers = { base: makeLayer('base', { x: 10, y: 15, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
    const { toolArea } = renderArea();

    stroke(toolArea, [40, 50], [120, 80]);

    const [params] = updateLayerByToolMock.mock.calls[0] as [{ toolArgs: { points: { x: number; y: number }[] } }];
    expect(params.toolArgs.points).toEqual([
      { x: 40, y: 50 },
      { x: 120, y: 80 },
    ]);
  });

  it('snapshots every selection contour into the eraser raster coordinate space', () => {
    storeState.documentFrame = { x: 10, y: 20, width: 300, height: 200 };
    storeState.layers = { base: makeLayer('base', { x: 10, y: 20, width: 300, height: 200 }) };
    storeState.selections = [
      {
        id: 'compound',
        points: [
          [
            { x: 1, y: 1 },
            { x: 5, y: 1 },
            { x: 5, y: 5 },
            { x: 1, y: 5 },
          ],
          [
            { x: 2, y: 2 },
            { x: 4, y: 2 },
            { x: 4, y: 4 },
            { x: 2, y: 4 },
          ],
        ],
        isActive: true,
        pos: { x: 9, y: 19, width: 6, height: 6 },
        geometry: 'polygon',
        sourceTool: 'magic-wand',
      },
    ];
    storeState.activeSelectionId = 'compound';
    const { toolArea } = renderArea();

    stroke(toolArea, [1, 1], [2, 2]);

    const [params] = updateLayerByToolMock.mock.calls[0] as [{ toolArgs: { selection: unknown } }];
    expect(params.toolArgs.selection).toEqual({
      points: [
        [
          { x: 0, y: 0 },
          { x: 4, y: 0 },
          { x: 4, y: 4 },
          { x: 0, y: 4 },
        ],
        [
          { x: 1, y: 1 },
          { x: 3, y: 1 },
          { x: 3, y: 3 },
          { x: 1, y: 3 },
        ],
      ],
      featherRadius: 0,
      antiAlias: true,
    });
  });

  it('ignores a stroke that starts with a non-primary mouse button', () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 2, clientX: 10, clientY: 20 });
    fireEvent.pointerUp(toolArea, { button: 2, clientX: 60, clientY: 70 });

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
  });

  it('ignores pointer movement before the button goes down', () => {
    const { toolArea } = renderArea();

    fireEvent.pointerMove(toolArea, { button: 0, clientX: 30, clientY: 50 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 30, clientY: 50 });

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('commits nothing when there is no active layer', () => {
    storeState.activeLayerId = null;
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('ignores the gesture when the current tool is not the eraser', () => {
    toolState.toolArgs = {
      toolName: 'draw',
      alpha: 1,
      color: '#000000',
      penType: 'pen',
      lineWidth: 10,
      points: [],
    };
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
  });

  it('coalesces a burst of pointer moves into exactly one live-layer write', () => {
    // The faked clock does NOT confine itself to this test, and the reason it is
    // confined is THIS REPO, not Vitest: `src/test/setup.ts:8` has an
    // `afterEach(() => { cleanup(); vi.useRealTimers(); })`, so the clock is restored
    // after every test in every file. The runner does not do this — measured both
    // ways with a two-test probe, one faking the clock and the next reporting
    // `vi.isFakeTimers()`: with that setup file `false` and both pass, and with a
    // config that omits it `true` and the second test FAILS. Vitest's own teardown
    // restores timers per FILE, not per test, and `isolate: true` is what closes the
    // cross-file direction, not the pool choice.
    //
    // So there is deliberately no `afterEach(() => vi.useRealTimers())` here, and
    // adding one would be noise that reads as a fix. But the guarantee is only as
    // strong as its owner: if `src/test/setup.ts` loses that line, every test after
    // this one in this file inherits a faked clock, and the next reader who trusts
    // this comment instead of the setup file will be wrong. A grep for
    // `useFakeTimers` without a matching `useRealTimers` in the same file reports
    // this as a leak; it is not one, and an earlier pass of this file's own audit
    // reported it as one and wrote a guard for it that could not have failed (it was
    // reverted before it reached a commit, so nothing shipped).
    //
    // Ask with `vi.isFakeTimers()` rather than by waiting on a timer: under a faked
    // clock a `setTimeout` does not merely run late, it does not run, and a test
    // that waits for one fails as a TIMEOUT, which reads like a slow machine rather
    // than like a leak.
    vi.useFakeTimers();
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 30, clientY: 50 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 60, clientY: 70 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 90, clientY: 90 });

    // One write for four events: the pipeline is a flood fill plus a layer-sized canvas, so
    // running it per pointer event is the difference between a smooth stroke and a stuttering
    // one. The ACCUMULATED path is what makes the single write correct — `commit: 'raster'`
    // REPLACES the layer's pixels, so one write carrying only the newest point erases one point.
    vi.advanceTimersByTime(20);

    // The press paints synchronously — it is the only paint a click ever gets — and the three
    // moves share one frame. Two writes, not four: the pipeline is a flood fill plus a
    // layer-sized canvas, so running it per pointer event is the difference between a smooth
    // stroke and a stuttering one.
    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(2);
    const [coalesced] = tempUpdateLayerMock.mock.calls[1] as [{ toolArgs: { points: unknown[] } }];
    // The ACCUMULATED path is what makes the single write correct: `commit: 'raster'`
    // REPLACES the layer's pixels, so one write carrying only the newest point erases one point.
    expect(coalesced.toolArgs.points).toHaveLength(4);
  });

  it('flushes the pending preview on pointer up instead of dropping it', () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 60 });
    tempUpdateLayerMock.mockClear();

    // The queued frame is the one that would paint the last point, so the release flushes it
    // before cancelling. Cancelling without flushing silently drops the tail of every stroke.
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 60 });

    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(1);
  });

  it('releases the frame slot on release, so a second stroke previews again', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [10, 20], [30, 50]);
    tempUpdateLayerMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2, clientX: 60, clientY: 70 });

    // Cancelling the frame without also clearing the slot would leave it permanently non-null,
    // and every later stroke's preview would be dropped without a word.
    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(1);
  });

  it('does not commit a second time for a release with no gesture in flight', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [10, 20], [30, 50]);
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 80, clientY: 90 });

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh preview after a stroke was committed', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [10, 20], [30, 50]);
    tempUpdateLayerMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 3, clientX: 100, clientY: 100 });

    // One point, not the tail of the previous stroke. A points array that survived the commit
    // would re-erase everything already erased on every later stroke.
    const [press] = tempUpdateLayerMock.mock.calls[0] as [{ toolArgs: { points: { x: number; y: number }[] } }];
    expect(press.toolArgs.points).toEqual([{ x: 100, y: 100 }]);
  });

  it('cancels the pending preview frame on unmount', () => {
    const { toolArea, unmount } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 60 });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame');
    tempUpdateLayerMock.mockClear();

    unmount();

    // A frame left pending across an unmount would write to a layer this component no longer
    // owns. `ShapeToolArea` and `useRect` carry the same gap; this is defence in depth.
    expect(cancel).toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
  });

  it('renders a div carrying the supplied className and the draw cursor', () => {
    const { container } = render(<EraserToolArea className="test-eraser-area" />);

    expect(container.firstElementChild).toHaveClass('test-eraser-area', 'cursor-draw');
  });
});

describe('the Background', () => {
  const backgroundLayer = () => ({ ...makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }), isBedrock: true });
  const blankEntry = (opacity: number): HistoryItem => ({
    id: 'created',
    layerId: 'base',
    actionName: 'new layer',
    layerSource: { kind: 'blank', color: '#ffffff', opacity, isBedrock: true, size: { width: 300, height: 200 } },
  });
  const paintOf = (mock: typeof updateLayerByToolMock, call = 0) =>
    (mock.mock.calls[call] as [{ toolArgs: Record<string, unknown> }])[0].toolArgs.backgroundPaint;

  beforeEach(() => {
    resetDocumentGestures();
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();
    cancelLayerPreviewMock.mockClear();
    pointerState.activePointer = null;
    pointerState.isMouseDown.current = false;
    storeState.documentFrame = null;
    storeState.layers = { base: backgroundLayer() };
    storeState.activeLayerId = 'base';
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.backgroundColor = '#3366cc';
    storeState.documentRevision = 1;
    storeState.history = [blankEntry(1)];
    storeState.historyIndex = 0;
    storeState.branchRevision = 0;
    toolState.toolArgs = { toolName: 'eraser', mode: 'brush', alpha: 1, color: '#000000', lineWidth: 10, points: [] };
  });

  it('paints the background colour, in the preview and in the commit', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(paintOf(tempUpdateLayerMock)).toBe('#3366cc');
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(paintOf(updateLayerByToolMock)).toBe('#3366cc');
  });

  it('keeps the colour the stroke started with when the swatch changes under it', () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 20 });
    storeState.backgroundColor = '#ff0000';
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 90, clientY: 60 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 60 });

    expect(paintOf(updateLayerByToolMock)).toBe('#3366cc');

    stroke(toolArea, [30, 30]);

    expect(paintOf(updateLayerByToolMock, 1)).toBe('#ff0000');
  });

  it('takes the colour at the Shift press for a straight line', () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20]);
    storeState.backgroundColor = '#00ff00';
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 90, clientY: 60, shiftKey: true });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 60 });

    expect(paintOf(updateLayerByToolMock, 1)).toBe('#00ff00');
  });

  it('erases an ordinary layer to transparency, with no colour recorded', () => {
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }) };
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(paintOf(updateLayerByToolMock)).toBeUndefined();
  });

  it('erases the first layer of a Transparent document to transparency', () => {
    storeState.history = [blankEntry(0)];
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(paintOf(updateLayerByToolMock)).toBeUndefined();
  });

  it('erases a partly transparent new document to transparency', () => {
    storeState.history = [blankEntry(0.5)];
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);

    expect(paintOf(updateLayerByToolMock)).toBeUndefined();
  });

  it.each([
    ['the history does not say what it was made from', (): HistoryItem[] => []],
    [
      'the opened image cannot be read',
      (): HistoryItem[] => {
        vi.stubGlobal(
          'OffscreenCanvas',
          class {
            getContext() {
              return {
                clearRect: vi.fn(),
                drawImage: vi.fn(),
                getImageData: () => {
                  throw new DOMException('out of memory', 'InvalidStateError');
                },
              };
            }
          }
        );
        return [
          {
            id: 'opened',
            layerId: 'base',
            actionName: 'new layer',
            layerSource: {
              kind: 'image',
              bitmap: { width: 30, height: 20 } as ImageBitmap,
              name: 'photo',
              isBedrock: true,
              size: { width: 30, height: 20 },
            },
          },
        ];
      },
    ],
  ])('starts no stroke when %s', (_name, history) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    storeState.history = history();
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20], [90, 60]);
    vi.unstubAllGlobals();
    error.mockRestore();

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['an opaque opened image', 255, '#3366cc'],
    ['an opened image with one see-through pixel', 254, undefined],
  ])('reads %s from the pixels it was opened with', (_name, lastAlpha, expected) => {
    const reads: number[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return {
            clearRect: vi.fn(),
            drawImage: vi.fn(),
            getImageData: (_x: number, _y: number, width: number, height: number) => {
              reads.push(height);
              const data = new Uint8ClampedArray(width * height * 4).fill(255);
              // The last pixel of the second band, so a scan that stops after one band misses it.
              if (reads.length === 2) data[data.length - 1] = lastAlpha;
              return { data };
            },
          };
        }
      }
    );
    const bitmap = { width: 1024, height: 1500 } as ImageBitmap;
    storeState.history = [
      {
        id: 'opened',
        layerId: 'base',
        actionName: 'new layer',
        layerSource: {
          kind: 'image',
          bitmap,
          name: 'cutout',
          isBedrock: true,
          size: { width: 1024, height: 1500 },
        },
      },
    ];
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20]);
    stroke(toolArea, [30, 30]);
    vi.unstubAllGlobals();

    expect(paintOf(updateLayerByToolMock)).toBe(expected);
    // Read once, in bands, and remembered for the next stroke.
    expect(reads).toEqual([1024, 476]);
  });

  it('reads no opened image while a file is being opened', () => {
    const allocated = vi.fn();
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          allocated();
        }
      }
    );
    const size = { width: 4, height: 4 };
    const layerSource = { kind: 'image' as const, bitmap: { ...size } as ImageBitmap, isBedrock: true as const, size };
    storeState.history = [{ id: 'opened', layerId: 'base', actionName: 'new layer', layerSource }];
    const held = Symbol('held');
    expect(openPhysicalScope().hold(held)).toBe(true);
    expect(openPhysicalScope().startDecoding(held, 'held.png')).toBe(true);

    try {
      stroke(renderArea().toolArea, [20, 20]);

      expect(allocated).not.toHaveBeenCalled();
      expect(updateLayerByToolMock).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(false);
    } finally {
      openPhysicalScope().release(held);
      vi.unstubAllGlobals();
    }
  });

  it('reads no opened image while another gesture holds the document', () => {
    const allocated = vi.fn();
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          allocated();
        }
      }
    );
    const size = { width: 4, height: 4 };
    const layerSource = { kind: 'image' as const, bitmap: { ...size } as ImageBitmap, isBedrock: true as const, size };
    storeState.history = [{ id: 'opened', layerId: 'base', actionName: 'new layer', layerSource }];
    expect(claimDocumentGesture('layer-transform', 7)).toBe(true);

    try {
      stroke(renderArea().toolArea, [20, 20]);

      expect(allocated).not.toHaveBeenCalled();
      expect(updateLayerByToolMock).not.toHaveBeenCalled();
    } finally {
      releaseDocumentGesture('layer-transform', 7);
      vi.unstubAllGlobals();
    }
  });

  it('gives the document back when the pointer is taken away mid-stroke, and keeps a finished stroke', () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.lostPointerCapture(toolArea, { pointerId: 1 });

    expect(isDocumentGestureOpen()).toBe(false);
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 40, clientY: 40 });
    expect(updateLayerByToolMock).not.toHaveBeenCalled();

    // The browser also reports the loss after an ordinary release: that one must undo nothing.
    stroke(toolArea, [30, 30]);
    cancelLayerPreviewMock.mockClear();
    fireEvent.lostPointerCapture(toolArea, { pointerId: 1 });
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(cancelLayerPreviewMock).not.toHaveBeenCalled();
  });

  it('drops the Shift-click anchor when another document takes its place', () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    stroke(toolArea, [20, 20]);

    storeState.documentRevision = 2;
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 90, clientY: 60, shiftKey: true });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 60 });

    const [params] = updateLayerByToolMock.mock.calls[1] as [{ toolArgs: { points: unknown[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 90, y: 60 }]);
  });

  it('drops the anchor when the document is replaced in the middle of a stroke', () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;
    stroke(toolArea, [20, 20]);
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 50, clientY: 40 });

    storeState.documentRevision = 2;
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 50, clientY: 40 });
    updateLayerByToolMock.mockClear();
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 90, clientY: 60, shiftKey: true });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 60 });

    const [params] = updateLayerByToolMock.mock.calls[0] as [{ toolArgs: { points: unknown[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 90, y: 60 }]);
  });

  it('commits nothing when the document is replaced under an unfinished stroke', () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 20 });
    // Same layer id in the new document: only the document's revision says it is another one.
    storeState.documentRevision = 2;
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 60 });

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
    expect(isDocumentGestureOpen()).toBe(false);
  });
});

describe('document gesture gate', () => {
  beforeEach(() => {
    // The slot is module-level, so a leaked claim would refuse every later claim in this file
    // and read as a dozen unrelated failures.
    resetDocumentGestures();
    // The pointer double is module-level for the same reason, and this describe is a SIBLING of
    // the one that resets it: without this a case that ends in a cancel — which the double does
    // not model, because the hook's own tracking is what a cancel clears — would leave the next
    // case's press refused and read as a claim that was never taken.
    pointerState.activePointer = null;
    pointerState.isMouseDown.current = false;
    storeState.activeLayerId = 'base';
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }) };
  });

  const renderGate = () => {
    const view = render(<EraserToolArea className="test-eraser-area" />);
    return { view, toolArea: view.container.firstElementChild as HTMLDivElement };
  };

  it('claims the document for an eraser stroke and releases it on the release', () => {
    const { toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(isDocumentGestureOpen()).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'eraser-stroke', pointerId: 7 });

    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 7, clientX: 60, clientY: 40 });
    // Still held mid-stroke, which is the entire window the gate exists for.
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 60, clientY: 40 });

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('releases the claim before the commit path, so a release that commits nothing still frees the keyboard', () => {
    storeState.activeLayerId = null;
    const { toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });

    // No active layer, so `updateLayerByTool` is never reached — and the release is
    // the first statement inside the `isPointerUpValid` branch, which is what covers
    // that early return and every other one like it.
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('does not let a foreign pointer release the claim it never took', () => {
    const { toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(isDocumentGestureOpen()).toBe(true);

    // A second pointer on this surface. The claim is released inside the
    // `isPointerUpValid` branch, so a release the validator refuses cannot hand the
    // document back on the first pointer's behalf.
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 99, clientX: 60, clientY: 40 });

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(true);
  });

  it('ignores a foreign pointer cancel while preserving the owner stroke', () => {
    const { toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 7, clientX: 30, clientY: 40 });
    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 99 });

    expect(readDocumentGesture()).toEqual({ kind: 'eraser-stroke', pointerId: 7 });
    expect(cancelLayerPreviewMock).not.toHaveBeenCalled();

    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 60, clientY: 40 });

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('releases the claim and rolls back the temporary raster on an owning pointer cancel', () => {
    const { toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(isDocumentGestureOpen()).toBe(true);

    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 7 });

    expect(isDocumentGestureOpen()).toBe(false);
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
  });

  it('cancels a preview when the active layer changes during an owned stroke', () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(tempUpdateLayerMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'base', toolArgs: expect.objectContaining({ toolName: 'eraser' }) })
    );
    expect(readDocumentGesture()).toEqual({ kind: 'eraser-stroke', pointerId: 7 });

    storeState.layers.other = makeLayer('other', { x: 0, y: 0, width: 300, height: 200 });
    storeState.activeLayerId = 'other';
    rerender(<EraserToolArea className="test-eraser-area" />);

    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
    expect(isDocumentGestureOpen()).toBe(false);
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 30, clientY: 40 });

    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(1);
  });

  it('releases the claim on unmount, so a gesture that dies mid-stroke cannot leave the keyboard dead', () => {
    const { view, toolArea } = renderGate();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
    expect(isDocumentGestureOpen()).toBe(true);

    view.unmount();

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('claims nothing for a press the pointer validator refuses', () => {
    const { toolArea } = renderGate();

    // `isPointerDownValid` has already refused a non-primary button and a second
    // pointer, and the claim is taken after it, so a refused press starts no
    // gesture to wait on.
    fireEvent.pointerDown(toolArea, { button: 2, pointerId: 7, clientX: 10, clientY: 20 });

    expect(isDocumentGestureOpen()).toBe(false);
  });
});

/**
 * Adobe's straight line: "place the pointer where you want the line to start, press and hold
 * Shift, and then click where you want the line to end".
 * <https://helpx.adobe.com/photoshop/using/painting-tools.html>
 *
 * A two-CLICK gesture, so it cannot live in the drag: the press that arms it is a full stroke of
 * its own in Photoshop, and the Shift-click that finishes it replaces the drag rather than
 * starting one. Both halves are asserted, because a component that drew the line but also
 * committed the freehand stroke that came with it would erase twice and cost two undo steps.
 */
describe('EraserToolArea straight line', () => {
  beforeEach(() => {
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
    toolState.toolArgs = {
      toolName: 'eraser',
      mode: 'brush',
      alpha: 1,
      hardness: 50,
      spacing: 25,
      color: '#000000',
      lineWidth: 10,
      points: [],
    };
  });

  const committedPoints = () => {
    const calls = updateLayerByToolMock.mock.calls as [{ toolArgs: { points: { x: number; y: number }[] } }][];
    return calls.map(([params]) => params.toolArgs.points);
  };

  it('commits one straight stroke between the first press and the Shift-click, and nothing else', async () => {
    const { toolArea } = renderArea();

    // The arming press: an ordinary stroke, which is also the anchor the line starts from.
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 30 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 20, clientY: 30 });
    await settleCommit();
    expect(committedPoints()).toEqual([[{ x: 20, y: 30 }]]);

    // The Shift-click: two points, not one, and the whole path between them.
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    await settleCommit();

    expect(committedPoints()).toEqual([
      [{ x: 20, y: 30 }],
      [
        { x: 20, y: 30 },
        { x: 200, y: 130 },
      ],
    ]);
  });

  it('does not start a freehand stroke on the Shift-click, so a held pointer cannot bend the line', async () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 30 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 20, clientY: 30 });
    await settleCommit();
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 210, clientY: 140 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 200, clientY: 130 });

    // The preview is the whole story here: `tempUpdateLayer` IS the live pixel write, so a move
    // that reached it would bend the line the commit then contradicted.
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();
    expect(committedPoints()).toEqual([
      [
        { x: 20, y: 30 },
        { x: 200, y: 130 },
      ],
    ]);
  });

  it('clears the anchor afterwards, so a third click starts a new gesture rather than a second line', async () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 30 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 20, clientY: 30 });
    await settleCommit();
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    await settleCommit();
    updateLayerByToolMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 60, clientY: 90 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 60, clientY: 90 });

    // One point, not two: with no anchor a Shift-click is an ordinary click, which is what keeps
    // a Shift-held pointer from chaining lines off the end of the last one.
    expect(committedPoints()).toEqual([[{ x: 60, y: 90 }]]);
  });

  it('restores the last committed anchor when a later stroke is cancelled', async () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 30 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 20, clientY: 30 });
    await settleCommit();
    updateLayerByToolMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2, clientX: 90, clientY: 90 });
    fireEvent.pointerMove(toolArea, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 2 });
    updateLayerByToolMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 3, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 3, shiftKey: true, clientX: 200, clientY: 130 });

    expect(committedPoints()).toEqual([
      [
        { x: 20, y: 30 },
        { x: 200, y: 130 },
      ],
    ]);
  });

  it('an unshifted press re-anchors, so the line starts from the last place the user clicked', async () => {
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 20, clientY: 30 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 20, clientY: 30 });
    await settleCommit();
    fireEvent.pointerDown(toolArea, { button: 0, clientX: 90, clientY: 90 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 90, clientY: 90 });
    await settleCommit();
    updateLayerByToolMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    expect(committedPoints()).toEqual([
      [
        { x: 90, y: 90 },
        { x: 200, y: 130 },
      ],
    ]);
  });

  it('converts the line into the layer frame, like every other point the tool commits', async () => {
    storeState.layers = { base: makeLayer('base', { x: 30, y: 20, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
    const { toolArea } = renderArea();

    fireEvent.pointerDown(toolArea, { button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 40, clientY: 50 });
    await settleCommit();
    updateLayerByToolMock.mockClear();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    expect(committedPoints()).toEqual([
      [
        { x: 10, y: 30 },
        { x: 170, y: 110 },
      ],
    ]);
  });

  it('still erases freehand when Shift is held with no anchor, which is the first click of a line', () => {
    const { toolArea } = renderArea();

    // Shift on the arming press must not be a special case of its own: there is nothing to
    // constrain to yet, and refusing the stroke would be a dead key.
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 40, clientY: 50 });
    fireEvent.pointerMove(toolArea, { button: 0, clientX: 60, clientY: 70 });
    fireEvent.pointerUp(toolArea, { button: 0, clientX: 60, clientY: 70 });

    expect(committedPoints()).toEqual([
      [
        { x: 40, y: 50 },
        { x: 60, y: 70 },
      ],
    ]);
  });

  it('keeps the previous accepted anchor when an ordinary stroke is refused', async () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20]);
    await settleCommit();

    updateLayerByToolMock.mockResolvedValueOnce(false);
    stroke(toolArea, [90, 90]);
    await settleCommit();
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    const [params] = updateLayerByToolMock.mock.calls[2] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([
      { x: 20, y: 20 },
      { x: 200, y: 130 },
    ]);
  });

  it('keeps the previous accepted anchor and retires the preview when a commit throws', async () => {
    const { toolArea } = renderArea();
    stroke(toolArea, [20, 20]);
    await settleCommit();

    updateLayerByToolMock.mockImplementationOnce(() => {
      throw new Error('commit failed before publication');
    });
    stroke(toolArea, [90, 90]);
    await settleCommit();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    const [params] = updateLayerByToolMock.mock.calls[2] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([
      { x: 20, y: 20 },
      { x: 200, y: 130 },
    ]);
    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
  });

  it('keeps the previous accepted anchor when a Shift line is refused', async () => {
    const { toolArea } = renderArea();

    stroke(toolArea, [20, 20]);
    await settleCommit();

    updateLayerByToolMock.mockResolvedValueOnce(false);
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 90, clientY: 90 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 90, clientY: 90 });
    await settleCommit();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    const [params] = updateLayerByToolMock.mock.calls[2] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([
      { x: 20, y: 20 },
      { x: 200, y: 130 },
    ]);
  });

  it('retires a late refused preview when a newer Shift gesture leaves that preview untouched', async () => {
    const { toolArea } = renderArea();
    let resolvePending!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });

    stroke(toolArea, [20, 20]);
    await settleCommit();

    updateLayerByToolMock.mockReturnValueOnce(pending);
    stroke(toolArea, [90, 90]);
    const refusedPreview = previewState.current.base;
    expect(refusedPreview).toBeDefined();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    await settleCommit();
    expect(previewState.current.base).toBe(refusedPreview);

    resolvePending(false);
    await settleCommit();

    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
    expect(previewState.current.base).toBeUndefined();
  });

  it('preserves a newer preview when an older refused commit settles late', async () => {
    const { toolArea } = renderArea();
    let resolvePending!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });

    stroke(toolArea, [20, 20]);
    await settleCommit();
    updateLayerByToolMock.mockReturnValueOnce(pending);
    stroke(toolArea, [90, 90]);
    const refusedPreview = previewState.current.base;

    stroke(toolArea, [150, 100]);
    await settleCommit();
    const newerPreview = previewState.current.base;
    expect(newerPreview).toBeDefined();
    expect(newerPreview).not.toBe(refusedPreview);

    resolvePending(false);
    await settleCommit();

    expect(previewState.current.base).toBe(newerPreview);
    expect(cancelLayerPreviewMock).not.toHaveBeenCalled();
  });

  it('retires its exact refused preview on unmount before the commit settles', async () => {
    const { toolArea, unmount } = renderArea();
    let resolvePending!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });

    stroke(toolArea, [20, 20]);
    await settleCommit();
    updateLayerByToolMock.mockReturnValueOnce(pending);
    stroke(toolArea, [90, 90]);
    expect(previewState.current.base).toBeDefined();

    unmount();
    expect(previewState.current.base).toBeUndefined();
    resolvePending(false);
    await settleCommit();
    expect(previewState.current.base).toBeUndefined();
  });

  it('does not let a late accepted result move the anchor after a newer gesture', async () => {
    const { toolArea } = renderArea();
    let resolvePending!: (accepted: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });

    stroke(toolArea, [20, 20]);
    await settleCommit();

    updateLayerByToolMock.mockReturnValueOnce(pending);
    stroke(toolArea, [90, 90]);

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    await settleCommit();

    resolvePending(true);
    await settleCommit();

    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 60, clientY: 80 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 60, clientY: 80 });

    const [params] = updateLayerByToolMock.mock.calls[3] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 60, y: 80 }]);
  });

  it('drops an accepted anchor when a same-id layer is replaced before the next press', async () => {
    const { container, rerender, unmount } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    stroke(toolArea, [20, 20]);
    await settleCommit();

    const replacement = makeLayer('base', { x: 0, y: 0, width: 300, height: 200 });
    replacement.bitmap = { width: 300, height: 200 } as never;
    storeState.layers = { base: replacement };
    storeState.historyIndex += 1;
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    const [params] = updateLayerByToolMock.mock.calls[1] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 200, y: 130 }]);
    unmount();
  });

  it('cancels a held stroke when the active id is replaced at the same history boundary', async () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    stroke(toolArea, [20, 20]);
    await settleCommit();
    fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2, clientX: 90, clientY: 90 });
    expect(tempUpdateLayerMock).toHaveBeenCalled();

    const replacement = makeLayer('base', { x: 0, y: 0, width: 300, height: 200 });
    replacement.bitmap = { width: 300, height: 200 } as never;
    storeState.layers = { base: replacement };
    storeState.historyIndex += 1;
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerUp(toolArea, { button: 0, pointerId: 2, clientX: 90, clientY: 90 });

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
  });

  it('drops an accepted anchor when a different layer becomes active', async () => {
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const toolArea = container.firstElementChild as HTMLDivElement;

    stroke(toolArea, [20, 20]);
    await settleCommit();

    storeState.layers = {
      base: storeState.layers.base!,
      other: makeLayer('other', { x: 0, y: 0, width: 300, height: 200 }),
    };
    storeState.activeLayerId = 'other';
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerDown(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });
    fireEvent.pointerUp(toolArea, { button: 0, shiftKey: true, clientX: 200, clientY: 130 });

    const [params] = updateLayerByToolMock.mock.calls[1] as [{ toolArgs: { points: Point[] } }];
    expect(params.toolArgs.points).toEqual([{ x: 200, y: 130 }]);
  });
});

describe('reading whether an opened image is a Background', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A canvas that reads back the alpha bytes of whatever was drawn on it. */
  const stubScan = (failure?: 'no context' | 'read throws') => {
    const surfaces: { width: number; height: number; asked: [number, number] }[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number;
        height: number;
        asked: [number, number];
        drawn: number[] = [];
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
          this.asked = [width, height];
          surfaces.push(this);
        }
        getContext() {
          if (failure === 'no context') return null;
          return {
            clearRect: () => undefined,
            drawImage: (raster: { alpha: number[] }) => {
              this.drawn = raster.alpha;
            },
            getImageData: () => {
              if (failure === 'read throws') throw new Error('readback failed');
              return { data: new Uint8ClampedArray(this.drawn.flatMap((alpha) => [0, 0, 0, alpha])) };
            },
          };
        }
      }
    );
    return surfaces;
  };

  const read = (alpha: number[]) => {
    const size = { width: alpha.length, height: 1 };
    return readBacking({ id: 'base', isBedrock: true } as Layer, [
      {
        id: 'opened',
        layerId: 'base',
        actionName: 'new layer',
        layerSource: {
          kind: 'image',
          bitmap: { ...size, alpha } as unknown as ImageBitmap,
          name: 'dot',
          isBedrock: true,
          size,
        },
      } as HistoryItem,
    ]);
  };

  it.each([
    ['a transparent pixel', [0], 'ordinary'],
    ['an opaque pixel', [255], 'background'],
    ['two opaque pixels', [255, 255], 'background'],
    ['an opaque pixel beside a transparent one', [255, 0], 'ordinary'],
  ])('reads %s on a surface of the image size', (_, alpha, backing) => {
    const surfaces = stubScan();

    expect(read(alpha)).toBe(backing);
    expect(surfaces.map((surface) => surface.asked)).toEqual([[alpha.length, 1]]);
    expect(surfaces[0]).toMatchObject({ width: 0, height: 0 });
  });

  it.each(['no context', 'read throws'] as const)('answers unknown and gives the surface back when %s', (failure) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const surfaces = stubScan(failure);

    expect(read([255])).toBe('unknown');
    expect(surfaces[0]).toMatchObject({ width: 0, height: 0 });
    error.mockRestore();
  });
});

describe('EraserToolArea at 0% opacity (PEWORK-2232)', () => {
  const tool = (mode: string, alpha: number) => ({
    toolName: 'eraser',
    mode,
    alpha,
    hardness: 50,
    spacing: 25,
    color: '#000000',
    lineWidth: 10,
    points: [],
  });

  beforeEach(() => {
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();
    cancelLayerPreviewMock.mockClear();
    resetDocumentGestures();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.documentFrame = null;
    storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 300, height: 200 }) };
    storeState.activeLayerId = 'base';
  });

  const press = (area: HTMLElement, x: number, y: number, more: object = {}) =>
    fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y, ...more });
  const release = (area: HTMLElement, x: number, y: number) =>
    fireEvent.pointerUp(area, { button: 0, clientX: x, clientY: y });

  it.each(['brush', 'pencil'])('%s starts no gesture, and keeps the line anchor it had', async (mode) => {
    toolState.toolArgs = tool(mode, 1);
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const area = container.firstElementChild as HTMLDivElement;
    press(area, 20, 30);
    release(area, 20, 30);
    // The Shift anchor is published only after the accepted tool receipt settles.
    // This test uses a mock commit, so wait before changing tool opacity.
    await settleCommit();
    updateLayerByToolMock.mockClear();
    tempUpdateLayerMock.mockClear();

    toolState.toolArgs = tool(mode, 0);
    rerender(<EraserToolArea className="test-eraser-area" />);
    press(area, 100, 100);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(pointerState.activePointer).toBeNull();
    fireEvent.pointerMove(area, { button: 0, clientX: 120, clientY: 100 });
    release(area, 120, 100);
    press(area, 200, 130, { shiftKey: true });
    release(area, 200, 130);
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
    expect(tempUpdateLayerMock).not.toHaveBeenCalled();

    toolState.toolArgs = tool(mode, 0.01);
    rerender(<EraserToolArea className="test-eraser-area" />);
    press(area, 200, 130, { shiftKey: true });
    release(area, 200, 130);
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    expect(updateLayerByToolMock.mock.calls[0]![0]).toMatchObject({
      toolArgs: {
        points: [
          { x: 20, y: 30 },
          { x: 200, y: 130 },
        ],
      },
    });
  });

  it('abandons its own preview when opacity reaches 0% during a drag, and does not resume it', () => {
    toolState.toolArgs = tool('brush', 1);
    const { container, rerender } = render(<EraserToolArea className="test-eraser-area" />);
    const area = container.firstElementChild as HTMLDivElement;
    press(area, 20, 30);
    expect(tempUpdateLayerMock).toHaveBeenCalledTimes(1);

    toolState.toolArgs = tool('brush', 0);
    rerender(<EraserToolArea className="test-eraser-area" />);
    expect(cancelLayerPreviewMock).toHaveBeenCalledWith('base');
    expect(isDocumentGestureOpen()).toBe(false);

    toolState.toolArgs = tool('brush', 1);
    rerender(<EraserToolArea className="test-eraser-area" />);
    fireEvent.pointerMove(area, { button: 0, clientX: 120, clientY: 100 });
    release(area, 120, 100);
    expect(updateLayerByToolMock).not.toHaveBeenCalled();
  });

  it('still erases with Block, which ignores opacity', () => {
    toolState.toolArgs = tool('block', 0);
    const { toolArea } = renderArea();

    press(toolArea, 20, 30);
    release(toolArea, 20, 30);

    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
  });
});
