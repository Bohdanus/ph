import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { transformCorners, transformToolArgsToAffine } from '../../../contexts/affine-transform.ts';
import type { AffineTransform } from '../../../contexts/affine-transform.ts';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  readDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import { MoveToolArea } from '../MoveToolArea.tsx';
import { rectCenter, rotatePointAround } from '../../../util/rect.ts';

type LayerId = 'layer-1' | 'layer-2' | 'bedrock-1';
type TestLayer = {
  id: LayerId;
  isBedrock: boolean;
  locked?: boolean;
  pos: { x: number; y: number; width: number; height: number };
  operations?: Array<{
    id: string;
    kind: 'affine-transform';
    transform: AffineTransform;
    enabled: boolean;
  }>;
  source?: { kind: 'tool'; args: { toolName: string; figure: string } };
};

const h = vi.hoisted(() => {
  const isMouseDownRef = { current: false };
  const pointerIdRef = { current: 1 as number | null };

  return {
    tempUpdateLayer: vi.fn(),
    cancelLayerPreview: vi.fn(),
    updateLayerByTool: vi.fn(),
    setActiveLayer: vi.fn(),
    clearSelection: vi.fn(),
    dispatch: vi.fn(),
    antsProps: { current: null as { viewZoomRef?: { current: number } } | null },
    antsDraw: vi.fn(),
    antsClear: vi.fn(),
    getLayerIdByPoint: vi.fn<(layers: unknown, point: { x: number; y: number }) => string | null>(() => null),
    getLocalCoords: vi.fn<(event: { clientX: number; clientY: number }) => { x: number; y: number }>(() => ({
      x: 0,
      y: 0,
    })),
    isMouseDownRef,
    pointerIdRef,
    useRectPointerDown: vi.fn(() => false),
    useRectPointerMove: vi.fn(() => false),
    useRectPointerUp: vi.fn(),
    useRectPointerCancel: vi.fn(),
    useRectProps: { current: null as UseRectProps | null },
  };
});

const container = document.createElement('div');
const toolOverlay = document.createElement('canvas');
const rectOverlay = document.createElement('canvas');

const layers: Record<LayerId, TestLayer> = {
  'layer-1': {
    id: 'layer-1',
    isBedrock: false,
    pos: { x: 10, y: 20, width: 30, height: 40 },
  },
  'layer-2': {
    id: 'layer-2',
    isBedrock: false,
    pos: { x: 100, y: 120, width: 50, height: 60 },
  },
  'bedrock-1': {
    id: 'bedrock-1',
    isBedrock: true,
    pos: { x: 0, y: 0, width: 800, height: 600 },
  },
};

const storeState = {
  documentId: 'test-document',
  documentRevision: 0,
  history: [],
  historyIndex: 0,
  isStoreMounted: () => true,
  containerRef: { current: container },
  toolOverlayRef: { current: toolOverlay },
  rectOverlayRef: { current: rectOverlay },
  activeLayerId: 'layer-1' as LayerId | null,
  layers,
  totalSize: { width: 800, height: 600 },
  viewState: { zoom: 1, fitScaleCompensation: 1 },
  documentFrame: null as { x: number; y: number; width: number; height: number } | null,
};

Object.assign(storeState, { getCurrentState: () => storeState });

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, h.dispatch],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: h.tempUpdateLayer,
    cancelLayerPreview: h.cancelLayerPreview,
    updateLayerByTool: h.updateLayerByTool,
    setActiveLayer: h.setActiveLayer,
    beginTextLayerEdit: vi.fn(),
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ setToolArgs: vi.fn() }),
}));

vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ goToTool: vi.fn() }),
}));

vi.mock('../../../hooks/useAnts.ts', () => ({
  useMarchingAnts: (props: { viewZoomRef?: { current: number } }) => {
    h.antsProps.current = props;
    return { draw: h.antsDraw, clear: h.antsClear };
  },
}));

vi.mock('../../../contexts/layer-utils.ts', () => ({
  getLayerIdByPoint: h.getLayerIdByPoint,
  getLiveLayer: (live: typeof storeState, id: string, layerId: LayerId) =>
    live.documentId === id ? live.layers[layerId] : undefined,
}));

// These layers have no pixels, so every press here takes the rectangle test.
vi.mock('../../../contexts/layer-pixel-hit.ts', () => ({ getLayerIdByPixel: () => null }));

vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: (props: UseRectProps) => {
    h.useRectProps.current = props;
    if (props.initialRect) props.onRepaint?.(props.initialRect);

    return {
      pointerHandlers: {
        // Track the owner as the real hook does: MoveToolArea reads it to tell an accepted press from a refused one.
        onPointerDown: (event: { button: number; pointerId: number }, ...rest: unknown[]) => {
          const isHandle = (h.useRectPointerDown as (...args: unknown[]) => boolean)(event, ...rest);
          if (event.button === 0 && !h.isMouseDownRef.current) {
            h.isMouseDownRef.current = true;
            h.pointerIdRef.current = event.pointerId;
          }
          return isHandle;
        },
        onPointerMove: h.useRectPointerMove,
        onPointerUp: (event: { pointerId: number }) => {
          (h.useRectPointerUp as (event: unknown) => void)(event);
          if (event.pointerId === h.pointerIdRef.current) h.isMouseDownRef.current = false;
        },
        onPointerCancel: (event: { pointerId: number }) => {
          (h.useRectPointerCancel as (event: unknown) => void)(event);
          if (event.pointerId === h.pointerIdRef.current) h.isMouseDownRef.current = false;
        },
      },
      rectHandles: { redraw: vi.fn(), clearSelection: h.clearSelection },
      pointerState: {
        getLocalCoords: h.getLocalCoords,
        isMouseDown: h.isMouseDownRef,
        pointerIdRef: h.pointerIdRef,
      },
    };
  },
}));

const renderArea = () => render(<MoveToolArea className="test" />);

const toolAreaOf = (containerEl: HTMLElement) => containerEl.firstElementChild as HTMLDivElement;

/** Points the mocked hit test at a layer and simulates a plain left-button press. */
function pressOn(layerId: LayerId | null, point = { x: 5, y: 5 }) {
  h.getLayerIdByPoint.mockReturnValue(layerId);
  h.getLocalCoords.mockReturnValue(point);
  const { container: el } = renderArea();
  fireEvent.pointerDown(toolAreaOf(el), { button: 0, pointerId: 1 });
  return toolAreaOf(el);
}

describe('MoveToolArea', () => {
  it('updates the live hover zoom ref when view magnification changes', () => {
    storeState.viewState = { zoom: 2, fitScaleCompensation: 1.5 };
    const { rerender, unmount } = renderArea();
    const ref = h.antsProps.current?.viewZoomRef;
    expect(ref?.current).toBe(3);
    storeState.viewState = { zoom: 0.5, fitScaleCompensation: 1 };
    rerender(<MoveToolArea className="test" />);
    expect(h.antsProps.current?.viewZoomRef).toBe(ref);
    expect(ref?.current).toBe(0.5);
    unmount();
    storeState.viewState = { zoom: 1, fitScaleCompensation: 1 };
  });

  beforeEach(() => {
    h.tempUpdateLayer.mockReset();
    h.cancelLayerPreview.mockReset();
    h.updateLayerByTool.mockReset();
    h.setActiveLayer.mockReset();
    h.setActiveLayer.mockImplementation((id: LayerId | null) => {
      storeState.activeLayerId = id;
      return true;
    });
    h.clearSelection.mockReset();
    h.dispatch.mockReset();
    h.antsDraw.mockReset();
    h.antsClear.mockReset();
    h.useRectPointerDown.mockReset();
    h.useRectPointerDown.mockReturnValue(false);
    h.useRectPointerMove.mockReset();
    h.useRectPointerMove.mockReturnValue(false);
    h.useRectPointerUp.mockReset();
    h.useRectPointerCancel.mockReset();
    h.getLayerIdByPoint.mockReset();
    h.getLayerIdByPoint.mockReturnValue(null);
    h.getLocalCoords.mockReset();
    h.getLocalCoords.mockReturnValue({ x: 0, y: 0 });
    h.isMouseDownRef.current = false;
    h.pointerIdRef.current = 1;
    h.useRectProps.current = null;
    layers['layer-1'].pos = { x: 10, y: 20, width: 30, height: 40 };
    layers['layer-2'].pos = { x: 100, y: 120, width: 50, height: 60 };
    layers['bedrock-1'].pos = { x: 0, y: 0, width: 800, height: 600 };
    for (const layer of Object.values(layers)) {
      delete layer.source;
      delete layer.operations;
      delete layer.locked;
    }

    storeState.activeLayerId = 'layer-1';
    storeState.documentFrame = null;
    container.className = '';
  });

  it('does not apply repaint updates while only switching active layer', () => {
    const { rerender } = renderArea();

    h.tempUpdateLayer.mockClear();

    storeState.activeLayerId = 'layer-2';
    rerender(<MoveToolArea className="test" />);

    expect(h.tempUpdateLayer).not.toHaveBeenCalled();
  });

  it('cancels the staged preview when pointer up keeps the same rectangle', async () => {
    const toolArea = pressOn('layer-1');
    const unchangedRect = { x1: 10, y1: 20, x2: 40, y2: 60 };
    h.useRectPointerUp.mockImplementation(() => {
      void h.useRectProps.current!.onChangeEnd(unchangedRect);
      h.useRectProps.current!.onRepaint!(unchangedRect);
    });

    await act(async () => {
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
    });

    expect(h.updateLayerByTool).not.toHaveBeenCalled();
    expect(h.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
    expect(h.cancelLayerPreview.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      h.tempUpdateLayer.mock.invocationCallOrder.at(-1)!
    );
  });

  describe('useRect wiring', () => {
    it('passes the active layer presentation rect as the initial selection', () => {
      renderArea();

      expect(h.useRectProps.current!.initialRect).toEqual({ x1: 10, y1: 20, x2: 40, y2: 60 });
    });

    it('maps the presentation rect through a non-zero document frame offset', () => {
      storeState.documentFrame = { x: 5, y: 7, width: 800, height: 600 };

      renderArea();

      expect(h.useRectProps.current!.initialRect).toEqual({ x1: 5, y1: 13, x2: 35, y2: 53 });
    });

    it('derives a zero-origin document frame from totalSize when the store has none', () => {
      storeState.documentFrame = null;

      renderArea();

      // A frame derived from totalSize is identity, so the canvas rect equals the document rect.
      expect(h.useRectProps.current!.initialRect).toEqual({ x1: 10, y1: 20, x2: 40, y2: 60 });
    });

    it('passes no initial rect when the active layer is the bedrock layer', () => {
      storeState.activeLayerId = 'bedrock-1';

      renderArea();

      expect(h.useRectProps.current!.initialRect).toBeNull();
    });

    it('passes no initial rect when the active layer is locked', () => {
      layers['layer-1'].locked = true;

      renderArea();

      expect(h.useRectProps.current!.initialRect).toBeNull();
    });

    it('passes no initial rect when no layer is active', () => {
      storeState.activeLayerId = null;

      renderArea();

      expect(h.useRectProps.current!.initialRect).toBeNull();
    });

    it('configures useRect for the move tool against the rect overlay', () => {
      renderArea();

      expect(h.useRectProps.current).toMatchObject({
        imageSize: { width: 800, height: 600 },
        containerRef: storeState.containerRef,
        overlayRef: storeState.rectOverlayRef,
        hideBlend: true,
        isMoveTool: true,
      });
      expect(h.useRectProps.current!.onChangeEnd).toEqual(expect.any(Function));
    });

    it('enables rotation for selected shape layers', () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };

      renderArea();

      expect(h.useRectProps.current).toMatchObject({
        rotationEnabled: true,
        rotation: 0,
        initialRect: { x1: 10, y1: 20, x2: 40, y2: 60 },
      });
    });

    it('uses the transformed shape frame for scaled and mirrored rotation', () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
      const transform = transformToolArgsToAffine(
        {
          rotate: 45,
          mirrorH: true,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          trapezoid: 0,
          resizeX: 200,
          resizeY: 150,
          toolName: 'transform',
        },
        { width: 30, height: 40 }
      );
      if (!transform) throw new Error('Expected an affine transform for the shape frame test');
      layers['layer-1'].operations = [{ id: 'test-transform', kind: 'affine-transform', transform, enabled: true }];

      renderArea();

      expect(h.useRectProps.current!.rotation).toBeCloseTo(45);
      expect(h.useRectProps.current!.initialRect!.x1).toBeCloseTo(-5);
      expect(h.useRectProps.current!.initialRect!.y1).toBeCloseTo(10);
      expect(h.useRectProps.current!.initialRect!.x2).toBeCloseTo(55);
      expect(h.useRectProps.current!.initialRect!.y2).toBeCloseTo(70);
    });

    it('keeps skewed shape transforms on the existing axis-aligned Move path', () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
      const transform = transformToolArgsToAffine(
        {
          rotate: 30,
          mirrorH: false,
          mirrorV: false,
          skewX: 20,
          skewY: 0,
          trapezoid: 0,
          resizeX: 200,
          resizeY: 150,
          toolName: 'transform',
        },
        { width: 30, height: 40 }
      );
      if (!transform) throw new Error('Expected an affine transform for the skewed shape frame test');
      layers['layer-1'].operations = [{ id: 'test-transform', kind: 'affine-transform', transform, enabled: true }];

      renderArea();

      expect(h.useRectProps.current).toMatchObject({ rotationEnabled: false, rotation: 0 });
    });
  });

  describe('pointer down', () => {
    it('activates the layer under the pointer and shows the grabbing cursor', () => {
      const toolArea = pressOn('layer-2');

      expect(h.setActiveLayer).toHaveBeenCalledWith('layer-2');
      expect(toolArea).toBeInTheDocument();
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);
    });

    it('adds the grabbing cursor even when the press lands on empty space', () => {
      const toolArea = pressOn(null);

      expect(h.setActiveLayer).toHaveBeenCalledWith(null);
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);
      expect(toolArea).toBeInTheDocument();
    });

    it('does not re-activate a layer that is already active', () => {
      pressOn('layer-1');

      expect(h.setActiveLayer).not.toHaveBeenCalled();
    });

    it('clears the rect selection instead of dragging when the press lands on bedrock', () => {
      pressOn('bedrock-1');

      expect(h.clearSelection).toHaveBeenCalledTimes(1);
      expect(h.setActiveLayer).toHaveBeenCalledWith('bedrock-1');
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
    });

    it('selects a locked layer without starting a move or resize gesture', () => {
      layers['layer-2'].locked = true;
      const toolArea = pressOn('layer-2');

      expect(h.setActiveLayer).toHaveBeenCalledWith('layer-2');
      expect(h.useRectPointerDown).toHaveBeenCalledWith(expect.anything(), undefined, false);
      expect(h.clearSelection).toHaveBeenCalledTimes(1);
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
      expect(toolArea.style.cursor).toBe('not-allowed');
      expect(readDocumentGesture()).toBeNull();

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
        h.useRectProps.current!.onChangeEnd({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).not.toHaveBeenCalled();
      expect(h.updateLayerByTool).not.toHaveBeenCalled();

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });

      expect(toolArea.style.cursor).toBe('not-allowed');
    });

    it('keeps the active unlocked layer transform handle usable over a locked hit target', () => {
      resetDocumentGestures();
      layers['layer-2'].locked = true;
      h.useRectPointerDown.mockReturnValue(true);

      // The point is layer-1's top-left handle. useRect checks its existing active-layer rect
      // before the optional under-pointer layer, so a real handle press still wins this hit test.
      const toolArea = pressOn('layer-2', { x: 10, y: 20 });

      expect(h.clearSelection).not.toHaveBeenCalled();
      expect(h.setActiveLayer).not.toHaveBeenCalled();
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { move: { x: 15, y: 25 }, toolName: 'reposition' },
      });

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
      expect(readDocumentGesture()).toBeNull();
    });

    it('does not arm a bedrock press for repainting', () => {
      pressOn('bedrock-1');

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 40, y1: 40, x2: 90, y2: 90 });
      });

      expect(h.tempUpdateLayer).not.toHaveBeenCalled();
    });

    it('leaves layer selection untouched when a drag handle swallows the press', () => {
      h.useRectPointerDown.mockReturnValue(true);

      const toolArea = pressOn('layer-2');

      expect(h.setActiveLayer).not.toHaveBeenCalled();
      expect(h.clearSelection).not.toHaveBeenCalled();
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
      expect(toolArea).toBeInTheDocument();
    });

    it('arms the already-selected layer for repainting when a drag handle is clicked', () => {
      h.useRectPointerDown.mockReturnValue(true);
      pressOn('layer-2');

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 105, y1: 125, x2: 135, y2: 165 });
      });

      // interactionLayerIdRef stays on the previously selected layer, not the pressed one.
      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { move: { x: 105, y: 125 }, toolName: 'reposition' },
      });
    });
  });

  describe('repaint preview', () => {
    it('previews a move through tempUpdateLayer while dragging', () => {
      pressOn('layer-1');

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { move: { x: 15, y: 25 }, toolName: 'reposition' },
      });
    });

    it('previews a resize through tempUpdateLayer when the dragged rect changes size', () => {
      pressOn('layer-1');

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 55, y2: 65 });
      });

      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { resize: { x: 15, y: 25, width: 40, height: 40 }, toolName: 'reposition' },
      });
    });

    it('previews shape rotation as a retained affine transform', () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
      pressOn('layer-1');

      act(() => {
        h.useRectProps.current!.onRotationChange?.(45);
        h.useRectProps.current!.onRepaint?.({ x1: 10, y1: 20, x2: 40, y2: 60 });
      });

      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: {
          rotate: 45,
          mirrorH: false,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          trapezoid: 0,
          resizeX: 100,
          resizeY: 100,
          toolName: 'transform',
        },
      });
    });

    it('never repaints a layer before any pointer interaction happened', () => {
      renderArea();

      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).not.toHaveBeenCalled();
    });
  });

  describe('change end', () => {
    it('commits a pure move through updateLayerByTool', async () => {
      pressOn('layer-1');

      await act(async () => {
        await h.useRectProps.current!.onChangeEnd({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { move: { x: 15, y: 25 }, toolName: 'reposition' },
      });
    });

    it('commits a resize through updateLayerByTool', async () => {
      pressOn('layer-1');

      await act(async () => {
        await h.useRectProps.current!.onChangeEnd({ x1: 15, y1: 25, x2: 55, y2: 65 });
      });

      expect(h.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { resize: { x: 15, y: 25, width: 40, height: 40 }, toolName: 'reposition' },
      });
    });

    it('does not commit when the interaction ends on the rectangle it started from', async () => {
      const toolArea = pressOn('layer-1');
      const unchangedRect = { x1: 10, y1: 20, x2: 40, y2: 60 };
      h.useRectPointerUp.mockImplementation(() => {
        void h.useRectProps.current!.onChangeEnd(unchangedRect);
        h.useRectProps.current!.onRepaint!(unchangedRect);
      });

      await act(async () => {
        fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
      });

      expect(h.updateLayerByTool).not.toHaveBeenCalled();
      expect(h.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(h.cancelLayerPreview.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        h.tempUpdateLayer.mock.invocationCallOrder.at(-1)!
      );
    });

    it('clears a no-op preview when affine frame arithmetic leaves a floating point residue', async () => {
      layers['layer-1'].pos = { x: 0.1, y: 20, width: 30, height: 40 };
      layers['layer-1'].operations = [
        {
          id: 'translated-layer',
          kind: 'affine-transform',
          transform: { a: 1, b: 0, c: 0, d: 1, e: 10, f: 0 },
          enabled: true,
        },
      ];
      storeState.documentFrame = { x: -10, y: 0, width: 800, height: 600 };
      const unchangedPresentation = { x1: 20.1, y1: 20, x2: 50.1, y2: 60 };
      const toolArea = pressOn('layer-1');
      h.useRectPointerUp.mockImplementation(() => {
        void h.useRectProps.current!.onChangeEnd(unchangedPresentation);
        h.useRectProps.current!.onRepaint!(unchangedPresentation);
      });

      await act(async () => {
        fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
      });

      const previewArgs = h.tempUpdateLayer.mock.lastCall?.[0]?.toolArgs;
      expect(previewArgs).toMatchObject({ toolName: 'reposition', move: { y: 20 } });
      if (!previewArgs || !('move' in previewArgs))
        throw new Error('Expected the final repaint to stage a move preview');
      expect(previewArgs.move.x).toBeCloseTo(0.1, 13);
      expect(previewArgs.move.x).not.toBe(0.1);
      expect(h.updateLayerByTool).not.toHaveBeenCalled();
      expect(h.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(h.cancelLayerPreview.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        h.tempUpdateLayer.mock.invocationCallOrder.at(-1)!
      );
    });

    it('commits shape rotation as one transform operation', async () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
      pressOn('layer-1');
      h.useRectProps.current!.onRotationChange?.(45);

      await act(async () => {
        await h.useRectProps.current!.onChangeEnd({ x1: 10, y1: 20, x2: 40, y2: 60 });
      });

      expect(h.updateLayerByTool).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: {
          rotate: 45,
          mirrorH: false,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          trapezoid: 0,
          resizeX: 100,
          resizeY: 100,
          toolName: 'transform',
        },
      });
    });

    /** What useRect reports for a handle dragged on a turned box: the dragged box, shifted so the untouched side stays put. */
    const asTurned = (dragged: { x1: number; y1: number; x2: number; y2: number }) => {
      const { initialRect, rotation } = h.useRectProps.current!;
      const centre = rectCenter(dragged);
      const turned = rotatePointAround(centre, rectCenter(initialRect!), rotation!);
      const dx = turned.x - centre.x;
      const dy = turned.y - centre.y;
      return { x1: dragged.x1 + dx, y1: dragged.y1 + dy, x2: dragged.x2 + dx, y2: dragged.y2 + dy };
    };

    it.each([
      [45, 6.464466094067262, 16.464466094067262],
      [90, 10, 15],
    ])(
      'keeps the opposite edge fixed when resizing a shape rotated %s degrees',
      async (rotation, expectedX, expectedY) => {
        layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
        const transform = transformToolArgsToAffine(
          {
            rotate: rotation,
            mirrorH: false,
            mirrorV: false,
            skewX: 0,
            skewY: 0,
            trapezoid: 0,
            resizeX: 100,
            resizeY: 100,
            toolName: 'transform',
          },
          { width: 30, height: 40 }
        );
        if (!transform) throw new Error('Expected an affine transform for the rotated resize test');
        layers['layer-1'].operations = [{ id: 'test-transform', kind: 'affine-transform', transform, enabled: true }];

        const getCorners = (position: TestLayer['pos']) =>
          transformCorners(transform, { width: position.width, height: position.height }).map((point) => ({
            x: point.x + position.x,
            y: point.y + position.y,
          }));
        const originalRightEdge = getCorners(layers['layer-1'].pos).slice(1, 3);
        pressOn('layer-1');

        await act(async () => {
          await h.useRectProps.current!.onChangeEnd(asTurned({ x1: 5, y1: 20, x2: 40, y2: 60 }));
        });

        const toolArgs = h.updateLayerByTool.mock.calls[0]?.[0].toolArgs;
        expect(toolArgs).toMatchObject({ toolName: 'reposition' });
        if (!toolArgs || !('resize' in toolArgs)) {
          throw new Error('Expected a resize operation for the rotated shape');
        }
        expect(toolArgs.resize.x).toBeCloseTo(expectedX, 10);
        expect(toolArgs.resize.y).toBeCloseTo(expectedY, 10);
        expect(toolArgs.resize.width).toBeCloseTo(35, 10);
        expect(toolArgs.resize.height).toBeCloseTo(40, 10);
        getCorners(toolArgs.resize)
          .slice(1, 3)
          .forEach((corner, index) => {
            expect(corner.x).toBeCloseTo(originalRightEdge[index]!.x, 10);
            expect(corner.y).toBeCloseTo(originalRightEdge[index]!.y, 10);
          });
      }
    );

    it('keeps the opposite edge fixed after non-uniform scale and rotation with a document offset', async () => {
      layers['layer-1'].source = { kind: 'tool', args: { toolName: 'rectangle', figure: 'rectangle' } };
      storeState.documentFrame = { x: 100, y: 50, width: 800, height: 600 };
      const transform = transformToolArgsToAffine(
        {
          rotate: 30,
          mirrorH: false,
          mirrorV: false,
          skewX: 0,
          skewY: 0,
          trapezoid: 0,
          resizeX: 200,
          resizeY: 150,
          toolName: 'transform',
        },
        { width: 30, height: 40 }
      );
      if (!transform) throw new Error('Expected an affine transform for the non-uniform resize test');
      layers['layer-1'].operations = [{ id: 'test-transform', kind: 'affine-transform', transform, enabled: true }];

      pressOn('layer-1');
      const initialRect = h.useRectProps.current!.initialRect!;
      const resizedRect = { ...initialRect, x1: initialRect.x1 + 5 };

      await act(async () => {
        await h.useRectProps.current!.onChangeEnd(asTurned(resizedRect));
      });

      const toolArgs = h.updateLayerByTool.mock.calls[0]?.[0].toolArgs;
      if (!toolArgs || !('resize' in toolArgs)) {
        throw new Error('Expected a resize operation for the non-uniformly scaled shape');
      }
      expect(toolArgs.resize.width).toBeGreaterThan(0);
      expect(toolArgs.resize.height).toBeGreaterThan(0);

      const getCorners = (position: TestLayer['pos']) =>
        transformCorners(transform, { width: position.width, height: position.height }).map((point) => ({
          x: point.x + position.x,
          y: point.y + position.y,
        }));
      const originalRightEdge = getCorners(layers['layer-1'].pos).slice(1, 3);
      getCorners(toolArgs.resize)
        .slice(1, 3)
        .forEach((corner, index) => {
          expect(corner.x).toBeCloseTo(originalRightEdge[index]!.x, 10);
          expect(corner.y).toBeCloseTo(originalRightEdge[index]!.y, 10);
        });
    });
  });

  describe('pointer up', () => {
    it('removes the grabbing cursor and forwards the event to useRect', () => {
      const toolArea = pressOn('layer-1');
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });

      expect(h.useRectPointerUp).toHaveBeenCalledTimes(1);
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
    });

    it('disarms the interaction so a later repaint cannot mutate a layer', () => {
      const toolArea = pressOn('layer-1');

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).not.toHaveBeenCalled();
    });
  });

  describe('pointer leave', () => {
    it('clears the hover outline for the pointer that owns the interaction', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);

      fireEvent.pointerLeave(toolArea, { pointerId: 1 });

      expect(h.antsClear).toHaveBeenCalled();
    });

    it('ignores a leave event from a different pointer id', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);

      fireEvent.pointerLeave(toolArea, { pointerId: 2 });

      expect(h.antsClear).not.toHaveBeenCalled();
    });

    it('releases the grab cursor and document claim when the owning pointer leaves', () => {
      resetDocumentGestures();
      const toolArea = pressOn('layer-1');

      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      fireEvent.pointerLeave(toolArea, { pointerId: 1 });

      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
      expect(readDocumentGesture()).toBeNull();
    });

    it('clears the hover outline when a bedrock layer is hovered', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.getLayerIdByPoint.mockReturnValue('bedrock-1');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).not.toHaveBeenCalled();
      expect(h.antsClear).toHaveBeenCalled();
    });
  });

  describe('hover', () => {
    it('draws the marching ants outline for the hovered layer', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.getLayerIdByPoint.mockReturnValue('layer-2');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).toHaveBeenCalledWith({
        id: 'layer-2',
        isBedrock: false,
        pos: { x: 100, y: 120, width: 50, height: 60 },
      });
    });

    it('shifts the hovered outline by the document frame offset', () => {
      storeState.documentFrame = { x: 5, y: 7, width: 800, height: 600 };
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.getLayerIdByPoint.mockReturnValue('layer-2');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).toHaveBeenCalledWith({
        id: 'layer-2',
        isBedrock: false,
        pos: { x: 95, y: 113, width: 50, height: 60 },
      });
    });

    it('clears the outline when the pointer is over no layer', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.getLayerIdByPoint.mockReturnValue(null);

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).not.toHaveBeenCalled();
      expect(h.antsClear).toHaveBeenCalled();
    });

    it('shows a prohibited cursor over a locked layer and restores the tool cursor elsewhere', () => {
      layers['layer-2'].locked = true;
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.getLayerIdByPoint.mockReturnValue('layer-2');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4, pointerId: 1 });

      expect(toolArea.style.cursor).toBe('not-allowed');

      h.getLayerIdByPoint.mockReturnValue('layer-1');
      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4, pointerId: 1 });

      expect(toolArea.style.cursor).toBe('');
    });

    it('does not track hover while the mouse is still down', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.isMouseDownRef.current = true;
      h.getLayerIdByPoint.mockReturnValue('layer-2');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).not.toHaveBeenCalled();
      expect(h.antsClear).not.toHaveBeenCalled();
    });

    it('outlines no layer while a drag handle is under the pointer', () => {
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      h.useRectPointerMove.mockReturnValue(true);
      h.getLayerIdByPoint.mockReturnValue('layer-2');

      fireEvent.pointerMove(toolArea, { clientX: 4, clientY: 4 });

      expect(h.antsDraw).not.toHaveBeenCalled();
      expect(h.antsClear).toHaveBeenCalled();
    });
  });

  /**
   * §47: a layer move and a layer resize both write the document from
   * `onChangeEnd`, which `useRect` calls on release, so the press-to-release
   * window is exactly the one a document-mutating shortcut would corrupt. What is
   * pinned here is the claim and every route that gives it back.
   */
  describe('document gesture gate', () => {
    beforeEach(() => {
      // The slot is module-level, so a leaked claim would refuse every later
      // claim in this file and read as a dozen unrelated failures.
      resetDocumentGestures();
    });

    it('claims the document for a layer move and releases it on the release', () => {
      const toolArea = pressOn('layer-1');

      expect(isDocumentGestureOpen()).toBe(true);
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });

      // Released AFTER `useRect`'s pointer-up, which is what runs `onChangeEnd` and
      // therefore `updateLayerByTool` — releasing first would open the keyboard for
      // the one dispatch this gesture exists to make.
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('claims the document for a drag-handle resize as well', () => {
      h.useRectPointerDown.mockReturnValue(true);

      pressOn('layer-1');

      // Same gesture, different shape: the claim is on the interaction, not on
      // the tool that produced it.
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });
    });

    it('releases the claim on the path that commits nothing', async () => {
      const toolArea = pressOn('layer-1');

      // Released on the rectangle it started on: `onChangeEnd` returns early
      // without writing, and the release still has to happen or the keyboard
      // would stay dead after a click that changed nothing.
      await act(async () => {
        await h.useRectProps.current!.onChangeEnd({ x1: 10, y1: 20, x2: 40, y2: 60 });
      });
      expect(h.updateLayerByTool).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(true);

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim when the pointer leaves, which is the abort route', () => {
      const toolArea = pressOn('layer-1');
      expect(isDocumentGestureOpen()).toBe(true);

      // Paired with the interaction teardown this handler already does, so the
      // claim cannot outlive a gesture the component itself has abandoned.
      fireEvent.pointerLeave(toolArea, { pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim on unmount, so a gesture that dies mid-drag cannot leave the keyboard dead', () => {
      const { container: el, unmount } = renderArea();
      h.getLayerIdByPoint.mockReturnValue('layer-1');
      fireEvent.pointerDown(toolAreaOf(el), { button: 0, pointerId: 1 });
      expect(isDocumentGestureOpen()).toBe(true);

      unmount();

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('releases the claim on a pointer cancel, the route the leave handler cannot cover', () => {
      // `usePointerPosition` nulls its own tracking from a NATIVE pointercancel
      // listener, so `isPointerUpValid` is false from that moment on and no
      // `pointerup` ever follows. `handlePointerLeave` cannot stand in: it
      // early-returns on a pointerId mismatch, and boundary events are suppressed
      // while the capture is held. Without this route a UA-cancelled touch pan
      // left the claim live and every document-mutating shortcut stayed dead
      // until the next press.
      const toolArea = pressOn('layer-1');
      expect(isDocumentGestureOpen()).toBe(true);
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);

      fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 1 });

      expect(h.useRectPointerCancel).toHaveBeenCalledTimes(1);
      expect(h.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
      expect(isDocumentGestureOpen()).toBe(false);
      // The drag is over, so the grab cursor this very press added cannot outlive it.
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
    });

    it('ignores a foreign pointer cancel and preserves the layer transform', () => {
      const toolArea = pressOn('layer-1');
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      fireEvent.pointerCancel(toolArea, { button: 0, pointerId: 99 });

      expect(h.useRectPointerCancel).toHaveBeenCalledTimes(1);
      expect(h.cancelLayerPreview).not.toHaveBeenCalled();
      expect(isDocumentGestureOpen()).toBe(true);

      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });
      expect(isDocumentGestureOpen()).toBe(false);
    });

    it.each([
      ['another layer', 'layer-2' as LayerId | null],
      ['empty canvas', null as LayerId | null],
    ])('preserves the active transform when a second pointer presses on %s', (_target, secondTarget) => {
      const toolArea = pressOn('layer-1');
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      h.getLayerIdByPoint.mockReturnValue(secondTarget);
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2 });
      fireEvent.pointerCancel(toolArea, { pointerId: 2 });

      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });
      expect(h.cancelLayerPreview).not.toHaveBeenCalled();

      fireEvent.pointerCancel(toolArea, { pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
      expect(h.cancelLayerPreview).toHaveBeenCalledWith('layer-1');
    });

    it('preserves an empty-canvas rectangle gesture when another pointer presses a layer', () => {
      h.getLayerIdByPoint.mockReturnValue(null);
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);

      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1 });
      // This MoveToolArea mock delegates pointer tracking to useRect rather than
      // implementing it; mirror the state after useRect accepts the empty-canvas
      // press so the wrapper sees the owner that the real hook would track.
      h.isMouseDownRef.current = true;
      h.pointerIdRef.current = 1;
      h.setActiveLayer.mockClear();
      h.tempUpdateLayer.mockClear();

      h.getLayerIdByPoint.mockReturnValue('layer-2');
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 2 });
      h.useRectProps.current!.onRepaint!({ x1: 100, y1: 120, x2: 150, y2: 180 });

      expect(h.setActiveLayer).not.toHaveBeenCalled();
      expect(h.tempUpdateLayer).not.toHaveBeenCalled();
      expect(h.useRectPointerDown).toHaveBeenCalledTimes(2);
    });

    it('does not let a foreign pointer release the claim it never took', () => {
      const toolArea = pressOn('layer-1');
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      // A second pointer's release reaching this surface. The claim is released
      // only for a release this component's own gesture owns, so a stranger
      // cannot hand the document back while the first pointer is still dragging
      // toward a commit that truncates the redo tail.
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 99 });

      expect(isDocumentGestureOpen()).toBe(true);
    });

    it('delivers a non-primary button code to the pointer-up path', () => {
      // Everything below is only meaningful if `button` survives `fireEvent`.
      // jsdom builds a real `PointerEvent` from the init, so the release reaches
      // the handler as `button: 2` — but a harness that silently dropped it would
      // make every one of these cases pass as a primary release.
      const toolArea = pressOn('layer-1');
      const seen: number[] = [];
      toolArea.addEventListener('pointerup', (event) => seen.push((event as PointerEvent).button));

      fireEvent.pointerUp(toolArea, { button: 2, pointerId: 1 });

      expect(seen).toEqual([2]);
    });

    it('keeps the claim open for a release from a second button on the owning pointer', () => {
      const toolArea = pressOn('layer-1');
      expect(readDocumentGesture()).toEqual({ kind: 'layer-transform', pointerId: 1 });

      // A mouse is ONE pointer whose id is constant across buttons, so a
      // right-button release arriving mid-drag shares the left pointer's id and a
      // release matched on the id alone is indistinguishable from this gesture's
      // own. It is not one: the left button is still down, and the claim exists to
      // cover exactly the window before the commit that truncates the redo tail.
      fireEvent.pointerUp(toolArea, { button: 2, pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(true);
    });

    it('keeps the drag armed and grabbing after a release from a second button', () => {
      const toolArea = pressOn('layer-1');
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);

      fireEvent.pointerUp(toolArea, { button: 2, pointerId: 1 });

      // The teardown belongs to the release that ends the gesture, so a
      // right-button release must not disarm a drag whose button is still held.
      act(() => {
        h.useRectProps.current!.onRepaint!({ x1: 15, y1: 25, x2: 45, y2: 65 });
      });

      expect(h.tempUpdateLayer).toHaveBeenCalledWith({
        id: 'layer-1',
        toolArgs: { move: { x: 15, y: 25 }, toolName: 'reposition' },
      });
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);
    });

    it('releases the claim on the primary release that follows a second button release', () => {
      const toolArea = pressOn('layer-1');

      fireEvent.pointerUp(toolArea, { button: 2, pointerId: 1 });
      expect(isDocumentGestureOpen()).toBe(true);

      // The refusal of the right-button release leaves the gesture armed, so the
      // primary release still arrives and is the one that gives the document back.
      fireEvent.pointerUp(toolArea, { button: 0, pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(false);
    });

    it('does not throw or hand back another surface claim for a second button release', () => {
      // A press over no layer starts no interaction, so the only claim in the slot
      // belongs to another surface — and it names this component's own pointer,
      // which is exactly what the id-only match used to hand back.
      claimDocumentGesture('brush-stroke', 1);
      h.getLayerIdByPoint.mockReturnValue(null);
      h.getLocalCoords.mockReturnValue({ x: 500, y: 500 });
      const { container: el } = renderArea();
      const toolArea = toolAreaOf(el);
      fireEvent.pointerDown(toolArea, { button: 0, pointerId: 1 });

      expect(() => fireEvent.pointerUp(toolArea, { button: 2, pointerId: 1 })).not.toThrow();

      expect(readDocumentGesture()).toEqual({ kind: 'brush-stroke', pointerId: 1 });
      // Nothing ended here, so the grab cursor this very press added must survive.
      expect(storeState.containerRef.current.classList.contains('cursor-grabbing')).toBe(true);
    });

    it('claims nothing for a press with a non-primary button', () => {
      // `useRect.onPointerDown` returns false for a non-primary press, but a
      // false return cannot tell "refused" from "swallowed the press as a layer
      // selection", and the handler below does not return on it — a right-click
      // on a layer used to reach the claim through the else branch. A claim
      // nothing will release is a document with no shortcuts until some later
      // drag happens to release it.
      h.getLayerIdByPoint.mockReturnValue('layer-1');
      h.getLocalCoords.mockReturnValue({ x: 5, y: 5 });
      const { container: el } = renderArea();

      fireEvent.pointerDown(toolAreaOf(el), { button: 2, pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('claims nothing for a press that started no interaction', () => {
      // A press over no layer starts no gesture, so there is nothing to hold the
      // document for. A non-primary press is refused by the same rule, one case up.
      h.getLayerIdByPoint.mockReturnValue(null);
      h.getLocalCoords.mockReturnValue({ x: 500, y: 500 });
      const { container: el } = renderArea();

      fireEvent.pointerDown(toolAreaOf(el), { button: 0, pointerId: 1 });

      expect(isDocumentGestureOpen()).toBe(false);
    });

    it('claims nothing for a press on the bedrock layer, which starts no interaction', () => {
      pressOn('bedrock-1');

      expect(isDocumentGestureOpen()).toBe(false);
    });
  });
});
