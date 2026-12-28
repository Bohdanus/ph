import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { ShapeToolArea } from '../ShapeToolArea.tsx';

// The real `usePointerPosition` is used on purpose: a lost capture leaves state in the hook (the tracked
// pointer) as well as in the component, and only the real hook shows whether the next press is accepted.
const createLayerFromToolMock = vi.hoisted(() => vi.fn());
const containerRef = vi.hoisted((): { current: HTMLDivElement | null } => ({ current: null }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ containerRef, totalSize: { width: 800, height: 600 }, documentFrame: null }, vi.fn()],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ createLayerFromTool: createLayerFromToolMock }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: {
      toolName: 'shape',
      figure: 'rectangle',
      color: '#000000',
      backgroundColor: null,
      alpha: 1,
      lineWidth: 2,
      cornerRadius: 0,
    },
  }),
}));

vi.mock('../../../tools/shape.ts', async () => ({
  ...(await vi.importActual<typeof import('../../../tools/shape.ts')>('../../../tools/shape.ts')),
  drawShape: vi.fn(),
  setShapeCtx: vi.fn(),
}));

function makeContainer(): HTMLDivElement {
  const el = document.createElement('div');
  const rect = { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) };
  el.getBoundingClientRect = () => rect as DOMRect;
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: 0 },
    clientTop: { configurable: true, value: 0 },
    clientWidth: { configurable: true, value: 800 },
    clientHeight: { configurable: true, value: 600 },
    offsetWidth: { configurable: true, value: 800 },
    offsetHeight: { configurable: true, value: 600 },
  });
  return el;
}

function renderArea() {
  const ctx = {
    canvas: Object.assign(document.createElement('canvas'), { width: 800, height: 600 }),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  const view = render(<ShapeToolArea overlayCtxRef={{ current: ctx }} />);
  const area = view.container.firstElementChild as HTMLDivElement;
  // jsdom implements neither call; the hook needs both on the element the press arrives on.
  area.setPointerCapture = vi.fn();
  area.releasePointerCapture = vi.fn();
  return { view, area, ctx };
}

const press = (area: Element, x: number, y: number, pointerId = 1) =>
  act(() => {
    fireEvent.pointerDown(area, { button: 0, buttons: 1, pointerId, clientX: x, clientY: y });
  });
const drag = (area: Element, x: number, y: number, pointerId = 1) =>
  act(() => {
    fireEvent.pointerMove(area, { button: -1, buttons: 1, pointerId, clientX: x, clientY: y });
  });
const release = (area: Element, x: number, y: number, pointerId = 1) =>
  act(() => {
    fireEvent.pointerUp(area, { button: 0, buttons: 0, pointerId, clientX: x, clientY: y });
  });
const loseCapture = (area: Element, pointerId = 1, buttons = 0) =>
  act(() => {
    fireEvent.lostPointerCapture(area, { pointerId, buttons });
  });

describe('ShapeToolArea when the browser takes the pointer capture away', () => {
  let frames: Map<number, FrameRequestCallback>;

  beforeEach(() => {
    frames = new Map();
    let nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
    createLayerFromToolMock.mockReset();
    containerRef.current = makeContainer();
    resetDocumentGestures();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetDocumentGestures();
  });

  it.each([0, 1])('gives the document back and drops the preview (buttons=%i)', (buttons) => {
    const { area, ctx } = renderArea();
    press(area, 10, 10);
    drag(area, 110, 60);
    expect(isDocumentGestureOpen()).toBe(true);
    vi.mocked(ctx.clearRect).mockClear();

    loseCapture(area, 1, buttons);

    expect(isDocumentGestureOpen()).toBe(false);
    expect(frames.size).toBe(0);
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
  });

  it('commits nothing on a late release and starts the next drag from its own press', () => {
    const { area } = renderArea();
    press(area, 10, 10);
    drag(area, 110, 60);
    loseCapture(area);
    release(area, 110, 60);
    expect(createLayerFromToolMock).not.toHaveBeenCalled();

    press(area, 200, 200);
    drag(area, 300, 260);
    release(area, 300, 260);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    const { args, pos } = createLayerFromToolMock.mock.calls[0][0];
    expect({ x: args.start.x + pos.x, y: args.start.y + pos.y }).toEqual({ x: 200, y: 200 });
    expect({ x: args.end.x + pos.x, y: args.end.y + pos.y }).toEqual({ x: 300, y: 260 });
    expect(isDocumentGestureOpen()).toBe(false);
  });

  // No release in between: only dropping the tracked pointer lets the same mouse press again.
  it('accepts the next press of the same pointer when no release ever arrives', () => {
    const { area } = renderArea();
    press(area, 10, 10);
    drag(area, 110, 60);
    loseCapture(area);

    press(area, 200, 200);

    expect(isDocumentGestureOpen()).toBe(true);
    drag(area, 300, 260);
    release(area, 300, 260);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the drag when another pointer loses capture', () => {
    const { area } = renderArea();
    press(area, 10, 10);
    drag(area, 110, 60);

    loseCapture(area, 2);

    expect(isDocumentGestureOpen()).toBe(true);
    release(area, 110, 60);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
  });

  it('changes nothing when the loss is reported after an ordinary release', () => {
    const { area, ctx } = renderArea();
    press(area, 10, 10);
    drag(area, 110, 60);
    release(area, 110, 60);
    vi.mocked(ctx.clearRect).mockClear();

    loseCapture(area);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });
});
