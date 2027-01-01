import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Selection } from '../../../contexts/general-types.ts';
import { createMockCanvasContext } from '../../../test/setup.ts';
import { DEFAULT_VIEW_STATE } from '../../../contexts/view-state.ts';
import { SelectionMarchingAnts } from '../SelectionMarchingAnts.tsx';

/**
 * The store-to-canvas wiring for the polygon selection border: whatever the store
 * holds is what marches, on the canvas `Main` hands over, and only while the
 * polygon selection tools are up.
 */

const mockDispatch = vi.hoisted(() => vi.fn());

const storeState = vi.hoisted(
  () =>
    ({
      selections: [] as Selection[],
      totalSize: { width: 200, height: 120 },
      documentFrame: { x: 0, y: 0, width: 200, height: 120 },
      // The component measures the contain fit off this to divide the chrome, and it reads it off
      // the store rather than taking a prop — the same source every tool area's
      // `usePointerPosition({ ref: containerRef })` reads. A mock without it is not a thinner
      // mock, it is a `ref.current` on `undefined` inside `useContainScale`'s first layout effect.
      containerRef: { current: null },
    }) as Record<string, unknown>
);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, mockDispatch],
}));

function polygon(overrides: Partial<Selection> = {}): Selection {
  return {
    id: 'sel-1',
    isActive: true,
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool: 'polygonal-lasso',
    pos: { x: 10, y: 20, width: 30, height: 40 },
    points: [
      [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 30, y: 40 },
      ],
    ],
    ...overrides,
  };
}

function createRafMocks() {
  const frames: Map<number, FrameRequestCallback> = new Map();
  let nextId = 0;

  const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  });

  const cancelAnimationFrame = vi.fn((id: number) => {
    frames.delete(id);
  });

  return { requestAnimationFrame, cancelAnimationFrame, frames };
}

describe('SelectionMarchingAnts', () => {
  let rafMocks: ReturnType<typeof createRafMocks>;
  let origRaf: typeof requestAnimationFrame;
  let origCancel: typeof cancelAnimationFrame;

  beforeEach(() => {
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;

    rafMocks = createRafMocks();
    globalThis.requestAnimationFrame = rafMocks.requestAnimationFrame;
    globalThis.cancelAnimationFrame = rafMocks.cancelAnimationFrame;

    storeState.selections = [];
    storeState.documentFrame = { x: 0, y: 0, width: 200, height: 120 };
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    vi.restoreAllMocks();
  });

  function frame() {
    const pending = [...rafMocks.frames.values()];
    rafMocks.frames.clear();
    act(() => pending.forEach((callback) => callback(0)));
  }

  function setup(enabled = true) {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 120;
    const ctx = createMockCanvasContext(canvas);
    canvas.getContext = vi.fn(() => ctx) as unknown as HTMLCanvasElement['getContext'];

    render(<SelectionMarchingAnts overlayRef={{ current: canvas }} enabled={enabled} />);

    return { ctx, canvas };
  }

  it('marches the committed polygon the store holds', () => {
    storeState.selections = [polygon()];
    const { ctx } = setup();

    expect(rafMocks.frames.size).toBe(1);

    frame();

    expect(ctx.setLineDash).toHaveBeenCalled();
    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(10, 20);
    expect(path.closePath).toHaveBeenCalledOnce();
  });

  it('marches every contour of a multi-contour selection, even a nested hole', () => {
    storeState.selections = [
      polygon({
        id: 'sel-hole',
        points: [
          [
            { x: 0, y: 0 },
            { x: 30, y: 0 },
            { x: 30, y: 40 },
            { x: 0, y: 40 },
          ],
          [
            { x: 10, y: 10 },
            { x: 20, y: 10 },
            { x: 20, y: 20 },
            { x: 10, y: 20 },
          ],
        ],
      }),
    ];
    const { ctx } = setup();
    frame();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    // Both contours are stroked: one moveTo+closePath per contour.
    expect(path.moveTo).toHaveBeenCalledTimes(2);
    expect(path.closePath).toHaveBeenCalledTimes(2);
    expect(path.moveTo).toHaveBeenNthCalledWith(1, 10, 20);
    expect(path.moveTo).toHaveBeenNthCalledWith(2, 20, 30);
  });

  it('offsets the border by the store document frame', () => {
    storeState.selections = [polygon()];
    storeState.documentFrame = { x: 100, y: 50, width: 300, height: 300 };
    const { ctx } = setup();

    frame();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(-90, -30);
  });

  it('paints nothing while the polygon selection tools are not up', () => {
    storeState.selections = [polygon()];
    const { ctx } = setup(false);

    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it('paints nothing when the document holds no selection', () => {
    const { ctx } = setup();

    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it('divides the chrome by the measured contain fit, not by a hardcoded 1', () => {
    // The component now measures the workspace container, so the border is a screen-constant
    // thickness at any zoom rather than a document-px one. `current: null` is the un-measured
    // state and yields the identity divisor; this drives the measured one by giving the container
    // a real box half the document's size.
    storeState.selections = [polygon()];
    const container = document.createElement('div');
    container.getBoundingClientRect = () => ({ width: 100, height: 60 }) as DOMRect;
    Object.defineProperties(container, {
      clientLeft: { configurable: true, value: 0 },
      clientTop: { configurable: true, value: 0 },
      clientWidth: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 60 },
      offsetWidth: { configurable: true, value: 100 },
      offsetHeight: { configurable: true, value: 60 },
    });
    storeState.containerRef = { current: container };

    const { ctx } = setup();
    frame();

    // 200x120 document in a 100x60 box is a fit of 0.5, so the 6 CSS px dash is 12 document px.
    expect(ctx.setLineDash).toHaveBeenCalledWith([12, 12]);
    expect(ctx.lineWidth).toBe(2);

    storeState.containerRef = { current: null };
  });

  it('divides the vector chrome by the store view zoom as well as the contain fit (PEWORK-599)', () => {
    storeState.selections = [polygon()];
    storeState.viewState = { ...DEFAULT_VIEW_STATE, zoom: 4 };

    const { ctx, canvas } = setup();
    // A backing store fine enough to draw the exact chrome at this zoom.
    canvas.setAttribute('data-hidpi-ratio', '4');
    frame();

    // Fit 1 (no measured container), zoom 4: the 6 CSS px dash is 1.5 canvas px, the 1 CSS px stroke 0.25.
    expect(ctx.setLineDash).toHaveBeenCalledWith([1.5, 1.5]);
    expect(ctx.lineWidth).toBe(0.25);

    delete storeState.viewState;
  });

  it('uses zoom x fitScaleCompensation as the view zoom and follows a change without a remount', () => {
    storeState.selections = [polygon()];
    storeState.viewState = { ...DEFAULT_VIEW_STATE, zoom: 2, fitScaleCompensation: 2 };
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 120;
    canvas.setAttribute('data-hidpi-ratio', '4');
    const ctx = createMockCanvasContext(canvas);
    canvas.getContext = vi.fn(() => ctx) as unknown as HTMLCanvasElement['getContext'];
    const overlayRef = { current: canvas };
    const view = render(<SelectionMarchingAnts overlayRef={overlayRef} enabled />);

    frame();
    // The canvas is scaled by `effectiveViewZoom` = zoom * compensation = 4, not by `zoom` alone.
    expect(ctx.lineWidth).toBe(0.25);
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([1.5, 1.5]);

    storeState.viewState = { ...DEFAULT_VIEW_STATE, zoom: 0.5 };
    view.rerender(<SelectionMarchingAnts overlayRef={overlayRef} enabled />);
    frame();

    // A stale ref would keep drawing at 4.
    expect(ctx.lineWidth).toBe(2);
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([12, 12]);
    delete storeState.viewState;
  });

  it('does not treat the physical device pixel ratio or the view rotation and pan as view zoom', () => {
    vi.stubGlobal('devicePixelRatio', 2);
    try {
      storeState.selections = [polygon()];
      storeState.viewState = { ...DEFAULT_VIEW_STATE, zoom: 1, rotation: 90, panX: 120, panY: -40 };

      const { ctx } = setup();
      frame();

      expect(ctx.lineWidth).toBe(1);
      expect(ctx.setLineDash).toHaveBeenCalledWith([6, 6]);
    } finally {
      vi.unstubAllGlobals();
      delete storeState.viewState;
    }
  });
});
