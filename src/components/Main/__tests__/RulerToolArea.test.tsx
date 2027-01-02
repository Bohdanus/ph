import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { constrainRulerAngle, RULER_ENDPOINT_HIT_RADIUS, type RulerMeasurement } from '../../../tools/ruler.ts';
import {
  resetRulerMeasurementForTest,
  restoreRulerMeasurement,
  useRulerMeasurement,
} from '../../../tools/ruler-measurement-store.ts';
import { RulerToolArea } from '../RulerToolArea.tsx';

const h = vi.hoisted(() => ({
  dimensions: { current: { offsetX: 0, offsetY: 0, scale: 1 } },
  dispatch: vi.fn(),
  getLocalCoords: vi.fn<() => { x: number; y: number }>(() => ({ x: 0, y: 0 })),
  isPointerDownValid: vi.fn<(_event: { pointerId: number }) => boolean>((_event) => true),
  isPointerMoveValid: vi.fn<(_event: { pointerId: number }) => boolean>((_event) => true),
  isPointerUpValid: vi.fn<(_event: { pointerId: number }) => boolean>((_event) => true),
  trackedPointerId: { current: null as number | null },
}));

const container = document.createElement('div');
const overlay = document.createElement('canvas');
overlay.width = 800;
overlay.height = 600;

/** The paths and line widths the tool area draws, in the order it draws them. */
const strokes: { width: number; colour: string; segments: [number, number][] }[] = [];

const ctx = {
  canvas: overlay,
  globalAlpha: 1,
  lineCap: 'butt' as CanvasLineCap,
  lineWidth: 1,
  strokeStyle: '',
  clearRect: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  setTransform: vi.fn(),
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  stroke: vi.fn(() => {
    strokes.push({
      width: ctx.lineWidth,
      colour: ctx.strokeStyle,
      segments: pathSoFar(),
    });
  }),
};

const currentPath: [number, number][] = [];
const pathSoFar = (): [number, number][] => [...currentPath];

const originalGetContext = overlay.getContext.bind(overlay);
// The tool area is handed a context directly as a prop, so the canvas' own `getContext` is never
// called; the override exists so anything that DOES ask gets the recording stub rather than null.
overlay.getContext = ((contextId: string) =>
  contextId === '2d' ? (ctx as unknown as CanvasRenderingContext2D) : null) as unknown as typeof overlay.getContext;

const storeState = {
  containerRef: { current: container },
  totalSize: { width: 800, height: 600 },
  documentId: 'document-a',
  documentRevision: 0,
  getCurrentState: () => storeState,
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  viewState: { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true },
};

const displayState = { fit: 1, dpr: 1 };

vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => displayState.fit }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => displayState.dpr }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, h.dispatch],
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'ruler' } }),
}));

/**
 * `usePointerPosition` is mocked rather than driven by a real layout, because the pointer mapping is
 * this repo's own concern (`usePointerPosition.test.ts` pins it) and a test here that exercised it
 * would be testing arithmetic that another test already owns. The mock keeps the pointer-capture
 * contract the tool area depends on — a press is refused while another pointer is down — because
 * that contract is what keeps a second finger from overwriting the line.
 */
const releasePointer = () => {
  h.trackedPointerId.current = null;
};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    pointerIdRef: h.trackedPointerId,
    dimensionsRef: h.dimensions,
    getLocalCoords: h.getLocalCoords,
    isMouseDown: { current: false },
    releasePointer,
    isPointerDownValid: (event: { pointerId: number }) => {
      if (h.trackedPointerId.current !== null || !h.isPointerDownValid(event)) return false;
      h.trackedPointerId.current = event.pointerId;
      return true;
    },
    isPointerMoveValid: (event: { pointerId: number }) => event.pointerId === h.trackedPointerId.current,
    isPointerUpValid: (event: { pointerId: number }) => {
      if (event.pointerId !== h.trackedPointerId.current) return false;
      h.trackedPointerId.current = null;
      return true;
    },
  }),
}));

/** A reader for the published measurement, so a test can assert the store rather than the pixels. */
const Probe = () => {
  const measurement = useRulerMeasurement();
  return <output data-testid="probe">{measurement ? JSON.stringify(measurement) : 'none'}</output>;
};

const pointer = (x: number, y: number) => {
  h.getLocalCoords.mockReturnValue({ x, y });
};

const renderArea = () =>
  render(
    <>
      <RulerToolArea className="test" overlayCtxRef={{ current: ctx as unknown as CanvasRenderingContext2D }} />
      <Probe />
    </>
  );

const areaOf = (el: HTMLElement) => el.querySelector('div.test') as HTMLDivElement;
const probeOf = (el: HTMLElement) => el.querySelector('[data-testid="probe"]')?.textContent ?? 'none';

const lineAt = (el: HTMLElement): RulerMeasurement | null => {
  const raw = probeOf(el);
  return raw === 'none' ? null : (JSON.parse(raw) as RulerMeasurement);
};

/** Draws a drag through the three handlers, ending at `to`. */
function drag(
  el: HTMLElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
  init: PointerEventInit = {}
) {
  const area = areaOf(el);
  pointer(from.x, from.y);
  fireEvent.pointerDown(area, { button: 0, pointerId: 1, ...init });
  pointer(to.x, to.y);
  fireEvent.pointerMove(area, { pointerId: 1, ...init });
  fireEvent.pointerUp(area, { button: 0, pointerId: 1, ...init });
}

describe('RulerToolArea', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
    storeState.documentId = 'document-a';
    storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
    storeState.totalSize = { width: 800, height: 600 };
    storeState.viewState = { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true };
    h.dimensions.current.scale = 1;
    displayState.fit = 1;
    displayState.dpr = 1;
    strokes.length = 0;
    currentPath.length = 0;
    ctx.beginPath.mockClear();
    ctx.moveTo.mockImplementation((x: number, y: number) => currentPath.push([x, y]));
    ctx.lineTo.mockImplementation((x: number, y: number) => currentPath.push([x, y]));
    ctx.stroke.mockClear();
    ctx.clearRect.mockClear();
    ctx.lineWidth = 1;
    h.dispatch.mockReset();
    h.trackedPointerId.current = null;
  });

  afterEach(() => {
    overlay.getContext = originalGetContext;
  });

  it('records NO history state, because a measuring line is nonprinting', () => {
    const { container: el } = renderArea();

    drag(el, { x: 10, y: 10 }, { x: 110, y: 60 });

    // The whole architecture of that claim: this tool has no `dispatch` to reach. A layer, a
    // `COMMIT_DOCUMENT_EDIT` or a `TOOL_ACTION` would all have to arrive through the store's
    // dispatch, and nothing here is handed one.
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('publishes the line the drag drew, and keeps it after release', () => {
    const { container: el } = renderArea();

    drag(el, { x: 10, y: 10 }, { x: 110, y: 60 });

    expect(lineAt(el)).toEqual({ start: { x: 10, y: 10 }, end: { x: 110, y: 60 } });
  });

  it('constrains the line to 45 degrees while Shift is held', () => {
    const { container: el } = renderArea();

    drag(el, { x: 0, y: 0 }, { x: 100, y: 96 }, { shiftKey: true });

    const line = lineAt(el);
    expect(line).not.toBeNull();
    // The unconstrained drag would have reported 100 x 96; the constrained one is the diagonal.
    expect(line?.end.x).toBeCloseTo(line?.end.y ?? 0);
  });

  it('pulls a protractor leg from an Alt-drag at one end of an existing line', () => {
    const { container: el } = renderArea();
    drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });

    // The alt-drag starts ON the line's end, so the hit test is satisfied by construction and the
    // test is about the leg rather than about the radius.
    drag(el, { x: 110, y: 10 }, { x: 110, y: 90 }, { altKey: true });

    expect(lineAt(el)).toEqual({
      start: { x: 10, y: 10 },
      end: { x: 110, y: 10 },
      legEnd: { x: 110, y: 90 },
    });
  });

  it('starts a FRESH measurement on an Alt-drag away from the line, which is what the radius buys', () => {
    const { container: el } = renderArea();
    drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });

    drag(el, { x: 400, y: 400 }, { x: 500, y: 400 }, { altKey: true });

    expect(lineAt(el)).toEqual({ start: { x: 400, y: 400 }, end: { x: 500, y: 400 } });
  });

  it('reverses the measuring line when the protractor pivots on its START end', () => {
    const { container: el } = renderArea();
    drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });

    drag(el, { x: 10, y: 10 }, { x: 10, y: 90 }, { altKey: true });

    expect(lineAt(el)).toEqual({
      start: { x: 110, y: 10 },
      end: { x: 10, y: 10 },
      legEnd: { x: 10, y: 90 },
    });
  });

  it('pulls one end of the standing line and leaves the other where it was (PEWORK-1032)', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });

    // The end follows the pointer's movement from where it took hold (+18, +79), not the pointer's position.
    drag(el, { x: 302, y: 101 }, { x: 320, y: 180 });
    expect(lineAt(el)).toEqual({ start: { x: 100, y: 100 }, end: { x: 318, y: 179 } });

    drag(el, { x: 100, y: 100 }, { x: 60, y: 40 });
    expect(lineAt(el)).toEqual({ start: { x: 60, y: 40 }, end: { x: 318, y: 179 } });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('carries the whole line, protractor leg included, by its body (PEWORK-1032)', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });
    drag(el, { x: 300, y: 100 }, { x: 300, y: 200 }, { altKey: true });

    drag(el, { x: 200, y: 103 }, { x: 230, y: 143 });

    expect(lineAt(el)).toEqual({
      start: { x: 130, y: 140 },
      end: { x: 330, y: 140 },
      legEnd: { x: 330, y: 240 },
    });
  });

  it('starts a fresh line from a press that is away from the standing one', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });

    drag(el, { x: 100, y: 400 }, { x: 250, y: 450 });

    expect(lineAt(el)).toEqual({ start: { x: 100, y: 400 }, end: { x: 250, y: 450 } });
  });

  it('puts the previous line back when a plain click would leave a zero-length one (PEWORK-911)', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });

    drag(el, { x: 500, y: 500 }, { x: 500, y: 500 });

    expect(lineAt(el)).toEqual({ start: { x: 100, y: 100 }, end: { x: 300, y: 100 } });
  });

  it('puts the previous line back when the gesture is cancelled by Escape or by the browser', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });
    const area = areaOf(el);

    pointer(300, 100);
    fireEvent.pointerDown(area, { button: 0, pointerId: 1 });
    pointer(380, 260);
    fireEvent.pointerMove(area, { pointerId: 1 });
    expect(lineAt(el)?.end).toEqual({ x: 380, y: 260 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(lineAt(el)).toEqual({ start: { x: 100, y: 100 }, end: { x: 300, y: 100 } });

    pointer(100, 100);
    fireEvent.pointerDown(area, { button: 0, pointerId: 1 });
    pointer(20, 20);
    fireEvent.pointerMove(area, { pointerId: 1 });
    fireEvent.pointerCancel(area, { pointerId: 1 });
    expect(lineAt(el)).toEqual({ start: { x: 100, y: 100 }, end: { x: 300, y: 100 } });
  });

  it('removes a carried line that is released outside the image, like any dragged-out line', () => {
    const { container: el } = renderArea();
    drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });

    drag(el, { x: 200, y: 100 }, { x: 900, y: 700 });

    expect(lineAt(el)).toBeNull();
  });

  it('clears the line when the drag ends outside the image, which is Adobe first removal', () => {
    const { container: el } = renderArea();
    drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });

    drag(el, { x: 20, y: 20 }, { x: 900, y: 20 });

    expect(lineAt(el)).toBeNull();
  });

  it('keeps the line when the drag ends exactly on the image border', () => {
    const { container: el } = renderArea();

    drag(el, { x: 0, y: 0 }, { x: 800, y: 600 });

    expect(lineAt(el)).toEqual({ start: { x: 0, y: 0 }, end: { x: 800, y: 600 } });
  });

  describe('the line belongs to one document and one frame of it (PEWORK-357)', () => {
    const drawOnA = () => {
      const view = renderArea();
      drag(view.container, { x: 10, y: 10 }, { x: 110, y: 60 });
      expect(lineAt(view.container)).toEqual({ start: { x: 10, y: 10 }, end: { x: 110, y: 60 } });
      return view;
    };
    /** Re-renders the same tree so its effects see the mutated store state. */
    const rerenderArea = (view: ReturnType<typeof renderArea>) =>
      view.rerender(
        <>
          <RulerToolArea className="test" overlayCtxRef={{ current: ctx as unknown as CanvasRenderingContext2D }} />
          <Probe />
        </>
      );

    it('keeps the line while nothing about the document or its frame changes', () => {
      const view = drawOnA();
      rerenderArea(view);
      rerenderArea(view);
      expect(lineAt(view.container)).not.toBeNull();
    });

    it('clears the line when a DIFFERENT document of the same size is opened (File New or Open)', () => {
      const view = drawOnA();
      storeState.documentId = 'document-b';
      rerenderArea(view);
      expect(lineAt(view.container)).toBeNull();
    });

    it('clears the line when only the frame x origin moves', () => {
      const view = drawOnA();
      storeState.documentFrame = { x: 25, y: 0, width: 800, height: 600 };
      rerenderArea(view);
      expect(lineAt(view.container)).toBeNull();
    });

    it('clears the line when only the frame y origin moves', () => {
      const view = drawOnA();
      storeState.documentFrame = { x: 0, y: -40, width: 800, height: 600 };
      rerenderArea(view);
      expect(lineAt(view.container)).toBeNull();
    });

    it('clears the line when the frame is resized, in either dimension', () => {
      for (const frame of [
        { x: 0, y: 0, width: 801, height: 600 },
        { x: 0, y: 0, width: 800, height: 599 },
      ]) {
        resetRulerMeasurementForTest();
        storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
        const view = drawOnA();
        storeState.documentFrame = frame;
        storeState.totalSize = { width: frame.width, height: frame.height };
        rerenderArea(view);
        expect(lineAt(view.container)).toBeNull();
        view.unmount();
      }
    });

    it('clears the line when the frame changes by a fraction that the whole-pixel total size does not show', () => {
      // `totalSize` is the frame rounded up to whole pixels, so 800 and 800.5 wide frames both have an 801-wide total
      // size in the real store; the sync must key on the frame itself, not on the total size.
      storeState.documentFrame = { x: 0, y: 0, width: 800.25, height: 600 };
      storeState.totalSize = { width: 801, height: 600 };
      const view = drawOnA();
      storeState.documentFrame = { x: 0, y: 0, width: 800.75, height: 600 };
      rerenderArea(view);
      expect(lineAt(view.container)).toBeNull();
    });

    it('a fresh line can be drawn on the new document and survives re-renders there', () => {
      const view = drawOnA();
      storeState.documentId = 'document-b';
      rerenderArea(view);
      expect(lineAt(view.container)).toBeNull();
      drag(view.container, { x: 30, y: 30 }, { x: 130, y: 30 });
      expect(lineAt(view.container)).toEqual({ start: { x: 30, y: 30 }, end: { x: 130, y: 30 } });
      rerenderArea(view);
      expect(lineAt(view.container)).toEqual({ start: { x: 30, y: 30 }, end: { x: 130, y: 30 } });
    });

    it('a line drawn on A is not resurrected when the tool is hidden, a same-size B is opened, and the tool returns', () => {
      const first = drawOnA();
      first.unmount(); // another tool is selected: the tool area is not mounted, so no sync runs
      storeState.documentId = 'document-b'; // File New, same size
      const second = renderArea();
      expect(lineAt(second.container)).toBeNull();
    });

    it('the same document coming back keeps its own line: the tool being hidden is not a document change', () => {
      const first = drawOnA();
      first.unmount();
      const second = renderArea();
      expect(lineAt(second.container)).not.toBeNull();
    });
  });

  it('clears the overlay canvas when it unmounts, because the canvas is shared', () => {
    const { container: el, unmount } = renderArea();
    drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });
    ctx.clearRect.mockClear();

    unmount();

    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
  });

  it('refuses a press while another pointer is already captured', () => {
    const { container: el } = renderArea();
    const area = areaOf(el);
    pointer(10, 10);
    fireEvent.pointerDown(area, { button: 0, pointerId: 1 });

    pointer(400, 400);
    fireEvent.pointerDown(area, { button: 0, pointerId: 2 });

    // The first line stands, and the second press contributed nothing: the store still holds the
    // line the first pointer opened.
    expect(lineAt(el)).toEqual({ start: { x: 10, y: 10 }, end: { x: 10, y: 10 } });
  });

  it('draws a light rule over a dark one, so the line reads on a white page and a dark photo', () => {
    const { container: el } = renderArea();

    act(() => {
      drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });
    });

    // A repaint happens per published measurement, so the count is one dark-then-light pair per
    // paint rather than one pair per drag. What must hold is that every paint is a PAIR and that
    // the dark edge is the wider of the two — that is the whole trick, and a rule drawn in one
    // colour would satisfy neither.
    expect(strokes.length % 4).toBe(0);
    for (let index = 0; index < strokes.length; index += 4) {
      // Each paint strokes twice per pass: the segment, then the end caps. So a paint is four
      // strokes — two wide-and-dark, then two narrow-and-light.
      expect(strokes[index].width).toBe(strokes[index + 1].width);
      expect(strokes[index + 2].width).toBe(strokes[index + 3].width);
      expect(strokes[index].width).toBeGreaterThan(strokes[index + 2].width);
      expect(strokes[index].colour).toBe(strokes[index + 1].colour);
      expect(strokes[index].colour).not.toBe(strokes[index + 2].colour);
    }
    const face = strokes[strokes.length - 1];
    expect(face.segments).toContainEqual([10, 10]);
    expect(face.segments).toContainEqual([110, 10]);
  });

  it('divides the rule by the contain fit, so it stays one CSS pixel at any zoom', () => {
    const { container: el } = renderArea();

    act(() => {
      drag(el, { x: 10, y: 10 }, { x: 110, y: 10 });
    });

    // The mocked fit is 1, so the face is one document pixel and the dark edge under it is three:
    // `RULE_WIDTH_CSS / scale` plus a one-pixel edge on each side. Both are DIVIDED by the fit,
    // which is what stops the rule being a hairline at 25% and a slab at 400%.
    const face = strokes[strokes.length - 1];
    const edge = strokes[strokes.length - 4];
    expect(face.width).toBe(1);
    expect(edge.width).toBe(3);
  });

  describe('screen-sized rule under live view changes (PEWORK-612)', () => {
    const stableOverlayRef = { current: ctx as unknown as CanvasRenderingContext2D };
    const rerenderStable = (view_: ReturnType<typeof renderArea>) =>
      view_.rerender(
        <>
          <RulerToolArea className="test" overlayCtxRef={stableOverlayRef} />
          <Probe />
        </>
      );
    const lastFace = () => strokes[strokes.length - 1].width;
    const lastEdge = () => strokes[strokes.length - 4].width;

    const drawnLine = () => {
      const rendered = renderArea();
      act(() => {
        drag(rendered.container, { x: 10, y: 10 }, { x: 110, y: 10 });
      });
      return rendered;
    };

    it.each([
      [0.5, 1, 2, 6],
      [0.5, 4, 0.5, 1.5],
      [1, 0.5, 2, 6],
      [0.4, 2.5, 1, 3],
    ])('at fit %f and view zoom %f the stationary line repaints at 1 and 3 screen pixels', (fit, zoom, face, edge) => {
      displayState.fit = 0.5;
      const rendered = drawnLine();
      expect(lastFace()).toBe(2);

      displayState.fit = fit;
      storeState.viewState = { ...storeState.viewState, zoom };
      rerenderStable(rendered);

      expect(lastFace()).toBeCloseTo(face, 10);
      expect(lastEdge()).toBeCloseTo(edge, 10);
      expect(h.dispatch).not.toHaveBeenCalled();
    });

    it('includes the fit compensation in the effective zoom', () => {
      const rendered = drawnLine();
      storeState.viewState = { ...storeState.viewState, zoom: 2, fitScaleCompensation: 0.5 };
      rerenderStable(rendered);
      expect(lastFace()).toBe(1);

      storeState.viewState = { ...storeState.viewState, zoom: 2, fitScaleCompensation: 2 };
      rerenderStable(rendered);
      expect(lastFace()).toBe(0.25);
    });

    it('repaints when only the display density changes, and keeps the measurement', () => {
      const rendered = drawnLine();
      const published = probeOf(rendered.container);
      ctx.clearRect.mockClear();
      const before = strokes.length;

      displayState.dpr = 2;
      rerenderStable(rendered);

      expect(strokes.length).toBeGreaterThan(before);
      expect(ctx.clearRect).toHaveBeenCalled();
      expect(probeOf(rendered.container)).toBe(published);
      // Logical scale, not device scale: the density is already in the canvas transform.
      expect(lastFace()).toBe(1);

      displayState.dpr = 1;
      ctx.clearRect.mockClear();
      rerenderStable(rendered);
      expect(ctx.clearRect).toHaveBeenCalled();
    });

    it('does not repaint when nothing the rule depends on changed', () => {
      const rendered = drawnLine();
      rerenderStable(rendered); // settles the overlay ref identity the helper passes on every render
      const before = strokes.length;

      rerenderStable(rendered);

      expect(strokes.length).toBe(before);
    });

    it('a new drag after a zoom still draws at screen size', () => {
      const rendered = drawnLine();
      storeState.viewState = { ...storeState.viewState, zoom: 4 };
      rerenderStable(rendered);
      act(() => {
        drag(rendered.container, { x: 20, y: 20 }, { x: 120, y: 20 });
      });

      expect(lastFace()).toBe(0.25);
    });
  });

  describe('what a press takes hold of, and how a gesture ends (PEWORK-1032)', () => {
    const standing: RulerMeasurement = { start: { x: 100, y: 100 }, end: { x: 300, y: 100 } };
    const drawStanding = (el: HTMLElement) => drag(el, standing.start, standing.end);
    /** The standing line plus a protractor leg from its end: (300,100) down to (300,200). */
    const drawProtractor = (el: HTMLElement) => {
      drawStanding(el);
      drag(el, { x: 300, y: 100 }, { x: 300, y: 200 }, { altKey: true });
      expect(lineAt(el)).toEqual({ ...standing, legEnd: { x: 300, y: 200 } });
    };
    /** Presses and moves without releasing, so a test can end the gesture its own way. */
    const hold = (el: HTMLElement, from: { x: number; y: number }, to: { x: number; y: number }, init = {}) => {
      const area = areaOf(el);
      pointer(from.x, from.y);
      fireEvent.pointerDown(area, { button: 0, pointerId: 1, ...init });
      pointer(to.x, to.y);
      fireEvent.pointerMove(area, { pointerId: 1, ...init });
      return area;
    };

    it.each([
      { press: { x: 308, y: 100 }, pulled: true },
      { press: { x: 309, y: 100 }, pulled: false },
    ])('pulls an end only from within the hit radius: press at $press', ({ press, pulled }) => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, press, { x: 320, y: 180 });

      expect(lineAt(el)).toEqual(
        pulled
          ? { start: standing.start, end: { x: 300 + 320 - press.x, y: 100 + 180 - press.y } }
          : { start: press, end: { x: 320, y: 180 } }
      );
    });

    it.each([
      { press: { x: 200, y: 108 }, carried: true },
      { press: { x: 200, y: 109 }, carried: false },
    ])('carries the line only from within the hit radius of its body: press at $press', ({ press, carried }) => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, press, { x: press.x + 30, y: press.y + 40 });

      expect(lineAt(el)).toEqual(
        carried
          ? { start: { x: 130, y: 140 }, end: { x: 330, y: 140 } }
          : { start: press, end: { x: press.x + 30, y: press.y + 40 } }
      );
    });

    it.each([
      { press: { x: 308, y: 100 }, protractor: true },
      { press: { x: 309, y: 100 }, protractor: false },
    ])(
      'starts a protractor only from within the hit radius of an end: Alt-press at $press',
      ({ press, protractor }) => {
        const { container: el } = renderArea();
        drawStanding(el);

        drag(el, press, { x: press.x, y: 180 }, { altKey: true });

        expect(lineAt(el)).toEqual(
          protractor ? { ...standing, legEnd: { x: press.x, y: 180 } } : { start: press, end: { x: press.x, y: 180 } }
        );
      }
    );

    it.each([
      { x: 400, y: 100 },
      { x: 20, y: 100 },
    ])('does not take hold of the line from its straight extension: press at %o', (press) => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, press, { x: press.x, y: press.y + 60 });

      expect(lineAt(el)).toEqual({ start: press, end: { x: press.x, y: press.y + 60 } });
    });

    it('starts a fresh line from an Alt-press on the body: Alt is the protractor gesture, not a carry', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 200, y: 103 }, { x: 230, y: 143 }, { altKey: true });

      expect(lineAt(el)).toEqual({ start: { x: 200, y: 103 }, end: { x: 230, y: 143 } });
    });

    it('pulls either end of a protractor and keeps its leg in the measurement', () => {
      const { container: el } = renderArea();
      drawProtractor(el);

      drag(el, { x: 300, y: 100 }, { x: 340, y: 120 });
      expect(lineAt(el)).toEqual({ start: standing.start, end: { x: 340, y: 120 }, legEnd: { x: 300, y: 200 } });

      drag(el, { x: 100, y: 100 }, { x: 60, y: 40 });
      expect(lineAt(el)).toEqual({ start: { x: 60, y: 40 }, end: { x: 340, y: 120 }, legEnd: { x: 300, y: 200 } });
    });

    it('carries the whole line from the body of the protractor leg too', () => {
      const { container: el } = renderArea();
      drawProtractor(el);

      drag(el, { x: 303, y: 150 }, { x: 333, y: 190 });

      expect(lineAt(el)).toEqual({
        start: { x: 130, y: 140 },
        end: { x: 330, y: 140 },
        legEnd: { x: 330, y: 240 },
      });
    });

    it('carries by the pointer offset while Shift is held, and constrains a pulled end against the end that stays', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 200, y: 103 }, { x: 230, y: 143 }, { shiftKey: true });
      expect(lineAt(el)).toEqual({ start: { x: 130, y: 140 }, end: { x: 330, y: 140 } });

      drag(el, { x: 330, y: 140 }, { x: 430, y: 200 }, { shiftKey: true });
      expect(lineAt(el)).toEqual({
        start: { x: 130, y: 140 },
        end: constrainRulerAngle({ x: 130, y: 140 }, { x: 430, y: 200 }),
      });
    });

    it.each([
      { x: 303, y: 101 },
      { x: 200, y: 103 },
    ])(
      'changes nothing at the press itself: the line follows the pointer only once it moves (press at %o)',
      (press) => {
        const { container: el } = renderArea();
        drawStanding(el);

        pointer(press.x, press.y);
        fireEvent.pointerDown(areaOf(el), { button: 0, pointerId: 1 });

        expect(lineAt(el)).toEqual(standing);
      }
    );

    it('puts the line back when an end is pulled onto the end that stays, or a body click carries it nowhere', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 300, y: 100 }, { x: 100, y: 100 });
      expect(lineAt(el)).toEqual(standing);
      drag(el, { x: 100, y: 100 }, { x: 300, y: 100 });
      expect(lineAt(el)).toEqual(standing);
      drag(el, { x: 200, y: 103 }, { x: 200, y: 103 });
      expect(lineAt(el)).toEqual(standing);
      // The pointer landing exactly on the line's old start is still a carry.
      drag(el, { x: 110, y: 100 }, { x: 100, y: 100 });
      expect(lineAt(el)).toEqual({ start: { x: 90, y: 100 }, end: { x: 290, y: 100 } });
    });

    it('keeps a standing line when an Alt-press that never moves lands exactly on the end it pivots on', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 300, y: 100 }, { x: 300, y: 100 }, { altKey: true });

      expect(lineAt(el)).toEqual(standing);
    });

    it.each([
      { name: 'a fresh line', from: { x: 100, y: 400 }, to: { x: 250, y: 450 }, init: {} },
      { name: 'an end pulled', from: { x: 300, y: 100 }, to: { x: 380, y: 260 }, init: {} },
      { name: 'the line carried', from: { x: 200, y: 103 }, to: { x: 230, y: 143 }, init: {} },
      { name: 'a protractor leg', from: { x: 300, y: 100 }, to: { x: 300, y: 200 }, init: { altKey: true } },
    ])('puts the standing line back on Escape or a cancelled pointer: $name', ({ from, to, init }) => {
      for (const cancel of ['escape', 'pointercancel'] as const) {
        const { container: el, unmount } = renderArea();
        drawStanding(el);
        const area = hold(el, from, to, init);
        expect(lineAt(el)).not.toEqual(standing);

        if (cancel === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
        else fireEvent.pointerCancel(area, { pointerId: 1 });

        expect(lineAt(el)).toEqual(standing);
        unmount();
        resetRulerMeasurementForTest();
        h.trackedPointerId.current = null;
      }
    });

    it('keeps the standing line, in its own direction, when an Alt-press on the START end never moves', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 100, y: 100 }, { x: 100, y: 100 }, { altKey: true });

      expect(lineAt(el)).toEqual(standing);
    });

    it.each([
      { name: 'the end the leg pivots on', press: { x: 300, y: 100 } },
      { name: 'the start end of the standing line', press: { x: 100, y: 100 } },
    ])('keeps both legs, and their direction, when an Alt-press on $name never moves', ({ press }) => {
      const { container: el } = renderArea();
      drawProtractor(el);
      const protractor = lineAt(el);

      drag(el, press, press, { altKey: true });

      expect(lineAt(el)).toEqual(protractor);
      expect(protractor).toEqual({ ...standing, legEnd: { x: 300, y: 200 } });
    });

    it.each([
      { name: 'the vertex', press: { x: 100, y: 40 } },
      { name: 'the first point', press: { x: 10, y: 20 } },
    ])(
      'keeps an asymmetric three-point measurement exactly when an Alt-press on $name never moves (PEWORK-1479)',
      ({ press }) => {
        const { container: el } = renderArea();
        // Three points no symmetry could hide a swapped start and end, or a dropped leg, behind.
        drag(el, { x: 10, y: 20 }, { x: 100, y: 40 });
        drag(el, { x: 100, y: 40 }, { x: 120, y: 90 }, { altKey: true });
        const asymmetric = { start: { x: 10, y: 20 }, end: { x: 100, y: 40 }, legEnd: { x: 120, y: 90 } };
        expect(lineAt(el)).toEqual(asymmetric);
        h.dispatch.mockClear();

        drag(el, press, press, { altKey: true });

        expect(lineAt(el)).toEqual(asymmetric);
        // The ruler is a measurement, not a document edit: nothing reaches the document store.
        expect(h.dispatch).not.toHaveBeenCalled();
      }
    );

    it('keeps both legs when an Alt-drag from the vertex goes away and comes back to it before the release', () => {
      const { container: el } = renderArea();
      drawProtractor(el);
      const protractor = lineAt(el);

      const area = hold(el, { x: 300, y: 100 }, { x: 340, y: 170 }, { altKey: true });
      expect(lineAt(el)).not.toEqual(protractor);
      pointer(300, 100);
      fireEvent.pointerMove(area, { pointerId: 1, altKey: true });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1, altKey: true });

      expect(lineAt(el)).toEqual(protractor);
    });

    it('still pulls a new second leg from a protractor, which is not a collapsed gesture', () => {
      const { container: el } = renderArea();
      drawProtractor(el);

      drag(el, { x: 300, y: 100 }, { x: 360, y: 100 }, { altKey: true });

      expect(lineAt(el)).toEqual({ start: { x: 100, y: 100 }, end: { x: 300, y: 100 }, legEnd: { x: 360, y: 100 } });
    });

    it('does not jump an end onto the pointer when the press lands a few pixels off it', () => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, { x: 305, y: 100 }, { x: 305, y: 100 });
      expect(lineAt(el)).toEqual(standing);

      // A drag then moves the end by the pointer's movement, not to the pointer's position.
      drag(el, { x: 305, y: 100 }, { x: 355, y: 160 });
      expect(lineAt(el)).toEqual({ start: standing.start, end: { x: 350, y: 160 } });
    });

    it('puts the standing line back when the tool unmounts mid-drag', () => {
      const { container: el, unmount } = renderArea();
      drawStanding(el);
      hold(el, { x: 300, y: 100 }, { x: 380, y: 260 });
      expect(lineAt(el)).not.toEqual(standing);

      unmount();

      const { container: again } = renderArea();
      expect(lineAt(again)).toEqual(standing);
    });

    it('drops a gesture in progress when the document changes, so Escape cannot restore the old line onto it', () => {
      const { container: el, rerender } = renderArea();
      drawStanding(el);
      hold(el, { x: 300, y: 100 }, { x: 380, y: 260 });

      storeState.documentId = 'document-b';
      rerender(
        <>
          <RulerToolArea className="test" overlayCtxRef={{ current: ctx as unknown as CanvasRenderingContext2D }} />
          <Probe />
        </>
      );
      expect(lineAt(el)).toBeNull();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(lineAt(el)).toBeNull();
    });

    it('a gesture held while another photo is shown neither moves nor replaces the line of that photo', () => {
      const { container: el, unmount } = renderArea();
      drawStanding(el);
      hold(el, { x: 300, y: 100 }, { x: 380, y: 260 });
      const other = { start: { x: 1, y: 2 }, end: { x: 3, y: 4 } };
      const frameKey = JSON.stringify(['document-b', 0, 0, 800, 600]);
      act(() => restoreRulerMeasurement({ measurement: other, frameKey }));

      pointer(500, 500);
      fireEvent.pointerMove(areaOf(el), { pointerId: 1 });
      expect(lineAt(el)).toEqual(other);

      unmount();
      storeState.documentId = 'document-b';
      const { container: again } = renderArea();
      expect(lineAt(again)).toEqual(other);
    });

    it('leaves no line behind when the first gesture is a plain click or is cancelled', () => {
      const { container: el } = renderArea();
      drag(el, { x: 500, y: 500 }, { x: 500, y: 500 });
      expect(lineAt(el)).toBeNull();

      hold(el, { x: 10, y: 10 }, { x: 110, y: 60 });
      expect(lineAt(el)).not.toBeNull();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(lineAt(el)).toBeNull();
    });

    it.each(['Shift', 'Alt', 'Enter', 'a'])('keeps the gesture going when %s is pressed during it', (key) => {
      const { container: el } = renderArea();
      drawStanding(el);
      hold(el, { x: 300, y: 100 }, { x: 380, y: 260 });

      fireEvent.keyDown(window, { key });

      expect(lineAt(el)?.end).toEqual({ x: 380, y: 260 });
    });

    it('does not take the gesture up again after Escape, and Escape after a release undoes nothing', () => {
      const { container: el } = renderArea();
      drawStanding(el);
      const area = hold(el, { x: 300, y: 100 }, { x: 380, y: 260 });
      fireEvent.keyDown(window, { key: 'Escape' });

      pointer(400, 300);
      fireEvent.pointerMove(area, { pointerId: 1 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 1 });
      expect(lineAt(el)).toEqual(standing);

      drag(el, { x: 300, y: 100 }, { x: 320, y: 180 });
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(lineAt(el)).toEqual({ start: standing.start, end: { x: 320, y: 180 } });
    });

    it.each([
      { name: 'an end pulled', from: { x: 300, y: 100 }, init: {} },
      { name: 'the line carried', from: { x: 200, y: 103 }, init: {} },
      { name: 'a protractor leg', from: { x: 300, y: 100 }, init: { altKey: true } },
    ])('still clears the line when it is released outside the image: $name', ({ from, init }) => {
      const { container: el } = renderArea();
      drawStanding(el);

      drag(el, from, { x: 900, y: 700 }, init);

      expect(lineAt(el)).toBeNull();
    });

    it('keeps a line released exactly on the top-left border and clears one released just outside it', () => {
      const { container: el } = renderArea();

      drag(el, { x: 50, y: 50 }, { x: 0, y: 0 });
      expect(lineAt(el)).toEqual({ start: { x: 50, y: 50 }, end: { x: 0, y: 0 } });

      drag(el, { x: 400, y: 300 }, { x: -1, y: 0 });
      expect(lineAt(el)).toBeNull();
    });

    it('ignores the moves and release of a pointer other than the one that is dragging', () => {
      const { container: el } = renderArea();
      const area = hold(el, { x: 10, y: 10 }, { x: 50, y: 50 });

      pointer(300, 300);
      fireEvent.pointerMove(area, { pointerId: 2 });
      fireEvent.pointerUp(area, { button: 0, pointerId: 2 });
      expect(lineAt(el)).toEqual({ start: { x: 10, y: 10 }, end: { x: 50, y: 50 } });

      pointer(60, 60);
      fireEvent.pointerMove(area, { pointerId: 1 });
      expect(lineAt(el)?.end).toEqual({ x: 60, y: 60 });
    });

    it('stops listening for Escape once the tool area is gone', () => {
      const area = render(
        <RulerToolArea className="test" overlayCtxRef={{ current: ctx as unknown as CanvasRenderingContext2D }} />
      );
      const reader = render(<Probe />);
      drawStanding(area.container);
      hold(area.container, { x: 300, y: 100 }, { x: 380, y: 260 });

      area.unmount();
      // Leaving the tool mid-drag puts the standing line back; a later Escape has nothing left to restore.
      expect(lineAt(reader.container)).toEqual(standing);
      fireEvent.keyDown(window, { key: 'Escape' });

      expect(lineAt(reader.container)).toEqual(standing);
    });
  });

  it('takes over the press, so the browser starts no native drag or selection from it', () => {
    const { container: el } = renderArea();
    pointer(10, 10);

    const notCancelled = fireEvent.pointerDown(areaOf(el), { button: 0, pointerId: 1 });

    expect(notCancelled).toBe(false);
  });

  it('keeps the gesture of one pointer when a different pointer is cancelled', () => {
    const { container: el } = renderArea();
    const area = areaOf(el);
    pointer(10, 10);
    fireEvent.pointerDown(area, { button: 0, pointerId: 1 });
    pointer(50, 50);
    fireEvent.pointerMove(area, { pointerId: 1 });

    fireEvent.pointerDown(area, { button: 0, pointerId: 2 });
    fireEvent.pointerCancel(area, { pointerId: 2 });

    expect(lineAt(el)).toEqual({ start: { x: 10, y: 10 }, end: { x: 50, y: 50 } });

    pointer(80, 90);
    fireEvent.pointerMove(area, { pointerId: 1 });
    expect(lineAt(el)?.end).toEqual({ x: 80, y: 90 });
    pointer(100, 120);
    fireEvent.pointerUp(area, { button: 0, pointerId: 1 });
    const standing = { start: { x: 10, y: 10 }, end: { x: 100, y: 120 } };
    expect(lineAt(el)).toEqual(standing);

    pointer(300, 300);
    fireEvent.pointerDown(area, { button: 0, pointerId: 2 });
    pointer(340, 350);
    fireEvent.pointerMove(area, { pointerId: 2 });
    fireEvent.pointerCancel(area, { pointerId: 1 });
    expect(lineAt(el)).toEqual({ start: { x: 300, y: 300 }, end: { x: 340, y: 350 } });

    fireEvent.pointerCancel(area, { pointerId: 2 });
    expect(lineAt(el)).toEqual(standing);
  });

  it('honours a hit radius that is reachable, in screen pixels', () => {
    expect(RULER_ENDPOINT_HIT_RADIUS).toBeGreaterThan(0);
  });

  it.each([
    [0.125, 1],
    [0.5, 1],
    [1, 2],
    [2, 2],
  ])('at fit %f and view zoom %f takes hold within 8 screen pixels of the line (PEWORK-2213)', (fit, zoom) => {
    h.dimensions.current.scale = fit;
    storeState.viewState = { ...storeState.viewState, zoom };
    const screen = (px: number) => px / (fit * zoom);
    const { container: el } = renderArea();
    act(() => drag(el, { x: 100, y: 200 }, { x: 400, y: 200 }));

    // The body: carries the whole line.
    act(() => drag(el, { x: 250, y: 200 + screen(4) }, { x: 250, y: 250 + screen(4) }));
    expect(lineAt(el)).toEqual({ start: { x: 100, y: 250 }, end: { x: 400, y: 250 } });

    // An end: pulls that end, which keeps its offset from the pointer.
    act(() => drag(el, { x: 400 + screen(4), y: 250 }, { x: 420 + screen(4), y: 300 }));
    expect(lineAt(el)).toEqual({ start: { x: 100, y: 250 }, end: { x: 420, y: 300 } });

    // Alt on an end: pulls a second leg from it.
    act(() => drag(el, { x: 100 - screen(4), y: 250 }, { x: 100, y: 400 }, { altKey: true }));
    expect(lineAt(el)?.legEnd).toEqual({ x: 100, y: 400 });

    // Twelve screen pixels off the line: a fresh measurement.
    act(() => drag(el, { x: 100 - screen(12), y: 250 }, { x: 300, y: 500 }));
    expect(lineAt(el)).toEqual({ start: { x: 100 - screen(12), y: 250 }, end: { x: 300, y: 500 } });
  });
});
