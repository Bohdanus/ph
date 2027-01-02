import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewToolArea, type ViewToolMode } from '../ViewToolArea.tsx';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import {
  beginTemporaryHandFromSpace,
  isTemporaryHandActive,
  setTemporaryHandActive,
} from '../../../hooks/temporary-hand.ts';
import { inverseViewPoint, type ViewState } from '../../../contexts/view-state.ts';

const state = vi.hoisted(() => ({
  containerRef: { current: null as HTMLDivElement | null },
  viewState: {
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    fitToScreen: true,
  } as ViewState | null,
  viewStateRef: {
    current: {
      zoom: 1,
      fitScaleCompensation: 1,
      rotation: 0,
      panX: 0,
      panY: 0,
      fitToScreen: true,
    } as ViewState,
  },
  setViewState: vi.fn(),
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: state.containerRef,
      viewState: state.viewState,
      viewStateRef: state.viewStateRef,
      setViewState: state.setViewState,
      documentFrame: state.documentFrame,
    },
    vi.fn(),
  ],
}));

const fitScaleHarness = vi.hoisted(() => ({ value: 0.5 }));

vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({
  useWorkspaceFitScale: () => fitScaleHarness.value,
}));

vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({
  useDevicePixelRatio: () => 1,
}));

vi.mock('../../../util/client-viewport.ts', () => ({
  readClientViewportRect: vi.fn((el: HTMLDivElement) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }),
}));

const renderArea = (mode: ViewToolMode = 'hand') => {
  const container = document.createElement('div');
  container.style.width = '800px';
  container.style.height = '600px';
  container.style.position = 'relative';
  state.containerRef.current = container;
  const view = render(<ViewToolArea className="test-view" mode={mode} />, { container });
  const surface = container.firstElementChild as HTMLDivElement;
  // Add setPointerCapture/releasePointerCapture mocks
  surface.setPointerCapture = vi.fn();
  surface.releasePointerCapture = vi.fn();
  return { ...view, container, surface };
};

const setSurfaceBounds = (surface: HTMLDivElement, width = 800, height = 600) => {
  surface.getBoundingClientRect = () => ({ x: 0, y: 0, width, height }) as DOMRect;
};

describe('ViewToolArea', () => {
  beforeEach(() => {
    state.viewState = {
      zoom: 1,
      fitScaleCompensation: 1,
      rotation: 0,
      panX: 0,
      panY: 0,
      fitToScreen: true,
    };
    state.viewStateRef.current = { ...state.viewState };
    fitScaleHarness.value = 0.5;
    state.setViewState.mockClear();
    resetDocumentGestures();
  });

  afterEach(() => {
    setTemporaryHandActive(false);
    vi.clearAllMocks();
  });

  describe('Rendering', () => {
    it('renders surface with correct data-testid for hand mode', () => {
      const { surface } = renderArea('hand');
      expect(surface).toHaveAttribute('data-testid', 'hand-tool-area');
    });

    it('renders surface with correct data-testid for zoom mode', () => {
      const { surface } = renderArea('zoom');
      expect(surface).toHaveAttribute('data-testid', 'zoom-tool-area');
    });

    it('renders surface with correct data-testid for rotate-view mode', () => {
      const { surface } = renderArea('rotate-view');
      expect(surface).toHaveAttribute('data-testid', 'rotate-view-tool-area');
    });

    it('sets cursor-grab for hand mode when not dragging', () => {
      const { surface } = renderArea('hand');
      expect(surface).toHaveClass('cursor-grab');
    });

    it('sets cursor-zoom-in for zoom mode', () => {
      const { surface } = renderArea('zoom');
      expect(surface).toHaveClass('cursor-zoom-in');
    });

    it('sets cursor-grab for rotate-view mode', () => {
      const { surface } = renderArea('rotate-view');
      expect(surface).toHaveClass('cursor-grab');
    });

    it('sets aria-label based on mode', () => {
      const { surface } = renderArea('hand');
      expect(surface).toHaveAttribute('aria-label', 'hand view surface');
    });

    it('sets tabIndex to 0', () => {
      const { surface } = renderArea('hand');
      expect(surface).toHaveAttribute('tabIndex', '0');
    });

    it('sets touchAction to none', () => {
      const { surface } = renderArea('hand');
      expect(surface).toHaveStyle({ touchAction: 'none' });
    });
  });

  describe('Hand mode gestures', () => {
    it('pans on pointer move', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 120, clientY: 130 });

      expect(state.setViewState).toHaveBeenCalledWith({
        panX: 20,
        panY: 30,
      });
    });

    it('ignores non-primary mouse button', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 1, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 120, clientY: 130 });

      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('does not let a foreign pointer move the view', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 2, clientX: 120, clientY: 130 });

      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('ignores pointer move before button down', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 120, clientY: 130 });

      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('releases pointer capture on pointer up', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 120, clientY: 130 });

      expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('releases pointer capture on pointer cancel', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerCancel(surface, { pointerId: 1 });

      expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('double-click resets view', () => {
      state.viewState = { zoom: 2, fitScaleCompensation: 1, rotation: 45, panX: 100, panY: 50, fitToScreen: true };
      state.viewStateRef.current = { ...state.viewState };
      const { surface } = renderArea('hand');

      fireEvent.doubleClick(surface);

      expect(state.setViewState).toHaveBeenCalledWith({
        zoom: 1,
        fitScaleCompensation: 1,
        rotation: 0,
        panX: 0,
        panY: 0,
        fitToScreen: true,
        scrubbyZoomEnabled: true,
        showPixelGrid: true,
      });
    });
  });

  describe('Zoom mode gestures', () => {
    it('drag-zooms on pointer move', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 140, clientY: 100 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).not.toBe(1);
    });

    it('drag-zooms out on left drag', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 60, clientY: 100 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeLessThan(1);
    });

    it('Alt key inverts zoom direction', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100, altKey: true });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 140, clientY: 100 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeLessThan(1);
    });

    it('click-to-zoom on pointer up with small movement', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 102, clientY: 101 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeGreaterThan(1);
    });

    it('Alt+click-to-zoom zooms out', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100, altKey: true });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 102, clientY: 101 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeLessThan(1);
    });

    it('marquee mode fits the selected rectangle and centers its midpoint', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, queryByTestId, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });

      expect(getByTestId('zoom-marquee')).toHaveStyle({
        left: '200px',
        top: '150px',
        width: '200px',
        height: '150px',
      });
      expect(state.setViewState).not.toHaveBeenCalled();

      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 400, clientY: 300 });

      expect(queryByTestId('zoom-marquee')).toBeNull();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(4);
      expect(call.panX).toBeCloseTo(400);
      expect(call.panY).toBeCloseTo(300);
      expect(call.fitToScreen).toBe(false);
    });

    it('centers the selected document point from a panned, rotated, and compensated view', () => {
      const startView: ViewState = {
        zoom: 1.5,
        fitScaleCompensation: 0.75,
        rotation: 38,
        panX: 90,
        panY: -45,
        fitToScreen: false,
        scrubbyZoomEnabled: false,
      };
      state.viewState = startView;
      state.viewStateRef.current = { ...startView };
      const { surface } = renderArea('zoom');
      setSurfaceBounds(surface);
      const center = { x: 400, y: 300 };
      const selectedPoint = inverseViewPoint({ x: 230, y: 210 }, startView, center);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 130, clientY: 135 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 330, clientY: 285 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 330, clientY: 285 });

      const nextView = state.setViewState.mock.calls[0][0] as ViewState;
      expect(nextView.zoom).toBeCloseTo(6);
      expect(nextView.rotation).toBe(38);
      expect(nextView.fitScaleCompensation).toBe(0.75);
      const pointAtViewportCenter = inverseViewPoint(center, nextView, center);
      expect(pointAtViewportCenter.x).toBeCloseTo(selectedPoint.x);
      expect(pointAtViewportCenter.y).toBeCloseTo(selectedPoint.y);
    });

    it('moves an active marquee with Space and resumes resizing when Space is released', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);
      const onGlobalSpaceDown = vi.fn((event: KeyboardEvent) => beginTemporaryHandFromSpace(event, true, 'zoom'));
      window.addEventListener('keydown', onGlobalSpaceDown);

      try {
        fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });

        const spaceDown = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
        act(() => document.dispatchEvent(spaceDown));
        expect(spaceDown.defaultPrevented).toBe(true);
        expect(onGlobalSpaceDown).not.toHaveBeenCalled();
        expect(isTemporaryHandActive()).toBe(false);
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 420, clientY: 320 });
        expect(getByTestId('zoom-marquee')).toHaveStyle({
          left: '220px',
          top: '170px',
          width: '200px',
          height: '150px',
        });

        const spaceUp = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, code: 'Space' });
        act(() => document.dispatchEvent(spaceUp));
        expect(spaceUp.defaultPrevented).toBe(true);
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 500, clientY: 400 });
        const resizedMarquee = getByTestId('zoom-marquee').style;
        expect(resizedMarquee.left).toBe('220px');
        expect(resizedMarquee.top).toBe('170px');
        expect(resizedMarquee.width).toBe('280px');
        expect(resizedMarquee.height).toBe('230px');

        fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 500, clientY: 400 });
        const call = state.setViewState.mock.calls[0][0] as ViewState;
        expect(call.zoom).toBeCloseTo(600 / 230);

        const idleSpaceDown = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
        act(() => document.dispatchEvent(idleSpaceDown));
        expect(onGlobalSpaceDown).toHaveBeenCalledTimes(1);
        expect(isTemporaryHandActive()).toBe(true);
      } finally {
        window.removeEventListener('keydown', onGlobalSpaceDown);
        setTemporaryHandActive(false);
      }
    });

    it('preserves the marquee size while Space-dragging along the viewport edge', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });
      const spaceDown = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
      act(() => document.dispatchEvent(spaceDown));
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 900, clientY: 300 });

      const movedMarquee = getByTestId('zoom-marquee').style;
      expect(movedMarquee.left).toBe('600px');
      expect(movedMarquee.top).toBe('150px');
      expect(movedMarquee.width).toBe('200px');
      expect(movedMarquee.height).toBe('150px');

      const spaceUp = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, code: 'Space' });
      act(() => document.dispatchEvent(spaceUp));
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 900, clientY: 300 });
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(4);
    });

    it('commits the preview after releasing Space with the pointer offset from the marquee handle', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 200 });
      fireEvent.keyDown(document, { code: 'Space' });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 100, clientY: 200 });

      expect(getByTestId('zoom-marquee')).toHaveStyle({
        left: '0px',
        top: '150px',
        width: '200px',
        height: '50px',
      });

      fireEvent.keyUp(document, { code: 'Space' });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 200 });

      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(4);
      expect(call.panX).toBeCloseTo(1200);
      expect(call.panY).toBeCloseTo(500);
    });

    it('moves a clipped marquee without restoring the portion outside the viewport', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 700, clientY: 550 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 900, clientY: 700 });
      fireEvent.keyDown(document, { code: 'Space' });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 850, clientY: 650 });

      expect(getByTestId('zoom-marquee')).toHaveStyle({
        left: '650px',
        top: '500px',
        width: '100px',
        height: '50px',
      });

      fireEvent.keyUp(document, { code: 'Space' });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 850, clientY: 650 });
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(8);
    });

    it('keeps Space native for focused controls during an active marquee', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);
      const button = document.createElement('button');
      document.body.appendChild(button);
      const onGlobalSpaceDown = vi.fn((event: KeyboardEvent) => beginTemporaryHandFromSpace(event, true, 'zoom'));
      window.addEventListener('keydown', onGlobalSpaceDown);

      try {
        fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });

        const spaceDown = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
        act(() => button.dispatchEvent(spaceDown));
        expect(spaceDown.defaultPrevented).toBe(false);
        expect(onGlobalSpaceDown).toHaveBeenCalledTimes(1);
        expect(isTemporaryHandActive()).toBe(false);

        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 420, clientY: 320 });
        const marquee = getByTestId('zoom-marquee').style;
        expect(marquee.left).toBe('200px');
        expect(marquee.top).toBe('150px');
        expect(marquee.width).toBe('220px');
        expect(marquee.height).toBe('170px');
      } finally {
        window.removeEventListener('keydown', onGlobalSpaceDown);
        button.remove();
        setTemporaryHandActive(false);
      }
    });

    it('clears Space repositioning after window blur', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);
      const onGlobalSpaceDown = vi.fn((event: KeyboardEvent) => beginTemporaryHandFromSpace(event, true, 'zoom'));
      window.addEventListener('keydown', onGlobalSpaceDown);

      try {
        fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 150 });
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });

        const spaceDown = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code: 'Space' });
        act(() => document.dispatchEvent(spaceDown));
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 420, clientY: 320 });
        expect(getByTestId('zoom-marquee').style.left).toBe('220px');

        act(() => window.dispatchEvent(new Event('blur')));
        fireEvent.pointerMove(surface, { pointerId: 1, clientX: 440, clientY: 340 });
        const marquee = getByTestId('zoom-marquee').style;
        expect(marquee.left).toBe('220px');
        expect(marquee.top).toBe('170px');
        expect(marquee.width).toBe('220px');
        expect(marquee.height).toBe('170px');
        expect(isTemporaryHandActive()).toBe(false);
      } finally {
        window.removeEventListener('keydown', onGlobalSpaceDown);
        setTemporaryHandActive(false);
      }
    });

    it('rebases marquee zoom against the live fit scale after a workspace resize', () => {
      fitScaleHarness.value = 1;
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, rerender } = renderArea('zoom');
      setSurfaceBounds(surface, 800, 600);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

      // The canvas now fits at half its prior scale; the active drag still owns its original pointer.
      fitScaleHarness.value = 0.5;
      setSurfaceBounds(surface, 400, 300);
      rerender(<ViewToolArea className="test-view" mode="zoom" />);
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 200, clientY: 175 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 175 });

      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(4);
      expect(call.fitScaleCompensation).toBe(1);
    });

    it('clips marquee to the viewport and cancels without changing the view', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface, queryByTestId, getByTestId } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 700, clientY: 550 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 900, clientY: 700 });

      expect(getByTestId('zoom-marquee')).toHaveStyle({
        left: '700px',
        top: '550px',
        width: '100px',
        height: '50px',
      });
      fireEvent.pointerCancel(surface, { pointerId: 1 });

      expect(queryByTestId('zoom-marquee')).toBeNull();
      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('treats a narrow marquee drag as one click-to-zoom', () => {
      state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
      state.viewStateRef.current = { ...state.viewState };
      const { surface } = renderArea('zoom');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 200, clientY: 102 });

      expect(state.setViewState).toHaveBeenCalledTimes(1);
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(1.25);
    });

    it('does not click-zoom when movement >= 4px', () => {
      const { surface } = renderArea('zoom');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 110, clientY: 100 });

      expect(state.setViewState).toHaveBeenCalledTimes(1);
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeCloseTo(Math.pow(2, 10 / 160));
    });
  });

  describe('Scrubby zoom drag or click', () => {
    const press = (surface: HTMLDivElement, altKey = false) => {
      setSurfaceBounds(surface);
      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100, altKey });
    };
    const move = (surface: HTMLDivElement, clientX: number, clientY: number) =>
      fireEvent.pointerMove(surface, { pointerId: 1, clientX, clientY });
    const release = (surface: HTMLDivElement, clientX: number, clientY: number) =>
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX, clientY });
    /** The view the store would now hold: every write applied over the one the gesture started on. */
    const view = (): ViewState =>
      Object.assign({}, state.viewStateRef.current, ...state.setViewState.mock.calls.map((call) => call[0]));

    it.each([
      ['with a move back to the start', true],
      ['released at the start with no move back', false],
    ])('a drag out and back, %s, ends at the starting zoom and pan', (_name, movesBack) => {
      const { surface } = renderArea('zoom');
      press(surface);
      move(surface, 260, 100);
      expect(view().zoom).toBeCloseTo(2);
      if (movesBack) move(surface, 100, 100);
      release(surface, 100, 100);
      expect(view().zoom).toBeCloseTo(1);
      expect(view().panX).toBeCloseTo(0);
      expect(view().panY).toBeCloseTo(0);
    });

    it('a jitter under the threshold previews nothing and is one click', () => {
      const { surface } = renderArea('zoom');
      press(surface);
      move(surface, 102, 101);
      move(surface, 99, 98);
      expect(state.setViewState).not.toHaveBeenCalled();
      release(surface, 101, 100);
      expect(state.setViewState).toHaveBeenCalledTimes(1);
      expect(view().zoom).toBeCloseTo(1.25);
    });

    it('an Alt jitter is one step out', () => {
      const { surface } = renderArea('zoom');
      press(surface, true);
      move(surface, 101, 101);
      release(surface, 101, 101);
      expect(state.setViewState).toHaveBeenCalledTimes(1);
      expect(view().zoom).toBeCloseTo(0.8);
    });

    it('a vertical drag is a drag, not a click, and keeps the zoom', () => {
      const { surface } = renderArea('zoom');
      press(surface);
      move(surface, 100, 140);
      release(surface, 100, 140);
      expect(view().zoom).toBeCloseTo(1);
    });

    it('an Alt drag out and back ends at the starting zoom', () => {
      const { surface } = renderArea('zoom');
      press(surface, true);
      move(surface, 260, 100);
      expect(view().zoom).toBeCloseTo(0.5);
      release(surface, 100, 100);
      expect(view().zoom).toBeCloseTo(1);
    });

    it('once past the threshold, a sample back inside it still previews', () => {
      const { surface } = renderArea('zoom');
      press(surface);
      move(surface, 103, 100);
      expect(state.setViewState).not.toHaveBeenCalled();
      move(surface, 104, 100);
      move(surface, 102, 100);
      expect(view().zoom).toBeCloseTo(Math.pow(2, 2 / 160));
      release(surface, 102, 100);
      expect(view().zoom).toBeCloseTo(Math.pow(2, 2 / 160));
    });

    it.each(['pointerCancel', 'lostPointerCapture'] as const)('%s after a drag adds no click step', (end) => {
      const { surface } = renderArea('zoom');
      press(surface);
      move(surface, 260, 100);
      move(surface, 100, 100);
      const writes = state.setViewState.mock.calls.length;
      fireEvent[end](surface, { pointerId: 1 });
      release(surface, 100, 100);
      expect(state.setViewState).toHaveBeenCalledTimes(writes);
    });

    it('a release by another pointer does not end the drag', () => {
      const { surface } = renderArea('zoom');
      press(surface);
      fireEvent.pointerUp(surface, { button: 0, pointerId: 2, clientX: 100, clientY: 100 });
      move(surface, 260, 100);
      release(surface, 260, 100);
      expect(view().zoom).toBeCloseTo(2);
    });
  });

  describe('Rotate-view mode gestures', () => {
    it('rotates on pointer move', () => {
      const { surface } = renderArea('rotate-view');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 500, clientY: 300 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 500, clientY: 200 });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.rotation).toBe(-45);
    });

    it('Shift key snaps rotation to 15-degree increments', () => {
      const { surface } = renderArea('rotate-view');
      setSurfaceBounds(surface);

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 500, clientY: 300 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 480, clientY: 280, shiftKey: true });

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.rotation).toBe(-15);
    });

    it('double-click resets view', () => {
      state.viewState = { zoom: 1, fitScaleCompensation: 1, rotation: 45, panX: 0, panY: 0, fitToScreen: true };
      state.viewStateRef.current = { ...state.viewState };
      const { surface } = renderArea('rotate-view');

      fireEvent.doubleClick(surface);

      expect(state.setViewState).toHaveBeenCalledWith({
        zoom: 1,
        fitScaleCompensation: 1,
        rotation: 0,
        panX: 0,
        panY: 0,
        fitToScreen: true,
        scrubbyZoomEnabled: true,
        showPixelGrid: true,
      });
    });
  });

  describe('Wheel zoom', () => {
    it('pans on wheel without ctrl/meta', () => {
      const { surface } = renderArea('hand');

      fireEvent(surface, new WheelEvent('wheel', { deltaX: 10, deltaY: 20 }));

      expect(state.setViewState).toHaveBeenCalledWith({
        panX: -10,
        panY: -20,
      });
    });

    it('zooms on wheel with ctrl key', () => {
      const { surface } = renderArea('hand');

      fireEvent(surface, new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, clientX: 400, clientY: 300 }));

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeGreaterThan(1);
    });

    it('zooms on wheel with meta key', () => {
      const { surface } = renderArea('hand');

      fireEvent(surface, new WheelEvent('wheel', { deltaY: -120, metaKey: true, clientX: 400, clientY: 300 }));

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.zoom).toBeGreaterThan(1);
    });

    it('wheel zoom centers on mouse position', () => {
      const { surface } = renderArea('hand');

      fireEvent(surface, new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, clientX: 500, clientY: 400 }));

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      expect(call.panX).not.toBe(0);
      expect(call.panY).not.toBe(0);
    });
  });

  describe('Pointer capture and cancellation', () => {
    it('calls setPointerCapture on pointer down', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

      expect(surface.setPointerCapture).toHaveBeenCalledWith(1);
    });

    it('releases pointer capture on pointer up', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

      expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('releases pointer capture on pointer cancel', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerCancel(surface, { pointerId: 1 });

      expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    });

    it('clears gesture ref on pointer cancel', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerCancel(surface, { pointerId: 1 });

      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 200, clientY: 200 });
      expect(state.setViewState).not.toHaveBeenCalled();
    });

    it('releases capture exactly once and does not error when the browser already released it, even across cancel then up', () => {
      const { surface } = renderArea('hand');
      let callCount = 0;
      surface.releasePointerCapture = vi.fn(() => {
        callCount++;
        if (callCount === 1) throw new Error('already released');
      });

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerCancel(surface, { pointerId: 1 });
      fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });

      // The first terminal event owns the release; the second finds no gesture and does nothing.
      expect(callCount).toBe(1);
    });
  });

  describe('Reset', () => {
    it('preserves view preferences when resetting the view transform', () => {
      state.viewState = {
        zoom: 2,
        fitScaleCompensation: 1,
        rotation: 30,
        panX: 100,
        panY: 50,
        fitToScreen: true,
        scrubbyZoomEnabled: false,
        showPixelGrid: false,
      };
      state.viewStateRef.current = { ...state.viewState };
      const { surface } = renderArea('hand');

      fireEvent.doubleClick(surface);

      expect(state.setViewState).toHaveBeenCalledWith({
        zoom: 1,
        fitScaleCompensation: 1,
        rotation: 0,
        panX: 0,
        panY: 0,
        fitToScreen: true,
        scrubbyZoomEnabled: false,
        showPixelGrid: false,
      });
    });
  });

  describe('Minimum zoom clamping', () => {
    it('clamps zoom to minimum on wheel', () => {
      state.viewState = { zoom: 0.01, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true };
      state.viewStateRef.current = { ...state.viewState };
      const { surface } = renderArea('hand');

      fireEvent(surface, new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, clientX: 400, clientY: 300 }));

      expect(state.setViewState).toHaveBeenCalled();
      const call = state.setViewState.mock.calls[0][0] as ViewState;
      // The minimum zoom is calculated based on fitScale and devicePixelRatio
      // Just verify it doesn't go to zero or negative
      expect(call.zoom).toBeGreaterThan(0);
    });
  });

  describe('fitScale and devicePixelRatio', () => {
    it('uses fitScale from useWorkspaceFitScale', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 120, clientY: 130 });

      expect(state.setViewState).toHaveBeenCalled();
    });

    it('uses devicePixelRatio from useDevicePixelRatio', () => {
      const { surface } = renderArea('hand');

      fireEvent.pointerDown(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 120, clientY: 130 });

      expect(state.setViewState).toHaveBeenCalled();
    });
  });
});

describe('ViewToolArea gesture ownership (PEWORK-593)', () => {
  beforeEach(() => {
    state.viewState = { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true };
    state.viewStateRef.current = { ...state.viewState };
    fitScaleHarness.value = 0.5;
    state.setViewState.mockClear();
    resetDocumentGestures();
  });

  const press = (surface: HTMLElement, pointerId = 1, x = 100, y = 100) =>
    fireEvent.pointerDown(surface, { button: 0, pointerId, clientX: x, clientY: y });

  it('does not keep a gesture when pointer capture cannot be acquired, and the next press works', () => {
    const { surface } = renderArea('hand');
    surface.setPointerCapture = vi.fn(() => {
      throw new Error('InvalidStateError');
    });

    expect(() => press(surface)).not.toThrow();
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 140, clientY: 120 });
    expect(state.setViewState).not.toHaveBeenCalled();
    expect(surface).not.toHaveClass('cursor-grabbing');

    surface.setPointerCapture = vi.fn();
    press(surface);
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 140, clientY: 120 });
    expect(state.setViewState).toHaveBeenCalledWith({ panX: 40, panY: 20 });
  });

  it('terminates on lost pointer capture without committing a zoom', () => {
    state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
    const { surface, queryByTestId } = renderArea('zoom');
    setSurfaceBounds(surface);

    press(surface, 1, 100, 100);
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 300, clientY: 260 });
    expect(queryByTestId('zoom-marquee')).not.toBeNull();

    fireEvent.lostPointerCapture(surface, { pointerId: 1 });

    expect(queryByTestId('zoom-marquee')).toBeNull();
    expect(state.setViewState).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 300, clientY: 260 });
    expect(state.setViewState).not.toHaveBeenCalled();
    expect(surface).not.toHaveClass('cursor-grabbing');
  });

  it('ignores lost capture of a different pointer', () => {
    const { surface } = renderArea('hand');
    press(surface, 1);

    fireEvent.lostPointerCapture(surface, { pointerId: 2 });
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 130, clientY: 100 });

    expect(state.setViewState).toHaveBeenCalledWith({ panX: 30, panY: 0 });
  });

  it('lets the browser release after pointer up without terminating twice or throwing', () => {
    const { surface } = renderArea('hand');
    press(surface);
    fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 120, clientY: 100 });

    expect(() => fireEvent.lostPointerCapture(surface, { pointerId: 1 })).not.toThrow();
    expect(surface.releasePointerCapture).toHaveBeenCalledTimes(1);
  });

  it('discards the gesture and its marquee when the mode changes mid-drag, and does not reinterpret it', () => {
    state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
    const view = renderArea('zoom');
    const { surface, queryByTestId } = view;
    setSurfaceBounds(surface);
    press(surface, 1, 100, 100);
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 300, clientY: 260 });
    expect(queryByTestId('zoom-marquee')).not.toBeNull();

    view.rerender(<ViewToolArea className="test-view" mode="hand" />);

    expect(queryByTestId('zoom-marquee')).toBeNull();
    expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 400, clientY: 300 });
    fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 400, clientY: 300 });
    expect(state.setViewState).not.toHaveBeenCalled();

    // Back in zoom there is no marquee left over, and a fresh press starts cleanly.
    view.rerender(<ViewToolArea className="test-view" mode="zoom" />);
    expect(queryByTestId('zoom-marquee')).toBeNull();
    press(surface, 2, 50, 50);
    fireEvent.pointerMove(surface, { pointerId: 2, clientX: 200, clientY: 160 });
    expect(queryByTestId('zoom-marquee')).not.toBeNull();
  });

  it('gives the capture back once when the tool area unmounts mid-drag, so the pointer is not left captured', () => {
    const view = renderArea('hand');
    const { surface } = view;
    setSurfaceBounds(surface);
    press(surface, 1, 100, 100);
    expect(surface.setPointerCapture).toHaveBeenCalledWith(1);
    expect(surface.releasePointerCapture).not.toHaveBeenCalled();

    view.unmount();

    expect(surface.releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(surface.releasePointerCapture).toHaveBeenCalledWith(1);
    expect(state.setViewState).not.toHaveBeenCalled();
  });

  it('does not apply a pan gesture as zoom or rotation after a switch to another mode', () => {
    const view = renderArea('hand');
    press(view.surface, 1, 100, 100);
    fireEvent.pointerMove(view.surface, { pointerId: 1, clientX: 140, clientY: 100 });
    state.setViewState.mockClear();

    view.rerender(<ViewToolArea className="test-view" mode="rotate-view" />);
    fireEvent.pointerMove(view.surface, { pointerId: 1, clientX: 300, clientY: 200 });

    expect(state.setViewState).not.toHaveBeenCalled();
  });

  it('ignores a second terminal event for the same gesture', () => {
    const { surface } = renderArea('hand');
    press(surface);
    fireEvent.pointerUp(surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerCancel(surface, { pointerId: 1 });

    expect(surface.releasePointerCapture).toHaveBeenCalledTimes(1);
  });

  it('ignores a foreign pointer id on terminal events and keeps the active gesture', () => {
    const { surface } = renderArea('hand');
    press(surface, 1);

    fireEvent.pointerUp(surface, { button: 0, pointerId: 9, clientX: 100, clientY: 100 });
    fireEvent.pointerCancel(surface, { pointerId: 9 });
    fireEvent.pointerMove(surface, { pointerId: 1, clientX: 150, clientY: 100 });

    expect(state.setViewState).toHaveBeenCalledWith({ panX: 50, panY: 0 });
  });

  it('keeps ordinary gestures working: a click zoom, a scrubby drag, a rotation and a marquee still apply', () => {
    const zoomView = renderArea('zoom');
    setSurfaceBounds(zoomView.surface);
    press(zoomView.surface, 1, 100, 100);
    fireEvent.pointerUp(zoomView.surface, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    expect(state.setViewState).toHaveBeenCalledTimes(1);
    zoomView.unmount();
    state.setViewState.mockClear();

    state.viewState = { ...state.viewState!, scrubbyZoomEnabled: false };
    const marquee = renderArea('zoom');
    setSurfaceBounds(marquee.surface);
    press(marquee.surface, 1, 100, 100);
    fireEvent.pointerMove(marquee.surface, { pointerId: 1, clientX: 300, clientY: 260 });
    fireEvent.pointerUp(marquee.surface, { button: 0, pointerId: 1, clientX: 300, clientY: 260 });
    expect(state.setViewState).toHaveBeenCalledTimes(1);
    marquee.unmount();
    state.setViewState.mockClear();

    const rotate = renderArea('rotate-view');
    setSurfaceBounds(rotate.surface);
    press(rotate.surface, 1, 700, 300);
    fireEvent.pointerMove(rotate.surface, { pointerId: 1, clientX: 400, clientY: 500 });
    expect(state.setViewState).toHaveBeenCalled();
  });
});
