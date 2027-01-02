import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealingBrushToolArea } from '../HealingBrushToolArea.tsx';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { usePaintStroke } from '../../../hooks/usePaintStroke.ts';

const state = vi.hoisted(() => ({
  activeLayerId: 'base' as string | null,
  documentId: 'doc-1',
  containerRef: { current: null as HTMLDivElement | null },
  layers: {
    base: { id: 'base', isBedrock: false, pos: { x: 0, y: 0, width: 300, height: 200 } },
  } as Record<
    string,
    { id: string; isBedrock: boolean; locked?: boolean; pos?: { x: number; y: number; width: number; height: number } }
  >,
  totalSize: { width: 300, height: 200 },
  documentFrame: null as { x: number; y: number; width: number; height: number } | null,
  toolArgs: {
    toolName: 'healing-brush',
    source: { x: 50, y: 50 },
    alignedOffset: null as { x: number; y: number } | null,
    aligned: true,
    points: [] as { x: number; y: number }[],
    size: 20,
    hardness: 0.5,
  },
  tempUpdateLayer: vi.fn(),
  updateLayerByTool: vi.fn(),
  cancelLayerPreview: vi.fn(),
  patchToolArgs: vi.fn(),
  /** The contain fit's scale; 0 is what a collapsed viewport measures. */
  scale: 1,
  pointerId: { current: null as number | null },
  isMouseDown: { current: false },
  isPointerDownValid: vi.fn((event: PointerEvent) => {
    if (event.button !== 0 || state.pointerId.current !== null) return false;
    state.pointerId.current = event.pointerId;
    state.isMouseDown.current = true;
    return true;
  }),
  isPointerMoveValid: vi.fn((event: PointerEvent) => state.pointerId.current === event.pointerId),
  isPointerUpValid: vi.fn((event: PointerEvent) => {
    if (state.pointerId.current !== event.pointerId) return false;
    state.pointerId.current = null;
    state.isMouseDown.current = false;
    return true;
  }),
  releasePointer: vi.fn(() => {
    state.pointerId.current = null;
    state.isMouseDown.current = false;
  }),
}));

const paintStrokeHandlers = vi.hoisted(() => ({
  onPointerDown: vi.fn(),
  onPointerMove: vi.fn(),
  onPointerUp: vi.fn(),
  onPointerLeave: vi.fn(),
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      activeLayerId: state.activeLayerId,
      documentId: state.documentId,
      containerRef: state.containerRef,
      layers: state.layers,
      totalSize: state.totalSize,
      documentFrame: state.documentFrame,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: state.tempUpdateLayer,
    updateLayerByTool: state.updateLayerByTool,
    cancelLayerPreview: state.cancelLayerPreview,
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: state.toolArgs, patchToolArgs: state.patchToolArgs }),
}));

vi.mock('../../../contexts/presentation-evaluator.ts', () => ({
  processorPresentationBounds: vi.fn((layer) => layer?.pos ?? null),
}));

vi.mock('../../../util/layer-space.ts', () => ({
  documentPointsToLayerLocal: vi.fn((points) => points),
  documentPointToLayerLocal: vi.fn((point) => point),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: state.isPointerDownValid,
    isPointerMoveValid: state.isPointerMoveValid,
    isPointerUpValid: state.isPointerUpValid,
    releasePointer: state.releasePointer,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX / state.scale, y: event.clientY / state.scale }),
    isMouseDown: state.isMouseDown,
    pointerIdRef: state.pointerId,
    dimensionsRef: { current: null },
  }),
}));

vi.mock('../../../contexts/document-frame.ts', () => ({
  canvasToDocumentPoint: vi.fn((local) => local),
  documentFrameFromSize: vi.fn((size) => ({ x: 0, y: 0, ...size })),
}));

vi.mock('../../../hooks/usePaintStroke.ts', () => ({
  usePaintStroke: vi.fn(() => paintStrokeHandlers),
}));

const renderArea = () => {
  const container = document.createElement('div');
  state.containerRef.current = container;
  const view = render(<HealingBrushToolArea className="test-healing-brush" overlayCtxRef={{ current: null }} />, {
    container,
  });
  return { ...view, container, toolArea: container.firstElementChild as HTMLDivElement };
};

const strokeCallbacks = () => {
  const call = vi.mocked(usePaintStroke).mock.calls.at(-1);
  expect(call).toBeDefined();
  return call![1];
};

describe('HealingBrushToolArea', () => {
  beforeEach(() => {
    state.activeLayerId = 'base';
    state.documentId = 'doc-1';
    state.layers = { base: { id: 'base', isBedrock: false, pos: { x: 0, y: 0, width: 300, height: 200 } } };
    state.toolArgs = {
      toolName: 'healing-brush',
      source: { x: 50, y: 50 },
      alignedOffset: null,
      aligned: true,
      points: [] as { x: number; y: number }[],
      size: 20,
      hardness: 0.5,
    };
    state.pointerId.current = null;
    state.isMouseDown.current = false;
    state.isPointerDownValid.mockClear();
    state.isPointerMoveValid.mockClear();
    state.isPointerUpValid.mockClear();
    state.releasePointer.mockClear();
    state.tempUpdateLayer.mockClear();
    state.updateLayerByTool.mockReset().mockResolvedValue(true);
    state.cancelLayerPreview.mockClear();
    state.patchToolArgs.mockClear();
    vi.mocked(usePaintStroke).mockClear();
    paintStrokeHandlers.onPointerDown.mockClear();
    paintStrokeHandlers.onPointerMove.mockClear();
    paintStrokeHandlers.onPointerUp.mockClear();
    paintStrokeHandlers.onPointerLeave.mockClear();
  });

  afterEach(() => {
    resetDocumentGestures();
  });

  describe('opacity', () => {
    it.each([
      [0, false],
      [0.01, true],
      [1, true],
    ])('at %f allows a stroke: %s (PEWORK-2229)', (opacity, enabled) => {
      state.toolArgs = { ...state.toolArgs, opacity } as typeof state.toolArgs;
      const { toolArea } = renderArea();

      expect(vi.mocked(usePaintStroke).mock.calls.at(-1)![0].enabled).toBe(enabled);
      // The source can still be picked and the cursor says so.
      expect(toolArea).toHaveClass('cursor-crosshair');
    });
  });

  describe('cursor state', () => {
    it('shows cursor-crosshair when enabled', () => {
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('cursor-crosshair');
      expect(toolArea).not.toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when disabled (bedrock)', () => {
      state.layers = { base: { id: 'base', isBedrock: true, pos: { x: 0, y: 0, width: 300, height: 200 } } };
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('cursor-not-allowed');
      expect(toolArea).not.toHaveClass('cursor-crosshair');
    });

    it('shows cursor-not-allowed on a locked layer', () => {
      state.layers = {
        base: { id: 'base', isBedrock: false, locked: true, pos: { x: 0, y: 0, width: 300, height: 200 } },
      };
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('cursor-not-allowed');
      expect(toolArea).not.toHaveClass('cursor-crosshair');
    });

    it('shows cursor-not-allowed when no active layer', () => {
      state.activeLayerId = null;
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('cursor-not-allowed');
    });

    it('shows cursor-not-allowed when missing source', () => {
      state.toolArgs = {
        ...state.toolArgs,
        source: undefined as unknown as { x: number; y: number },
      };
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('cursor-not-allowed');
    });
  });

  describe('Alt-key source picking', () => {
    // PEWORK-1846: a collapsed viewport has scale 0, and the conversion then gives no usable point.
    it('keeps the earlier source when the viewport gives no finite point', () => {
      const { toolArea } = renderArea();
      state.scale = 0;
      try {
        fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 0, altKey: true });
      } finally {
        state.scale = 1;
      }

      expect(state.patchToolArgs).not.toHaveBeenCalled();
      expect(paintStrokeHandlers.onPointerDown).not.toHaveBeenCalled();
    });

    it('sets source on Alt+pointerDown and does not start stroke', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 100, altKey: true });

      expect(state.patchToolArgs).toHaveBeenCalledWith('healing-brush', {
        source: { x: 100, y: 100 },
        alignedOffset: null,
      });
      expect(paintStrokeHandlers.onPointerDown).not.toHaveBeenCalled();
      expect(state.tempUpdateLayer).not.toHaveBeenCalled();
    });

    it.fails('prevents default on Alt+pointerDown', () => {
      const { toolArea } = renderArea();
      const event = new PointerEvent('pointerdown', {
        button: 0,
        pointerId: 1,
        clientX: 100,
        clientY: 100,
        altKey: true,
      });
      const preventDefault = vi.spyOn(event, 'preventDefault');
      fireEvent(toolArea, event);
      expect(preventDefault).toHaveBeenCalled();
    });

    it('does not interfere with normal stroke when Alt not pressed', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

      expect(paintStrokeHandlers.onPointerDown).toHaveBeenCalled();
      expect(state.patchToolArgs).not.toHaveBeenCalled();
    });
  });

  describe('Normal stroke gestures', () => {
    it('previews on move and commits on up', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerDown).toHaveBeenCalled();
      expect(paintStrokeHandlers.onPointerMove).toHaveBeenCalled();

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerUp).toHaveBeenCalled();
    });

    it('commits single point for a click that never moves', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      expect(paintStrokeHandlers.onPointerUp).toHaveBeenCalled();
    });

    it('uses one aligned sampling offset for preview and commit, and keeps it for the next stroke', async () => {
      renderArea();
      const callbacks = strokeCallbacks();
      const firstStroke = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];

      callbacks.onStart?.(firstStroke);
      callbacks.onMove(firstStroke);
      await callbacks.onCommit(firstStroke);

      const previewArgs = state.tempUpdateLayer.mock.calls[0]?.[0].toolArgs;
      const firstCommitArgs = state.updateLayerByTool.mock.calls[0]?.[0].toolArgs;
      expect(previewArgs).toMatchObject({ samplingOffset: { x: -50, y: -50 }, aligned: true });
      expect(firstCommitArgs).toMatchObject({ samplingOffset: { x: -50, y: -50 }, aligned: true });
      expect(firstCommitArgs).not.toHaveProperty('alignedOffset');
      expect(state.patchToolArgs).toHaveBeenCalledWith('healing-brush', { alignedOffset: { x: -50, y: -50 } });

      const secondStroke = [
        { x: 200, y: 200 },
        { x: 210, y: 205 },
      ];
      callbacks.onStart?.(secondStroke);
      callbacks.onMove(secondStroke);
      expect(state.tempUpdateLayer.mock.calls[1]?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -50, y: -50 },
        aligned: true,
      });
    });

    it('establishes the aligned offset only after an accepted write', async () => {
      renderArea();
      const callbacks = strokeCallbacks();
      const points = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];
      let settle!: (accepted: boolean) => void;
      state.updateLayerByTool.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      );
      callbacks.onStart?.(points);
      callbacks.onMove(points);
      const pending = callbacks.onCommit(points);
      expect(state.patchToolArgs).not.toHaveBeenCalled();
      settle(false);
      await pending;
      expect(state.patchToolArgs).not.toHaveBeenCalled();
      const next = [
        { x: 200, y: 200 },
        { x: 210, y: 205 },
      ];
      callbacks.onStart?.(next);
      callbacks.onMove(next);
      expect(state.tempUpdateLayer.mock.calls.at(-1)?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -150, y: -150 },
      });
      await callbacks.onCommit(next);
      expect(state.patchToolArgs).toHaveBeenCalledExactlyOnceWith('healing-brush', {
        alignedOffset: { x: -150, y: -150 },
      });
    });

    it('reads at the first offset when the next stroke starts before the first write lands', async () => {
      renderArea();
      const callbacks = strokeCallbacks();
      let settle!: (accepted: boolean) => void;
      state.updateLayerByTool.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      );
      const first = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];
      callbacks.onStart?.(first);
      const pending = callbacks.onCommit(first);
      const second = [
        { x: 200, y: 200 },
        { x: 210, y: 205 },
      ];
      callbacks.onStart?.(second);
      callbacks.onMove(second);
      expect(state.tempUpdateLayer.mock.calls.at(-1)?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -50, y: -50 },
      });
      await callbacks.onCommit(second);
      settle(true);
      await pending;
      expect(state.patchToolArgs).toHaveBeenCalledExactlyOnceWith('healing-brush', {
        alignedOffset: { x: -50, y: -50 },
      });
    });

    it.each(['source', 'layer'] as const)('does not overwrite a newer %s after a pending write', async (change) => {
      const view = renderArea();
      const callbacks = strokeCallbacks();
      const points = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];
      let settle!: (accepted: boolean) => void;
      state.updateLayerByTool.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      );
      callbacks.onStart?.(points);
      callbacks.onMove(points);
      const pending = callbacks.onCommit(points);
      expect(state.patchToolArgs).not.toHaveBeenCalled();
      if (change === 'source') {
        fireEvent.pointerDown(view.toolArea, { altKey: true, button: 0, pointerId: 2, clientX: 80, clientY: 90 });
      } else {
        state.activeLayerId = null;
        view.rerender(<HealingBrushToolArea className="test-healing-brush" overlayCtxRef={{ current: null }} />);
      }
      const calls = state.patchToolArgs.mock.calls.length;
      settle(true);
      await pending;
      expect(state.patchToolArgs).toHaveBeenCalledTimes(calls);
      expect(state.cancelLayerPreview).not.toHaveBeenCalled();
    });

    it('publishes the offset of an accepted write although a newer stroke has started', async () => {
      renderArea();
      const callbacks = strokeCallbacks();
      let settle!: (accepted: boolean) => void;
      state.updateLayerByTool.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      );
      const points = [{ x: 100, y: 100 }];
      callbacks.onStart?.(points);
      const pending = callbacks.onCommit(points);
      callbacks.onStart?.([{ x: 200, y: 200 }]);
      settle(true);
      await pending;
      expect(state.patchToolArgs).toHaveBeenCalledExactlyOnceWith('healing-brush', {
        alignedOffset: { x: -50, y: -50 },
      });
    });

    it('fixes no offset when every write behind it is refused', async () => {
      renderArea();
      const callbacks = strokeCallbacks();
      const settlers: ((accepted: boolean) => void)[] = [];
      const refuseLater = () =>
        new Promise<boolean>((resolve) => {
          settlers.push(resolve);
        });
      state.updateLayerByTool.mockReturnValueOnce(refuseLater()).mockReturnValueOnce(refuseLater());
      const press = (x: number) => {
        const points = [{ x, y: x }];
        callbacks.onStart?.(points);
        callbacks.onMove(points);
        return callbacks.onCommit(points);
      };

      const first = press(100);
      const second = press(200);
      settlers[0]!(false);
      await first;
      settlers[1]!(false);
      await second;
      await press(300);

      expect(state.updateLayerByTool.mock.calls[2]?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -250, y: -250 },
      });
    });

    it('uses the latest tool patch callback after a pending write', async () => {
      const view = renderArea();
      const callbacks = strokeCallbacks();
      let settle!: (accepted: boolean) => void;
      state.updateLayerByTool.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          settle = resolve;
        })
      );
      const points = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];
      callbacks.onStart?.(points);
      const pending = callbacks.onCommit(points);
      const oldPatch = state.patchToolArgs;
      state.patchToolArgs = vi.fn();
      try {
        state.toolArgs = { ...state.toolArgs, size: 42 };
        view.rerender(<HealingBrushToolArea className="test-healing-brush" overlayCtxRef={{ current: null }} />);
        settle(true);
        await pending;
        expect(oldPatch).not.toHaveBeenCalled();
        expect(state.patchToolArgs).toHaveBeenCalledExactlyOnceWith('healing-brush', {
          alignedOffset: { x: -50, y: -50 },
        });
      } finally {
        state.patchToolArgs = oldPatch;
      }
    });

    it('abandons a live stroke when a replacement document reuses the layer id', async () => {
      const actual = await vi.importActual<typeof import('../../../hooks/usePaintStroke.ts')>(
        '../../../hooks/usePaintStroke.ts'
      );
      const previousImplementation = vi.mocked(usePaintStroke).getMockImplementation()!;
      vi.mocked(usePaintStroke).mockImplementation(actual.usePaintStroke);
      try {
        const view = renderArea();
        fireEvent.pointerDown(view.toolArea, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
        expect(isDocumentGestureOpen()).toBe(true);
        fireEvent.pointerMove(view.toolArea, { pointerId: 1, clientX: 110, clientY: 120 });
        state.documentId = 'doc-2';
        view.rerender(<HealingBrushToolArea className="test-healing-brush" overlayCtxRef={{ current: null }} />);
        expect(isDocumentGestureOpen()).toBe(false);
        fireEvent.pointerMove(view.toolArea, { pointerId: 1, clientX: 120, clientY: 130 });
        fireEvent.pointerUp(view.toolArea, { button: 0, pointerId: 1, clientX: 120, clientY: 130 });
        expect(state.updateLayerByTool).not.toHaveBeenCalled();
        expect(state.cancelLayerPreview).not.toHaveBeenCalled();
        fireEvent.pointerDown(view.toolArea, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
        fireEvent.pointerUp(view.toolArea, { button: 0, pointerId: 2, clientX: 110, clientY: 120 });
        expect(state.updateLayerByTool).toHaveBeenCalledTimes(1);
      } finally {
        vi.mocked(usePaintStroke).mockImplementation(previousImplementation);
      }
    });

    it('starts unaligned strokes from the original Alt-click source', () => {
      state.toolArgs = {
        ...state.toolArgs,
        aligned: false,
        alignedOffset: { x: 100, y: 100 },
      };
      renderArea();
      const callbacks = strokeCallbacks();
      const points = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];

      callbacks.onStart?.(points);
      callbacks.onMove(points);

      expect(state.tempUpdateLayer.mock.calls[0]?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -50, y: -50 },
        aligned: false,
      });
    });

    it('keeps the alignment mode and source latched when settings change during a stroke', () => {
      state.toolArgs = {
        ...state.toolArgs,
        aligned: false,
        alignedOffset: { x: -20, y: -20 },
      };
      const view = renderArea();
      let callbacks = strokeCallbacks();
      const points = [
        { x: 100, y: 100 },
        { x: 110, y: 120 },
      ];

      callbacks.onStart?.(points);
      state.toolArgs = { ...state.toolArgs, aligned: true };
      view.rerender(<HealingBrushToolArea className="test-healing-brush" overlayCtxRef={{ current: null }} />);
      callbacks = strokeCallbacks();
      callbacks.onMove(points);

      expect(state.tempUpdateLayer.mock.calls[0]?.[0].toolArgs).toMatchObject({
        samplingOffset: { x: -50, y: -50 },
        aligned: false,
      });
    });
  });

  describe('Gesture cancellation', () => {
    it.fails('cancels preview on pointerCancel', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 7, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 7, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerMove).toHaveBeenCalled();

      fireEvent.pointerCancel(toolArea, { pointerId: 7 });

      expect(paintStrokeHandlers.onPointerUp).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).toHaveBeenCalledExactlyOnceWith('base');

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 7, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerUp).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).toHaveBeenCalledOnce();
    });

    it.fails('abandons stroke on pointerLeave', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerMove).toHaveBeenCalled();

      fireEvent.pointerLeave(toolArea, { pointerId: 1 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('base');
      expect(paintStrokeHandlers.onPointerUp).not.toHaveBeenCalled();
    });

    it.fails('ignores non-primary mouse button', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 1, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });

      expect(state.isPointerDownValid).toHaveReturnedWith(false);
      expect(paintStrokeHandlers.onPointerDown).not.toHaveBeenCalled();
    });

    it.fails('ignores pointer movement before button down', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });

      expect(state.isPointerMoveValid).toHaveReturnedWith(false);
      expect(paintStrokeHandlers.onPointerMove).not.toHaveBeenCalled();
    });

    it.fails('does not let a foreign pointer end a stroke it did not start', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerMove).toHaveBeenCalled();

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 2, clientX: 30, clientY: 40 });

      expect(paintStrokeHandlers.onPointerUp).not.toHaveBeenCalled();
      expect(state.cancelLayerPreview).not.toHaveBeenCalled();
    });
  });

  describe('Active layer changes during gesture', () => {
    it.fails('calls cancelLayerPreview when active layer disappears under pointer', () => {
      const { toolArea } = renderArea();

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.pointerMove(toolArea, { pointerId: 1, clientX: 30, clientY: 40 });
      expect(paintStrokeHandlers.onPointerMove).toHaveBeenCalled();

      state.activeLayerId = null;
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1, clientX: 30, clientY: 40 });

      expect(state.cancelLayerPreview).toHaveBeenCalledWith('base');
      expect(paintStrokeHandlers.onPointerUp).not.toHaveBeenCalled();
    });
  });

  describe('Rendering', () => {
    it('renders div with className and crosshair when enabled', () => {
      const { toolArea } = renderArea();
      expect(toolArea).toHaveClass('test-healing-brush');
      expect(toolArea).toHaveClass('cursor-crosshair');
      expect(toolArea).toHaveAttribute('data-testid', 'healing-brush-tool-area');
    });

    it('applies userSelect: none style', () => {
      const { toolArea } = renderArea();
      expect(toolArea).toHaveStyle({ userSelect: 'none' });
    });
  });
});
