/**
 * PEWORK-213: a brush stroke whose end the application never hears about, with the REAL
 * `usePointerPosition` (`DrawToolArea.test.tsx` mocks it, so it cannot see this).
 *
 * The defect, found by `e2e/gpu-harness-chaos-app.spec.ts`: swallow the `pointerup`, or lose the
 * capture and release the button over another element, and the hook went on tracking the pointer.
 * The ghost preview stayed, the document gesture stayed open (so Undo did nothing), and the NEXT
 * press was refused while its moves were appended to the old stroke, so one history state held both.
 *
 * What the browser reports, measured in Chrome by the chaos spec:
 *  - a swallowed `pointerup` is followed by `lostpointercapture` with `buttons === 0`;
 *  - a capture released while the button is down gives `lostpointercapture` with `buttons === 1`, and
 *    the release then arrives as a `pointerup` on the element under the pointer, bubbling to `window`.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { DrawToolArea } from '../DrawToolArea.tsx';

const createLayerFromToolMock = vi.hoisted(() => vi.fn());
const containerRef = vi.hoisted(() => ({ current: null as HTMLDivElement | null }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef,
      totalSize: { width: 300, height: 200 },
      documentFrame: null,
      selections: [],
      activeSelectionId: null,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ createLayerFromTool: createLayerFromToolMock }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'draw', alpha: 1, color: '#000000', penType: 'pen', lineWidth: 10, points: [] },
  }),
}));

vi.mock('../../../util/draw.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../util/draw.ts')>('../../../util/draw.ts');
  return { ...actual, drawLine: vi.fn() };
});

const makeOverlayContext = () =>
  ({
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    setLineDash: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    closePath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    drawImage: vi.fn(),
    setTransform: vi.fn(),
    translate: vi.fn(),
    getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
    // The backing store is deliberately not the document size, so a clear that read the wrong
    // size is distinguishable.
    canvas: Object.assign(document.createElement('canvas'), { width: 640, height: 480 }),
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    strokeStyle: '#000000',
    fillStyle: '#000000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
  }) as unknown as CanvasRenderingContext2D;

/** A 300 x 200 container at the origin, so a client coordinate is a canvas coordinate. */
function makeContainer(): HTMLDivElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 300, height: 200, right: 300, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: 0 },
    clientTop: { configurable: true, value: 0 },
    clientWidth: { configurable: true, value: 300 },
    clientHeight: { configurable: true, value: 200 },
    offsetWidth: { configurable: true, value: 300 },
    offsetHeight: { configurable: true, value: 200 },
  });
  return el;
}

function renderArea() {
  const overlayCtx = makeOverlayContext();
  const view = render(<DrawToolArea className="test-draw-area" overlayCtxRef={{ current: overlayCtx }} />);
  const area = view.container.firstElementChild as HTMLDivElement;
  // jsdom implements neither call; the hook needs both on the element the press arrives on.
  area.setPointerCapture = vi.fn();
  area.releasePointerCapture = vi.fn();
  return { ...view, area, overlayCtx };
}

type Area = ReturnType<typeof renderArea>['area'];

const press = (area: Area, x: number, y: number, pointerId = 1) =>
  fireEvent.pointerDown(area, { button: 0, buttons: 1, pointerId, clientX: x, clientY: y });
const drag = (area: Area, x: number, y: number, pointerId = 1) =>
  fireEvent.pointerMove(area, { button: -1, buttons: 1, pointerId, clientX: x, clientY: y });
const release = (area: Area, x: number, y: number, pointerId = 1) =>
  fireEvent.pointerUp(area, { button: 0, buttons: 0, pointerId, clientX: x, clientY: y });
const captureLost = (target: Element, buttons: number, pointerId = 1) =>
  fireEvent(target, new PointerEvent('lostpointercapture', { bubbles: true, pointerId, buttons, button: -1 }));
const windowPointer = (type: 'pointerup' | 'pointermove' | 'pointercancel', init: PointerEventInit) =>
  fireEvent(window, new PointerEvent(type, { bubbles: true, ...init }));

/** The document-space points of the n-th committed stroke. */
const committedPoints = (call: number): Array<{ x: number; y: number }> =>
  createLayerFromToolMock.mock.calls[call]?.[0]?.args?.points;

/** Four dabs after the press, along a horizontal line at y. */
function strokeFourDabs(area: Area, y: number) {
  press(area, 40, y);
  for (const x of [80, 120, 160, 200]) drag(area, x, y);
}

describe('DrawToolArea: a commit the document refuses (PEWORK-617)', () => {
  beforeEach(() => {
    containerRef.current = makeContainer();
    createLayerFromToolMock.mockReset();
    resetDocumentGestures();
  });

  it('ends the stroke without success: no claim, no overlay, no samples, and the next stroke is its own', () => {
    // `useLayers().createLayerFromTool` answers null for a stale document, an open document gesture or an
    // unpublished render (see useLayer.creation.edge.test.tsx, which pins those refusals on the real store).
    createLayerFromToolMock.mockReturnValueOnce(null);
    const { area, overlayCtx } = renderArea();
    strokeFourDabs(area, 50);
    vi.mocked(overlayCtx.clearRect).mockClear();

    release(area, 220, 50);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlayCtx.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);

    // The refused stroke is not replayed into the next one, and the next one commits normally.
    createLayerFromToolMock.mockReturnValue({ id: 'layer' });
    press(area, 40, 150);
    drag(area, 90, 150);
    release(area, 140, 150);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(2);
    expect(committedPoints(0)).toHaveLength(6);
    expect(committedPoints(1)).toHaveLength(3);
    expect(isDocumentGestureOpen()).toBe(false);
  });
});

describe('DrawToolArea: a stroke whose end the application never hears about', () => {
  beforeEach(() => {
    containerRef.current = makeContainer();
    createLayerFromToolMock.mockClear();
    resetDocumentGestures();
  });

  it('aborts a stroke on viewport collapse and accepts a new stroke after expansion', () => {
    const { area, overlayCtx } = renderArea();
    const container = containerRef.current!;
    strokeFourDabs(area, 50);
    expect(isDocumentGestureOpen()).toBe(true);
    setViewport(0);
    vi.mocked(overlayCtx.clearRect).mockClear();
    release(area, 220, 50);
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlayCtx.clearRect).toHaveBeenCalled();
    expect(area.releasePointerCapture).toHaveBeenCalledWith(1);

    setViewport(300);
    press(area, 40, 150);
    release(area, 140, 150);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);

    function setViewport(width: number) {
      Object.defineProperties(container, {
        clientWidth: { configurable: true, value: width },
        offsetWidth: { configurable: true, value: width },
      });
      container.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width, height: 200, right: width, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    }
  });

  it('cancels a collapsed viewport even when capture loss arrives before a resize notification', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);
    const container = containerRef.current!;
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 0 });
    container.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 300, height: 0, right: 300, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    captureLost(area, 0);
    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('commits the drawn stroke once when the capture is lost with no button down (a swallowed pointerup)', () => {
    const { area, overlayCtx } = renderArea();
    strokeFourDabs(area, 50);
    expect(isDocumentGestureOpen()).toBe(true);
    vi.mocked(overlayCtx.clearRect).mockClear();

    // The pointerup never reached the app; the browser still drops the capture, buttons === 0.
    captureLost(area, 0);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(5);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlayCtx.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);
  });

  it('gives the next stroke its own history state: it does not absorb the abandoned path', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);
    captureLost(area, 0);

    press(area, 40, 150);
    drag(area, 90, 150);
    release(area, 140, 150);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(2);
    // Document points are shifted by the stroke's own origin; what matters is that each state holds
    // only its own path: five points for the abandoned one, three for the next.
    expect(committedPoints(0)).toHaveLength(5);
    expect(committedPoints(1)).toHaveLength(3);
  });

  it('does not end the stroke when the capture is lost while the button is still pressed', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);

    captureLost(area, 1);
    windowPointer('pointermove', { pointerId: 1, buttons: 1 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(true);
    // The pointer is still down over the draw area, so the stroke goes on.
    drag(area, 220, 50);
    release(area, 220, 50);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(6);
  });

  it('commits once when the capture was lost with the button down and the release lands on another element', () => {
    const { area, overlayCtx } = renderArea();
    strokeFourDabs(area, 50);
    captureLost(area, 1);
    vi.mocked(overlayCtx.clearRect).mockClear();

    // The release over the sidebar: not the draw area, so only `window` hears it.
    windowPointer('pointerup', { pointerId: 1, buttons: 0, button: 0 });

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(5);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlayCtx.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);

    // And once only: a duplicate release changes nothing.
    windowPointer('pointerup', { pointerId: 1, buttons: 0, button: 0 });
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
  });

  it('commits the stroke when the pointer is next seen with no button down after the capture was lost', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);
    captureLost(area, 1);

    windowPointer('pointermove', { pointerId: 1, buttons: 0, button: -1 });

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('finalises the abandoned stroke when the same pointer presses again, then draws its own', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);

    // No pointerup, no cancel and no lostpointercapture ever arrived. A new press of the same pointer
    // proves the old one ended.
    press(area, 40, 150);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(5);
    expect(isDocumentGestureOpen()).toBe(true);

    drag(area, 90, 150);
    release(area, 140, 150);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(2);
    expect(committedPoints(1)).toHaveLength(3);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('commits exactly once when both the capture loss and the pointerup arrive, in either order', () => {
    const { area } = renderArea();

    strokeFourDabs(area, 50);
    captureLost(area, 0);
    release(area, 200, 50);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);

    strokeFourDabs(area, 100);
    release(area, 200, 100);
    captureLost(area, 0);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(2);
  });

  it('ignores a pointer it does not own: a second pointer cannot end or disturb the stroke', () => {
    const { area } = renderArea();
    strokeFourDabs(area, 50);

    captureLost(area, 0, 2);
    press(area, 10, 10, 2);
    windowPointer('pointerup', { pointerId: 2, buttons: 0, button: 0 });
    windowPointer('pointercancel', { pointerId: 2 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(true);

    release(area, 200, 50);
    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(5);
  });

  it('abandons without a commit when a pointercancel reaches window after the capture was lost', () => {
    const { area, overlayCtx } = renderArea();
    strokeFourDabs(area, 50);
    captureLost(area, 1);
    vi.mocked(overlayCtx.clearRect).mockClear();

    windowPointer('pointercancel', { pointerId: 1 });

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
    expect(overlayCtx.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);
  });

  it('leaves nothing behind on unmount mid-gesture: no window listener fires a commit afterwards', () => {
    const { area, unmount } = renderArea();
    strokeFourDabs(area, 50);
    captureLost(area, 1);

    unmount();
    act(() => void windowPointer('pointerup', { pointerId: 1, buttons: 0, button: 0 }));

    expect(createLayerFromToolMock).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });
});

/**
 * PEWORK-213 (CI): a press inside a leftover text selection became a native text drag.
 *
 * `e2e/gpu-harness-chaos-app.spec.ts` ("capture is lost and the button is released over the sidebar") failed on
 * the Linux and Windows hosted runners only: the stroke after the abandoned one never started. The abandoned
 * stroke is dragged with no pointer capture across the sidebar, so the browser extends a text selection from the
 * draw surface into the sidebar and leaves it there. The next press lands inside that selection; where Chrome
 * starts a text drag at once (Windows and Linux; macOS waits 150 ms, so a quick drag only restarts the selection),
 * the first move fires `dragstart`, the browser sends `pointercancel` for the mouse pointer and the stroke is
 * dropped. Cancelling the `dragstart` on the surface is what keeps the press a press.
 */
describe('DrawToolArea: a native text drag must not replace a stroke', () => {
  beforeEach(() => {
    containerRef.current = makeContainer();
    createLayerFromToolMock.mockClear();
    resetDocumentGestures();
  });

  it('cancels the dragstart that a text selection under the press would start', () => {
    const { area } = renderArea();

    // `fireEvent` returns false when a listener called preventDefault on the (cancelable) event.
    expect(fireEvent.dragStart(area)).toBe(false);
  });

  it('keeps the stroke when the dragstart arrives between the press and the first move', () => {
    const { area } = renderArea();
    press(area, 40, 50);

    expect(fireEvent.dragStart(area)).toBe(false);
    for (const x of [80, 120, 160, 200]) drag(area, x, 50);
    release(area, 200, 50);

    expect(createLayerFromToolMock).toHaveBeenCalledTimes(1);
    expect(committedPoints(0)).toHaveLength(5);
  });
});
