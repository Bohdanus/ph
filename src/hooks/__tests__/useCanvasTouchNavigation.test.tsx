import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  absoluteViewZoom,
  inverseViewPoint,
  minimumSliderZoomForCurrentView,
  type ViewState,
  zoomAroundViewportPoint,
} from '../../contexts/view-state.ts';
import { useCanvasTouchNavigation } from '../useCanvasTouchNavigation.ts';

const state = vi.hoisted(() => {
  const viewState: ViewState = {
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    panX: 17,
    panY: -11,
    fitToScreen: true,
  } satisfies ViewState;
  const viewStateRef = { current: { ...viewState } };
  const setViewState = vi.fn((partial: Partial<ViewState>) => {
    const changesTransform = ['panX', 'panY', 'zoom', 'rotation'].some((key) => key in partial);
    viewStateRef.current = {
      ...viewStateRef.current,
      ...partial,
      fitToScreen: partial.fitToScreen ?? (changesTransform ? false : viewStateRef.current.fitToScreen),
    };
  });
  return {
    containerRef: { current: null as HTMLDivElement | null },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    documentId: 'a',
    hasImage: true,
    devicePixelRatio: 1,
    fitScale: 0.5,
    viewStateRef,
    setViewState,
  };
});

const toolEvents = vi.hoisted(() => ({
  downs: [] as number[],
  moves: [] as number[],
  ups: [] as number[],
  cancels: [] as number[],
}));

const pointerCaptures = new Map<number, Element>();
const pointerCaptureMethodNames = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const;
const originalPointerCaptureMethods = new Map<string, PropertyDescriptor | undefined>();

const dispatch = vi.hoisted(() => vi.fn());

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [state, dispatch],
}));

vi.mock('../useWorkspaceFitScale.ts', () => ({
  useWorkspaceFitScale: () => state.fitScale,
}));

vi.mock('../useDevicePixelRatio.ts', () => ({
  useDevicePixelRatio: () => state.devicePixelRatio,
}));

vi.mock('../../util/client-viewport.ts', () => ({
  readClientViewportRect: (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  },
}));

function ToolSurface() {
  return (
    <div
      data-testid="tool-surface"
      onPointerCancel={(event) => {
        toolEvents.cancels.push(event.pointerId);
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerDown={(event) => {
        toolEvents.downs.push(event.pointerId);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => toolEvents.moves.push(event.pointerId)}
      onPointerUp={(event) => {
        toolEvents.ups.push(event.pointerId);
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
    />
  );
}

function Harness({ withEditableTarget = false }: { withEditableTarget?: boolean }) {
  const handlers = useCanvasTouchNavigation();
  return (
    <div
      {...handlers}
      ref={(element) => {
        state.containerRef.current = element;
      }}
      className="zoom-container"
      data-testid="touch-surface"
      style={{ touchAction: 'none' }}
    >
      <ToolSurface />
      {withEditableTarget && <div contentEditable="true" data-testid="text-editor" />}
    </div>
  );
}

function renderHarness(options?: { withEditableTarget?: boolean }) {
  const result = render(<Harness {...options} />);
  const surface = screen.getByTestId('touch-surface') as HTMLDivElement;
  surface.getBoundingClientRect = () =>
    ({ x: 10, y: 20, left: 10, top: 20, right: 810, bottom: 620, width: 800, height: 600 }) as DOMRect;
  return { ...result, surface, tool: screen.getByTestId('tool-surface') };
}

function touchDown(target: Element, pointerId: number, clientX: number, clientY: number) {
  fireEvent.pointerDown(target, { button: 0, pointerId, pointerType: 'touch', clientX, clientY });
}

function touchMove(target: Element, pointerId: number, clientX: number, clientY: number) {
  fireEvent.pointerMove(target, { pointerId, pointerType: 'touch', clientX, clientY });
}

function touchUp(target: Element, pointerId: number, clientX: number, clientY: number) {
  fireEvent.pointerUp(target, { button: 0, pointerId, pointerType: 'touch', clientX, clientY });
}

beforeEach(() => {
  for (const name of pointerCaptureMethodNames) {
    if (!originalPointerCaptureMethods.has(name)) {
      originalPointerCaptureMethods.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    }
  }
  pointerCaptures.clear();
  toolEvents.downs = [];
  toolEvents.moves = [];
  toolEvents.ups = [];
  toolEvents.cancels = [];
  state.hasImage = true;
  state.devicePixelRatio = 1;
  state.fitScale = 0.5;
  state.documentId = 'a';
  state.viewStateRef.current = {
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    panX: 17,
    panY: -11,
    fitToScreen: true,
  };
  state.setViewState.mockClear();

  Object.defineProperties(HTMLElement.prototype, {
    setPointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        pointerCaptures.set(pointerId, this);
      },
    },
    releasePointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        if (pointerCaptures.get(pointerId) === this) pointerCaptures.delete(pointerId);
      },
    },
    hasPointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        return pointerCaptures.get(pointerId) === this;
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of pointerCaptureMethodNames) {
    const descriptor = originalPointerCaptureMethods.get(name);
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, name);
  }
});

describe('useCanvasTouchNavigation', () => {
  it('leaves a single touch with the selected tool through pointerup', () => {
    const { tool } = renderHarness();

    touchDown(tool, 4, 100, 100);
    touchMove(tool, 4, 120, 130);
    touchUp(tool, 4, 120, 130);

    expect(toolEvents.downs).toEqual([4]);
    expect(toolEvents.moves).toEqual([4]);
    expect(toolEvents.ups).toEqual([4]);
    expect(toolEvents.cancels).toEqual([]);
    expect(state.setViewState).not.toHaveBeenCalled();
  });

  it.each([1, 3])('cancels the tool gesture once and anchors pinch zoom at the moving centroid at DPR %s', (dpr) => {
    state.devicePixelRatio = dpr;
    const { tool, surface } = renderHarness();
    const startView = { ...state.viewStateRef.current };
    const startDocumentPoint = inverseViewPoint({ x: 140, y: 80 }, startView, { x: 400, y: 300 });

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);

    expect(toolEvents.downs).toEqual([4]);
    expect(toolEvents.cancels).toEqual([4]);
    expect(toolEvents.ups).toEqual([]);
    expect(pointerCaptures.get(4)).toBe(surface);
    expect(pointerCaptures.get(9)).toBe(surface);

    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);

    expect(toolEvents.moves).toEqual([]);
    const nextView = state.viewStateRef.current;
    const documentPointAtMovedCentroid = inverseViewPoint({ x: 140, y: 100 }, nextView, { x: 400, y: 300 });
    expect(documentPointAtMovedCentroid.x).toBeCloseTo(startDocumentPoint.x, 8);
    expect(documentPointAtMovedCentroid.y).toBeCloseTo(startDocumentPoint.y, 8);
    expect(nextView.zoom).toBeCloseTo(1.4, 8);
    const anchored = zoomAroundViewportPoint(startView, nextView.zoom, { x: 140, y: 80 }, { x: 400, y: 300 });
    expect(nextView.panX).toBeCloseTo(anchored.panX, 8);
    expect(nextView.panY).toBeCloseTo(anchored.panY + 20, 8);
    expect(nextView.rotation).toBe(startView.rotation);
  });

  it('uses the current fit compensation when the workspace resizes during a pinch', () => {
    const { rerender, tool } = renderHarness();

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);

    state.fitScale = 0.25;
    state.viewStateRef.current = {
      ...state.viewStateRef.current,
      zoom: 1,
      fitScaleCompensation: 2,
    };
    rerender(<Harness />);

    touchMove(tool, 4, 50, 100);
    touchMove(tool, 9, 350, 100);

    expect(state.viewStateRef.current.zoom).toBeCloseTo(2, 8);
  });

  it('continues a pinch as one-finger pan and freezes when a third touch arrives', () => {
    const { tool, surface } = renderHarness();
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);

    touchUp(surface, 4, 80, 120);
    const afterPinch = { ...state.viewStateRef.current };
    touchMove(tool, 9, 240, 130);
    expect(state.viewStateRef.current.panX).toBeCloseTo(afterPinch.panX + 20, 8);
    expect(state.viewStateRef.current.panY).toBeCloseTo(afterPinch.panY + 10, 8);

    touchDown(tool, 12, 300, 130);
    const beforeBlockedMoves = state.setViewState.mock.calls.length;
    touchMove(tool, 9, 260, 160);
    touchMove(tool, 12, 320, 150);
    expect(state.setViewState).toHaveBeenCalledTimes(beforeBlockedMoves);
    expect(toolEvents.moves).toEqual([]);

    touchUp(surface, 12, 320, 150);
    touchUp(surface, 9, 260, 160);
    touchDown(tool, 14, 100, 100);
    touchUp(tool, 14, 100, 100);
    expect(toolEvents.downs).toEqual([4, 14]);
    expect(toolEvents.ups).toEqual([14]);
  });

  it('does not take over text editing and stops an interrupted pinch after pointer cancellation', () => {
    const { tool, surface } = renderHarness({ withEditableTarget: true });
    const textEditor = screen.getByTestId('text-editor');

    touchDown(textEditor, 4, 100, 100);
    touchDown(textEditor, 9, 200, 100);
    expect(toolEvents.cancels).toEqual([]);
    expect(state.setViewState).not.toHaveBeenCalled();

    touchDown(tool, 12, 100, 100);
    touchDown(tool, 14, 200, 100);
    touchMove(tool, 14, 220, 120);
    fireEvent.pointerCancel(surface, { pointerId: 14, pointerType: 'touch' });
    const afterCancel = { ...state.viewStateRef.current };
    touchMove(tool, 12, 80, 120);
    expect(state.viewStateRef.current).toEqual(afterCancel);
    touchUp(surface, 12, 80, 120);

    touchDown(tool, 16, 100, 100);
    touchUp(tool, 16, 100, 100);
    expect(toolEvents.downs).toContain(16);
    expect(toolEvents.ups).toContain(16);
  });

  it('clears a gesture after root capture is lost, even when later releases land outside the canvas', () => {
    const { tool, surface } = renderHarness();
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    pointerCaptures.delete(4);
    fireEvent.lostPointerCapture(surface, { pointerId: 4, pointerType: 'touch' });

    const afterLoss = { ...state.viewStateRef.current };
    touchMove(tool, 9, 240, 120);
    touchUp(document.body, 4, 100, 100);
    touchUp(document.body, 9, 240, 120);
    expect(state.viewStateRef.current).toEqual(afterLoss);

    touchDown(tool, 12, 100, 100);
    touchUp(tool, 12, 100, 100);
    expect(toolEvents.downs).toEqual([4, 12]);
    expect(toolEvents.ups).toEqual([12]);
  });

  it('clamps pinch zoom to the minimum zoom floor and does not go below it', () => {
    const { tool } = renderHarness();
    state.fitScale = 0.5;
    state.devicePixelRatio = 1;
    state.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
    const initialView = { ...state.viewStateRef.current };
    const minimumMagnification = minimumSliderZoomForCurrentView(
      state.documentFrame,
      absoluteViewZoom(initialView, state.fitScale, state.devicePixelRatio),
      initialView.minimumZoomOverride
    );

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);

    touchMove(tool, 4, 110, 100);
    touchMove(tool, 9, 190, 100);

    const zoomAfterFirstMove = state.viewStateRef.current.zoom;
    expect(zoomAfterFirstMove).toBeGreaterThan(0);

    touchMove(tool, 4, 120, 100);
    touchMove(tool, 9, 180, 100);

    const zoomAfterSecondMove = state.viewStateRef.current.zoom;
    expect(zoomAfterSecondMove).toBeLessThan(zoomAfterFirstMove);

    touchMove(tool, 4, 150, 100);
    touchMove(tool, 9, 150, 100);

    const finalMagnification = absoluteViewZoom(state.viewStateRef.current, state.fitScale, state.devicePixelRatio);
    expect(finalMagnification).toBeGreaterThanOrEqual(minimumMagnification);
  });

  it('does not start navigation when hasImage is false but still allows tool events through', () => {
    state.hasImage = false;
    const { tool } = renderHarness();

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);
    touchUp(tool, 4, 80, 120);
    touchUp(tool, 9, 220, 120);

    expect(state.setViewState).not.toHaveBeenCalled();
    expect(toolEvents.downs).toEqual([4, 9]);
    expect(toolEvents.ups).toEqual([4, 9]);
  });

  it.each(['pinch', 'one-finger pan'])('a %s held while another photo comes on screen does not move it', (kind) => {
    const { rerender, surface, tool } = renderHarness();
    touchDown(tool, 1, 100, 100);
    touchDown(tool, 2, 200, 100);
    touchMove(surface, 2, 260, 100);
    if (kind !== 'pinch') touchUp(surface, 2, 260, 100);
    expect(state.setViewState).toHaveBeenCalled();

    state.documentId = 'b';
    rerender(<Harness />);
    state.setViewState.mockClear();
    touchMove(surface, 1, 60, 140);
    if (kind === 'pinch') {
      touchMove(surface, 2, 320, 160);
      touchUp(surface, 2, 320, 160);
    }
    touchUp(surface, 1, 60, 140);
    expect(state.setViewState).not.toHaveBeenCalled();

    touchDown(tool, 3, 100, 100);
    touchDown(tool, 4, 200, 100);
    touchMove(surface, 4, 260, 100);
    expect(state.setViewState).toHaveBeenCalled();
  });

  it('clears the gesture on window blur during an active pinch', () => {
    const { tool, surface } = renderHarness();
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);

    expect(state.setViewState).toHaveBeenCalled();

    fireEvent(window, new Event('blur'));

    const afterBlur = { ...state.viewStateRef.current };
    touchMove(tool, 4, 60, 140);
    touchMove(tool, 9, 240, 140);
    touchUp(surface, 4, 60, 140);
    touchUp(surface, 9, 240, 140);

    expect(state.viewStateRef.current).toEqual(afterBlur);

    touchDown(tool, 12, 100, 100);
    touchUp(tool, 12, 100, 100);
    expect(toolEvents.downs).toContain(12);
  });

  it('continues the one-finger pan without jumping when the workspace resizes after pinch', () => {
    const { tool, surface, rerender } = renderHarness();
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);
    touchUp(surface, 4, 80, 120);

    touchMove(tool, 9, 240, 130);
    const panAfterMove = state.viewStateRef.current.panX;

    state.fitScale = 0.25;
    surface.getBoundingClientRect = () =>
      ({ x: 30, y: 40, left: 30, top: 40, right: 1030, bottom: 740, width: 1000, height: 700 }) as DOMRect;
    state.viewStateRef.current = {
      ...state.viewStateRef.current,
      zoom: 1,
      fitScaleCompensation: 2,
    };
    rerender(<Harness />);

    touchMove(tool, 9, 260, 140);
    expect(state.viewStateRef.current.panX).toBeCloseTo(panAfterMove + 20, 8);
  });

  it('handles rotation in view state during pinch by anchoring to the rotating document point', () => {
    const { tool } = renderHarness();
    state.viewStateRef.current = {
      ...state.viewStateRef.current,
      rotation: 45,
    };

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);

    expect(state.viewStateRef.current.rotation).toBe(45);
    expect(state.viewStateRef.current.zoom).toBeCloseTo(1.4, 1);
  });

  it('resumes navigation after a third touch blocks, once all touches are lifted', () => {
    const { tool, surface } = renderHarness();
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchMove(tool, 4, 80, 120);
    touchMove(tool, 9, 220, 120);
    touchUp(surface, 4, 80, 120);

    const afterPinch = { ...state.viewStateRef.current };
    touchMove(tool, 9, 240, 130);
    expect(state.viewStateRef.current.panX).toBeCloseTo(afterPinch.panX + 20, 8);

    touchDown(tool, 12, 300, 130);
    const beforeBlockedMoves = state.setViewState.mock.calls.length;
    touchMove(tool, 9, 260, 160);
    touchMove(tool, 12, 320, 150);
    expect(state.setViewState).toHaveBeenCalledTimes(beforeBlockedMoves);

    touchUp(surface, 12, 320, 150);
    touchUp(surface, 9, 260, 160);

    touchDown(tool, 14, 100, 100);
    touchDown(tool, 15, 200, 100);
    touchMove(tool, 14, 80, 120);
    touchMove(tool, 15, 220, 120);

    expect(state.viewStateRef.current.zoom).toBeCloseTo(afterPinch.zoom * 1.4, 1);
    expect(toolEvents.downs).toEqual([4, 14]);
    expect(toolEvents.ups).toEqual([]);
  });

  it('drops an inactive later contact and drains the real contacts before admitting a fresh gesture', () => {
    const { tool, surface } = renderHarness();
    const capture = surface.setPointerCapture.bind(surface);
    Object.defineProperty(surface, 'setPointerCapture', {
      configurable: true,
      value: (id: number) => {
        if (id === 12) throw new DOMException('Inactive contact', 'NotFoundError');
        capture(id);
      },
    });
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchDown(tool, 12, 300, 100);
    fireEvent.pointerUp(document.body, { pointerId: 4, pointerType: 'touch' });
    fireEvent.pointerUp(document.body, { pointerId: 9, pointerType: 'touch' });
    touchDown(tool, 30, 100, 100);
    touchUp(tool, 30, 100, 100);
    expect(toolEvents.downs).toEqual([4, 30]);
    expect(toolEvents.ups).toEqual([30]);
    touchDown(tool, 31, 100, 100);
    touchDown(tool, 32, 200, 100);
    touchMove(tool, 31, 80, 100);
    touchMove(tool, 32, 220, 100);
    expect(state.setViewState).toHaveBeenCalled();
    expect(toolEvents.downs).toEqual([4, 30, 31]);
  });

  it.each(['invalid state', 'silent failure'])('drains a live later contact on %s', (failure) => {
    const { tool, surface } = renderHarness();
    const capture = surface.setPointerCapture.bind(surface);
    Object.defineProperty(surface, 'setPointerCapture', {
      configurable: true,
      value: (id: number) => {
        if (id === 12) {
          if (failure === 'invalid state') throw new DOMException('Live contact', 'InvalidStateError');
          return;
        }
        capture(id);
      },
    });
    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);
    touchDown(tool, 12, 300, 100);
    fireEvent.pointerUp(document.body, { pointerId: 4, pointerType: 'touch' });
    fireEvent.pointerUp(document.body, { pointerId: 9, pointerType: 'touch' });
    touchMove(tool, 12, 320, 100);
    expect(toolEvents.moves).toEqual([]);
    fireEvent.pointerUp(document.body, { pointerId: 12, pointerType: 'touch' });
    touchDown(tool, 30, 100, 100);
    expect(toolEvents.downs).toEqual([4, 30]);
  });

  it.each(['pinch', 'pan', 'blocked'])(
    'suppresses a reused tracked id during %s and abandons its baseline',
    (phase) => {
      const { tool, surface } = renderHarness();
      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);
      if (phase === 'pan') touchUp(surface, 4, 100, 100);
      if (phase === 'blocked') touchDown(tool, 12, 300, 100);
      const calls = state.setViewState.mock.calls.length;
      const allowed = fireEvent.pointerDown(tool, {
        button: 0,
        pointerId: 9,
        pointerType: 'touch',
        clientX: 240,
        clientY: 120,
        cancelable: true,
      });
      expect(allowed).toBe(false);
      touchMove(tool, 9, 300, 170);
      expect(state.setViewState).toHaveBeenCalledTimes(calls);
      expect(toolEvents.downs).toEqual([4]);
      expect(toolEvents.moves).toEqual([]);
      fireEvent.pointerUp(document.body, { pointerId: 9, pointerType: 'touch' });
      if (phase !== 'pan') fireEvent.pointerUp(document.body, { pointerId: 4, pointerType: 'touch' });
      if (phase === 'blocked') fireEvent.pointerUp(document.body, { pointerId: 12, pointerType: 'touch' });
      touchDown(tool, 30, 100, 100);
      expect(toolEvents.downs).toEqual([4, 30]);
      expect(toolEvents.ups).toEqual([]);
    }
  );

  it('does not call setViewState when pointer capture fails during the capture phase', () => {
    const { tool } = renderHarness();

    const originalSetPointerCapture = HTMLElement.prototype.setPointerCapture;
    let captureCallCount = 0;
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        captureCallCount++;
        if (captureCallCount >= 2) {
          throw new Error('Capture failed');
        }
        return originalSetPointerCapture.call(this, pointerId);
      },
    });

    touchDown(tool, 4, 100, 100);
    touchDown(tool, 9, 200, 100);

    expect(state.setViewState).not.toHaveBeenCalled();

    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value: originalSetPointerCapture,
    });
  });

  describe('a failed second-touch takeover (PEWORK-605)', () => {
    /** Makes the Nth `setPointerCapture` on the touch ROOT throw; the tool surface's own calls are not counted. */
    const failRootCapture = (nth: number) => {
      const working = HTMLElement.prototype.setPointerCapture;
      let rootCalls = 0;
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
        configurable: true,
        value(this: HTMLElement, pointerId: number) {
          if (this.getAttribute('data-testid') === 'touch-surface' && ++rootCalls === nth) {
            throw new Error('Capture failed');
          }
          return working.call(this, pointerId);
        },
      });
      return () =>
        Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: working });
    };

    it.each([1, 2])('keeps both live contacts out of the tool when root capture %i fails', (nth) => {
      const { tool } = renderHarness();
      failRootCapture(nth);

      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);
      expect(toolEvents.cancels).toEqual([4]);

      touchMove(tool, 4, 110, 100);
      touchMove(tool, 9, 210, 100);
      touchUp(tool, 4, 110, 100);
      touchUp(tool, 9, 210, 100);

      expect(toolEvents.downs).toEqual([4]);
      expect(toolEvents.moves).toEqual([]);
      expect(toolEvents.ups).toEqual([]);
      expect(toolEvents.cancels).toEqual([4]);
      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('does not admit a third contact as a tool touch or a pinch before the originals lift', () => {
      const { tool } = renderHarness();
      failRootCapture(1);
      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);

      touchDown(tool, 11, 300, 100);
      touchMove(tool, 11, 310, 100);
      touchUp(tool, 11, 310, 100);

      expect(toolEvents.downs).toEqual([4]);
      expect(toolEvents.moves).toEqual([]);
      expect(toolEvents.ups).toEqual([]);
      expect(state.setViewState).not.toHaveBeenCalled();

      // The originals are still down: a further contact is still refused.
      touchDown(tool, 12, 400, 100);
      expect(toolEvents.downs).toEqual([4]);
    });

    it('admits a fresh single touch and a fresh pinch only after every contact has drained', () => {
      const { tool, surface } = renderHarness();
      const restore = failRootCapture(1);
      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);
      touchUp(tool, 4, 100, 100);
      // One contact is still down: still not a clean slate.
      touchDown(tool, 13, 50, 50);
      expect(toolEvents.downs).toEqual([4]);
      touchUp(surface, 13, 50, 50);
      touchUp(surface, 9, 200, 100);
      restore();

      touchDown(tool, 20, 100, 100);
      touchMove(tool, 20, 120, 100);
      touchUp(tool, 20, 120, 100);
      expect(toolEvents.downs).toEqual([4, 20]);
      expect(toolEvents.ups).toEqual([20]);

      touchDown(tool, 21, 100, 100);
      touchDown(tool, 22, 200, 100);
      touchMove(tool, 21, 80, 100);
      touchMove(tool, 22, 220, 100);
      expect(state.setViewState).toHaveBeenCalled();
    });

    it('drains terminal events that land outside the canvas, then recovers', () => {
      const { tool } = renderHarness();
      const restore = failRootCapture(2);
      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);

      fireEvent.pointerMove(document.body, { pointerId: 4, pointerType: 'touch', clientX: 900, clientY: 900 });
      fireEvent.pointerUp(document.body, { pointerId: 4, pointerType: 'touch', clientX: 900, clientY: 900 });
      fireEvent.pointerCancel(document.body, { pointerId: 9, pointerType: 'touch' });
      restore();

      touchDown(tool, 30, 100, 100);
      touchUp(tool, 30, 100, 100);
      expect(toolEvents.downs).toEqual([4, 30]);
      expect(toolEvents.ups).toEqual([30]);
    });

    it('releases only captures it owns', () => {
      const { tool, surface } = renderHarness();
      failRootCapture(2);
      const release = vi.spyOn(HTMLElement.prototype, 'releasePointerCapture');
      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);
      // The takeover captured 4, failed on 9, and rolled back only the capture it took.
      expect(release.mock.calls.filter((_, index) => release.mock.contexts[index] === surface)).toEqual([[4]]);
      touchUp(tool, 4, 100, 100);
      touchUp(tool, 9, 200, 100);

      const releasesBy = (element: Element) =>
        release.mock.calls.filter((_, index) => release.mock.contexts[index] === element).map(([id]) => id);
      // The tool releases its own capture when its stream is cancelled; the root rolls back 4 and
      // then releases each drained contact once.
      expect(releasesBy(tool)).toEqual([4]);
      expect(releasesBy(surface)).toEqual([4, 4, 9]);
      expect(release).toHaveBeenCalledTimes(4);
    });

    it('observes a single tool touch lifting outside the canvas, so the next single stroke is not lost', () => {
      const { tool } = renderHarness();
      // Pointer 4 starts a tool stroke, then lifts outside the canvas (e.g. its tool surface unmounted
      // mid-stroke): the root's own handlers never see that release, the document listener does.
      touchDown(tool, 4, 100, 100);
      const outsideUp = fireEvent.pointerUp(document.body, {
        button: 0,
        pointerId: 4,
        pointerType: 'touch',
        clientX: 900,
        clientY: 900,
      });
      // Observed, not consumed: the release still belongs to whoever it landed on.
      expect(outsideUp).toBe(true);

      touchDown(tool, 9, 200, 100);
      touchMove(tool, 9, 210, 100);
      touchUp(tool, 9, 210, 100);

      expect(toolEvents.downs).toEqual([4, 9]);
      expect(toolEvents.moves).toEqual([9]);
      expect(toolEvents.ups).toEqual([9]);
      expect(toolEvents.cancels).toEqual([]);
      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('observes a single tool touch being CANCELLED outside the canvas, so the next single stroke is not taken for a takeover', () => {
      const { tool } = renderHarness();
      touchDown(tool, 4, 100, 100);
      // A cancel, not an up: the browser took the stream over, and only the document listener sees it land outside.
      fireEvent.pointerCancel(document.body, { pointerId: 4, pointerType: 'touch', clientX: 900, clientY: 900 });

      touchDown(tool, 9, 200, 100);
      touchMove(tool, 9, 210, 100);
      touchUp(tool, 9, 210, 100);

      expect(toolEvents.downs).toEqual([4, 9]);
      expect(toolEvents.moves).toEqual([9]);
      expect(toolEvents.ups).toEqual([9]);
      expect(toolEvents.cancels).toEqual([]);
      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('treats a capture that does not throw but does not take as a failed takeover, and keeps both contacts from the tool', () => {
      const { tool } = renderHarness();
      const working = HTMLElement.prototype.setPointerCapture;
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
        configurable: true,
        value(this: HTMLElement, pointerId: number) {
          // The root silently ignores the request: no exception, and hasPointerCapture stays false for it.
          if (this.getAttribute('data-testid') === 'touch-surface') return;
          return working.call(this, pointerId);
        },
      });

      touchDown(tool, 4, 100, 100);
      touchDown(tool, 9, 200, 100);
      touchMove(tool, 4, 110, 100);
      touchMove(tool, 9, 260, 100);
      touchUp(tool, 4, 110, 100);
      touchUp(tool, 9, 260, 100);

      // Counted as a takeover that failed, not as a pinch: nothing navigates and nothing reaches the tool.
      expect(state.setViewState).not.toHaveBeenCalled();
      expect(toolEvents.moves).toEqual([]);
      expect(toolEvents.ups).toEqual([]);
    });

    it('removes every document listener it added when it unmounts', () => {
      const added: [string, unknown][] = [];
      const removed: [string, unknown][] = [];
      const addSpy = vi.spyOn(document, 'addEventListener');
      const removeSpy = vi.spyOn(document, 'removeEventListener');
      const view = renderHarness();
      for (const [type, listener, options] of addSpy.mock.calls) {
        if (options === true && ['pointermove', 'pointerup', 'pointercancel'].includes(type))
          added.push([type, listener]);
      }
      view.unmount();
      for (const [type, listener, options] of removeSpy.mock.calls) {
        if (options === true) removed.push([type, listener]);
      }

      expect(added.map(([type]) => type).sort()).toEqual(['pointercancel', 'pointermove', 'pointerup']);
      for (const entry of added) expect(removed).toContainEqual(entry);
    });

    it('keeps tracking a single tool touch that moved, so a second finger still takes over', () => {
      const { tool } = renderHarness();
      touchDown(tool, 4, 100, 100);
      touchMove(tool, 4, 110, 100);
      fireEvent.pointerMove(document.body, { pointerId: 4, pointerType: 'touch', clientX: 900, clientY: 900 });
      touchDown(tool, 9, 200, 100);

      expect(toolEvents.moves).toEqual([4]);
      expect(toolEvents.cancels).toEqual([4]);
      expect(toolEvents.downs).toEqual([4]);
    });

    it('does not consume a single tool touch release that lands on the canvas', () => {
      const { tool } = renderHarness();
      touchDown(tool, 4, 100, 100);
      touchUp(tool, 4, 100, 100);
      expect(toolEvents.ups).toEqual([4]);
    });

    it('drops a stale contact whose release never arrived at all instead of draining it forever', () => {
      const { tool, surface } = renderHarness();
      // Pointer 4 starts a tool stroke and no terminal event for it is ever delivered anywhere, so 4
      // stays in the gesture; only the browser's capture refusal reveals that it is gone.
      touchDown(tool, 4, 100, 100);

      const working = HTMLElement.prototype.setPointerCapture;
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
        configurable: true,
        value(this: HTMLElement, pointerId: number) {
          // The browser no longer has an active pointer 4.
          if (pointerId === 4) throw new DOMException('No active pointer with the given id', 'NotFoundError');
          return working.call(this, pointerId);
        },
      });

      // The next touch tries the takeover; capturing the stale id fails.
      touchDown(tool, 9, 200, 100);
      expect(pointerCaptures.has(9)).toBe(false);
      // Pointer 9 is live and its press was suppressed, so it is still drained, not handed to the tool.
      touchMove(tool, 9, 210, 100);
      touchUp(surface, 9, 210, 100);
      expect(toolEvents.moves).toEqual([]);
      expect(toolEvents.ups).toEqual([]);

      // No blur needed: once 9 lifts, a fresh touch reaches the tool again ...
      touchDown(tool, 30, 100, 100);
      touchMove(tool, 30, 120, 100);
      touchUp(tool, 30, 120, 100);
      expect(toolEvents.downs).toEqual([4, 30]);
      expect(toolEvents.moves).toEqual([30]);
      expect(toolEvents.ups).toEqual([30]);

      // ... and a fresh pair pinches.
      touchDown(tool, 31, 100, 100);
      touchDown(tool, 32, 200, 100);
      touchMove(tool, 31, 80, 100);
      touchMove(tool, 32, 220, 100);
      expect(state.setViewState).toHaveBeenCalled();
    });

    it('goes idle when every contact in a failed takeover is stale', () => {
      const { tool } = renderHarness();
      touchDown(tool, 4, 100, 100);
      const working = HTMLElement.prototype.setPointerCapture;
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
        configurable: true,
        value(this: HTMLElement, pointerId: number) {
          if (this.getAttribute('data-testid') === 'touch-surface') {
            throw new DOMException('No active pointer with the given id', 'NotFoundError');
          }
          return working.call(this, pointerId);
        },
      });
      touchDown(tool, 9, 200, 100);
      // Neither contact is tracked any more, so a lone touch is the tool's again without a blur.
      touchDown(tool, 30, 100, 100);
      expect(toolEvents.downs).toEqual([4, 30]);
    });
  });

  it('refreshes a tracked entry when the browser reuses its pointer id, so a takeover cancels the live contact', () => {
    const { tool, surface } = renderHarness();
    // An earlier contact 4 pressed the bare canvas and its release was never delivered.
    touchDown(surface, 4, 500, 500);
    // The id is reused for a press on the tool surface.
    touchDown(tool, 4, 100, 100);
    expect(toolEvents.downs).toEqual([4]);

    touchDown(tool, 9, 200, 100);

    // The takeover cancels the stream on the surface the live contact pressed, not the stale target.
    expect(toolEvents.cancels).toEqual([4]);
    expect(pointerCaptures.get(4)).toBe(surface);
    expect(pointerCaptures.get(9)).toBe(surface);

    // And it anchors on the live position: a symmetric spread about (150, 100) changes zoom only.
    const startView = { ...state.viewStateRef.current };
    touchMove(tool, 4, 50, 100);
    touchMove(tool, 9, 250, 100);
    const anchored = zoomAroundViewportPoint(
      startView,
      state.viewStateRef.current.zoom,
      { x: 140, y: 80 },
      { x: 400, y: 300 }
    );
    expect(state.viewStateRef.current.panX).toBeCloseTo(anchored.panX, 8);
    expect(state.viewStateRef.current.panY).toBeCloseTo(anchored.panY, 8);
  });
});
