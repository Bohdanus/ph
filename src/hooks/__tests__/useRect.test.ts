import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawCropOverlay, useRect, type UseRectProps } from '../useRect.ts';
import { createPointerEvent } from '@/__tests__/fixtures/pointer.ts';
import { createMockCanvas, createMockCanvasContext } from '@/__tests__/fixtures/canvas.ts';
import { refitRectWidthToAspect } from '@/util/rect-aspect.ts';
import type { Point } from '@/contexts/general-types.ts';
// `util/constants` is deliberately NOT mocked, and it used to be — with a `CURSOR_MAP` whose eight
// of nine entries disagreed with the real one and a `HANDLE_SIZE` of 8 against the real 12. That
// made the cursor assertion below a claim about the mock's `nw-resize`, a string no user ever sees
// (the real top-left cursor is `nwse-resize`), and falsifiable only against the mock. `useRect.drag.test.ts`
// already asserts `CURSOR_MAP[edge]` against this same real import; this file is the hover half.
import { CURSOR_MAP } from '../../util/constants.ts';
import { inverseViewPoint, viewStateRef, viewportCenter } from '../../contexts/view-state.ts';

const usePointerPositionMock = vi.hoisted(() => {
  const mockData = {
    isPointerDownValid: vi.fn((event: PointerEvent) => event.button === 0),
    isPointerMoveValid: vi.fn(() => true),
    isPointerUpValid: vi.fn((event: PointerEvent) => event.button === 0),
    getLocalCoords: vi.fn((event: PointerEvent) => ({ x: event.clientX, y: event.clientY })),
    getLocalCoordsFromClientPoint: vi.fn((x: number, y: number) => ({ x, y })),
    isMouseDown: { current: false },
    dimensionsRef: { current: { scale: 1, offset: { x: 0, y: 0 } } },
    onResize: vi.fn(),
    pointerIdRef: { current: null },
    simulateResizeCallbackOnSizeChange: false,
  };
  return {
    usePointerPosition: vi.fn(() => mockData),
    // Exposed because `isMouseDown` is the one drag input no pointer event can set: the real hook
    // owns the ref and this mock's `isPointerDownValid` is a pure predicate that ignores it, so
    // `handlePointerMove` returns at its hover branch on every event a test can synthesise.
    mockData,
  };
});

vi.mock('../usePointerPosition.ts', async () => {
  const { useEffect, useRef } = await import('react');

  return {
    usePointerPosition: vi.fn(
      ({
        imageSize,
        onResize,
      }: {
        imageSize: { width: number; height: number };
        onResize?: (dimensions: typeof usePointerPositionMock.mockData.dimensionsRef.current) => void;
      }) => {
        const previousImageSize = useRef(imageSize);

        useEffect(() => {
          const sizeChanged =
            previousImageSize.current.width !== imageSize.width ||
            previousImageSize.current.height !== imageSize.height;
          previousImageSize.current = imageSize;
          if (sizeChanged && usePointerPositionMock.mockData.simulateResizeCallbackOnSizeChange) {
            onResize?.(usePointerPositionMock.mockData.dimensionsRef.current);
          }
        }, [imageSize, onResize]);

        return usePointerPositionMock.mockData;
      }
    ),
  };
});

const rectUtilsMock = vi.hoisted(() => ({
  getCanvasSize: vi.fn(() => ({ width: 800, height: 600 })),
}));

// The path resolves: `useRect.ts` imports `'../util/rect.ts'` from `src/hooks/`, which is
// the same `src/util/rect.ts` this resolves to, so the mock IS live. `getCanvasSize` was
// a MEASUREMENT, not geometry — it read the backing-store dimensions off a real canvas.
// With DPR scaling, the backing store is larger than the frame, so clamping now uses the
// frame size (`imageSize` prop) directly instead of `getCanvasSize`. The mock is kept for
// any other callers but is no longer invoked by the paint path.
vi.mock('../../util/rect.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/rect.ts')>();
  return {
    ...actual,
    getCanvasSize: rectUtilsMock.getCanvasSize,
  };
});

// No `vi.mock('../../util/constants.ts', ...)` here, and that is the point — see the import above.

function createMockLayer(pos = { x: 100, y: 100, width: 200, height: 150 }) {
  return {
    id: 'layer-1',
    name: 'Test Layer',
    pos,
    isBedrock: false,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over' as const,
    order: 0,
    bitmap: null,
    tmpCanvas: null,
    presentationBounds: null,
    operations: [],
  };
}

const createMockTarget = () => {
  const div = document.createElement('div');
  div.style.cursor = '';
  return div;
};

const createTestContext = () => {
  const overlayCanvas = createMockCanvas({ width: 800, height: 600 });
  const containerElement = document.createElement('div');
  containerElement.style.cursor = '';
  return { overlayCanvas, containerElement };
};

describe('useRect', () => {
  it.each([
    ['ruleOfThirds', 4],
    ['grid', 18],
    ['diagonal', 2],
    ['triangle', 3],
    ['goldenRatio', 4],
  ] as const)('draws the %s crop overlay guide', (overlayType, lineCount) => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, { x: 10, y: 20, width: 300, height: 200 }, overlayType);
    expect(ctx.moveTo).toHaveBeenCalledTimes(lineCount);
    expect(ctx.lineTo).toHaveBeenCalledTimes(lineCount);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  it('draws distinct triangle orientations around a golden-ratio anchor', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 10, y: 20, width: 300, height: 200 };

    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle');
    expect(ctx.moveTo.mock.calls).toEqual([
      [10, 20],
      [310, 20],
      [10, 220],
    ]);
    expect(ctx.lineTo.mock.calls).toEqual([
      [310, 220],
      [195.4, 143.6],
      [195.4, 143.6],
    ]);

    vi.clearAllMocks();
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle', 'flipped');
    expect(ctx.moveTo.mock.calls).toEqual([
      [310, 20],
      [10, 20],
      [310, 220],
    ]);
    expect(ctx.lineTo.mock.calls[0]).toEqual([10, 220]);
    expect(ctx.lineTo.mock.calls[1][0]).toBeCloseTo(124.6);
    expect(ctx.lineTo.mock.calls[1][1]).toBeCloseTo(143.6);
    expect(ctx.lineTo.mock.calls[2][0]).toBeCloseTo(124.6);
    expect(ctx.lineTo.mock.calls[2][1]).toBeCloseTo(143.6);
  });

  it('draws all 4 numeric triangle orientations', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 10, y: 20, width: 300, height: 200 };

    // Orientation 0 (normal)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle', 0);
    expect(ctx.moveTo).toHaveBeenCalledTimes(3);
    expect(ctx.lineTo).toHaveBeenCalledTimes(3);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    // Orientation 1 (flipped)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle', 1);
    expect(ctx.moveTo).toHaveBeenCalledTimes(3);
    expect(ctx.lineTo).toHaveBeenCalledTimes(3);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    // Orientation 2 (rotated 180)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle', 2);
    expect(ctx.moveTo).toHaveBeenCalledTimes(3);
    expect(ctx.lineTo).toHaveBeenCalledTimes(3);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    // Orientation 3 (flipped + rotated 180)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'triangle', 3);
    expect(ctx.moveTo).toHaveBeenCalledTimes(3);
    expect(ctx.lineTo).toHaveBeenCalledTimes(3);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  it('draws both orientations of the golden spiral', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    drawCropOverlay(
      ctx as unknown as CanvasRenderingContext2D,
      { x: 0, y: 0, width: 300, height: 200 },
      'goldenSpiral'
    );
    drawCropOverlay(
      ctx as unknown as CanvasRenderingContext2D,
      { x: 0, y: 0, width: 300, height: 200 },
      'goldenSpiral',
      'flipped'
    );
    expect(ctx.arc).toHaveBeenCalledTimes(6);
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
  });

  it('draws all 8 numeric golden spiral orientations', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 0, y: 0, width: 300, height: 200 };

    for (let i = 0; i < 8; i++) {
      vi.clearAllMocks();
      drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'goldenSpiral', i);
      expect(ctx.arc).toHaveBeenCalledTimes(3);
      expect(ctx.stroke).toHaveBeenCalledTimes(1);
    }
  });

  it('respects gridDivisions parameter for grid overlay', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 0, y: 0, width: 300, height: 200 };

    // Default 10 divisions = 18 lines (9 vertical + 9 horizontal)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'grid', 'normal', 1, null, 'always', 10);
    expect(ctx.moveTo).toHaveBeenCalledTimes(18);
    expect(ctx.lineTo).toHaveBeenCalledTimes(18);

    vi.clearAllMocks();
    // 5 divisions = 8 lines (4 vertical + 4 horizontal)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'grid', 'normal', 1, null, 'always', 5);
    expect(ctx.moveTo).toHaveBeenCalledTimes(8);
    expect(ctx.lineTo).toHaveBeenCalledTimes(8);

    vi.clearAllMocks();
    // 2 divisions = 2 lines (1 vertical + 1 horizontal)
    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'grid', 'normal', 1, null, 'always', 2);
    expect(ctx.moveTo).toHaveBeenCalledTimes(2);
    expect(ctx.lineTo).toHaveBeenCalledTimes(2);
  });

  it('respects overlayVisibility: never', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 0, y: 0, width: 300, height: 200 };

    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'ruleOfThirds', 'normal', 1, null, 'never');
    expect(ctx.moveTo).not.toHaveBeenCalled();
    expect(ctx.lineTo).not.toHaveBeenCalled();
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it('respects overlayVisibility: always', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 0, y: 0, width: 300, height: 200 };

    drawCropOverlay(ctx as unknown as CanvasRenderingContext2D, rect, 'ruleOfThirds', 'normal', 1, null, 'always');
    expect(ctx.moveTo).toHaveBeenCalledTimes(4);
    expect(ctx.lineTo).toHaveBeenCalledTimes(4);
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  it('shows auto overlays only while dragging', () => {
    const ctx = createMockCanvasContext({ canvas: createMockCanvas() });
    const rect = { x: 0, y: 0, width: 300, height: 200 };

    drawCropOverlay(
      ctx as unknown as CanvasRenderingContext2D,
      rect,
      'ruleOfThirds',
      'normal',
      1,
      null,
      'auto',
      10,
      false
    );
    expect(ctx.stroke).not.toHaveBeenCalled();

    drawCropOverlay(
      ctx as unknown as CanvasRenderingContext2D,
      rect,
      'ruleOfThirds',
      'normal',
      1,
      null,
      'auto',
      10,
      true
    );
    expect(ctx.stroke).toHaveBeenCalledTimes(1);
  });

  let testContext: ReturnType<typeof createTestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // `mockData` is module scope and `clearAllMocks` does not touch a plain object's property, so a
    // test that drives a real drag has to be undone here or it decides the branch every later test
    // takes — in whatever order the runner happens to use.
    usePointerPositionMock.mockData.isMouseDown.current = false;
    usePointerPositionMock.mockData.simulateResizeCallbackOnSizeChange = false;
    testContext = createTestContext();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderUseRect(
    options: {
      aspectRatio?: number | null;
      initialRect?: { x1: number; y1: number; x2: number; y2: number } | null;
      isMoveTool?: boolean;
      hideBlend?: boolean;
      externalOverlay?: boolean;
      incrementalOverlay?: boolean;
      rotationEnabled?: boolean;
      rotation?: number;
      onRotationChange?: UseRectProps['onRotationChange'];
      onRepaint?: UseRectProps['onRepaint'];
      onChange?: UseRectProps['onChange'];
      onChangeEnd?: UseRectProps['onChangeEnd'];
    } = {}
  ) {
    const { overlayCanvas, containerElement } = testContext;
    const props: UseRectProps = {
      aspectRatio: options.aspectRatio ?? null,
      imageSize: { width: 800, height: 600 },
      initialRect: options.initialRect ?? null,
      hideBlend: options.hideBlend ?? false,
      externalOverlay: options.externalOverlay ?? false,
      incrementalOverlay: options.incrementalOverlay ?? false,
      isMoveTool: options.isMoveTool ?? false,
      rotationEnabled: options.rotationEnabled ?? false,
      rotation: options.rotation ?? 0,
      onRotationChange: options.onRotationChange,
      containerRef: { current: containerElement },
      overlayRef: { current: overlayCanvas },
      onRepaint: options.onRepaint ?? vi.fn(),
      onChange: options.onChange ?? vi.fn(),
      onChangeEnd: options.onChangeEnd ?? vi.fn(),
    };
    // The refs are handed back by identity, so a mocked rect util can be asserted against the
    // very object the hook measures through rather than against a re-derived `{ current: canvas }`.
    return { ...renderHook(() => useRect(props)), containerRef: props.containerRef, overlayRef: props.overlayRef };
  }

  it('initializes without initial rect', () => {
    const onRepaint = vi.fn();
    const onChangeEnd = vi.fn();
    const { result } = renderUseRect({ onRepaint, onChangeEnd });
    const target = createMockTarget();

    // Nothing to initialise FROM: with no rect the mount effect finds its two refs already equal
    // and paints nothing, so there is no selection to report either.
    expect(onRepaint).not.toHaveBeenCalled();

    // A press with no box under it finds no edge, so the gesture is a fresh drag and the press is
    // recorded as having landed on nothing — `currentEdgeRef` is `null` for exactly this reason.
    act(() => {
      expect(
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 150, clientY: 150, target })
        )
      ).toBe(false);
    });
    expect(result.current.pointerState.currentEdgeRef.current).toBeNull();

    // The release is the whole gesture: it commits a fresh drag anchored at the press point,
    // which is the only rect this hook ever had.
    act(() => {
      result.current.pointerHandlers.onPointerUp(createPointerEvent({ button: 0, clientX: 300, clientY: 250, target }));
    });
    expect(onChangeEnd).toHaveBeenCalledExactlyOnceWith({ x1: 150, y1: 150, x2: 300, y2: 250 });

    // A hover reports the edge it found to its CALLER and records none: `currentEdgeRef` is a
    // fact about the press, and this hook's only press was erased by its own release. A hover
    // that stored its edge would hand the next `TextToolArea` placement a stale one, and the
    // boolean above already shows the hover found the interior of the rect the release committed.
    act(() => {
      expect(
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 200, target }))
      ).toBe(true);
    });
    expect(result.current.pointerState.currentEdgeRef.current).toBeNull();
  });

  it('initializes with initial rect', () => {
    const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
    const { result } = renderUseRect({ initialRect });
    const target = createMockTarget();

    // The incoming rect IS the box, so a press names the edge it landed on rather than reporting
    // only that it found one. `TextToolArea` decides a fresh placement from
    // `pointerState.currentEdgeRef.current === null`, so the NAME is the contract and the boolean
    // every other suite already reads is not enough to pin it.
    act(() => {
      expect(
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
        )
      ).toBe(true);
    });
    expect(result.current.pointerState.currentEdgeRef.current).toBe('top-left');

    // Interior press on the same box: a move, not a resize, and a different name for it.
    act(() => {
      expect(
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 200, clientY: 175, target })
        )
      ).toBe(true);
    });
    expect(result.current.pointerState.currentEdgeRef.current).toBe('inside');
  });

  it('answers where a point lands on the box without starting a gesture', () => {
    const { result } = renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 } });

    expect(result.current.rectHandles.edgeAtPoint({ x: 100, y: 100 })).toBe('top-left');
    expect(result.current.rectHandles.edgeAtPoint({ x: 200, y: 175 })).toBe('inside');
    expect(result.current.rectHandles.edgeAtPoint({ x: 500, y: 400 })).toBeNull();
    expect(result.current.pointerState.currentEdgeRef.current).toBeNull();
  });

  it('cuts the current rotated crop out of the dimmed frame on each incremental repaint', () => {
    const initialRect = { x1: 100, y1: 120, x2: 200, y2: 200 };
    const ctx = testContext.overlayCanvas.getContext('2d') as unknown as ReturnType<typeof createMockCanvasContext>;
    const { result } = renderUseRect({
      initialRect,
      incrementalOverlay: true,
      rotationEnabled: true,
      rotation: 30,
    });

    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 800, 600);
    expect(ctx.clearRect).toHaveBeenCalledWith(-50, -40, 100, 80);

    vi.mocked(ctx.clearRect).mockClear();
    vi.mocked(ctx.fillRect).mockClear();
    act(() => result.current.rectHandles.redraw());

    expect(ctx.fillRect).not.toHaveBeenCalledWith(0, 0, 800, 600);
    expect(ctx.clearRect).toHaveBeenCalledWith(-50, -40, 100, 80);
  });

  it.each([false, true])(
    'repaints the overlay when its frame or dim visibility changes (incremental: %s)',
    (incrementalOverlay) => {
      const props: UseRectProps = {
        imageSize: { width: 800, height: 600 },
        initialRect: { x1: 100, y1: 120, x2: 200, y2: 200 },
        overlayColorForRect: vi.fn(() => '#fff'),
        overlayType: 'ruleOfThirds',
        incrementalOverlay,
        hideBlend: false,
        containerRef: { current: testContext.containerElement },
        overlayRef: { current: testContext.overlayCanvas },
        onRepaint: vi.fn(),
        onChangeEnd: vi.fn(),
      };
      usePointerPositionMock.mockData.simulateResizeCallbackOnSizeChange = true;
      const onRepaint = props.onRepaint as ReturnType<typeof vi.fn>;
      const ctx = testContext.overlayCanvas.getContext('2d') as unknown as ReturnType<typeof createMockCanvasContext>;
      const clearBackingStore = () =>
        expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, ctx.canvas.width, ctx.canvas.height);
      const { rerender } = renderHook(
        ({ imageSize, hideBlend, overlayColorForRect }) =>
          useRect({ ...props, imageSize, hideBlend, overlayColorForRect }),
        {
          initialProps: {
            imageSize: props.imageSize,
            hideBlend: false,
            overlayColorForRect: props.overlayColorForRect,
          },
        }
      );

      vi.mocked(ctx.clearRect).mockClear();
      vi.mocked(ctx.fillRect).mockClear();
      onRepaint.mockClear();
      act(() =>
        rerender({
          imageSize: { width: 400, height: 300 },
          hideBlend: false,
          overlayColorForRect: vi.fn(() => '#000'),
        })
      );

      clearBackingStore();
      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 400, 300);
      expect(onRepaint).toHaveBeenCalledTimes(1);

      vi.mocked(ctx.clearRect).mockClear();
      vi.mocked(ctx.fillRect).mockClear();
      onRepaint.mockClear();
      act(() =>
        rerender({
          imageSize: { width: 400, height: 300 },
          hideBlend: true,
          overlayColorForRect: props.overlayColorForRect,
        })
      );

      clearBackingStore();
      expect(ctx.fillRect).not.toHaveBeenCalledWith(0, 0, 400, 300);
      expect(onRepaint).toHaveBeenCalledTimes(1);

      vi.mocked(ctx.clearRect).mockClear();
      vi.mocked(ctx.fillRect).mockClear();
      onRepaint.mockClear();
      act(() =>
        rerender({
          imageSize: { width: 400, height: 300 },
          hideBlend: false,
          overlayColorForRect: props.overlayColorForRect,
        })
      );

      clearBackingStore();
      expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 400, 300);
      expect(onRepaint).toHaveBeenCalledTimes(1);
    }
  );

  it('clears the shared canvas when an external overlay is mounted for the first time', () => {
    const initialRect = { x1: 100, y1: 120, x2: 200, y2: 200 };
    const ctx = testContext.overlayCanvas.getContext('2d') as unknown as ReturnType<typeof createMockCanvasContext>;
    const { result } = renderUseRect({ initialRect, externalOverlay: true });

    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, ctx.canvas.width, ctx.canvas.height);

    vi.mocked(ctx.clearRect).mockClear();
    act(() => result.current.rectHandles.redraw());

    expect(ctx.clearRect).not.toHaveBeenCalled();
  });

  it('restores the dimmed frame before cutting out a rotated crop on a full repaint', () => {
    const initialRect = { x1: 100, y1: 120, x2: 200, y2: 200 };
    const ctx = testContext.overlayCanvas.getContext('2d') as unknown as ReturnType<typeof createMockCanvasContext>;
    const { result } = renderUseRect({ initialRect, rotationEnabled: true, rotation: 30 });
    const paintOrder: string[] = [];
    let dimmedFramePainted = false;
    let cropCutoutPainted = false;
    let cropRestoreSeen = false;

    vi.mocked(ctx.clearRect).mockClear();
    vi.mocked(ctx.fillRect).mockClear();
    vi.mocked(ctx.save).mockClear();
    vi.mocked(ctx.restore).mockClear();
    vi.mocked(ctx.translate).mockClear();
    vi.mocked(ctx.rotate).mockClear();
    vi.mocked(ctx.clearRect).mockImplementation((x, y, width, height) => {
      if (x === 0 && y === 0 && width === ctx.canvas.width && height === ctx.canvas.height) {
        paintOrder.push('backing store clear');
      }
      if (x === -50 && y === -40 && width === 100 && height === 80) {
        paintOrder.push('rotated crop cutout');
        cropCutoutPainted = true;
      }
    });
    vi.mocked(ctx.fillRect).mockImplementation((x, y, width, height) => {
      if (x === 0 && y === 0 && width === 800 && height === 600) {
        paintOrder.push('dimmed frame');
        dimmedFramePainted = true;
      }
    });
    vi.mocked(ctx.save).mockImplementation(() => {
      if (dimmedFramePainted && !cropCutoutPainted) paintOrder.push('crop save');
    });
    vi.mocked(ctx.restore).mockImplementation(() => {
      if (cropCutoutPainted && !cropRestoreSeen) {
        paintOrder.push('crop restore');
        cropRestoreSeen = true;
      }
    });
    vi.mocked(ctx.translate).mockImplementation((x, y) => {
      if (cropCutoutPainted && !cropRestoreSeen) {
        paintOrder.push('handle transform before crop restore');
      } else if (!cropCutoutPainted && x === 150 && y === 160) {
        paintOrder.push('crop center');
      }
    });
    vi.mocked(ctx.rotate).mockImplementation((angle) => {
      if (cropCutoutPainted && !cropRestoreSeen) {
        paintOrder.push('handle transform before crop restore');
      } else if (!cropCutoutPainted && angle === Math.PI / 6) {
        paintOrder.push('crop rotation');
      }
    });

    act(() => result.current.rectHandles.redraw());

    expect(ctx.translate).toHaveBeenCalledWith(150, 160);
    expect(ctx.rotate).toHaveBeenCalledWith(Math.PI / 6);
    expect(paintOrder).toEqual([
      'backing store clear',
      'dimmed frame',
      'crop save',
      'crop center',
      'crop rotation',
      'rotated crop cutout',
      'crop restore',
    ]);
  });

  it('returns false for pointer down on non-left button', () => {
    const { result } = renderUseRect();
    const event = createPointerEvent({ button: 1, target: createMockTarget() });
    act(() => {
      const res = result.current.pointerHandlers.onPointerDown(event);
      expect(res).toBe(false);
    });
  });

  it('clears selection on clearSelection', () => {
    const onRepaint = vi.fn();
    const { result } = renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 }, onRepaint });

    const target = createMockTarget();
    const onCorner = createPointerEvent({ button: 0, clientX: 100, clientY: 100, target });
    act(() => {
      expect(result.current.pointerHandlers.onPointerDown(onCorner)).toBe(true);
    });

    // Both counts are absolute. The relative form below only says the clear published nothing MORE,
    // which any starting count satisfies — including zero, on a hook that never published at all.
    // The mount effect does publish the incoming rect, exactly once, and that is stated here rather
    // than left to be inferred from a number the test reads back off the mock it is asserting on.
    expect(onRepaint).toHaveBeenCalledTimes(1);
    const publishedBeforeClear = onRepaint.mock.calls.length;
    act(() => {
      result.current.rectHandles.clearSelection();
    });
    expect(onRepaint).toHaveBeenCalledTimes(publishedBeforeClear);
    expect(onRepaint).toHaveBeenCalledExactlyOnceWith({ x1: 100, y1: 100, x2: 300, y2: 250 });

    // The selection is gone, so the corner that was a handle no longer reports one.
    act(() => {
      expect(result.current.pointerHandlers.onPointerDown(onCorner)).toBe(false);
    });
  });

  it('redraws on redraw call', () => {
    const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
    const onRepaint = vi.fn();
    const { result } = renderUseRect({ initialRect, onRepaint });

    // Drop the mount effect's own publication, so the count below is the redraw's.
    onRepaint.mockClear();
    act(() => {
      result.current.rectHandles.redraw();
    });

    expect(onRepaint).toHaveBeenCalledExactlyOnceWith(initialRect);
  });

  describe('handlePointerDown', () => {
    it('detects handle clicks on existing rect', () => {
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const { result } = renderUseRect({ initialRect });

      // (100, 100) is the rect's top-left corner, so it is inside the top-left handle.
      const onCorner = createPointerEvent({ button: 0, clientX: 100, clientY: 100, target: createMockTarget() });
      act(() => {
        expect(result.current.pointerHandlers.onPointerDown(onCorner)).toBe(true);
      });

      // (400, 400) misses the rect entirely, so no edge is found and no resize starts.
      act(() => {
        const onMiss = createPointerEvent({ button: 0, clientX: 400, clientY: 400, target: createMockTarget() });
        expect(result.current.pointerHandlers.onPointerDown(onMiss)).toBe(false);
      });
    });

    it('creates rect from layer when clicking on layer', () => {
      const layer = createMockLayer();
      const onRepaint = vi.fn();
      const { result } = renderUseRect({ onRepaint });

      const event = createPointerEvent({ button: 0, clientX: 150, clientY: 150, target: createMockTarget() });
      act(() => {
        // No selection rect exists yet, so the layer rect is adopted as a move: the pointer is
        // inside it, not on a handle, which is what `isHandleClicked` reports.
        expect(result.current.pointerHandlers.onPointerDown(event, layer)).toBe(false);
      });

      // Proves the layer position was converted and that the adopted rect is what the
      // overlay publishes. `posToSortedRect` is no longer stubbed — the real implementation
      // runs — so this asserts the conversion END TO END instead of that a hand-copy mock was
      // called. The old form (`expect(rectUtilsMock.posToSortedRect).toHaveBeenCalledWith(...)`)
      // could only ever prove the mock was live, never that the conversion was right.
      expect(onRepaint).toHaveBeenLastCalledWith({ x1: 100, y1: 100, x2: 300, y2: 250 });

      // The paint is clamped by the frame size (imageSize), not the backing store.
      // With DPR scaling, the canvas backing store is larger than the frame, so the
      // clamp uses imageSize (document pixels) instead of getCanvasSize (device pixels).
      // The getCanvasSize mock is no longer invoked by this code path.
      expect(rectUtilsMock.getCanvasSize).not.toHaveBeenCalled();
    });

    it('respects aspect ratio modifier keys on drag start', () => {
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ initialRect, onChangeEnd });

      const target = createMockTarget();
      const downEvent = createPointerEvent({
        button: 0,
        clientX: 100,
        clientY: 100,
        ctrlKey: true,
        target,
      });
      act(() => {
        // Ctrl is held over the top-left handle, so the drag starts as a handle resize.
        expect(result.current.pointerHandlers.onPointerDown(downEvent)).toBe(true);
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 200, clientY: 200, target })
        );
      });

      const committed = onChangeEnd.mock.lastCall?.[0] as { x1: number; y1: number; x2: number; y2: number };
      const width = Math.abs(committed.x2 - committed.x1);
      const height = Math.abs(committed.y2 - committed.y1);
      // 200x150 is the rect's own ratio. A top-left handle drag anchors at the opposite corner
      // (300, 250), so the free drag to (200, 200) would have committed 100x50 = 2:1.
      expect(width / height).toBeCloseTo(200 / 150, 10);
    });
  });

  describe('handlePointerMove', () => {
    it('shows a rotation cursor and rotates the rect from its outside rotation zone', () => {
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const onRotationChange = vi.fn();
      const { result } = renderUseRect({ initialRect, rotationEnabled: true, onRotationChange });
      const target = createMockTarget();

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 25, target }))
        ).toBe(true);
      });
      expect(target.style.cursor).toMatch(/url\(.*rotate.*\) 32 32, ew-resize/);

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 200, clientY: 25, target })
        );
        usePointerPositionMock.mockData.isMouseDown.current = true;
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 350, clientY: 175, target }));
        vi.advanceTimersByTime(20);
      });

      expect(onRotationChange).toHaveBeenCalled();
      expect(onRotationChange.mock.lastCall?.[0]).toBeCloseTo(90, 0);
    });

    it.each([
      [0, 'ew-resize'],
      [37, 'nwse-resize'],
      [45, 'nwse-resize'],
      [90, 'ns-resize'],
      [126.87, 'nesw-resize'],
      [135, 'nesw-resize'],
      [180, 'ew-resize'],
      [225, 'nwse-resize'],
      [270, 'ns-resize'],
      [315, 'nesw-resize'],
    ] as const)(
      'uses the normalized tangent angle for the rotation cursor around the rect at %s degrees',
      (cursorAngle, fallback) => {
        const { result } = renderUseRect({
          initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
          rotationEnabled: true,
        });
        const target = createMockTarget();
        const pointerAngle = ((cursorAngle - 90) * Math.PI) / 180;
        const x = 200 + 150 * Math.cos(pointerAngle);
        const y = 175 + 150 * Math.sin(pointerAngle);

        act(() => {
          expect(
            result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: x, clientY: y, target }))
          ).toBe(true);
        });

        const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
        expect(encodedSvg).toBeDefined();
        const svg = decodeURIComponent(encodedSvg!);
        expect(svg).toMatch(/^<svg\b[\s\S]*<\/svg>$/);
        expect(svg).toContain('width="64" height="64" viewBox="0 0 64 64"');
        const normalizedAngle = ((cursorAngle % 360) + 360) % 360;
        const angleBucket = Math.round(normalizedAngle * 10) % 3600;
        const expectedSvgAngle = (angleBucket / 10).toFixed(1);
        expect(svg).toContain(`rotate(${expectedSvgAngle}) scale(0.2) translate(-64 -64)`);
        expect(svg).toContain('stroke="#fff" stroke-width="23"');
        expect(svg).toContain('stroke="#000" stroke-width="13"');
        expect(svg).toContain('fill="#000" stroke="none"');
        expect(target.style.cursor).toMatch(new RegExp(`\\) 32 32, ${fallback}$`));
      }
    );

    it.each([
      [-158, 'ew-resize'],
      [-157, 'nwse-resize'],
      [-113, 'nwse-resize'],
      [-112, 'ns-resize'],
      [-68, 'ns-resize'],
      [-67, 'nesw-resize'],
      [-23, 'nesw-resize'],
      [-22, 'ew-resize'],
      [22, 'ew-resize'],
      [23, 'nwse-resize'],
      [67, 'nwse-resize'],
      [68, 'ns-resize'],
      [112, 'ns-resize'],
      [113, 'nesw-resize'],
      [157, 'nesw-resize'],
      [158, 'ew-resize'],
    ] as const)('selects the nearest CSS fallback axis at %s degrees', (tangentAngle, fallback) => {
      const radians = ((tangentAngle - 90) * Math.PI) / 180;
      const target = createMockTarget();
      const pointer = {
        clientX: 200 + Math.cos(radians) * 150,
        clientY: 175 + Math.sin(radians) * 150,
        target,
      };
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
      });

      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent(pointer));
      });

      const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
      expect(encodedSvg).toBeDefined();
      const normalizedAngle = ((tangentAngle % 360) + 360) % 360;
      const angleBucket = Math.round(normalizedAngle * 10) % 3600;
      const expectedSvgAngle = (angleBucket / 10).toFixed(1);
      expect(decodeURIComponent(encodedSvg!)).toContain(`rotate(${expectedSvgAngle}) scale(0.2)`);
      expect(target.style.cursor).toMatch(new RegExp(`\\) 32 32, ${fallback}$`));
    });

    it('includes canvas view rotation when orienting the cursor on screen', () => {
      const originalViewRotation = viewStateRef.current.rotation;
      viewStateRef.current.rotation = 45;
      try {
        const { result } = renderUseRect({
          initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
          rotationEnabled: true,
        });
        const target = createMockTarget();

        act(() => {
          result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 25, target }));
        });

        const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
        expect(encodedSvg).toBeDefined();
        expect(decodeURIComponent(encodedSvg!)).toContain('rotate(45.0) scale(0.2)');
      } finally {
        viewStateRef.current.rotation = originalViewRotation;
      }
    });

    it('uses the pointer tangent around the center when the crop is already rotated', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        rotation: 90,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 325, clientY: 175, target }));
      });

      const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
      expect(encodedSvg).toBeDefined();
      expect(decodeURIComponent(encodedSvg!)).toContain('rotate(90.0) scale(0.2)');
    });

    it('wraps the rounded cursor angle at 360 degrees', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
      });
      const cursorAtTangent = (tangentAngle: number) => {
        const radians = ((tangentAngle - 90) * Math.PI) / 180;
        const target = createMockTarget();

        act(() => {
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({
              clientX: 200 + Math.cos(radians) * 150,
              clientY: 175 + Math.sin(radians) * 150,
              target,
            })
          );
        });

        const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
        expect(encodedSvg).toBeDefined();
        return decodeURIComponent(encodedSvg!);
      };

      expect(cursorAtTangent(-0.04)).toContain('rotate(0.0) scale(0.2)');
      expect(cursorAtTangent(-0.06)).toContain('rotate(359.9) scale(0.2)');
    });

    it.each([
      [-45, '315.0', 'nesw-resize'],
      [405, '45.0', 'nwse-resize'],
    ] as const)(
      'keeps the rotation fallback axis valid at %s degrees of canvas rotation',
      (viewRotation, angle, fallback) => {
        const originalViewRotation = viewStateRef.current.rotation;
        viewStateRef.current.rotation = viewRotation;
        try {
          const { result } = renderUseRect({
            initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
            rotationEnabled: true,
          });
          const target = createMockTarget();

          act(() => {
            result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 25, target }));
          });

          const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
          expect(encodedSvg).toBeDefined();
          expect(decodeURIComponent(encodedSvg!)).toContain(`rotate(${angle}) scale(0.2)`);
          expect(target.style.cursor).toMatch(new RegExp(`\\) 32 32, ${fallback}$`));
        } finally {
          viewStateRef.current.rotation = originalViewRotation;
        }
      }
    );

    it('uses the crop diagonal angle instead of a fixed 45-degree step', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 350, clientY: 287.5, target }));
      });

      const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
      expect(encodedSvg).toBeDefined();
      expect(decodeURIComponent(encodedSvg!)).toContain('rotate(126.9) scale(0.2)');
    });

    it('uses the tall crop diagonal instead of a fixed 45-degree step', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 200, y2: 300 },
        rotationEnabled: true,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 225, clientY: 350, target }));
      });

      const encodedSvg = target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
      expect(encodedSvg).toBeDefined();
      expect(decodeURIComponent(encodedSvg!)).toContain('rotate(153.4) scale(0.2)');
    });

    it('orients an arbitrary crop tangent after converting a zoomed, panned, rotated screen point to local coordinates', () => {
      const originalViewState = { ...viewStateRef.current };
      const viewRotation = 45;
      const center = viewportCenter(800, 600);
      const localPoint = { x: 350, y: 287.5 };
      const relativeX = localPoint.x - center.x;
      const relativeY = localPoint.y - center.y;
      const viewScale = 2;
      const viewRadians = (viewRotation * Math.PI) / 180;
      const pointer = {
        clientX: center.x + 80 + viewScale * (relativeX * Math.cos(viewRadians) - relativeY * Math.sin(viewRadians)),
        clientY: center.y - 25 + viewScale * (relativeX * Math.sin(viewRadians) + relativeY * Math.cos(viewRadians)),
        target: createMockTarget(),
      };

      Object.assign(viewStateRef.current, {
        rotation: viewRotation,
        zoom: viewScale,
        panX: 80,
        panY: -25,
        fitScaleCompensation: 1,
      });
      usePointerPositionMock.mockData.getLocalCoords.mockImplementation((event: PointerEvent) =>
        inverseViewPoint({ x: event.clientX, y: event.clientY }, viewStateRef.current, center)
      );

      try {
        const { result } = renderUseRect({
          initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
          rotationEnabled: true,
        });

        act(() => {
          result.current.pointerHandlers.onPointerMove(createPointerEvent(pointer));
        });

        const encodedSvg = pointer.target.style.cursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1];
        expect(encodedSvg).toBeDefined();
        expect(decodeURIComponent(encodedSvg!)).toContain('rotate(171.9) scale(0.2)');
        expect(pointer.target.style.cursor).toMatch(/\) 32 32, ew-resize$/);
      } finally {
        Object.assign(viewStateRef.current, originalViewState);
        usePointerPositionMock.mockData.getLocalCoords.mockReset();
        usePointerPositionMock.mockData.getLocalCoords.mockImplementation((event: PointerEvent) => ({
          x: event.clientX,
          y: event.clientY,
        }));
      }
    });

    it.each([
      [22.5, 'nwse-resize'],
      [67.5, 'ns-resize'],
      [112.5, 'nesw-resize'],
      [157.5, 'ew-resize'],
    ] as const)('uses the upper fallback axis at the exact %s-degree midpoint', (viewRotation, fallback) => {
      const originalViewRotation = viewStateRef.current.rotation;
      viewStateRef.current.rotation = viewRotation;
      try {
        const { result } = renderUseRect({
          initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
          rotationEnabled: true,
        });
        const target = createMockTarget();

        act(() => {
          result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 25, target }));
        });

        expect(target.style.cursor).toMatch(new RegExp(`\\) 32 32, ${fallback}$`));
      } finally {
        viewStateRef.current.rotation = originalViewRotation;
      }
    });

    it('keeps the CSS fallback consistent with the rounded SVG angle at a midpoint', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
      });
      const cursorAtTangent = (tangentAngle: number) => {
        const radians = ((tangentAngle - 90) * Math.PI) / 180;
        const target = createMockTarget();

        act(() => {
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({
              clientX: 200 + Math.cos(radians) * 150,
              clientY: 175 + Math.sin(radians) * 150,
              target,
            })
          );
        });

        return target.style.cursor;
      };

      const belowMidpoint = cursorAtTangent(22.496);
      const aboveMidpoint = cursorAtTangent(22.504);

      expect(belowMidpoint).toMatch(/\) 32 32, nwse-resize$/);
      expect(aboveMidpoint).toMatch(/\) 32 32, nwse-resize$/);
      expect(decodeURIComponent(belowMidpoint.match(/data:image\/svg\+xml,([^"]+)/)?.[1] ?? '')).toContain(
        'rotate(22.5) scale(0.2)'
      );
      expect(decodeURIComponent(aboveMidpoint.match(/data:image\/svg\+xml,([^"]+)/)?.[1] ?? '')).toContain(
        'rotate(22.5) scale(0.2)'
      );
    });

    it('bounds the rotation cursor cache and promotes recently used cursors', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
      });
      const encode = vi.spyOn(globalThis, 'encodeURIComponent');
      const cursorAtTangent = (tangentAngle: number) => {
        const radians = ((tangentAngle - 90) * Math.PI) / 180;
        const target = createMockTarget();
        result.current.pointerHandlers.onPointerMove(
          createPointerEvent({
            clientX: 200 + Math.cos(radians) * 150,
            clientY: 175 + Math.sin(radians) * 150,
            target,
          })
        );
        return target.style.cursor;
      };

      act(() => {
        for (let index = 0; index < 512; index += 1) cursorAtTangent(80 + index / 10);
      });
      const afterFill = encode.mock.calls.length;

      act(() => {
        cursorAtTangent(80);
      });
      expect(encode).toHaveBeenCalledTimes(afterFill);

      act(() => {
        cursorAtTangent(132);
      });
      const afterEviction = encode.mock.calls.length;
      expect(afterEviction).toBe(afterFill + 1);

      act(() => {
        cursorAtTangent(80);
      });
      expect(encode).toHaveBeenCalledTimes(afterEviction);

      let evictedCursor = '';
      act(() => {
        evictedCursor = cursorAtTangent(80.1);
      });
      expect(encode).toHaveBeenCalledTimes(afterEviction + 1);
      expect(decodeURIComponent(evictedCursor.match(/data:image\/svg\+xml,([^"]+)/)?.[1] ?? '')).toContain(
        'rotate(80.1) scale(0.2)'
      );
    }, 15_000);

    it('orients resize cursors along rotated object edges', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        rotation: 90,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 75, target }));
      });

      expect(target.style.cursor).toBe('ns-resize');
    });

    it.each([
      [30, { x: 200, y: 100 }, 'nesw-resize'],
      [60, { x: 100, y: 175 }, 'nwse-resize'],
    ] as const)('uses the nearest diagonal resize axis at %s degrees', (rotation, localPoint, expectedCursor) => {
      const center = { x: 200, y: 175 };
      const radians = (rotation * Math.PI) / 180;
      const x = localPoint.x - center.x;
      const y = localPoint.y - center.y;
      const point = {
        x: center.x + x * Math.cos(radians) - y * Math.sin(radians),
        y: center.y + x * Math.sin(radians) + y * Math.cos(radians),
      };
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        rotation,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: point.x, clientY: point.y, target })
        );
      });

      expect(target.style.cursor).toBe(expectedCursor);
    });

    it('includes canvas view rotation when orienting resize cursors', () => {
      const originalViewRotation = viewStateRef.current.rotation;
      viewStateRef.current.rotation = 45;
      try {
        const { result } = renderUseRect({
          initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
          rotationEnabled: true,
        });
        const target = createMockTarget();

        act(() => {
          result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 100, target }));
        });

        expect(target.style.cursor).toBe('nesw-resize');
      } finally {
        viewStateRef.current.rotation = originalViewRotation;
      }
    });

    it('snaps rotation to 15-degree increments while Shift is held', () => {
      const onRotationChange = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        onRotationChange,
      });
      const target = createMockTarget();
      const pointAt = (degrees: number) => {
        const radians = (degrees * Math.PI) / 180;
        return { x: 200 + 150 * Math.cos(radians), y: 175 + 150 * Math.sin(radians) };
      };
      const start = pointAt(-90);
      const next = pointAt(-68);

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: start.x, clientY: start.y, shiftKey: true, target })
        );
        usePointerPositionMock.mockData.isMouseDown.current = true;
        result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: next.x, clientY: next.y, shiftKey: true, target })
        );
        vi.advanceTimersByTime(20);
      });

      expect(onRotationChange).toHaveBeenLastCalledWith(15);
    });

    it.each([
      { rotation: 7, drag: 22, expected: 30 },
      { rotation: -7, drag: -22, expected: -30 },
      { rotation: 37, drag: 10, expected: 45 },
    ])('snaps an existing $rotation-degree rotation to the absolute grid', ({ rotation, drag, expected }) => {
      const onRotationChange = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        rotation,
        onRotationChange,
      });
      const target = createMockTarget();
      const pointAt = (degrees: number) => {
        const radians = (degrees * Math.PI) / 180;
        return { x: 200 + 150 * Math.cos(radians), y: 175 + 150 * Math.sin(radians) };
      };
      const start = pointAt(-90);
      const next = pointAt(-90 + drag);
      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: start.x, clientY: start.y, shiftKey: true, target })
        );
        usePointerPositionMock.mockData.isMouseDown.current = true;
        result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: next.x, clientY: next.y, shiftKey: true, target })
        );
        vi.advanceTimersByTime(20);
      });
      expect(onRotationChange).toHaveBeenLastCalledWith(expected);
    });

    it('accumulates short pointer deltas across the -180/180 boundary and a full turn', () => {
      const onRotationChange = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        onRotationChange,
      });
      const target = createMockTarget();
      const pointAt = (degrees: number) => {
        const radians = (degrees * Math.PI) / 180;
        return { x: 200 + 150 * Math.cos(radians), y: 175 + 150 * Math.sin(radians) };
      };
      const start = pointAt(179);

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: start.x, clientY: start.y, target })
        );
        usePointerPositionMock.mockData.isMouseDown.current = true;
        result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: pointAt(-179).x, clientY: pointAt(-179).y, target })
        );
        vi.advanceTimersByTime(20);
      });
      expect(onRotationChange).toHaveBeenLastCalledWith(2);

      for (const angle of [-134, -89, -44, 1, 46, 91, 136, 181]) {
        const point = pointAt(angle);
        act(() => {
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({ clientX: point.x, clientY: point.y, target })
          );
          vi.advanceTimersByTime(20);
        });
      }

      expect(onRotationChange).toHaveBeenLastCalledWith(362);
    });

    it('keeps a fractional top-edge drag out of the rotation hotzone', () => {
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const onChangeEnd = vi.fn();
      const onRotationChange = vi.fn();
      const { result } = renderUseRect({ initialRect, rotationEnabled: true, onChangeEnd, onRotationChange });
      const target = createMockTarget();

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 99.5, target }))
        ).toBe(true);
      });
      expect(target.style.cursor).toBe(CURSOR_MAP.top);

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerDown(
            createPointerEvent({ button: 0, clientX: 200, clientY: 99.5, target })
          )
        ).toBe(true);
      });
      expect(result.current.pointerState.currentEdgeRef.current).toBe('top');

      act(() => {
        usePointerPositionMock.mockData.isMouseDown.current = true;
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 80, target }));
        vi.advanceTimersByTime(20);
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 200, clientY: 80, target })
        );
      });

      expect(onChangeEnd).toHaveBeenCalledExactlyOnceWith({ x1: 100, y1: 80, x2: 300, y2: 250 });
      expect(onRotationChange).not.toHaveBeenCalled();
    });

    it('keeps the painted handles hit-testable after the rect rotates', () => {
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        rotationEnabled: true,
        rotation: 90,
      });

      // The local top-left corner (100,100) rotates to (275,75) around (200,175).
      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({ clientX: 275, clientY: 75, target: createMockTarget() })
          )
        ).toBe(true);
      });
    });

    it('reports a hit for every handle and edge of the rect, and a miss off it', () => {
      // `isMouseDown` is owned by the (mocked) pointer-position hook and is false here, so a move is
      // a HOVER: it reports whether an edge is under the pointer and resizes nothing. The drag
      // branch is the test below.
      const { result } = renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 } });

      // The four corner centres and the four edge midpoints of (100,100)-(300,250) each sit inside
      // their own hit region — the real HANDLE_SIZE is 12, so `HANDLE_SIZE / scale / 2` is 6 here —
      // and (400, 400) is off the rect entirely.
      const hits: Array<[number, number]> = [
        [100, 100],
        [300, 100],
        [100, 250],
        [300, 250],
        [200, 100],
        [300, 175],
        [200, 250],
        [100, 175],
      ];
      for (const [clientX, clientY] of hits) {
        act(() => {
          expect(
            result.current.pointerHandlers.onPointerMove(
              createPointerEvent({ clientX, clientY, target: createMockTarget() })
            ),
            `${clientX},${clientY}`
          ).toBe(true);
        });
      }

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({ clientX: 400, clientY: 400, target: createMockTarget() })
          )
        ).toBe(false);
      });
    });

    it('resizes on a drag, coalescing the moves that share one animation frame', () => {
      const onChange = vi.fn();
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        onChange,
        onChangeEnd,
      });
      const target = createMockTarget();

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerDown(
            createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
          )
        ).toBe(true);
      });
      usePointerPositionMock.mockData.isMouseDown.current = true;

      // A handle drag anchors at the opposite corner, so pulling the top-left handle out to (400, 350)
      // grows the rect to (300, 250)-(400, 350).
      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 350, clientY: 300, target }));
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 400, clientY: 350, target }));
      });
      // Nothing is painted on the event itself, and the two moves share one frame: a single
      // publication, at the LAST point, so a fast drag cannot outrun the frame it scheduled.
      expect(onChange).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(onChange).toHaveBeenCalledExactlyOnceWith({ x1: 300, y1: 250, x2: 400, y2: 350 });

      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 400, clientY: 350, target })
        );
      });
      expect(onChangeEnd).toHaveBeenCalledExactlyOnceWith({ x1: 300, y1: 250, x2: 400, y2: 350 });
    });

    it('updates cursor on hover over handles', () => {
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const { result } = renderUseRect({ initialRect });

      // Hovering the top-left handle reports an edge and sets that handle's resize cursor.
      const target = createMockTarget();
      act(() => {
        const res = result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: 100, clientY: 100, target })
        );
        expect(res).toBe(true);
      });
      // The real `CURSOR_MAP`, so this is the cursor a user gets hovering the top-left handle, not
      // a string this file's own mock invented.
      expect(target.style.cursor).toBe(CURSOR_MAP['top-left']);

      // Off the rect there is no edge and the hover reports none, so the SAME target — which is
      // carrying the handle cursor the hover above just set — has to lose it. A fresh element would
      // satisfy this before the hook ever ran.
      act(() => {
        const res = result.current.pointerHandlers.onPointerMove(
          createPointerEvent({ clientX: 400, clientY: 400, target })
        );
        expect(res).toBe(false);
      });
      expect(target.style.cursor).toBe('');
    });

    it('returns false when not dragging and no hover handler', () => {
      const { result } = renderUseRect();
      const event = createPointerEvent({ clientX: 100, clientY: 100, target: createMockTarget() });
      act(() => {
        const res = result.current.pointerHandlers.onPointerMove(event);
        expect(res).toBe(false);
      });
    });
  });

  describe('handlePointerUp', () => {
    it('does not throw on pointer up after pointer down', () => {
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        onChangeEnd,
      });

      const target = createMockTarget();
      const downEvent = createPointerEvent({ button: 0, clientX: 100, clientY: 100, target });
      act(() => {
        result.current.pointerHandlers.onPointerDown(downEvent);
      });

      const upEvent = createPointerEvent({ button: 0, clientX: 150, clientY: 150, target });
      expect(() => {
        act(() => {
          result.current.pointerHandlers.onPointerUp(upEvent);
        });
      }).not.toThrow();
    });

    it('does nothing on non-left button', () => {
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ onChangeEnd });

      const event = createPointerEvent({ button: 1, target: createMockTarget() });
      act(() => {
        result.current.pointerHandlers.onPointerUp(event);
      });

      expect(onChangeEnd).not.toHaveBeenCalled();
    });
  });

  describe('drawMask overlay alpha', () => {
    /**
     * The tool overlay is ONE 2D context for the whole session and every tool area is handed the
     * same object, so a painter that inherits `globalAlpha` renders at a fraction of its intended
     * opacity. The brush default is 0.9, so this is wrong on any session that has drawn anything,
     * not only on one where the user dragged the Opacity slider to 20%.
     */
    function renderWithLeakedAlpha(initialAlpha: number, options: Parameters<typeof renderUseRect>[0] = {}) {
      const { overlayCanvas } = createTestContext();
      const ctx = createMockCanvasContext({ canvas: overlayCanvas, globalAlpha: initialAlpha });
      vi.mocked(overlayCanvas.getContext).mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
      // `renderUseRect` reads `testContext`, so point it at the canvas just rewired.
      testContext.overlayCanvas = overlayCanvas;

      return { ctx, ...renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 }, ...options }) };
    }

    it('resets the alpha before the dim fill, so the dim is not scaled by the last stroke', () => {
      const { ctx, result } = renderWithLeakedAlpha(0.2);
      const alphasAtFill: number[] = [];
      vi.mocked(ctx.fillRect).mockImplementation(() => {
        alphasAtFill.push(ctx.globalAlpha);
      });

      act(() => {
        result.current.rectHandles.redraw();
      });

      // 0.7 x 0.2 = 0.14 is a crop boundary the user can barely see.
      expect(alphasAtFill[0]).toBe(1);
      expect(ctx.globalAlpha).toBe(1);
    });

    it('resets the alpha before the stroke and the handles too, not only before the dim', () => {
      const { ctx, result } = renderWithLeakedAlpha(0.2);
      const alphasAtStroke: number[] = [];
      vi.mocked(ctx.strokeRect).mockImplementation(() => {
        alphasAtStroke.push(ctx.globalAlpha);
      });

      act(() => {
        result.current.rectHandles.redraw();
      });

      expect(alphasAtStroke[0]).toBe(1);
    });

    it('resets the alpha on a hideBlend paint, which never fills the dim', () => {
      const { ctx, result } = renderWithLeakedAlpha(0.2, { hideBlend: true });
      const alphasAtStroke: number[] = [];
      vi.mocked(ctx.strokeRect).mockImplementation(() => {
        alphasAtStroke.push(ctx.globalAlpha);
      });

      act(() => {
        result.current.rectHandles.redraw();
      });

      // The reset has to sit BEFORE the `hideBlend` branch, not inside it, or the text tool's
      // border inherits the leak exactly as the crop's dim does.
      expect(alphasAtStroke[0]).toBe(1);
    });

    it('keeps the dash it owns, written after the reset', () => {
      const { ctx, result } = renderWithLeakedAlpha(0.2);
      const alphasAtDash: number[] = [];
      vi.mocked(ctx.setLineDash).mockImplementation(() => {
        alphasAtDash.push(ctx.globalAlpha);
      });

      act(() => {
        result.current.rectHandles.redraw();
      });

      // The dash is `drawMask`'s own state, deliberately not part of the reset, and it is written
      // after it — an outline stroked at the leaked alpha is just as invisible as a dim at it.
      expect(ctx.setLineDash).toHaveBeenCalledWith([5, 5]);
      expect(ctx.setLineDash).toHaveBeenLastCalledWith([]);
      expect(alphasAtDash).toEqual([1, 1]);
    });
  });

  describe('aspect ratio', () => {
    const PRESETS = [
      { label: 'Square 1:1', ratio: 1 },
      { label: '3:4', ratio: 3 / 4 },
      { label: '4:3', ratio: 4 / 3 },
      { label: '16:9', ratio: 16 / 9 },
      { label: '9:16', ratio: 9 / 16 },
    ];

    type SortedRect = { x1: number; y1: number; x2: number; y2: number };

    /**
     * One drag in each direction `adjustFreePoint` branches on, plus one that does not start
     * at the origin, so the quadrant and the anchor handling are both exercised.
     */
    const DRAGS = [
      { from: { x: 0, y: 0 }, to: { x: 200, y: 200 } },
      { from: { x: 200, y: 200 }, to: { x: 0, y: 0 } },
      { from: { x: 0, y: 200 }, to: { x: 200, y: 0 } },
      { from: { x: 200, y: 0 }, to: { x: 0, y: 200 } },
      { from: { x: 40, y: 90 }, to: { x: 310, y: 130 } },
    ];

    /**
     * Drives one free drag and returns the two rects the user could disagree about: the one
     * `onChangeEnd` commits (which becomes the store's `rect`, and what `Apply` hands to
     * `applyDocumentCrop`) and the one the overlay actually paints (the last `onRepaint`).
     */
    function dragWithRatio(aspectRatio: number, from: Point, to: Point) {
      const onChangeEnd = vi.fn();
      const onRepaint = vi.fn();
      const { result } = renderUseRect({ aspectRatio, onChangeEnd, onRepaint });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: from.x, clientY: from.y, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: to.x, clientY: to.y, target }));
      });
      act(() => {
        vi.advanceTimersByTime(20);
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: to.x, clientY: to.y, target })
        );
      });

      return {
        committed: onChangeEnd.mock.lastCall?.[0] as SortedRect,
        painted: onRepaint.mock.lastCall?.[0] as SortedRect,
      };
    }

    /**
     * Width and height WITHOUT `Math.abs`. These are only the width and height of a rect
     * that is sorted, so they assert sortedness as a side effect: an unsorted rect gives
     * a negative extent and every ratio below fails. Computing them with `Math.abs` made
     * the assertions true whether or not the real geometry ran, which is what let the
     * inverted drags in `DRAGS` pass under an identity `sortRect` stub.
     */
    const width = ({ x1, x2 }: SortedRect) => x2 - x1;
    const height = ({ y1, y2 }: SortedRect) => y2 - y1;

    /** The one property the identity stub used to neutralise. */
    const expectSorted = (rect: SortedRect, context: string) => {
      expect(rect.x2, `x2 >= x1 (${context})`).toBeGreaterThanOrEqual(rect.x1);
      expect(rect.y2, `y2 >= y1 (${context})`).toBeGreaterThanOrEqual(rect.y1);
    };

    it.each(PRESETS)('constrains a $label free drag to the preset in every direction', ({ ratio }) => {
      // Documents `adjustFreePoint`'s own relation, which was always right. The defect was
      // elsewhere: the effect's refit enforced the RECIPROCAL, so this rect was reshaped on the
      // way back in. See the round-trip test below for the guard on that.
      for (const { from, to } of DRAGS) {
        const { committed } = dragWithRatio(ratio, from, to);
        const label = `${from.x},${from.y} -> ${to.x},${to.y}`;

        expectSorted(committed, label);
        expect(width(committed) / height(committed), label).toBeCloseTo(ratio, 10);
      }
    });

    it.each(DRAGS)('commits a sorted rect for the $from -> $to drag', ({ from, to }) => {
      // The inverted drags are the whole point: `adjustFreePoint` returns `x2 < x1` for a
      // right-to-left drag, and the ONLY thing that turns that into a usable rect is the
      // `sortRect` in `handlePointerUp`. Under an identity stub the commit path published
      // the inverted rect unchanged, and every ratio assertion still passed because it
      // measured with `Math.abs`.
      const { committed } = dragWithRatio(1, from, to);

      expectSorted(committed, `${from.x},${from.y} -> ${to.x},${to.y}`);
      expect(width(committed)).toBeGreaterThan(0);
      expect(height(committed)).toBeGreaterThan(0);
    });

    it.each(PRESETS)('commits and repaints the same $label rect across the store round trip', ({ ratio }) => {
      // The regression this replaces, and the reproduction of it: `adjustWidthRatio` enforced
      // `width = height / ratio` while the drag that produced the rect enforced the reciprocal, so
      // the effect that refits `initialRect` reshaped the rect the overlay had just published and
      // repainted it. Measured on a (0,0) -> (200,200) drag, the old code gave 3:4 as store
      // w=150 / painted w=266.67 and 16:9 as store w=200 / painted w=63.28. The user saw one
      // shape, `Apply` committed another, and the committed one won.
      //
      // `CropToolArea` performs exactly this round trip: `onChangeEnd`'s payload becomes the next
      // `initialRect`. One drag per preset is enough here — the refit is the same helper for every
      // direction, and `adjustFreePoint`'s direction handling is covered above, so multiplying this
      // by the drag matrix only multiplied render cost.
      const { committed, painted } = dragWithRatio(ratio, DRAGS[0].from, DRAGS[0].to);

      // The overlay already painted the committed shape, so the two the user could disagree
      // about are equal before the round trip even happens.
      expect(painted).toEqual(committed);

      const onRepaint = vi.fn();
      const { result } = renderUseRect({ aspectRatio: ratio, initialRect: committed, onRepaint });
      act(() => {
        result.current.rectHandles.redraw();
      });

      // The fixed point, stated against the shared helper the hook now uses, and then the
      // effect's observable consequence: feeding the committed rect back in repaints it
      // unchanged instead of refitting it to the reciprocal.
      expect(committed).toEqual({ ...committed, ...refitRectWidthToAspect(committed, ratio) });
      expect(onRepaint).toHaveBeenLastCalledWith(committed);
    });

    it('derives the width from the height and keeps the drag anchor, rather than recentring', () => {
      // A free drag is ANCHORED at the pointer down, so it is not the same operation as the
      // panel's refit, which recentres about the horizontal middle. The two share only the
      // `width = height * ratio` relation, and conflating them is how the refit ends up a second
      // copy of the drag.
      const { committed } = dragWithRatio(1, { x: 0, y: 40 }, { x: 300, y: 240 });

      expect(committed).toEqual({ x1: 0, y1: 40, x2: 200, y2: 240 });
    });

    it('fits a 3:4 drag to 3:4, not to its 4:3 reciprocal', () => {
      // The panel's own refit used to mirror the hook's, so picking "3:4" in the panel yielded a
      // 4:3 rect: a second, independent user-visible half of the same inversion.
      const { committed } = dragWithRatio(3 / 4, { x: 0, y: 0 }, { x: 300, y: 200 });

      // width/height = 1.5 > 0.75, so the width is derived: 200 * 0.75 = 150, anchored at x1 = 0.
      expect(committed).toEqual({ x1: 0, y1: 0, x2: 150, y2: 200 });
    });

    it('leaves a Free (null ratio) drag unconstrained', () => {
      const { committed } = dragWithRatio(0, { x: 0, y: 0 }, { x: 200, y: 200 });

      // 0 is falsy, so it is the "no constraint" case and not a zero-width collapse.
      expect(committed).toEqual({ x1: 0, y1: 0, x2: 200, y2: 200 });
    });

    it('repaints an unchanged rect when the committed one is fed back as initialRect', () => {
      // The single-preset form of the round trip above, kept because 16:9 is the preset a real
      // session hits first and its failure was the most extreme (painted w=63.28 for a store
      // w=200 on a 112.5-tall rect).
      const onRepaint = vi.fn();
      const { committed } = dragWithRatio(16 / 9, { x: 20, y: 30 }, { x: 220, y: 230 });

      onRepaint.mockClear();
      const { result } = renderUseRect({ aspectRatio: 16 / 9, initialRect: committed, onRepaint });
      act(() => {
        result.current.rectHandles.redraw();
      });

      expect(onRepaint).toHaveBeenLastCalledWith(committed);
    });

    it('refits a wide incoming rect by narrowing it, leaving the height alone', () => {
      // The panel's case: a rect the user drew free, refitted because a ratio was just chosen.
      // 16:9 rather than 1:1, because 1:1 is a fixed point of the old inverted refit too — which
      // is why the inversion survived as long as it did.
      const initialRect = { x1: 0, y1: 40, x2: 300, y2: 240 };
      const onRepaint = vi.fn();
      const { result } = renderUseRect({ aspectRatio: 16 / 9, initialRect, onRepaint });

      act(() => {
        result.current.rectHandles.redraw();
      });

      // Height 200 held, width 200 * 16/9 = 355.555…, centred on x=150. The old inverted refit
      // asked for `200 / (16/9)` = 112.5 and NARROWED the rect instead, which is how picking
      // "16:9" could leave a 300-wide rect 112 wide.
      expect(onRepaint).toHaveBeenLastCalledWith(
        expect.objectContaining({ x1: -27.77777777777777, y1: 40, x2: 327.77777777777777, y2: 240 })
      );
      expect(onRepaint).toHaveBeenLastCalledWith({ ...initialRect, ...refitRectWidthToAspect(initialRect, 16 / 9) });
    });

    it.each([-1, Number.NaN, Infinity, -Infinity])(
      'treats invalid aspect ratio %s as an unconstrained drag',
      (ratio) => {
        const { committed } = dragWithRatio(ratio, { x: 10, y: 20 }, { x: 310, y: 120 });
        expect(committed).toEqual({ x1: 10, y1: 20, x2: 310, y2: 120 });
      }
    );
    it('locks the aspect ratio from a modifier key pressed at drag start', () => {
      // Ctrl/Shift/Command on pointer down pins the ratio to the rect's own, so a free drag then
      // keeps that shape whatever the pointer does. Without a constraint the drag would reshape
      // it, which is the difference between locking and not.
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ initialRect, onChangeEnd });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 100, clientY: 100, ctrlKey: true, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 200, target }));
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 200, clientY: 200, target })
        );
      });

      const committed = onChangeEnd.mock.lastCall?.[0] as SortedRect;
      // 200x150 is the initial rect's own ratio, held through a drag that is not 4:3.
      expectSorted(committed, 'ctrl-locked drag');
      expect(width(committed) / height(committed)).toBeCloseTo(200 / 150, 10);
    });

    it('keeps a top-edge resize at the ratio while the width is derived from the height', () => {
      // The `top`/`bottom` branch derives the width, so it is the one that shares
      // `refitRectWidthToAspect` with a free drag. Dragging the top edge of a 200x150 rect (4:3)
      // up by 50 must give a 200x200 square, not a 4:3 one.
      const initialRect = { x1: 100, y1: 100, x2: 300, y2: 250 };
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ initialRect, aspectRatio: 1, onChangeEnd });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 200, clientY: 100, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 200, clientY: 50, target }));
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 200, clientY: 50, target })
        );
      });

      const committed = onChangeEnd.mock.lastCall?.[0] as SortedRect;
      expectSorted(committed, 'top-edge resize');
      expect(height(committed)).toBe(200);
      expect(width(committed)).toBe(200);
    });

    it('keeps a right-edge resize at the ratio while the height is derived from the width', () => {
      // The `left`/`right` branch is the mirror: the width is free, so the height is derived as
      // `width / ratio`, which is the convention `adjustHeightRatio` already used correctly. The
      // handle is on the ratio-ALREADY-REFITTED rect, because the mount effect refits
      // `initialRect` before the first pointer down.
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({
        initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 },
        aspectRatio: 1,
        onChangeEnd,
      });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 275, clientY: 175, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerMove(createPointerEvent({ clientX: 475, clientY: 175, target }));
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 475, clientY: 175, target })
        );
      });

      const committed = onChangeEnd.mock.lastCall?.[0] as SortedRect;
      expectSorted(committed, 'right-edge resize');
      expect(width(committed)).toBe(350);
      expect(height(committed)).toBe(350);
    });
  });

  describe('edge cases: non-finite coordinates and zero-area drags', () => {
    it('reports a NaN-coordinate hover as a miss without throwing', () => {
      const { result } = renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 } });
      const target = createMockTarget();

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({ clientX: Number.NaN, clientY: Number.NaN, target })
          )
        ).toBe(false);
      });
    });

    it('reports an Infinity-coordinate hover as a miss without throwing', () => {
      const { result } = renderUseRect({ initialRect: { x1: 100, y1: 100, x2: 300, y2: 250 } });
      const target = createMockTarget();

      act(() => {
        expect(
          result.current.pointerHandlers.onPointerMove(
            createPointerEvent({ clientX: Infinity, clientY: Infinity, target })
          )
        ).toBe(false);
      });
    });

    it('survives a fresh drag driven through NaN coordinates', () => {
      const { result } = renderUseRect();
      const target = createMockTarget();

      expect(() => {
        act(() => {
          result.current.pointerHandlers.onPointerDown(
            createPointerEvent({ button: 0, clientX: Number.NaN, clientY: Number.NaN, target })
          );
        });
        act(() => {
          result.current.pointerHandlers.onPointerUp(
            createPointerEvent({ button: 0, clientX: Number.NaN, clientY: Number.NaN, target })
          );
        });
      }).not.toThrow();

      expect(result.current.pointerState.currentEdgeRef.current).toBeNull();
    });

    it('survives a zero-area drag (pointer down and up at the same point)', () => {
      const { result } = renderUseRect();
      const target = createMockTarget();

      expect(() => {
        act(() => {
          result.current.pointerHandlers.onPointerDown(
            createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
          );
        });
        act(() => {
          result.current.pointerHandlers.onPointerUp(
            createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
          );
        });
      }).not.toThrow();
    });

    it('survives a zero-area drag under a 1:1 aspect ratio', () => {
      const { result } = renderUseRect({ aspectRatio: 1 });
      const target = createMockTarget();

      expect(() => {
        act(() => {
          result.current.pointerHandlers.onPointerDown(
            createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
          );
        });
        act(() => {
          result.current.pointerHandlers.onPointerUp(
            createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
          );
        });
      }).not.toThrow();
    });
  });

  describe('tripwires (it.fails: desired guards not yet implemented)', () => {
    /**
     * `getLocalCoords` is a passthrough of `clientX`/`clientY`, so a drag driven
     * through `Infinity` commits an `Infinity` rect. The reported `onChangeEnd`
     * rect is never clamped: `trimRect` only sanitises the PAINT. It should clamp
     * non-finite input to the frame bounds instead.
     */
    it.fails('clamps non-finite (Infinity) pointer coordinates to the frame', () => {
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ onChangeEnd });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: Infinity, clientY: Infinity, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: Infinity, clientY: Infinity, target })
        );
      });

      const committed = onChangeEnd.mock.lastCall?.[0];
      expect(committed).toBeDefined();
      expect(Number.isFinite(committed!.x1)).toBe(true);
      expect(Number.isFinite(committed!.y1)).toBe(true);
      expect(Number.isFinite(committed!.x2)).toBe(true);
      expect(Number.isFinite(committed!.y2)).toBe(true);
    });

    /**
     * A click with zero pointer travel still commits a zero-extent rect: the hook
     * never bails on a degenerate drag, so `onChangeEnd` fires with `width === 0`
     * and `height === 0` — which is what later throws in `layer-utils` for the
     * marquee/text tools ("width and height must be greater than 0"). It should
     * either not commit or collapse the gesture when the drag delta is empty.
     */
    it.fails('does not commit a zero-extent rect for a click with no pointer travel', () => {
      const onChangeEnd = vi.fn();
      const { result } = renderUseRect({ onChangeEnd });
      const target = createMockTarget();

      act(() => {
        result.current.pointerHandlers.onPointerDown(
          createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
        );
      });
      act(() => {
        result.current.pointerHandlers.onPointerUp(
          createPointerEvent({ button: 0, clientX: 100, clientY: 100, target })
        );
      });

      expect(onChangeEnd).not.toHaveBeenCalled();
    });
  });
});
